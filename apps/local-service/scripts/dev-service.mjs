#!/usr/bin/env node
/**
 * Development service launcher (run by Electron in development mode).
 *
 * `nest start --watch` keeps watching for file changes after the service
 * exits; if Electron is killed (crash, task manager, terminal) the watcher and
 * its children would be orphaned. This script:
 *
 * - starts the nest watcher directly, without a shell or pnpm,
 * - when TUKAKA_PARENT_PID (Electron) exits, gives the service a moment to
 *   shut down gracefully, then kills the watcher's process tree and exits,
 * - does the same on SIGINT/SIGTERM.
 *
 * The service also watches the same parent and shuts down gracefully (src/lifecycle.ts).
 */
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serviceDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(serviceDir, 'package.json'));
const nestCli = require.resolve('@nestjs/cli/bin/nest.js');

/** Time given to the service for its own graceful shutdown after the parent exits. */
const GRACE_MS = 4_000;

const child = spawn(process.execPath, [nestCli, 'start', '--watch'], {
  cwd: serviceDir,
  stdio: 'inherit',
  windowsHide: true,
  // POSIX: separate process group, so the whole tree stops with one signal.
  detached: process.platform !== 'win32',
  env: process.env,
});

function killTree() {
  if (child.exitCode !== null || !child.pid) return;

  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }
}

let stopping = false;

function stop(reason, graceMs) {
  if (stopping) return;
  stopping = true;

  if (reason) console.log(`[dev-service] ${reason}; stopping the service watcher.`);

  setTimeout(() => {
    killTree();
    process.exit(0);
  }, graceMs).unref();

  // Exit right away if the tree stops early.
  child.once('exit', () => process.exit(0));
}

child.on('exit', (code, signal) => {
  if (!stopping) process.exit(code ?? (signal ? 1 : 0));
});

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => stop(signal, GRACE_MS));
}

// Parent (Electron) watchdog.
const parentPid = Number(process.env.TUKAKA_PARENT_PID);

if (Number.isInteger(parentPid) && parentPid > 0) {
  const timer = setInterval(() => {
    try {
      process.kill(parentPid, 0);
    } catch (error) {
      if (error.code !== 'EPERM') {
        clearInterval(timer);
        stop(`parent process ${parentPid} exited`, GRACE_MS);
      }
    }
  }, 1_000);
}
