import { existsSync } from 'node:fs';
import { AppError } from '../../../errors';
import type { LibraryConfiguration } from '../../../schemas/libraries';
import type { Job } from '../../../schemas/jobs';
import { deleteGeneratedFile } from '../../../utils/deletions';
import { getDataPath, getRenditionPath } from '../../../utils/paths';
import { hasEmbeddedJpeg, isRendered } from '../../../utils/scan';
import type { Originals } from '../../blobs/originals';
import { isComposite } from '../../../schemas/recipes';
import type { LibrariesRepository } from '../../libraries/libraries_repository';
import type { MediaListing } from '../../libraries/media_listing';
import { renditionCurrent, type RenditionFetchService } from '../../blobs/rendition_fetch_service';
import { extractMetadata, type HeaderMetadata } from '../../processing/analysis/metadata';
import { forgetPhotoAnalysis } from '../../processing/analysis/photo_analysis_store';
import type { ProcessingService } from '../../processing/pipeline/processing_service';
import {
  renditionVariant,
  type Rendition,
  type RenditionVariant,
} from '../../processing/renditions/renditions';
import type { PhotoListingRepository } from '../listing/photo_listing_repository';
import {
  metadataFieldsOf,
  type PhotoMetadataRepository,
} from '../metadata/photo_metadata_repository';
import type { BasicPhoto, PhotoPathsRepository } from '../paths/photo_paths_repository';
import type { PhotoProcessingRepository } from './photo_processing_repository';
import { photoLog as log } from '../photo_service_log';
import { readEmbeddedJpeg } from '../../processing/rawshim/raw_decoder';
import { LibraryActivity } from '../../activity/library_activity';

interface RenderHow {
  force: boolean;
  /** The range a peer asked for, or null for this library's own. */
  hdr: boolean | null;
  /** The devices a peer's request has passed through, or null for a reader on this device. */
  via: readonly string[] | null;
}

/**
 * The `embedded` picture as a peer is handed it, with the edits it is current with: the camera's
 * JPEG, or a finished picture's own file.
 */
export interface PeerEmbedded {
  bytes: Uint8Array;
  builtFrom: string | null;
}

export class PhotoRenditionService {
  constructor(
    private readonly photoPaths: PhotoPathsRepository,
    private readonly photoListing: PhotoListingRepository,
    private readonly photoMetadata: PhotoMetadataRepository,
    private readonly photoProcessing: PhotoProcessingRepository,
    private readonly libraries: LibrariesRepository,
    private readonly processing: ProcessingService,
    private readonly originals: Originals,
    private readonly extract: (filePath: string) => Promise<HeaderMetadata> = extractMetadata,
    private readonly fetchThrough: RenditionFetchService | null,
    private readonly activity: LibraryActivity = new LibraryActivity(),
    private readonly media: MediaListing | null = null,
  ) {}

  isDeviceTile(photoId: string): boolean {
    return this.media != null && this.photoProcessing.deviceTileImageId(photoId) != null;
  }

  /** Null until the device hands it over, unless `wait`. */
  async deviceTile(photoId: string, { wait = false } = {}): Promise<Uint8Array | null> {
    if (this.media == null) return null;
    const imageId = this.photoProcessing.deviceTileImageId(photoId);
    if (imageId == null) return null;
    const { photo, library } = this.locate(photoId);
    const original = this.originals.here(library, photo);
    if (original == null) return null;
    if (!this.handedOver.has(imageId)) {
      const fetched = this.fetchDeviceTile(this.media, photoId, imageId, original);
      return wait ? fetched : null;
    }
    const jpeg = await this.media.queueThumbnail(imageId, original);
    if (jpeg instanceof Uint8Array) return jpeg;
    this.handedOver.delete(imageId);
    if (jpeg === 'gone') this.tileAsFile(photoId);
    return null;
  }

  private readonly handedOver = new Set<number>();
  private readonly fetching = new Map<number, Promise<Uint8Array | null>>();

