// Integration test for scan change-detection against a real Sony ARW fixture.
// Requires the native library, so it runs under Bun inside the container, NOT host jest:
//   docker exec bowerbird-dev bun test test/integration
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDatabase } from '../../src/db/connection';
import { AlbumsRepository } from '../../src/services/albums/albums_repository';
import { LibrariesRepository } from '../../src/services/libraries/libraries_repository';
import {
  photoMetadata,
  photoPaths,
  photoProcessing,
  photoScan,
} from './helpers/photo_repositories';
import { FolderRulesRepository } from '../../src/services/shoots/folder_rules_repository';
import { ShootsRepository } from '../../src/services/shoots/shoots_repository';
import { ScanService } from '../../src/services/sync/scan/scan_service';
import { SyncLocksRepository } from '../../src/services/sync/coordination/sync_locks_repository';
import { extractMetadata } from '../../src/services/processing/analysis/metadata';
import { metadataFieldsOf } from '../../src/services/photos/metadata/photo_metadata_repository';

const FIXTURE = path.join(import.meta.dir, '../fixtures/DSC02981.ARW');
const LIB = 'lib00001';

let root: string;
let outside: string;
let db: ReturnType<typeof createDatabase>;
let scan: ScanService;
let metadata: ReturnType<typeof photoMetadata>;
let photoId: string;

const abs = (rel: string) => path.join(root, rel);
const row = (filePath: string) =>
  db
    .query(`SELECT id, shoot_id, is_missing FROM photos WHERE json_extract(recipe, '$.path') = ?`)
    .get(filePath) as { id: string; shoot_id: string | null; is_missing: number } | null;
const count = () => (db.query('SELECT COUNT(*) AS n FROM photos').get() as { n: number }).n;

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'bb-int-'));
  outside = mkdtempSync(path.join(tmpdir(), 'bb-out-'));
  db = createDatabase(':memory:');
  db.query('INSERT INTO libraries (id, root_path, name, ordering) VALUES (?, ?, ?, ?)').run(
    LIB,
    root,
    'lib',
    'taken_desc',
  );
  const processing = photoProcessing(db);
  metadata = photoMetadata(db, processing);
  // No-op processing trigger: this suite exercises scan/diff detection, not
  // rendition generation (validated separately).
  scan = new ScanService(
    photoScan(db, processing),
    photoPaths(db),
    metadata,
    processing,
    new LibrariesRepository(db),
    new AlbumsRepository(db),
    new ShootsRepository(db),
    new FolderRulesRepository(db),
    new SyncLocksRepository(db),
    { processUnprocessed() {} },
  );
  copyFileSync(FIXTURE, abs('photo1.arw'));
});

