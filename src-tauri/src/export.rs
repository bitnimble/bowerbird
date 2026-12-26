//! Taking photographs out of the library and onto the disk (§10.5.1).
//!
//! The one part of an export the page cannot do for itself. A browser asks for a directory
//! handle and writes through it; this app has a filesystem, so the reader picks a folder in
//! their own file manager's dialog and the shell writes there.
//!
//! **The bytes never reach the page.** A command's arguments are JSON, so the page fetching a
//! render and handing it to a writer command would put a 60MP TIFF through that leg as an array
//! of decimal numbers. The render is fetched and written here instead, which is one hop rather
//! than three.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use tauri::Manager;

use crate::export_paths::{filename_from, free};

/// What asking for a folder came back with.
///
/// Three answers rather than an `Option`, because the page does something different with
/// each: `Unsupported` saves among the device's own pictures, `Dismissed` is a reader
/// saying no and reports nothing at all.
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Folder {
    Unsupported,
    Dismissed,
    /// On Android the `content://` tree the reader granted, which no path stands for.
    Picked {
        path: String,
    },
}

/// The reader's own folder dialog.
///
/// Asynchronous because the portal on Linux is a D-Bus round trip: the blocking form would
/// hold the IPC thread for as long as the reader took to choose.
#[tauri::command]
pub async fn pick_export_folder(app: tauri::AppHandle<crate::Runtime>) -> Result<Folder, String> {
    picked(&app).await
}

#[cfg(desktop)]
async fn picked(_app: &tauri::AppHandle<crate::Runtime>) -> Result<Folder, String> {
    let folder = rfd::AsyncFileDialog::new().pick_folder().await;
    Ok(folder.map_or(Folder::Dismissed, |folder| Folder::Picked {
        path: folder.path().to_string_lossy().into_owned(),
    }))
}

#[cfg(mobile)]
async fn picked(app: &tauri::AppHandle<crate::Runtime>) -> Result<Folder, String> {
    crate::photos::pick_folder(app).await
}

/// Renders one photograph at the reader's settings and writes it into `folder`, answering
/// with the path it was written to, or on Android the folder's name and the file's.
///
/// `options` is carried through opaquely: what a container can hold is the server's table
/// (`schemas/export.ts`), and a second copy of it here would be a second answer to the same
/// question.
#[tauri::command]
pub async fn export_to_folder(
    app: tauri::AppHandle<crate::Runtime>,
    folder: String,
    photo_id: String,
    options: serde_json::Value,
    run_id: String,
) -> Result<String, String> {
    let request = rendered(&photo_id, &options, &run_id)?;
    if cfg!(mobile) {
        return onto_device(&app, request, Some(&folder)).await;
    }
    let (reply, named) = answered(request).await?;
    let bytes = reply
        .bytes()
        .await
        .map_err(|e| format!("the server stopped partway through {named}: {e}"))?;
    let path = free(Path::new(&folder), &named);
    std::fs::write(&path, &bytes).map_err(|e| format!("could not write {path:?}: {e}"))?;
    Ok(path.to_string_lossy().into_owned())
}

/// The same, among the device's own pictures, for a device with no folder picker, as a television.
#[tauri::command]
pub async fn export_to_device(
    app: tauri::AppHandle<crate::Runtime>,
    photo_id: String,
    options: serde_json::Value,
    run_id: String,
) -> Result<String, String> {
    onto_device(&app, rendered(&photo_id, &options, &run_id)?, None).await
}

/// Copies the file the camera wrote into `folder`, or without one to the device's own pictures,
/// answering with where it landed.
#[tauri::command]
pub async fn save_original(
    app: tauri::AppHandle<crate::Runtime>,
    photo_id: String,
    folder: Option<String>,
) -> Result<String, String> {
    let url = format!("/image/{photo_id}/download/original");
    let request = crate::server::request(reqwest::Method::GET, &url)?;
    onto_device(&app, request, folder.as_deref()).await
}

fn rendered(
    photo_id: &str,
    options: &serde_json::Value,
    run_id: &str,
) -> Result<reqwest::RequestBuilder, String> {
    Ok(
        crate::server::request(reqwest::Method::POST, "/api/export")?
            // The run is carried into the render because the history's tile is a second size off
            // it; where the file then lands is reported by the page, which is what knows.
            .json(&serde_json::json!({ "photoId": photo_id, "options": options, "runId": run_id })),
    )
}

/// A reply that carries a file, and the name the server gave it.
async fn answered(request: reqwest::RequestBuilder) -> Result<(reqwest::Response, String), String> {
    let reply = request
        .send()
        .await
        .map_err(|e| format!("could not reach the server: {e}"))?;
    if !reply.status().is_success() {
        let status = reply.status();
        let body = reply.bytes().await.unwrap_or_default();
        return Err(refusal(&body).unwrap_or_else(|| format!("the server answered {status}")));
    }
    // Refused rather than invented. The route names every file, so nothing here is a name
    // this could improve on - and a file written under a guess is one the reader has to
    // identify by opening it.
    let named = reply
        .headers()
        .get("content-disposition")
        .and_then(|value| value.to_str().ok())
        .and_then(filename_from)
        .ok_or("the server did not name the file it answered with")?;
    Ok((reply, named))
}

/// The message in the server's error envelope (`src/api/error_handler.ts`).
fn refusal(body: &[u8]) -> Option<String> {
    let envelope: serde_json::Value = serde_json::from_slice(body).ok()?;
    Some(envelope["error"]["message"].as_str()?.to_owned())
}

/// Through a file in the app's cache, since only Android's own code may write to its media store
/// or to a folder the reader picked.
async fn onto_device(
    app: &tauri::AppHandle<crate::Runtime>,
    request: reqwest::RequestBuilder,
    folder: Option<&str>,
) -> Result<String, String> {
    let (mut reply, named) = answered(request).await?;
    let media_type = reply
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_owned();
    let staged = Staged::new(app)?;
    let unwritten = |e: std::io::Error| format!("could not write {named} to the app's cache: {e}");
    let mut file = std::fs::File::create(&staged.0).map_err(unwritten)?;
    while let Some(chunk) = reply
        .chunk()
        .await
        .map_err(|e| format!("the server stopped partway through {named}: {e}"))?
    {
        file.write_all(&chunk).map_err(unwritten)?;
    }
    drop(file);
    crate::photos::save(app, &staged.0, &named, &media_type, folder).await
}

/// A file in the app's cache that goes when this does.
struct Staged(PathBuf);

impl Staged {
    fn new(app: &tauri::AppHandle<crate::Runtime>) -> Result<Staged, String> {
        static NUMBERED: AtomicU64 = AtomicU64::new(0);
        let dir = app
            .path()
            .app_cache_dir()
            .map_err(|e| format!("could not locate the app's cache: {e}"))?;
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("could not make {}: {e}", dir.display()))?;
        let number = NUMBERED.fetch_add(1, Ordering::Relaxed);
        Ok(Staged(dir.join(format!("saving-{number}"))))
    }
}

impl Drop for Staged {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_refusal_is_the_message_and_not_the_json_around_it() {
        let body = br#"{"error":{"code":"NOT_FOUND","message":"photo not found"}}"#;
        assert_eq!(super::refusal(body).as_deref(), Some("photo not found"));
        assert_eq!(super::refusal(b"Bad Gateway"), None);
    }
}
