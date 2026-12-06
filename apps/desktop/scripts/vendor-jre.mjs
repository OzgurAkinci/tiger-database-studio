#!/usr/bin/env node
/**
 * Downloads the bundled Java runtime (Temurin 21 JRE) into the repository.
 *
 *   pnpm vendor:jre                 # default platforms in the lock file (vendored: true)
 *   pnpm vendor:jre -- --all        # every platform in the lock file
 *   pnpm vendor:jre -- --platform linux-x64
 *   pnpm vendor:jre -- --update     # find the latest Temurin 21, update the lock, download
 *
 * Archives are written to vendor/jre/ and verified against the SHA-256
 * checksums in the lock file. They are committed so packaging and development
 * work without internet access.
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

/** Adoptium names. */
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
      'Bundled Java runtime. To update: pnpm vendor:jre -- --update. Archives are kept in this folder.',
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
