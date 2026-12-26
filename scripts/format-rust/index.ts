import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '../..');
const manifests = [
  'native/rawshim/Cargo.toml',
  'native/rawshim_cdylib/Cargo.toml',
  'native/render/Cargo.toml',
  'native/burst/Cargo.toml',
  'native/colour/Cargo.toml',
  'native/composite/Cargo.toml',
  'native/composition/Cargo.toml',
  'native/decode/Cargo.toml',
  'native/denoise/Cargo.toml',
  'native/dereflect/Cargo.toml',
  'native/fit/Cargo.toml',
  'native/formats/Cargo.toml',
  'native/geometry/Cargo.toml',
  'native/gpu/Cargo.toml',
  'native/linalg/Cargo.toml',
  'native/mosaic/Cargo.toml',
  'native/shaders/Cargo.toml',
  'native/stacks/Cargo.toml',
  'native/trace/Cargo.toml',
  'native/units/Cargo.toml',
  'native/heif/Cargo.toml',
  'native/lensdb/Cargo.toml',
  'native/updater/Cargo.toml',
  'native/avif_planes/Cargo.toml',
  'native/avif_planes/parking_lot/Cargo.toml',
  'native/vp9_encode/Cargo.toml',
  'native/seccomp_enosys/Cargo.toml',
  'src-tauri/Cargo.toml',
];

for (const manifest of manifests) {
  const result = spawnSync(
    process.execPath,
    [
      'run',
      join(ROOT, 'scripts/cargo/index.ts'),
      'fmt',
      '--manifest-path',
      manifest,
      ...process.argv.slice(2),
    ],
    { cwd: ROOT, stdio: 'inherit' },
  );
  if (result.error != null) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
