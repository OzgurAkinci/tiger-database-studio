#!/usr/bin/env node
/**
 * Gömülü Java çalışma ortamını (Temurin 21 JRE) projeye indirir.
 *
 *   pnpm vendor:jre                 # kilitteki varsayılan platformlar (vendored: true)
 *   pnpm vendor:jre -- --all        # kilitteki tüm platformlar
 *   pnpm vendor:jre -- --platform linux-x64
 *   pnpm vendor:jre -- --update     # en yeni Temurin 21'i bul, kilidi güncelle, indir
 *
 * Arşivler vendor/jre/ altına yazılır ve SHA-256 özetleri kilit dosyasıyla
 * doğrulanır. Arşivler projeye (git) eklenir; böylece paketleme ve geliştirme
 * internet erişimi olmadan yapılabilir.
 */
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { downloadArchive, lockFile, readLock, vendoredArchive, vendorDir } from './jre.mjs';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

/** Adoptium adları. */
const ADOPTIUM = {
  'win32-x64': { os: 'windows', architecture: 'x64' },
  'darwin-arm64': { os: 'mac', architecture: 'aarch64' },
  'darwin-x64': { os: 'mac', architecture: 'x64' },
  'linux-x64': { os: 'linux', architecture: 'x64' },
  'linux-arm64': { os: 'linux', architecture: 'aarch64' },
};

async function updateLock(previous) {
  const platforms = {};
  let release = null;

  for (const [key, { os, architecture }] of Object.entries(ADOPTIUM)) {
    const api = `https://api.adoptium.net/v3/assets/latest/21/hotspot?os=${os}&architecture=${architecture}&image_type=jre&vendor=eclipse`;
    const [asset] = await (await fetch(api)).json();
    const pkg = asset?.binary?.package;
    if (!pkg?.link || !pkg?.checksum) throw new Error(`No Temurin 21 JRE for ${key}.`);

    release ??= asset.release_name;
    platforms[key] = {
      file: pkg.name,
      url: pkg.link,
      sha256: pkg.checksum,
      size: pkg.size,
      vendored: previous?.platforms?.[key]?.vendored ?? ['win32-x64', 'darwin-arm64'].includes(key),
    };
  }

  const lock = {
    $comment:
      'Gömülü Java çalışma ortamı. Güncellemek için: pnpm vendor:jre -- --update. Arşivler bu klasörde tutulur.',
    vendor: 'Eclipse Temurin',
    imageType: 'jre',
    release,
    platforms,
  };

  writeFileSync(lockFile, `${JSON.stringify(lock, null, 2)}\n`);
  console.log(`Lock updated to ${release}.`);
  return lock;
}

const lock = flag('--update')
  ? await updateLock(existsSync(lockFile) ? readLock() : null)
  : readLock();

const only = option('--platform');
const keys = only
  ? [only]
  : Object.entries(lock.platforms)
      .filter(([, entry]) => flag('--all') || entry.vendored)
      .map(([key]) => key);

console.log(`Java runtime ${lock.release} → ${path.relative(process.cwd(), vendorDir) || vendorDir}`);

for (const key of keys) {
  const entry = lock.platforms[key];
  if (!entry) throw new Error(`Unknown platform ${key}. Known: ${Object.keys(lock.platforms).join(', ')}`);

  if (vendoredArchive(entry)) {
    console.log(`  ${key}: ${entry.file} already present`);
    continue;
  }

  await downloadArchive(entry);
  console.log(`  ${key}: ${entry.file} verified`);
}