afterAll(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

test('initial scan catalogues the file provisionally, and its header fills the row', async () => {
  const status = await scan.scanLibrary(LIB);
  expect(status.photos_added).toBe(1);
  const read = () =>
    db
      .query('SELECT id, width, height, orientation, date_taken, metadata_provisional FROM photos')
      .get() as {
      id: string;
      width: number;
      height: number;
      orientation: number;
      date_taken: string | null;
      metadata_provisional: number;
    };
  photoId = read().id;
  expect(read()).toMatchObject({
    width: 0,
    height: 0,
    orientation: 1,
    date_taken: null,
    metadata_provisional: 1,
  });

  metadata.fillProvisional(photoId, metadataFieldsOf(await extractMetadata(abs('photo1.arw'))));
  const p = read();
  expect(p.metadata_provisional).toBe(0);
  // The manufacturer's recommended crop, which is what `crop_area` states and what the camera's
  // own JPEG is. LibRaw trimmed to its own margins and emitted 4024x6024 - the same picture with
  // a couple of dozen pixels of border.
  expect(p.width).toBe(4000);
  expect(p.height).toBe(6000);
  // The EXIF tag, which is what the catalogue stores now. LibRaw reported its own `flip` code and
  // called this same 90° counter-clockwise rotation 5 - so a row written before the header moved
  // holds a different number for the same photograph. Nothing reads it back for display, which is
  // why the drift is recorded rather than migrated (§10.4).
  expect(p.orientation).toBe(8);
  expect(p.date_taken).toBe('2020-12-06T12:46:35.000Z');
});

test('rename is a move: same record, new path, no add/remove', async () => {
  renameSync(abs('photo1.arw'), abs('renamed.arw')); // rename preserves mtime -> same content hash
  const status = await scan.scanLibrary(LIB);
  expect(status.photos_moved).toBe(1);
  expect(status.photos_added).toBe(0);
  expect(status.photos_removed).toBe(0);
  expect(row('renamed.arw')?.id).toBe(photoId);
});

test('duplicating to a new name adds a separate photo', async () => {
  copyFileSync(abs('renamed.arw'), abs('dup.arw')); // copy gets a fresh mtime -> distinct hash -> plain add
  const status = await scan.scanLibrary(LIB);
  expect(status.photos_added).toBe(1);
  expect(count()).toBe(2);
});

test('moving a file into a subfolder is a move', async () => {
  mkdirSync(abs('sub'));
  renameSync(abs('dup.arw'), abs('sub/dup.arw'));
  const status = await scan.scanLibrary(LIB);
  expect(status.photos_moved).toBe(1);
  expect(row('sub/dup.arw')).not.toBeNull();
});

test('deleting a file flags it missing but keeps the record', async () => {
  renameSync(abs('renamed.arw'), path.join(outside, 'renamed.arw')); // gone from the library
  const status = await scan.scanLibrary(LIB);
  expect(status.photos_removed).toBe(1);
  expect(row('renamed.arw')?.is_missing).toBe(1);
  expect(count()).toBe(2); // record retained
});

test('restoring the file at its path clears missing (reappearance)', async () => {
  renameSync(path.join(outside, 'renamed.arw'), abs('renamed.arw')); // same bytes + mtime -> same hash
  const status = await scan.scanLibrary(LIB);
  expect(status.photos_removed).toBe(0);
  expect(status.photos_added).toBe(0);
  expect(status.photos_moved).toBe(0);
  expect(row('renamed.arw')?.is_missing).toBe(0);
});

test('moving a file into a known shoot folder reconciles shoot_id', async () => {
  db.query(
    'INSERT INTO shoots (id, library_id, folder_path, name, ordering) VALUES (?, ?, ?, ?, ?)',
  ).run('sh1', LIB, 'ShootFolder', 'ShootFolder', 'taken_desc');
  mkdirSync(abs('ShootFolder'));
  renameSync(abs('renamed.arw'), abs('ShootFolder/renamed.arw'));
  await scan.scanLibrary(LIB);
  expect(row('ShootFolder/renamed.arw')?.shoot_id).toBe('sh1');
});

// A shoot folder renamed outside the app. The photos are the only evidence the
// folder moved rather than vanished, so this exercises the whole chain: scan ->
// per-file move detection -> whole-folder inference -> bulk prefix rewrite.
test('a shoot folder renamed on disk relocates the shoot instead of orphaning its photos', async () => {
  const folderPath = () =>
    (db.query('SELECT folder_path FROM shoots WHERE id = ?').get('sh1') as { folder_path: string })
      .folder_path;
  // A photo binned out of the shoot. Its file is in the library's one bin, which
  // scan never scans, so nothing in the move detection can speak for it; only the
  // prefix rewrite can.
  db.query(
    `INSERT INTO photos (id, library_id, shoot_id, recipe, deleted_from_path, file_hash, width, height, orientation,
       date_added, file_size, is_deleted)
     VALUES (?, ?, ?, json_object('kind', 'file', 'path', ?), ?, 'h', 1, 1, 1, '2024-01-01', 1, 1)`,
  ).run('binned', LIB, 'sh1', 'Bin/ShootFolder/old.arw', 'ShootFolder/old.arw');

  renameSync(abs('ShootFolder'), abs('Renamed'));
  const status = await scan.scanLibrary(LIB);

  expect(folderPath()).toBe('Renamed');
  // Membership never had to be recomputed: the shoot moved with the photo.
  expect(row('Renamed/renamed.arw')?.shoot_id).toBe('sh1');
  expect(row('ShootFolder/renamed.arw')).toBeNull();
  expect(row('Renamed/renamed.arw')?.is_missing).toBe(0);
  // The binned photo's file is in the bin and did not move with the folder, so
  // its path is untouched; what follows the rename is where a restore puts it
  // back, which is the folder under its new name (§12.3).
  const binned = db
    .query(
      `SELECT json_extract(recipe, '$.path') AS file_path, deleted_from_path, is_deleted FROM photos WHERE id = ?`,
    )
    .get('binned') as {
    file_path: string;
    deleted_from_path: string;
    is_deleted: number;
  };
  expect(binned).toEqual({
    file_path: 'Bin/ShootFolder/old.arw',
    deleted_from_path: 'Renamed/old.arw',
    is_deleted: 1,
  });
  // Counted as moved, and emphatically not as removed-and-added.
  expect(status.photos_moved).toBe(1);
  expect(status.photos_removed).toBe(0);
  expect(status.photos_added).toBe(0);
});

// Organising a shoot's frames into a subfolder moves every one of them and keeps
// each filename, which by the paths alone is identical to renaming the folder.
// The shoot did not move, so it must not be relocated into its own subfolder.
test('sorting a shoot into a subfolder leaves the shoot where it is', async () => {
  const folderPath = () =>
    (db.query('SELECT folder_path FROM shoots WHERE id = ?').get('sh1') as { folder_path: string })
      .folder_path;
  mkdirSync(abs('Renamed/Selects'));
  renameSync(abs('Renamed/renamed.arw'), abs('Renamed/Selects/renamed.arw'));

  await scan.scanLibrary(LIB);

  expect(folderPath()).toBe('Renamed');
  // The photo moved rather than went missing; which shoot it now sits in is the
  // subfolder's own, and that is mirroring's business (sync_mirror).
  expect(row('Renamed/Selects/renamed.arw')?.is_missing).toBe(0);
});
