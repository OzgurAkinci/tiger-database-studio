/**
 * Gömülü Java çalışma ortamı (Eclipse Temurin 21 JRE).
 *
 * IBM i ve kullanıcı JDBC sürücüleri, servisin başlattığı Java köprüsüyle
 * çalışır. Kullanıcının bilgisayarında JDK/JRE gerekmemesi için uygulama
 * kendi JRE'sini taşır. JRE arşivleri projenin `vendor/jre/` klasöründedir ve
 * `vendor/jre/jre.lock.json` sürümü ve SHA-256 özetlerini sabitler; böylece
 * paketleme internet (ya da Adoptium erişimi) olmadan, her seferinde aynı
 * JRE ile yapılır.
 *
 * Bu modül paketleme (package.mjs), geliştirme (build-java.mjs) ve
 * vendor-jre.mjs tarafından kullanılır.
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

/** Node platform/mimari adından kilit dosyasındaki anahtar (ör. win32-x64). */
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

/** Arşiv vendor/jre içinde ve özeti kilitle uyuşuyor mu? */
export function vendoredArchive(entry) {
  const file = path.join(vendorDir, entry.file);
  return existsSync(file) && sha256(file) === entry.sha256 ? file : null;
}

/**
 * Sabitlenmiş arşivi Adoptium'dan indirir, özetini doğrular ve vendor/jre'ye
 * yazar. Yalnızca arşiv projede yoksa gerekir.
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
 * Hedef platformun arşivini döndürür: önce projedeki (vendor/jre), yoksa
 * `allowDownload` ise sabitlenmiş sürümü indirir.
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
 * JRE arşivini `destination` klasörüne açar (bin/java doğrudan altında olur).
 * Windows'ta zip için sistemin bsdtar'ı kullanılır; Git Bash'in GNU tar'ı zip
 * açamaz ve "C:" yolunu uzak sunucu sanar.
 */
export function extractJre(archive, destination, targetPlatform) {
  const workDir = `${destination}.extract`;
  rmSync(workDir, { recursive: true, force: true });
  mkdirSync(workDir, { recursive: true });

  const systemTar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
  const tar = process.platform === 'win32' && existsSync(systemTar) ? systemTar : 'tar';
  execFileSync(tar, ['-xf', archive, '-C', workDir], { stdio: 'inherit' });

  const [root] = readdirSync(workDir).filter((name) => !name.startsWith('.'));
  // macOS arşivi bir .jdk paketi gibidir: Contents/Home altında.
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

/** Arşivden açılmış JRE'nin hangi kilit kaydından geldiğini işaretler. */
export function writeMarker(destination, entry) {
  writeFileSync(path.join(destination, '.tukaka-jre'), `${entry.sha256}\n`);
}

export function markerMatches(destination, entry) {
  const marker = path.join(destination, '.tukaka-jre');
  return existsSync(marker) && readFileSync(marker, 'utf8').trim() === entry.sha256;
}
