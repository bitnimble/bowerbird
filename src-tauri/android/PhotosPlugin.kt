package photos.bowerbird

import android.Manifest
import android.app.Activity
import android.content.ContentResolver
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.database.Cursor
import android.graphics.Point
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.provider.Settings
import android.util.Base64
import android.webkit.MimeTypeMap
import androidx.activity.result.ActivityResult
import androidx.activity.result.IntentSenderRequest
import androidx.annotation.RequiresApi
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.util.TimeZone
import org.json.JSONArray
import org.json.JSONObject

@InvokeArg
class GrantWritesArgs {
    lateinit var paths: List<String>
}

@InvokeArg
class ListMediaArgs {
    lateinit var root: String
}

@InvokeArg
class ThumbnailArgs {
    var id: Long = 0
    lateinit var path: String
}

@InvokeArg
class SaveMediaArgs {
    lateinit var path: String
    lateinit var name: String
    lateinit var mediaType: String
    /** The tree [PhotosPlugin.pickFolder] answered, or null for the device's own pictures. */
    var folder: String? = null
}

@TauriPlugin
class PhotosPlugin(private val activity: Activity) : Plugin(activity) {
    // Android drops an activity launched from the background, and its request would never answer.
    // Tracked, not read off `activity`, which a change of font size replaces under this plugin.
    private var onScreen = true

    override fun onResume(activity: AppCompatActivity) {
        onScreen = true
    }

    override fun onStop(activity: AppCompatActivity) {
        onScreen = false
    }

    @Command
    fun access(invoke: Invoke) {
        invoke.resolve(state())
    }

    @Command
    fun requestAccess(invoke: Invoke) {
        handle!!.requestPermissions(invoke, readPermissions(), "accessAnswered")
    }

