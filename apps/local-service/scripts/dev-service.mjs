#!/usr/bin/env node
/**
 * Geliştirme servisi başlatıcısı (Electron geliştirme modunda bunu çalıştırır).
 *
 * `nest start --watch` servisi kapandıktan sonra da dosya değişikliklerini
 * beklemeye devam eder; Electron zorla kapanırsa (çökme, görev yöneticisi,
 * terminal) izleyici ve ona bağlı süreçler yetim kalırdı. Bu betik:
 *
 * - nest izleyicisini kabuk/pnpm olmadan doğrudan başlatır,
 * - TUKAKA_PARENT_PID (Electron) kapanınca servise düzgün kapanması için kısa
 *   süre tanır, sonra izleyicinin tüm süreç ağacını kapatır ve çıkar,
 * - SIGINT/SIGTERM ile de aynısını yapar.
 *
 * Servisin kendisi de aynı ebeveyni izler ve düzgünce kapanır (src/lifecycle.ts).
 */
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serviceDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(serviceDir, 'package.json'));
const nestCli = require.resolve('@nestjs/cli/bin/nest.js');

/** Ebeveyn kapanınca servisin kendi düzgün kapanışı için tanınan süre. */
const GRACE_MS = 4_000;

const child = spawn(process.execPath, [nestCli, 'start', '--watch'], {
  cwd: serviceDir,
  stdio: 'inherit',
  windowsHide: true,
  // POSIX: ayrı süreç grubu, böylece tamamı tek sinyalle kapatılır.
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

  // Ağaç erken kapanırsa beklemeden çık.
  child.once('exit', () => process.exit(0));
}

child.on('exit', (code, signal) => {
  if (!stopping) process.exit(code ?? (signal ? 1 : 0));
});

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => stop(signal, GRACE_MS));
}

// Ebeveyn (Electron) bekçisi.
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
