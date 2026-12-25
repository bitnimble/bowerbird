import { describe, it, expect } from 'bun:test';
import { Database } from '../driver';
import { runMigrations } from '../migrate';
import { config } from '../../config';
import { computeFileHash } from '../../utils/hash';

function settingsFor(db: Database, keys: string[]): Record<string, string> {
  const rows = db.query('SELECT key, value FROM settings').all() as {
    key: string;
    value: string;
  }[];
  return Object.fromEntries(
    rows.filter((row) => keys.includes(row.key)).map((row) => [row.key, row.value]),
  );
}

function objectsOfType(db: Database, type: 'table' | 'index' | 'trigger'): string[] {
  return (
    db
      .query(
        `SELECT name FROM sqlite_schema WHERE type = ? AND name NOT LIKE 'sqlite_%' ORDER BY name`,
      )
      .all(type) as { name: string }[]
  ).map((row) => row.name);
}

function columnsOf(db: Database, table: string): string[] {
  return (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
    (row) => row.name,
  );
}

function beforePhotoLinks(db: Database): void {
  db.exec("DELETE FROM __drizzle_migrations WHERE hash = '0020_photo_links'");
  for (const trigger of ['photos_link_ins', 'photos_link_upd', 'photos_unlink'])
    db.exec(`DROP TRIGGER ${trigger}`);
  db.exec('DROP TABLE photo_links');
}