  private fetchDeviceTile(
    media: MediaListing,
    photoId: string,
    imageId: number,
    original: string,
  ): Promise<Uint8Array | null> {
    const inFlight = this.fetching.get(imageId);
    if (inFlight != null) return inFlight;
    const fetched = media
      .queueThumbnail(imageId, original)
      .then((jpeg) => {
        if (jpeg === 'gone') this.tileAsFile(photoId);
        if (!(jpeg instanceof Uint8Array)) return null;
        this.handedOver.add(imageId);
        this.processing.deviceTileArrived(photoId);
        return jpeg;
      })
      .catch((err: unknown) => {
        log.warn('could not fetch a thumbnail', { photo: photoId, err });
        return null;
      })
      .finally(() => this.fetching.delete(imageId));
    this.fetching.set(imageId, fetched);
    return fetched;
  }

  private tileAsFile(photoId: string): void {
    this.photoProcessing.dropDeviceTile(photoId);
    void this.processing
      .rebuildTiles([photoId])
      .catch((err: unknown) => log.warn('could not build a tile', { photo: photoId, err }));
  }

  /** The camera file linked to a RAW, whose own file is the RAW's `camera` rendition. */
  cameraFileOf(photoId: string): string | null {
    return this.photoPaths.cameraFileOf(photoId)?.id ?? null;
  }

  // The photo and its library, and nothing else. Everything that serves bytes or
  // builds a file wants these four columns; `PhotoReadService.get` assembles the detail
  // view's payload - a second query for album membership, a stat per rendition,
  // a join for the ordering date - which a grid page of 100 tiles would pay for
  // 100 times over.
  locate(photoId: string): { photo: BasicPhoto; library: LibraryConfiguration } {
    const photo = this.photoPaths.getBasicById(photoId);
    if (!photo) throw new AppError('NOT_FOUND', `photo not found: ${photoId}`);
    const library = this.libraries.getConfiguration(photo.library_id);
    if (!library) throw new AppError('NOT_FOUND', `library not found: ${photo.library_id}`);
    return { photo, library };
  }
  // Re-reads the RAW header and updates the stored metadata. A header is otherwise
  // read only while its row is provisional, so photos catalogued before a metadata
  // field existed keep NULLs forever without this. Renditions are untouched: nothing
  // about the pixels changed.
  async refreshMetadata(photoIds: string[]): Promise<number> {
    let updated = 0;
    for (const photoId of photoIds) {
      const photo = this.photoListing.getById(photoId);
      if (!photo || photo.is_missing) continue;
      const library = this.libraries.getConfiguration(photo.library_id);
      if (!library) continue;

      // A synthesised row has no header to re-read: what a recipe composes takes its metadata
      // from the sources, so the way to refresh one is to compose it again.
      //
      // Whatever is here, and nothing fetched: this walks a selection, and a header re-read is
      // not worth pulling a library back off a drive one file at a time.
      const filePath = this.originals.here(library, photo);
      if (filePath == null) continue;
      const finish = this.activity.begin(library.id, 'refreshing_metadata', photoId);
      try {
        this.photoMetadata.updateMetadata(photoId, metadataFieldsOf(await this.extract(filePath)));
        updated++;
      } catch (err) {
        // One unreadable file must not abandon the rest of the selection.
        log.warn('metadata refresh failed', { photo: photoId, file: photo.file_path, err });
      } finally {
        finish();
      }
    }
    log.info('metadata refreshed', { asked: photoIds.length, updated });
    return updated;
  }
  /** The header of a photo the scan catalogued off its stat alone, read now rather than with its tile. */
  async fillProvisional(photoId: string): Promise<void> {
    if (!this.photoMetadata.isProvisional(photoId)) return;
    const { photo, library } = this.locate(photoId);
    const filePath = this.originals.here(library, photo);
    if (filePath == null) return;
    try {
      this.photoMetadata.fillProvisional(photoId, metadataFieldsOf(await this.extract(filePath)));
    } catch (err) {
      log.warn('could not read a header ahead of its tile', { photo: photoId, err });
    }
  }

  /** Drops what was measured of the photograph, camera match included, so it is fitted afresh. */
  async forgetAnalysis(photoId: string): Promise<void> {
    const { library } = this.locate(photoId);
    await forgetPhotoAnalysis(getDataPath(library), photoId);
  }