    @Command
    fun requestManagement(invoke: Invoke) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            invoke.resolve(state())
            return
        }
        startActivityForResult(invoke, appSettings(Settings.ACTION_REQUEST_MANAGE_MEDIA), "settingsAnswered")
    }

    @Command
    fun openSettings(invoke: Invoke) {
        startActivityForResult(invoke, appSettings(Settings.ACTION_APPLICATION_DETAILS_SETTINGS), "settingsAnswered")
    }

    /** Paths the media store doesn't hold are left to the filesystem's own permissions. */
    @Command
    fun grantWrites(invoke: Invoke) {
        val paths = invoke.parseArgs(GrantWritesArgs::class.java).paths
        // Below 11 the legacy storage flag is what writes, and there is nothing to ask.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            if (granted(Manifest.permission.WRITE_EXTERNAL_STORAGE)) {
                invoke.resolve()
            } else {
                invoke.reject("this device has not allowed Bowerbird to change photos")
            }
            return
        }
        val uris = imageUris(paths)
        if (uris.isEmpty()) {
            invoke.resolve()
            return
        }
        if (!onScreen) {
            invoke.reject("the app is in the background, so Android can't be asked to change these photos")
            return
        }
        val request = MediaStore.createWriteRequest(activity.contentResolver, uris)
        startIntentSenderForResult(invoke, IntentSenderRequest.Builder(request.intentSender).build(), "writesAnswered")
    }

    /**
     * Each row is `[path, size, width, height, orientationDegrees, takenWallMs, imageId]`, null where
     * unknown; `imageId` also null below Android 10 or for anything but an image.
     */
    @Command
    fun listMedia(invoke: Invoke) {
        val root = invoke.parseArgs(ListMediaArgs::class.java).root.trimEnd('/')
        // Commands run on the UI thread, and a camera folder holds thousands of rows.
        Thread {
            try {
                invoke.resolve(JSObject().apply { put("media", mediaUnder(root)) })
            } catch (err: Exception) {
                invoke.reject(err.message ?: err.toString())
            }
        }.start()
    }

    /**
     * The JPEG Android keeps for an image, base64. Rejected with [GONE] where the id no longer names
     * `path` or Android can make no thumbnail of it; any other rejection is worth asking again.
     */
    @Command
    fun thumbnail(invoke: Invoke) {
        val args = invoke.parseArgs(ThumbnailArgs::class.java)
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            invoke.reject("thumbnails need Android 10")
            return
        }
        Thread {
            try {
                val uri = MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL, args.id)
                // Ids are reassigned when the index is rebuilt, which would show another photo's thumbnail.
                if (pathOf(uri) != args.path) {
                    invoke.reject("$uri is no longer ${args.path}", GONE)
                    return@Thread
                }
                // EXTRA_SIZE selects the thumbnail; MediaProvider returns its one cached size.
                val size = Bundle().apply { putParcelable(ContentResolver.EXTRA_SIZE, Point(THUMBNAIL_EDGE, THUMBNAIL_EDGE)) }
                // Not loadThumbnail: that decodes and rescales the cached JPEG.
                val jpeg = activity.contentResolver.openTypedAssetFile(uri, "image/*", size, null)
                    ?.use { file -> file.createInputStream().use { it.readBytes() } }
                if (jpeg == null) {
                    invoke.reject("Android has no thumbnail for $uri", GONE)
                    return@Thread
                }
                invoke.resolve(JSObject().apply { put("jpeg", Base64.encodeToString(jpeg, Base64.NO_WRAP)) })
            } catch (err: FileNotFoundException) {
                invoke.reject(err.message ?: err.toString(), GONE)
            } catch (err: Exception) {
                invoke.reject(err.message ?: err.toString())
            }
        }.start()
    }

    @Command
    fun pickFolder(invoke: Invoke) {
        val asking = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
        val picker = activity.packageManager.resolveActivity(asking, PackageManager.MATCH_DEFAULT_ONLY)
            ?.activityInfo?.packageName
        // A television's stub says "not supported" and finishes, which reads as the reader declining.
        if (picker == null || picker.endsWith(TV_STUBS)) {
            invoke.resolve(JSObject().apply { put("kind", "unsupported") })
            return
        }
        if (!onScreen) {
            invoke.reject("the app is in the background, so Android can't show its folder picker")
            return
        }
        startActivityForResult(invoke, asking, "folderAnswered")
    }

    @ActivityCallback
    private fun folderAnswered(invoke: Invoke, result: ActivityResult) {
        val folder = result.data?.data
        invoke.resolve(
            JSObject().apply {
                put("kind", if (folder == null) "dismissed" else "picked")
                if (folder != null) put("path", folder.toString())
            },
        )
    }

    /**
     * Copies a file of the app's own into the folder picked, or without one to where the gallery
     * shows it, or to Download if it's no image.
     */
    @Command
    fun saveMedia(invoke: Invoke) {
        val picked = invoke.parseArgs(SaveMediaArgs::class.java).folder != null
        // From 10 the media store takes an app's own files without leave.
        if (!picked && Build.VERSION.SDK_INT < Build.VERSION_CODES.Q &&
            !granted(Manifest.permission.WRITE_EXTERNAL_STORAGE)
        ) {
            handle!!.requestPermissions(invoke, arrayOf(Manifest.permission.WRITE_EXTERNAL_STORAGE), "saveAnswered")
            return
        }
        save(invoke)
    }

    @PermissionCallback
    private fun saveAnswered(invoke: Invoke) {
        if (granted(Manifest.permission.WRITE_EXTERNAL_STORAGE)) {
            save(invoke)
        } else {
            invoke.reject("the reader has not allowed photos to be saved", DECLINED)
        }
    }

    private fun save(invoke: Invoke) {
        val args = invoke.parseArgs(SaveMediaArgs::class.java)
        Thread {
            try {
                // Under a type Android has no extension for (JPEG XL, some RAWs) a repeated name is
                // numbered past its own, `IMG.CR3 (1)`, and the media store is reported to refuse it.
                val known = MimeTypeMap.getSingleton().hasMimeType(args.mediaType)
                val mediaType = if (known) args.mediaType else "application/octet-stream"
                val picked = args.folder
                val saved = if (picked == null) {
                    saveAmongMedia(args, mediaType)
                } else {
                    createDocument(args, mediaType, Uri.parse(picked))
                }
                invoke.resolve(JSObject().apply { put("saved", saved) })
            } catch (err: Exception) {
                invoke.reject(err.message ?: err.toString())
            }
        }.start()
    }

    @PermissionCallback
    private fun accessAnswered(invoke: Invoke) {
        invoke.resolve(state())
    }

    @ActivityCallback
    private fun settingsAnswered(invoke: Invoke, result: ActivityResult) {
        invoke.resolve(state())
    }

    @ActivityCallback
    private fun writesAnswered(invoke: Invoke, result: ActivityResult) {
        if (result.resultCode == Activity.RESULT_OK) invoke.resolve() else invoke.reject("declined", DECLINED)
    }

    private fun state(): JSObject {
        val all = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            Manifest.permission.READ_MEDIA_IMAGES
        } else {
            Manifest.permission.READ_EXTERNAL_STORAGE
        }
        val photos = when {
            granted(all) -> "all"
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE &&
                granted(Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED) -> "selected"
            else -> "none"
        }
        return JSObject().apply {
            put("photos", photos)
            put("manageable", Build.VERSION.SDK_INT >= Build.VERSION_CODES.S)
            put(
                "managed",
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    MediaStore.canManageMedia(activity)
                } else {
                    Build.VERSION.SDK_INT < Build.VERSION_CODES.R
                },
            )
            put("cameraFolder", Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DCIM).absolutePath)
        }
    }

    private fun readPermissions(): Array<String> = when {
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE -> arrayOf(
            Manifest.permission.READ_MEDIA_IMAGES,
            Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED,
            Manifest.permission.ACCESS_MEDIA_LOCATION,
        )
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU -> arrayOf(
            Manifest.permission.READ_MEDIA_IMAGES,
            Manifest.permission.ACCESS_MEDIA_LOCATION,
        )
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.R -> arrayOf(
            Manifest.permission.READ_EXTERNAL_STORAGE,
            Manifest.permission.ACCESS_MEDIA_LOCATION,
        )
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q -> arrayOf(
            Manifest.permission.READ_EXTERNAL_STORAGE,
            Manifest.permission.WRITE_EXTERNAL_STORAGE,
            Manifest.permission.ACCESS_MEDIA_LOCATION,
        )
        else -> arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE, Manifest.permission.WRITE_EXTERNAL_STORAGE)
    }

    private fun granted(permission: String): Boolean =
        ContextCompat.checkSelfPermission(activity, permission) == PackageManager.PERMISSION_GRANTED

    private fun appSettings(action: String): Intent =
        Intent(action, Uri.fromParts("package", activity.packageName, null))

    // A write request takes only items of a typed collection, never a `Files` row.
    private fun imageUris(paths: List<String>): List<Uri> = paths.chunked(QUERY_CHUNK).flatMap { chunk ->
        val found = mutableListOf<Uri>()
        activity.contentResolver.query(
            MediaStore.Files.getContentUri(MediaStore.VOLUME_EXTERNAL),
            arrayOf(
                MediaStore.MediaColumns._ID,
                MediaStore.MediaColumns.VOLUME_NAME,
                MediaStore.Files.FileColumns.MEDIA_TYPE,
            ),
            "${MediaStore.MediaColumns.DATA} IN (${chunk.joinToString(",") { "?" }})",
            chunk.toTypedArray(),
            null,
        )?.use { rows ->
            while (rows.moveToNext()) {
                if (rows.getInt(2) != MediaStore.Files.FileColumns.MEDIA_TYPE_IMAGE) continue
                found += MediaStore.Images.Media.getContentUri(rows.getString(1), rows.getLong(0))
            }
        }
        found
    }

    private fun mediaUnder(root: String): JSONArray {
        val media = JSONArray()
        val escaped = root.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        activity.contentResolver.query(
            MediaStore.Files.getContentUri(MediaStore.VOLUME_EXTERNAL),
            arrayOf(
                MediaStore.MediaColumns.DATA,
                MediaStore.MediaColumns.SIZE,
                MediaStore.MediaColumns.WIDTH,
                MediaStore.MediaColumns.HEIGHT,
                MediaStore.Images.ImageColumns.ORIENTATION,
                MediaStore.Images.ImageColumns.DATE_TAKEN,
                MediaStore.MediaColumns._ID,
                MediaStore.Files.FileColumns.MEDIA_TYPE,
            ),
            "${MediaStore.MediaColumns.DATA} LIKE ? ESCAPE '\\'",
            arrayOf("$escaped/%"),
            null,
        )?.use { rows ->
            while (rows.moveToNext()) {
                if (rows.isNull(0) || rows.isNull(1)) continue
                val taken = positiveOrNull(rows, 5)
                val thumbnailed = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q &&
                    rows.getInt(7) == MediaStore.Files.FileColumns.MEDIA_TYPE_IMAGE
                media.put(
                    JSONArray()
                        .put(rows.getString(0))
                        .put(rows.getLong(1))
                        .put(positiveOrNull(rows, 2) ?: JSONObject.NULL)
                        .put(positiveOrNull(rows, 3) ?: JSONObject.NULL)
                        .put(if (rows.isNull(4)) JSONObject.NULL else rows.getInt(4))
                        // DATE_TAKEN is a UTC instant; the server keeps the camera's wall clock as if UTC.
                        .put(taken?.let { it + TimeZone.getDefault().getOffset(it) } ?: JSONObject.NULL)
                        .put(if (thumbnailed) rows.getLong(6) else JSONObject.NULL),
                )
            }
        }
        return media
    }

    /** A name the folder already holds is its provider's to number, as Android's own does. */
    private fun createDocument(args: SaveMediaArgs, mediaType: String, tree: Uri): String {
        val resolver = activity.contentResolver
        val id = DocumentsContract.getTreeDocumentId(tree)
        val folder = DocumentsContract.buildDocumentUriUsingTree(tree, id)
        val document = DocumentsContract.createDocument(resolver, folder, mediaType, args.name)
            ?: throw IOException("Android would not add ${args.name} to $folder")
        try {
            copyInto(document, args.path)
        } catch (err: Exception) {
            runCatching { DocumentsContract.deleteDocument(resolver, document) }
            throw err
        }
        // The file is saved by here, so a provider that won't name it is no failure to retry.
        val nameOf = { uri: Uri ->
            runCatching { textOf(uri, DocumentsContract.Document.COLUMN_DISPLAY_NAME) }.getOrNull()
        }
        return "${nameOf(folder) ?: id}/${nameOf(document) ?: args.name}"
    }

    private fun copyInto(uri: Uri, path: String) {
        val out = activity.contentResolver.openOutputStream(uri) ?: throw IOException("Android would not open $uri")
        out.use { File(path).inputStream().use { file -> file.copyTo(it) } }
    }

    private fun saveAmongMedia(args: SaveMediaArgs, mediaType: String): String {
        val image = mediaType.startsWith("image/")
        val parent = if (image) Environment.DIRECTORY_PICTURES else Environment.DIRECTORY_DOWNLOADS
        val folder = "$parent/Bowerbird"
        val name = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            insertMedia(args, mediaType, image, folder)
        } else {
            writeMedia(args, mediaType, folder)
        }
        return "$folder/$name"
    }

    /** Answers the name Android gave it, which it numbers where the folder already holds that one. */
    @RequiresApi(Build.VERSION_CODES.Q)
    private fun insertMedia(args: SaveMediaArgs, mediaType: String, image: Boolean, folder: String): String {
        val resolver = activity.contentResolver
        val collection = if (image) {
            MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
        } else {
            MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
        }
        val described = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, args.name)
            put(MediaStore.MediaColumns.MIME_TYPE, mediaType)
            put(MediaStore.MediaColumns.RELATIVE_PATH, folder)
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
        val uri = resolver.insert(collection, described) ?: throw IOException("Android would not add ${args.name}")
        try {
            copyInto(uri, args.path)
            val finished = ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }
            if (resolver.update(uri, finished, null, null) == 0) throw IOException("Android would not finish $uri")
        } catch (err: Exception) {
            runCatching { resolver.delete(uri, null, null) }
            throw err
        }
        return textOf(uri, MediaStore.MediaColumns.DISPLAY_NAME) ?: args.name
    }

    private fun writeMedia(args: SaveMediaArgs, mediaType: String, folder: String): String {
        val directory = File(Environment.getExternalStorageDirectory(), folder)
        directory.mkdirs()
        val named = File(args.name)
        val extension = if (named.extension.isEmpty()) "" else ".${named.extension}"
        val saved = generateSequence(1) { it + 1 }
            .map { File(directory, if (it == 1) args.name else "${named.nameWithoutExtension} ($it)$extension") }
            .first { it.createNewFile() }
        try {
            File(args.path).copyTo(saved, overwrite = true)
        } catch (err: Exception) {
            saved.delete()
            throw err
        }
        MediaScannerConnection.scanFile(activity, arrayOf(saved.path), arrayOf(mediaType), null)
        return saved.name
    }

    private fun pathOf(uri: Uri): String? = textOf(uri, MediaStore.MediaColumns.DATA)

    private fun textOf(uri: Uri, column: String): String? =
        activity.contentResolver.query(uri, arrayOf(column), null, null, null)?.use { rows ->
            if (rows.moveToFirst() && !rows.isNull(0)) rows.getString(0) else null
        }

    private fun positiveOrNull(rows: Cursor, column: Int): Long? =
        if (rows.isNull(column)) null else rows.getLong(column).takeIf { it > 0 }

    private companion object {
        const val QUERY_CHUNK = 500
        const val THUMBNAIL_EDGE = 512
        const val GONE = "gone"
        const val DECLINED = "declined"
        // A suffix: Google renames the packages of AOSP apps it ships, `com.google.android.…`.
        const val TV_STUBS = ".android.tv.frameworkpackagestubs"
    }
}