describe('opening a catalogue', () => {
  it('announces an upgrade of an existing catalogue, and neither a new nor a current one', () => {
    const db = new Database(':memory:');
    let announced = 0;
    const announce = (): void => {
      announced += 1;
    };
    runMigrations(db, announce);
    runMigrations(db, announce);
    expect(announced).toBe(0);

    db.exec("DELETE FROM __drizzle_migrations WHERE hash = '0023_drop_render_settings'");
    runMigrations(db, announce);
    expect(announced).toBe(1);
    db.close();
  });

  it('makes a dialling device that transferred by hand thumbnails only', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    db.exec("DELETE FROM __drizzle_migrations WHERE hash = '0024_originals_one_choice'");
    db.exec(
      'ALTER TABLE replication_libraries ADD COLUMN auto_transfer_originals INTEGER NOT NULL DEFAULT 0',
    );
    const library = db.query('INSERT INTO libraries (id, root_path, name) VALUES (?, ?, ?)');
    const replicated = db.query(
      'INSERT INTO replication_libraries (library_id, sync_originals, auto_transfer_originals) VALUES (?, ?, ?)',
    );
    const peer = db.query(
      "INSERT INTO replication_peers (library_id, peer_id, name, paired_at, address, kind) VALUES (?, ?, 'Peer', '2026-01-01T00:00:00.000Z', ?, ?)",
    );
    library.run('manual', '/manual', 'Manual');
    replicated.run('manual', 1, 0);
    peer.run('manual', 'origin', 'http://origin', 'active');
    library.run('automatic', '/automatic', 'Automatic');
    replicated.run('automatic', 1, 1);
    peer.run('automatic', 'origin', 'http://origin', 'active');
    library.run('dialled', '/dialled', 'Dialled');
    replicated.run('dialled', 1, 0);
    peer.run('dialled', 'laptop', null, 'active');
    library.run('backed_up', '/backed_up', 'Backed up');
    replicated.run('backed_up', 1, 0);
    peer.run('backed_up', 'drive', '/mnt/drive', 'passive');
    library.run('thin', '/thin', 'Thin');
    replicated.run('thin', 0, 1);

    runMigrations(db);

    expect(db.query('SELECT * FROM replication_libraries ORDER BY library_id').all()).toMatchObject(
      [
        { library_id: 'automatic', sync_originals: 1 },
        { library_id: 'backed_up', sync_originals: 1 },
        { library_id: 'dialled', sync_originals: 1 },
        { library_id: 'manual', sync_originals: 0 },
        { library_id: 'thin', sync_originals: 0 },
      ],
    );
    expect(columnsOf(db, 'replication_libraries')).not.toContain('auto_transfer_originals');
    db.close();
  });

  it('drops the camera match and defringe settings and keeps the rest', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    db.exec("DELETE FROM __drizzle_migrations WHERE hash = '0023_drop_render_settings'");
    const keep = db.query('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
    keep.run('match_embedded_jpeg', 'false');
    keep.run('raw_defringe', '0.5');
    keep.run('avif_speed', '7');

    runMigrations(db);

    expect(settingsFor(db, ['match_embedded_jpeg', 'raw_defringe', 'avif_speed'])).toEqual({
      avif_speed: '7',
    });
    db.close();
  });

  it('drops the stack tuning columns and keeps the rest of the library', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    db.exec("DELETE FROM __drizzle_migrations WHERE hash = '0022_drop_stack_tuning'");
    db.exec('ALTER TABLE libraries ADD COLUMN auto_stack_similarity REAL NOT NULL DEFAULT 0.78');
    db.exec(
      'ALTER TABLE libraries ADD COLUMN auto_stack_window_seconds INTEGER NOT NULL DEFAULT 60',
    );
    db.query(
      'INSERT INTO libraries (id, root_path, name, auto_stack, auto_stack_similarity) VALUES (?, ?, ?, ?, ?)',
    ).run('tuned', '/tuned', 'Tuned', 0, 0.5);

    runMigrations(db);

    expect(db.query('SELECT * FROM libraries WHERE id = ?').get('tuned')).toMatchObject({
      name: 'Tuned',
      auto_stack: 0,
    });
    expect(columnsOf(db, 'libraries')).not.toContain('auto_stack_similarity');
    expect(columnsOf(db, 'libraries')).not.toContain('auto_stack_window_seconds');
    db.close();
  });

  it('preserves disabled camera matching across the render-stage migration', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    db.exec("DELETE FROM __drizzle_migrations WHERE hash = '0007_camera_match_stages'");
    db.query(
      'INSERT INTO libraries (id, root_path, name, render_skip_full, render_skip_max) VALUES (?, ?, ?, ?, ?)',
    ).run('stages', '/stages', 'Stages', 'dust,match,sharpen', 'denoise,match');
    db.query(
      'INSERT INTO libraries (id, root_path, name, render_skip_full) VALUES (?, ?, ?, ?)',
    ).run('exact', '/exact', 'Exact', 'mismatch');

    runMigrations(db);

    expect(
      db
        .query('SELECT render_skip_full, render_skip_max FROM libraries WHERE id = ?')
        .get('stages'),
    ).toEqual({
      render_skip_full: 'dust,lens,colour,sharpen',
      render_skip_max: 'denoise,lens,colour',
    });
    expect(
      db.query('SELECT render_skip_full, render_skip_max FROM libraries WHERE id = ?').get('exact'),
    ).toEqual({
      render_skip_full: 'mismatch',
      render_skip_max: '',
    });
    db.close();
  });

  it('rehashes every scanned photo from its stat, so a moved file still pairs with its row', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    db.exec("DELETE FROM __drizzle_migrations WHERE hash = '0018_stat_file_hash'");
    db.query('INSERT INTO libraries (id, root_path, name) VALUES (?, ?, ?)').run('lib', '/l', 'L');
    const insert = db.query(
      `INSERT INTO photos (id, library_id, recipe, width, height, date_added, file_hash, date_updated, file_size)
         VALUES (?, 'lib', json_object('kind', 'file', 'path', ?), 6000, 4000, '2026-01-01T00:00:00.000Z', ?, ?, ?)`,
    );
    insert.run('scanned', 'Trip/A.ARW', 'header-hash', '2026-02-03T04:05:06.789Z', 81_000_000);
    insert.run('unscanned', 'Trip/b.arw', null, null, null);

    runMigrations(db);

    const hashOf = (id: string): unknown =>
      (db.query('SELECT file_hash FROM photos WHERE id = ?').get(id) as { file_hash: unknown })
        .file_hash;
    expect(hashOf('scanned')).toBe(
      computeFileHash('elsewhere/a.arw', {
        mtime: '2026-02-03T04:05:06.789Z',
        fileSize: 81_000_000,
      }),
    );
    expect(hashOf('unscanned')).toBeNull();
    db.close();
  });

  it('moves Highlight recovery left at 100 to the new default, undo history included', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    db.exec("DELETE FROM __drizzle_migrations WHERE hash = '0021_highlight_recovery_default'");
    db.query('INSERT INTO libraries (id, root_path, name) VALUES (?, ?, ?)').run('lib', '/l', 'L');
    const photo = db.query(
      `INSERT INTO photos (id, library_id, recipe, width, height, date_added)
         VALUES (?, 'lib', json_object('kind', 'file', 'path', ?), 6000, 4000, '2026-01-01')`,
    );
    const edits = db.query(
      `INSERT INTO photo_edits (photo_id, doc, cursor, rev, updated_at)
         VALUES (?, ?, 1, 1, '2026-01-01')`,
    );
    const history = db.query('INSERT INTO photo_edit_history (photo_id, deltas) VALUES (?, ?)');
    const steps = JSON.stringify([
      { from: { highlightRecovery: 100 }, to: { highlightRecovery: 70 } },
      { from: { exposure: 0 }, to: { exposure: 1 } },
    ]);
    for (const [id, doc] of [
      ['full', { version: 1, exposure: 1, highlightRecovery: 100 }],
      ['moved', { version: 1, highlightRecovery: 30 }],
    ] as const) {
      photo.run(id, `Trip/${id}.ARW`);
      edits.run(id, JSON.stringify(doc));
      history.run(id, steps);
    }
    photo.run('corrupt', 'Trip/corrupt.ARW');
    edits.run('corrupt', '{"highlightRecovery": 100');
    history.run('corrupt', '[{"from": {"highlightRecovery": 100}');
    db.query(
      `INSERT INTO edit_conflicts (photo_id, session_id, doc, history, cursor, chain)
         VALUES ('full', 's', ?, ?, 1, '[]')`,
    ).run(JSON.stringify({ version: 1, highlightRecovery: 100 }), steps);

    runMigrations(db);

    const scalar = (sql: string): unknown => (db.query(sql).get() as { value: unknown }).value;
    expect(
      scalar(
        `SELECT json_extract(doc, '$.highlightRecovery') AS value FROM photo_edits WHERE photo_id = 'full'`,
      ),
    ).toBe(50);
    expect(
      scalar(
        `SELECT json_extract(doc, '$.exposure') AS value FROM photo_edits WHERE photo_id = 'full'`,
      ),
    ).toBe(1);
    expect(
      scalar(
        `SELECT json_extract(doc, '$.highlightRecovery') AS value FROM photo_edits WHERE photo_id = 'moved'`,
      ),
    ).toBe(30);
    expect(
      scalar(`SELECT json_extract(doc, '$.highlightRecovery') AS value FROM edit_conflicts`),
    ).toBe(50);
    const migratedSteps = [
      { from: { highlightRecovery: 50 }, to: { highlightRecovery: 70 } },
      { from: { exposure: 0 }, to: { exposure: 1 } },
    ];
    for (const sql of [
      "SELECT deltas AS value FROM photo_edit_history WHERE photo_id = 'full'",
      'SELECT history AS value FROM edit_conflicts',
    ]) {
      expect(JSON.parse(scalar(sql) as string)).toEqual(migratedSteps);
    }
    expect(scalar("SELECT doc AS value FROM photo_edits WHERE photo_id = 'corrupt'")).toBe(
      '{"highlightRecovery": 100',
    );
    expect(
      scalar("SELECT deltas AS value FROM photo_edit_history WHERE photo_id = 'corrupt'"),
    ).toBe('[{"from": {"highlightRecovery": 100}');
    db.close();
  });

  it('names camera files as their RAWs do, links the pairs, and gives each pair the later marks', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    beforePhotoLinks(db);
    db.query('INSERT INTO libraries (id, root_path, name) VALUES (?, ?, ?)').run('lib', '/l', 'L');
    const insert = db.query(
      `INSERT INTO photos (id, library_id, recipe, format, width, height, date_added, date_taken,
                           camera_make, camera_model, rating, triage, stamp_triage)
         VALUES (?, 'lib', json_object('kind', 'file', 'path', ?), ?, 6000, 4000, '2026-01-01',
                 '2026-03-04T05:06:07.000Z', ?, ?, ?, ?, ?)`,
    );
    insert.run('raw', 'Trip/IMG_0001.CR2', 'cr2', 'Canon', 'EOS 100D', 0, null, null);
    insert.run('jpeg', 'Trip/IMG_0001.JPG', 'jpeg', 'Canon', 'Canon EOS 100D', 4, 'picked', '0002');
    insert.run('rated', 'Trip/IMG_0002.CR2', 'cr2', 'Canon', 'EOS 100D', 2, null, '0003');
    insert.run(
      'rated-jpeg',
      'Trip/IMG_0002.JPG',
      'jpeg',
      'Canon',
      'Canon EOS 100D',
      5,
      null,
      '0001',
    );
    insert.run('heif', 'Trip/IMG_0003.HIF', 'heif', 'Canon', 'Canon EOS 100D', 3, null, '0001');
    insert.run('heif-raw', 'Trip/IMG_0003.CR2', 'cr2', 'Canon', 'EOS 100D', 0, null, null);
    insert.run('phone', 'Phone/PXL_1.JPG', 'jpeg', 'Google', 'Pixel 9', 0, null, null);
    db.exec("INSERT INTO albums (id, name) VALUES ('album', 'Album')");
    db.exec(
      "INSERT INTO album_photos (album_id, photo_id, date_added) VALUES ('album', 'jpeg', '2026-02-01')",
    );
    db.exec(
      "INSERT INTO labels (id, library_id, name, colour, position) VALUES ('label', 'lib', 'Keep', 'red', 0)",
    );
    db.exec(
      "INSERT INTO photo_labels (library_id, label_id, photo_id, stamp) VALUES ('lib', 'label', 'jpeg', 'old')",
    );

    runMigrations(db);

    expect(db.query('SELECT 1 FROM photo_links WHERE pending = 1').get()).toBeNull();
    const row = (id: string): unknown =>
      db.query('SELECT camera_make, camera_model, rating, triage FROM photos WHERE id = ?').get(id);
    expect(row('jpeg')).toMatchObject({ camera_make: 'Canon', camera_model: 'EOS 100D' });
    expect(row('phone')).toMatchObject({ camera_make: 'Google', camera_model: 'Pixel 9' });
    expect(
      db.query('SELECT raw_id, camera_file_id FROM photo_links ORDER BY raw_id').all(),
    ).toEqual([
      { raw_id: 'heif-raw', camera_file_id: 'heif' },
      { raw_id: 'rated', camera_file_id: 'rated-jpeg' },
      { raw_id: 'raw', camera_file_id: 'jpeg' },
    ]);
    expect(row('raw')).toMatchObject({ rating: 4, triage: 'picked' });
    expect(row('heif-raw')).toMatchObject({ rating: 3 });
    expect(row('rated')).toMatchObject({ rating: 2, triage: null });
    expect(row('rated-jpeg')).toMatchObject({ rating: 2, triage: null });
    expect(db.query("SELECT photo_id FROM album_photos WHERE photo_id = 'raw'").all()).toEqual([
      { photo_id: 'raw' },
    ]);
    expect(db.query("SELECT photo_id FROM photo_labels WHERE photo_id = 'raw'").all()).toEqual([
      { photo_id: 'raw' },
    ]);
    db.close();
  });

  it('pairs photos by a seek on the capture second, not a read of the library per photo', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    beforePhotoLinks(db);
    db.query('INSERT INTO libraries (id, root_path, name) VALUES (?, ?, ?)').run('lib', '/l', 'L');
    db.exec(
      `INSERT INTO photos (id, library_id, recipe, format, width, height, date_added)
         VALUES ('jpeg', 'lib', json_object('kind', 'file', 'path', 'a.JPG'), 'jpeg', 1, 1, '2026-01-01')`,
    );
    const linking: string[] = [];
    const exec = db.exec.bind(db);
    db.exec = (sql) => {
      if (sql.startsWith('INSERT OR IGNORE INTO photo_links')) linking.push(sql);
      exec(sql);
    };

    runMigrations(db);

    expect(linking).toHaveLength(1);
    const plan = (db.query(`EXPLAIN QUERY PLAN ${linking[0]}`).all() as { detail: string }[]).map(
      (row) => row.detail,
    );
    expect(plan.filter((step) => /^(SCAN|SEARCH) (raw|file)\b/.test(step))).toEqual([
      'SCAN raw',
      expect.stringMatching(/^SEARCH file .*date_taken=\?/),
    ]);
    db.close();
  });

  it("puts each RAW in its camera file's place in a stack, dissolving a stack of the pair alone", () => {
    const db = new Database(':memory:');
    runMigrations(db);
    beforePhotoLinks(db);
    db.query('INSERT INTO libraries (id, root_path, name) VALUES (?, ?, ?)').run('lib', '/l', 'L');
    const insert = db.query(
      `INSERT INTO photos (id, library_id, recipe, format, width, height, date_added, date_taken,
                           camera_make, camera_model, stack_id, stack_state, is_representative)
         VALUES (?, 'lib', json_object('kind', 'file', 'path', ?), ?, 6000, 4000, '2026-01-01',
                 ?, 'Sony', ?, ?, 'stacked', ?)`,
    );
    const member = db.query(
      "INSERT INTO stack_members (library_id, stack_id, photo_id, stamp) VALUES ('lib', ?, ?, '0001')",
    );
    const stack = db.query(
      "INSERT INTO stacks (id, library_id, origin, date_created, stamp) VALUES (?, 'lib', ?, '2026-01-01', '0001')",
    );
    const at = (second: number): string => `2026-03-04T05:06:0${second}.000Z`;
    stack.run('pair', 'auto');
    insert.run('raw', 'Trip/DSC01.ARW', 'arw', at(1), 'ILCE-7M4', 'pair', 0);
    insert.run('jpeg', 'Trip/DSC01.JPG', 'jpeg', at(1), 'ILCE-7M4', 'pair', 1);
    stack.run('burst', 'auto');
    insert.run('first', 'Trip/DSC02.ARW', 'arw', at(2), 'ILCE-7M4', 'burst', 0);
    insert.run('first-jpeg', 'Trip/DSC02.JPG', 'jpeg', at(2), 'ILCE-7M4', 'burst', 1);
    insert.run('second', 'Trip/DSC03.ARW', 'arw', at(3), 'ILCE-7M4', 'burst', 0);
    stack.run('chosen', 'manual');
    insert.run('kept', 'Trip/DSC04.ARW', 'arw', at(4), 'ILCE-7M4', 'chosen', 0);
    insert.run('kept-jpeg', 'Trip/DSC04.JPG', 'jpeg', at(4), 'ILCE-7M4', 'chosen', 1);
    stack.run('picked', 'manual');
    insert.run('lone', 'Trip/DSC05.ARW', 'arw', at(5), 'ILCE-7M4', null, 1);
    insert.run('lone-jpeg', 'Trip/DSC05.JPG', 'jpeg', at(5), 'ILCE-7M4', 'picked', 1);
    insert.run('other', 'Trip/DSC06.ARW', 'arw', at(6), 'ILCE-7M4', 'picked', 0);
    db.query("UPDATE photos SET stack_state = 'none' WHERE id = 'lone'").run();
    for (const [stackId, photoId] of [
      ['pair', 'raw'],
      ['pair', 'jpeg'],
      ['burst', 'first'],
      ['burst', 'first-jpeg'],
      ['burst', 'second'],
      ['chosen', 'kept'],
      ['chosen', 'kept-jpeg'],
      ['picked', 'lone-jpeg'],
      ['picked', 'other'],
    ])
      member.run(stackId, photoId);

    runMigrations(db);

    const stacks = (): string[] =>
      (db.query('SELECT id FROM stacks ORDER BY id').all() as { id: string }[]).map((r) => r.id);
    const members = (stackId: string): string[] =>
      (
        db
          .query('SELECT photo_id FROM stack_members WHERE stack_id = ? ORDER BY photo_id')
          .all(stackId) as { photo_id: string }[]
      ).map((r) => r.photo_id);
    const stackOf = (id: string): unknown =>
      db.query('SELECT stack_id, is_representative FROM photos WHERE id = ?').get(id);
    expect(stacks()).toEqual(['burst', 'picked']);
    expect(stackOf('raw')).toEqual({ stack_id: null, is_representative: 1 });
    expect(stackOf('jpeg')).toEqual({ stack_id: null, is_representative: 1 });
    expect(members('burst')).toEqual(['first', 'second']);
    expect(stackOf('first-jpeg')).toEqual({ stack_id: null, is_representative: 1 });
    expect(stackOf('kept')).toEqual({ stack_id: null, is_representative: 1 });
    expect(members('picked')).toEqual(['lone', 'other']);
    expect(stackOf('lone')).toMatchObject({ stack_id: 'picked' });
    db.close();
  });

  it('brings up every table, index and trigger, and does it again without complaint', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const first = {
      tables: objectsOfType(db, 'table'),
      indexes: objectsOfType(db, 'index'),
      triggers: objectsOfType(db, 'trigger'),
    };

    // Every start runs this, so running twice is the ordinary case rather than an edge one.
    runMigrations(db);

    expect(first.tables).toContain('photos');
    expect(first.triggers).toContain('photos_owe_renditions');
    expect(first.triggers).toContain('photos_index_inputs_ins');
    expect(first.triggers).toContain('trg_repl_photo_triage_ins');
    // drizzle-kit cannot carry an expression index holding a comma, so this one is registered
    // beside the triggers rather than generated. It is the one most easily lost.
    expect(first.indexes).toContain('idx_photos_path');
    expect({
      tables: objectsOfType(db, 'table'),
      indexes: objectsOfType(db, 'index'),
      triggers: objectsOfType(db, 'trigger'),
    }).toEqual(first);
    db.close();
  });

  // Asserted against the table rather than through `SettingsRepository`, which defaults a missing
  // key and so reads the same either way: what this pins is that the rows are actually there,
  // which is what lets the API hand the defaults out and the client stop carrying its own copy.
  it('writes every shipped default as a row, and keeps a chosen value over one', () => {
    const db = new Database(':memory:');
    runMigrations(db);

    const seeded = db.query('SELECT key, value FROM settings').all() as {
      key: string;
      value: string;
    }[];
    const keys = new Set(seeded.map((row) => row.key));
    // Every key but the ones whose default is null: an absent row is already "nothing chosen",
    // which is what `last_viewer_rendition` is until something is.
    for (const [key, value] of Object.entries(config.defaultSettings)) {
      expect(keys.has(key)).toBe(value != null);
    }
    expect(keys.has('last_viewer_rendition')).toBe(false);
    expect(seeded.find((row) => row.key === 'hdr_reference_white_nits')?.value).toBe('203');
    expect(seeded.find((row) => row.key === 'watch_enabled')?.value).toBe('true');
    expect(seeded.find((row) => row.key === 'cors_origins')?.value).toBe('');

    // `OR IGNORE`, so a re-run cannot put a tuned value back to the default, which is every
    // restart rather than an edge case.
    db.exec("UPDATE settings SET value = '250' WHERE key = 'hdr_reference_white_nits'");
    runMigrations(db);
    expect(settingsFor(db, ['hdr_reference_white_nits'])).toEqual({
      hdr_reference_white_nits: '250',
    });
    db.close();
  });

  it('mints one replication identity and keeps it across restarts', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const first = db.query('SELECT peer_id FROM replication_identity').get() as { peer_id: string };

    runMigrations(db);

    expect(db.query('SELECT COUNT(*) AS n FROM replication_identity').get()).toEqual({ n: 1 });
    expect(
      (db.query('SELECT peer_id FROM replication_identity').get() as { peer_id: string }).peer_id,
    ).toBe(first.peer_id);
    db.close();
  });
});
