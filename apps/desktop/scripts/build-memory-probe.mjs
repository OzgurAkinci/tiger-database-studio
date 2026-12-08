#!/usr/bin/env node
/**
 * Builds apps/desktop/native/memory-probe.cs into build/native/memory-probe.exe
 * with the C# compiler of the .NET Framework that ships with Windows, so no
 * SDK or download is needed. The probe reads each process's private working
 * set for the status bar RAM indicator.
 *
 *   node apps/desktop/scripts/build-memory-probe.mjs
 *
 * Skipped (returns null) when not running on Windows or when the compiler is
 * missing; the indicator then falls back to the working set.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.join(desktopDir, 'native/memory-probe.cs');
export const memoryProbeExe = path.join(desktopDir, 'build/native/memory-probe.exe');

function findCompiler() {
  const windir = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows';
  return ['Framework64', 'Framework']
    .map((folder) => path.join(windir, 'Microsoft.NET', folder, 'v4.0.30319', 'csc.exe'))
    .find((file) => existsSync(file));
}

/** Builds the probe if it is missing or older than its source; returns its path or null. */
export function buildMemoryProbe({ log = console.log } = {}) {
  if (process.platform !== 'win32') return null;

  if (existsSync(memoryProbeExe) && statSync(memoryProbeExe).mtimeMs >= statSync(source).mtimeMs) {
    return memoryProbeExe;
  }

  const compiler = findCompiler();
  if (!compiler) {
    log('memory-probe: .NET Framework C# compiler not found; skipped.');
    return null;
  }

  mkdirSync(path.dirname(memoryProbeExe), { recursive: true });
  execFileSync(
    compiler,
    ['/nologo', '/optimize+', '/target:exe', '/platform:anycpu', `/out:${memoryProbeExe}`, source],
    { stdio: 'inherit' },
  );
  log(`memory-probe: built ${path.relative(process.cwd(), memoryProbeExe)}`);
  return memoryProbeExe;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildMemoryProbe();
}
