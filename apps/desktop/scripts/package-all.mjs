#!/usr/bin/env node
/**
 * `pnpm package:all`: every desktop package this machine can build.
 *
 *   On macOS:          macOS (this machine's architecture) + Windows x64
 *   On Windows/Linux:  Windows x64 only. macOS packages (dmg/.app) can only be
 *                      built on macOS (electron-builder limitation); that step
 *                      is skipped with a warning.
 *
 * Extra arguments (e.g. --no-jre) are passed to every step.
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageScript = path.join(path.dirname(fileURLToPath(import.meta.url)), 'package.mjs');
const extraArgs = process.argv.slice(2);

const run = (args) =>
  execFileSync(process.execPath, [packageScript, ...args, ...extraArgs], { stdio: 'inherit' });

try {
  if (process.platform === 'darwin') {
    run(['--clean', '--mac']);
    // The web/service build already ran in the macOS step.
    run(['--win', '--x64', '--skip-build']);
  } else {
    console.warn(
      '\n⚠ Skipping the macOS package: it can only be built on macOS ' +
        '(https://electron.build/multi-platform-build).\n' +
        '  Run `pnpm package:mac` (or `pnpm package:all`) on a Mac to produce it.\n',
    );
    run(['--clean', '--win', '--x64']);
  }
} catch {
  // package.mjs has already printed the error.
  process.exit(1);
}
