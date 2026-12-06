/**
 * Bundled Java runtime (Eclipse Temurin 21 JRE).
 *
 * IBM i and user-defined JDBC drivers run through the Java bridge started by
 * the service. The application ships its own JRE so users do not need a
 * JDK/JRE. The archives live in `vendor/jre/`, and `vendor/jre/jre.lock.json`
 * pins their version and SHA-256 checksums, so packaging is reproducible and
 * works without internet (or Adoptium) access.
 *
 * Used by package.mjs, build-java.mjs and vendor-jre.mjs.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const vendorDir = path.join(repoRoot, 'vendor/jre');
export const lockFile = path.join(vendorDir, 'jre.lock.json');

/** Lock file key for a Node platform/architecture (e.g. win32-x64). */
export const platformKey = (platform, arch) => `${platform}-${arch}`;

export function readLock() {
  if (!existsSync(lockFile)) {
    throw new Error(`JRE lock file not found: ${path.relative(repoRoot, lockFile)}`);
  }
  return JSON.parse(readFileSync(lockFile, 'utf8'));
}

export function lockEntry(platform, arch, lock = readLock()) {
  const entry = lock.platforms[platformKey(platform, arch)];
  if (!entry) {
    throw new Error(
      `No Java runtime is pinned for ${platformKey(platform, arch)} in vendor/jre/jre.lock.json.`,
    );
  }
  return entry;
}

export const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

/** Whether the archive exists in vendor/jre and matches the locked checksum. */
export function vendoredArchive(entry) {
  const file = path.join(vendorDir, entry.file);
  return existsSync(file) && sha256(file) === entry.sha256 ? file : null;
}

/**
 * Downloads the pinned archive from Adoptium, verifies its checksum and writes
 * it to vendor/jre. Only needed when the archive is missing from the repository.
 */
export async function downloadArchive(entry, log = console.log) {
  const target = path.join(vendorDir, entry.file);
  log(`  downloading ${entry.file} (${Math.round(entry.size / 1_048_576)} MB)`);

  const response = await fetch(entry.url);
  if (!response.ok) throw new Error(`JRE download failed: ${response.status} ${entry.url}`);

  const data = Buffer.from(await response.arrayBuffer());
  const actual = createHash('sha256').update(data).digest('hex');

  if (actual !== entry.sha256) {
    throw new Error(`JRE checksum mismatch for ${entry.file}; refusing to use it.`);
  }

  mkdirSync(vendorDir, { recursive: true });
  writeFileSync(target, data);
  return target;
}

/**
 * Returns the archive for the target platform: the one in vendor/jre, or the
 * pinned release downloaded when `allowDownload` is set.
 */
export async function ensureArchive(platform, arch, { allowDownload = true, log = console.log } = {}) {
  const entry = lockEntry(platform, arch);
  const vendored = vendoredArchive(entry);

  if (vendored) {
    log(`  using vendored ${entry.file}`);
    return { entry, archive: vendored };
  }

  if (!allowDownload) {
    throw new Error(
      `${entry.file} is not in vendor/jre. Run "pnpm vendor:jre" (once, with internet access) or copy the file there.`,
    );
  }

  return { entry, archive: await downloadArchive(entry, log) };
}

/**
 * Extracts the JRE archive into `destination` (with bin/java directly below it).
 * On Windows, zip files are extracted with the system bsdtar; Git Bash's GNU tar
 * cannot read zip files and treats "C:" as a remote host.
 */
export function extractJre(archive, destination, targetPlatform) {
  const workDir = `${destination}.extract`;
  rmSync(workDir, { recursive: true, force: true });
  mkdirSync(workDir, { recursive: true });

  const systemTar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
  const tar = process.platform === 'win32' && existsSync(systemTar) ? systemTar : 'tar';
  execFileSync(tar, ['-xf', archive, '-C', workDir], { stdio: 'inherit' });

  const [root] = readdirSync(workDir).filter((name) => !name.startsWith('.'));
  // The macOS archive is laid out like a .jdk bundle, under Contents/Home.
  const home = existsSync(path.join(workDir, root, 'Contents/Home'))
    ? path.join(workDir, root, 'Contents/Home')
    : path.join(workDir, root);

  rmSync(destination, { recursive: true, force: true });
  cpSync(home, destination, { recursive: true, verbatimSymlinks: true });
  rmSync(workDir, { recursive: true, force: true });

  const exe = targetPlatform === 'win32' ? 'java.exe' : 'java';
  if (!existsSync(path.join(destination, 'bin', exe))) {
    throw new Error('Extracted Java runtime is missing bin/java.');
  }
}

/**
 * Removes the JDK tools in bin/ (keytool, jwebserver, kinit, javaw…) and keeps
 * only the launcher the JDBC bridge uses. Libraries (Windows DLLs, server/) stay.
 * Returns the removed file names.
 */
export function pruneJreTools(destination, targetPlatform) {
  const binDir = path.join(destination, 'bin');
  const keep = targetPlatform === 'win32' ? 'java.exe' : 'java';
  const removed = [];

  for (const entry of readdirSync(binDir, { withFileTypes: true })) {
    if (entry.isDirectory() || entry.name === keep) continue;
    // On Windows bin/ also holds the runtime DLLs; only executables are tools.
    if (targetPlatform === 'win32' && !entry.name.toLowerCase().endsWith('.exe')) continue;

    rmSync(path.join(binDir, entry.name), { force: true });
    removed.push(entry.name);
  }

  return removed;
}

/** Records which lock entry an extracted JRE came from. */
export function writeMarker(destination, entry) {
  writeFileSync(path.join(destination, '.tukaka-jre'), `${entry.sha256}\n`);
}

export function markerMatches(destination, entry) {
  const marker = path.join(destination, '.tukaka-jre');
  return existsSync(marker) && readFileSync(marker, 'utf8').trim() === entry.sha256;
}