  buildRendition(photoId: string, rendition: Rendition, force = false): Promise<void> {
    return this.build(photoId, rendition, { force, hdr: null, via: null });
  }
  /**
   * The copy a peer asked for, at the range it asked for, built if it is missing or stale (§7.9),
   * or asked of a device `via` does not name where this one has no original to build it from.
   */
  async buildForPeer(
    photoId: string,
    rendition: Rendition,
    hdr: boolean,
    via: readonly string[],
    force = false,
  ): Promise<void> {
    if (rendition !== 'grid') return this.build(photoId, rendition, { force, hdr, via });
    // Peers need a file; a device-tiled row's job writes none.
    if (this.isDeviceTile(photoId)) {
      this.photoProcessing.dropDeviceTile(photoId);
      await this.processing.rebuildTiles([photoId]);
      return;
    }
    // The tile is the queue's to build wherever the original is.
    const { photo, library } = this.locate(photoId);
    if (this.fetchThrough == null || this.originals.here(library, photo) != null) return;
    await this.fetchThrough.relay(photoId, 'grid', false, via, force);
  }
  /**
   * The camera's own JPEG, turned as the photo's edits turn it, for a reader on this device: from
   * a peer where the original is not here, as every other picture of it is. Null where there is
   * none to be had.
   */
  async embeddedJpeg(photoId: string): Promise<Uint8Array | null> {
    const { photo, library } = this.locate(photoId);
    if (this.fetchThrough?.takesFromPeer(library, photo) !== true) {
      const lifted = await this.liftEmbedded(library, photo);
      if (lifted != null || this.fetchThrough == null) return lifted;
    }
    await this.fetchThrough.ensureCurrent(photoId, 'embedded');
    return this.cachedEmbedded(library, photoId);
  }
  /** A RAW's linked camera JPEG at the RAW's turn. Null where the camera file is not a JPEG. */
  async cameraJpeg(rawId: string): Promise<Uint8Array | null> {
    const file = this.photoPaths.cameraFileOf(rawId);
    if (file == null || file.recipe.kind !== 'file' || !hasEmbeddedJpeg(file.recipe.path))
      return null;
    const rotate = this.photoListing.editOrientation(rawId);
    const { library } = this.locate(file.id);
    if (this.fetchThrough?.takesFromPeer(library, file) !== true) {
      const lifted = await this.liftEmbedded(library, file, false, rotate);
      if (lifted != null || this.fetchThrough == null) return lifted;
    }
    await this.fetchThrough.ensureCurrent(file.id, 'embedded');
    const turned = readEmbeddedJpeg(getRenditionPath(library, file.id, 'embedded', false), rotate);
    return turned == null ? null : new Uint8Array(turned);
  }
  /**
   * The same, for a peer: lifted from an original here, or failing that the copy this device has
   * fetched, asked of a device `via` does not name if it is not current. Null where neither is.
   */
  async embeddedForPeer(photoId: string, via: readonly string[]): Promise<PeerEmbedded | null> {
    const { photo, library } = this.locate(photoId);
    const lifted = await this.liftEmbedded(library, photo, true);
    if (lifted != null) {
      return {
        bytes: lifted,
        builtFrom: this.photoProcessing.renditionStamps(photoId, 'embedded')?.edited_from ?? null,
      };
    }
    if (this.fetchThrough == null) return null;
    await this.fetchThrough.relay(photoId, 'embedded', false, via);
    const stamps = this.photoProcessing.renditionStamps(photoId, 'embedded');
    const builtFrom = stamps?.built_from ?? null;
    if (!renditionCurrent(builtFrom, stamps?.edited_from ?? null)) return null;
    const bytes = await this.cachedEmbedded(library, photoId);
    return bytes == null ? null : { bytes, builtFrom };
  }
  private async liftEmbedded(
    library: LibraryConfiguration,
    photo: BasicPhoto,
    /** A peer's viewer is handed a finished picture as it is, where a share or a download wants a JPEG. */
    asItIs = false,
    rotate?: number,
  ): Promise<Uint8Array | null> {
    const original = await this.originals.open(library, photo);
    if (original == null) return null;
    if (asItIs && isRendered(original)) return Bun.file(original).bytes();
    const jpeg = readEmbeddedJpeg(original, rotate ?? this.photoListing.editOrientation(photo.id));
    return jpeg == null ? null : new Uint8Array(jpeg);
  }
  private async cachedEmbedded(
    library: LibraryConfiguration,
    photoId: string,
  ): Promise<Uint8Array | null> {
    const cached = Bun.file(getRenditionPath(library, photoId, 'embedded', false));
    return (await cached.exists()) ? new Uint8Array(await cached.arrayBuffer()) : null;
  }
  private build(photoId: string, rendition: Rendition, how: RenderHow): Promise<void> {
    const fields = { photo: photoId, rendition, forced: how.force, hdr: how.hdr, via: how.via };
    log.info('rendition requested', fields);
    // Joined only onto a build for the same chain of devices: one for this device's reader, or
    // for another chain, may be waiting on a device in this one, which would then wait on itself.
    const key = `${photoId}:${rendition}:${how.force}:${how.hdr}:${how.via?.join(',') ?? ''}`;
    const running = this.building.get(key);
    if (running != null) {
      log.info('rendition already building', fields);
      return running;
    }
    const started = performance.now();
    const build = this.renderRendition(photoId, rendition, how)
      .then(() =>
        log.info('rendition finished', { ...fields, ms: Math.round(performance.now() - started) }),
      )
      .catch((err: unknown) => {
        log.error('rendition failed', {
          ...fields,
          ms: Math.round(performance.now() - started),
          err,
        });
        throw err;
      })
      .finally(() => this.building.delete(key));
    this.building.set(key, build);
    return build;
  }
  /**
   * What {@link buildRendition} would render, for a client that renders it itself and hands the
   * picture back to {@link keepRendition}.
   *
   * Null where there is nothing for a client to render - the copy on disk is current, the row is a
   * composite or the camera's own view, or this device has no original to send - and the caller
   * asks {@link buildRendition} instead, which answers each of those as it always has.
   */
  renditionJob(
    photoId: string,
    rendition: Rendition,
    force: boolean,
  ): { command: Job; builtFrom: string | null } | null {
    const { photo, library } = this.locate(photoId);
    if (rendition === 'embedded' || isComposite(photo.recipe)) return null;
    const hdr = library.rendition_hdr;
    if (
      !force &&
      !this.stale(photo.id, rendition, hdr) &&
      existsSync(getRenditionPath(library, photo.id, rendition, hdr))
    ) {
      return null;
    }
    // Here only: the answer is whether *this* device can hand a client a job to render, and a
    // fetch started under it would leave the browser waiting on a drive with nothing said.
    // `buildRendition`, which the caller falls back to, is where an offloaded original comes
    // back.
    if (this.originals.here(library, photo) == null) return null;
    return this.processing.renditionCommand(photo.id, library, rendition, hdr, force);
  }
  /** Encodes and files the picture a client rendered of {@link renditionJob}'s job. */
  async keepRendition(
    photoId: string,
    rendition: Rendition,
    builtFrom: string | null,
    rendered: Uint8Array<ArrayBuffer>,
  ): Promise<void> {
    const { photo, library } = this.locate(photoId);
    if (rendition === 'embedded' || isComposite(photo.recipe)) {
      throw new AppError(
        'VALIDATION_ERROR',
        `${rendition} of ${photoId} is not a rendition a client renders`,
      );
    }
    const hdr = library.rendition_hdr;
    const startedAt = Date.now();
    await this.processing.keepRendered(photo.id, library, rendition, hdr, builtFrom, rendered);
    log.info('rendition rendered by a client', {
      photo: photo.id,
      rendition,
      hdr,
      ms: Date.now() - startedAt,
    });
  }
  private async renderRendition(
    photoId: string,
    rendition: Rendition,
    how: RenderHow,
  ): Promise<void> {
    const { photo, library } = this.locate(photoId);
    const { force } = how;

    // Both renditions follow the library's HDR setting, or the asking peer's: they are the same
    // render from the same RAW, and dropping one to SDR would make it the odd one out.
    //
    // "Both" being `full` and `max`. The grid tile is never HDR and `target` throws
    // rather than coercing, so this line would reject one - it is the routes that
    // keep it from having to, refusing `grid` before this is reached. Widen them
    // and this needs `&& rendition !== 'grid'` in the same commit.
    //
    // `embedded` is reachable and is the same refusal: it is composed out of eight-bit
    // camera JPEGs, so there is no headroom for an HDR encode to carry.
    const hdr = (how.hdr ?? library.rendition_hdr) && rendition !== 'embedded';
    const output = getRenditionPath(library, photo.id, rendition, hdr);
    if (this.fetchThrough?.takesFromPeer(library, photo) === true) {
      return this.fromPeer(this.fetchThrough, photo.id, rendition, hdr, how, output);
    }
    // Existing is not enough; it has to be of the settings the photograph holds now.
    // Nothing queues a `max`, so a rendition asked for by name is the one path where a
    // stale one is noticed at all.
    const rebuild = force || this.stale(photo.id, rendition, hdr);
    const cached = existsSync(output);
    log.info('rendition cache', {
      photo: photo.id,
      rendition,
      hdr,
      cache: force ? 'forced' : rebuild ? 'stale' : cached ? 'hit' : 'miss',
    });
    if (!rebuild && cached) return;
    if (!cached) this.photoProcessing.forgetBuilt(photo.id, [renditionVariant(rendition, hdr)]);

    // The arm of the camera view that passes through: the bytes are inside the file this row
    // names and nothing builds them (§10.2), so "make sure it is there" is answered by the file
    // being there. Built instead it would be a render of the RAW filed under the one name that
    // promises it is not one.
    if (rendition === 'embedded' && !isComposite(photo.recipe)) {
      log.info('rendition opening original', { photo: photo.id, rendition, source: 'embedded' });
      if ((await this.originals.open(library, photo)) == null) {
        throw new AppError('NOT_FOUND', `nothing on this device can build ${photo.id}`);
      }
      return;
    }

    // A photo whose file is gone has nothing to render from, and a decoder's refusal
    // surfaces as a 500 that says nothing useful. A row that never had one of its own takes the
    // same branch: what composes it is the queue's job, and a peer's copy is still worth asking
    // for while it has not run.
    // A composite has no file of its own, so it would take the branch below and be refused - but
    // its frames are right there and `max`, the one a reader zooms for, is never queued.
    //
    // The rebuild's delete is in here rather than shared with the file path below, which must not
    // reach one until after the peer fall-back has had its go.
    if (isComposite(photo.recipe)) {
      log.info('rendition opening originals', { photo: photo.id, rendition, source: 'composite' });
      // Every frame back on this disk before the merge is asked for: the renderer takes paths,
      // and one frame offloaded would otherwise be a decode failure rather than a picture.
      await this.originals.openAll(library, photo);
      if (rebuild) {
        await deleteGeneratedFile(getDataPath(library), output);
        this.photoProcessing.forgetBuilt(photo.id, [renditionVariant(rendition, hdr)]);
      }
      const startedAt = Date.now();
      // False where a frame has gone: the recipe is still true and the picture may be makeable
      // again after the next sync, so this is the same "not here yet" the queue reports, not a
      // photograph that failed.
      if (!(await this.processing.buildComposite(photo.id, library, rendition, hdr))) {
        throw new AppError('NOT_FOUND', `nothing on this device can compose ${photo.id}`);
      }
      log.info('composite rendition built on demand', {
        photo: photo.id,
        rendition,
        hdr,
        ms: Date.now() - startedAt,
      });
      return;
    }

    // Fetched back from the backup if this device has given its copy up (§14.4), which is what
    // makes an offloaded photograph open at all - slowly, once, and then as any other does.
    log.info('rendition opening original', { photo: photo.id, rendition, source: 'original' });
    const raw = await this.originals.open(library, photo);
    if (raw == null) {
      // No original to build from: a peer's built copy is the §7.9 fall-back, cached at
      // exactly the path this build would have written. Reached before any delete, so a
      // device that cannot rebuild still holds what it had: deleting first and asking a
      // peer second is how the one stale-but-real copy became a hole when no peer answered.
      if (this.fetchThrough != null)
        return this.fromPeer(this.fetchThrough, photo.id, rendition, hdr, how, output);
      throw new AppError('NOT_FOUND', `nothing on this device can build ${photo.id}`);
    }
    // The file *is* the cache, so rebuilding means removing it: the builder returns early
    // on a file that already exists, and would otherwise hand back the copy being rejected.
    if (rebuild) {
      await deleteGeneratedFile(getDataPath(library), output);
      this.photoProcessing.forgetBuilt(photo.id, [renditionVariant(rendition, hdr)]);
    }
    log.info('rendition rendering', { photo: photo.id, rendition, hdr, source: 'original' });
    // The analysis lives outside the rendition cache, so without this a forced build is
    // re-encoded from the measurements the pipeline change under test was meant to move.
    await this.processing.renderOne(raw, photo.id, library, rendition, hdr, 'render', force);
  }
  // For a reader here, fetched as the library shows it; for a peer, passed on at the range it asked.
  private async fromPeer(
    fetchThrough: RenditionFetchService,
    photoId: string,
    rendition: Rendition,
    hdr: boolean,
    { via, force }: RenderHow,
    output: string,
  ): Promise<void> {
    log.info('rendition fetching from peer', { photo: photoId, rendition, via, forced: force });
    if (via == null) await fetchThrough.ensureCurrent(photoId, rendition, force);
    else await fetchThrough.relay(photoId, rendition, hdr, via, force);
    if (!existsSync(output))
      throw new AppError('NOT_FOUND', `no peer could send ${rendition} of ${photoId}`);
  }
  /**
   * Queues the rebuild an editor that never said it had closed would have asked for.
   *
   * The editor asks on close, and a crashed tab, a closed browser and a killed process
   * never get to; nothing else revisits the question until the sweep at the next start,
   * which on a server that stays up is never. So the read asks it instead. The bytes on
   * disk are still served: this photograph one edit behind beats a hole in the grid, and
   * the rebuild moves the URL version when it lands, which is what repaints it.
   *
   * The gate is only that the photograph has been edited at all, not which variant is
   * stale. `queueEditedSince` owns that rule and asks it per variant in SQL; a second
   * copy of it here would be free to disagree - and did, refusing to queue a stale `full`
   * because the `grid` being asked for was current. What the cheap read buys is that an
   * unedited photograph, which is nearly all of them, costs one indexed lookup.
   *
   * A photograph whose render has already failed is left alone. `built_from` is only
   * written by a build that succeeded, so a photo the decoder refuses stays stale for
   * good - and `queueEditedSince` clears `processing_error` as it queues, so asking on
   * every request would spawn a worker per grid tile forever and erase the recorded
   * failure that the view exists to show.
   */
  rebuildIfStale(photoId: string, rendition: Rendition): void {
    const stamps = this.photoProcessing.renditionStamps(photoId, 'grid');
    if (stamps?.edited_from == null || stamps.failed) return;
    // A pasted photo's viewer copy waits for this read, which nothing else asks for: the viewer
    // opens at the stale file and builds nothing (`resolveRenditionToBuild`).
    if (rendition === 'full') this.photoProcessing.liftDeferral(photoId);
    this.processing.rebuildEdited([photoId]);
  }
  markUsed(photoId: string, variant: RenditionVariant): void {
    this.photoProcessing.markUsed(photoId, variant);
  }
  /** Whether the copy on disk was built from develop settings the photograph has moved past. */
  stale(photoId: string, rendition: Rendition, hdr: boolean): boolean {
    const stamps = this.photoProcessing.renditionStamps(photoId, renditionVariant(rendition, hdr));
    return !renditionCurrent(stamps?.built_from ?? null, stamps?.edited_from ?? null);
  }
  // One rendition of one photo, cached on disk: the file is the cache, and
  // processing clears it when the RAW changes, so switching renditions in the
  // detail view costs one build each and nothing after that. The full-resolution
  // one is seconds of work and tens of megabytes, which is why none of this
  // happens at import.
  //
  // The cached file only appears at the *end* of a render, so the check below
  // cannot dedupe concurrent requests - they all see nothing on disk and all
  // render. The viewer alone asks twice: the open builds the rendition it is about
  // to show, and the `<img>` already pointed at that URL 404s and asks for what is
  // missing.
  private readonly building = new Map<string, Promise<void>>();
}
