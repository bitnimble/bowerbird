// Builds the desktop binary the e2e run drives (see `e2e-tauri/playwright.config.ts`).
//
// `tauri/custom-protocol` is the feature the Tauri CLI passes for a real build and the switch
// that takes the binary out of dev mode; `e2e` lets it take the suite's Chromium switches.
import { spawnSync } from 'node:child_process';
import { ensureIcons } from '../make-icons/index.ts';

function run(cmd: string, args: string[], env: Record<string, string> = {}): void {
  const result = spawnSync(cmd, args, { stdio: 'inherit', env: { ...process.env, ...env } });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

// `generate_context!` reads the icons at compile time and they are generated, not committed, so a
// clean checkout fails inside a proc macro naming a missing file rather than at a build step.
ensureIcons();
run('bun', ['run', '--cwd', 'web', 'build']);
// The server the app carries. Without it the shell builds perfectly and then has
// no library to open, which looks like a broken app rather than a missing step.
run('bun', ['run', 'scripts/build-sidecar/index.ts']);
// Through `scripts/cargo/index.ts`, which sweeps the generation this one replaces.
run('bun', [
  'run',
  'scripts/cargo/index.ts',
  'build',
  '--manifest-path',
  'src-tauri/Cargo.toml',
  '--features',
  'tauri/custom-protocol,e2e',
]);
