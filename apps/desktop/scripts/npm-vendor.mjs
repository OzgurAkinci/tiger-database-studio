/**
 * Native npm packages kept in vendor/npm.
 *
 * Some private registries (e.g. company Nexus mirrors) do not carry
 * better-sqlite3 or @napi-rs/keyring, so their tarballs are committed.
 * pnpm installs them through `file:` specifiers (apps/local-service/package.json)
 * and overrides (pnpm-workspace.yaml); packaging unpacks them into the staging
 * folder without contacting a registry.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const vendorDir = path.join(repoRoot, 'vendor/npm');
const serviceDir = path.join(repoRoot, 'apps/local-service');

/** Vendored @napi-rs/keyring binary packages by `${platform}-${arch}`. */
export const KEYRING_TARGETS = {
  'win32-x64': 'win32-x64-msvc',
  'win32-arm64': 'win32-arm64-msvc',
  'darwin-arm64': 'darwin-arm64',
  'darwin-x64': 'darwin-x64',
  'linux-x64': 'linux-x64-gnu',
  'linux-arm64': 'linux-arm64-gnu',
};

/** File name `npm pack` gives a package: `@scope/name` → `scope-name-1.2.3.tgz`. */
export const tarballName = (name, version) =>
  `${name.replace(/^@/, '').replace('/', '-')}-${version}.tgz`;

/** Tarball a local-service dependency is installed from (its `file:` specifier). */
export function serviceTarball(name) {
  const spec = JSON.parse(readFileSync(path.join(serviceDir, 'package.json'), 'utf8'))
    .dependencies?.[name];

  if (!spec?.startsWith('file:')) {
    throw new Error(`${name} in apps/local-service/package.json must point to vendor/npm (file:).`);
  }

  const tarball = path.resolve(serviceDir, spec.slice('file:'.length));
  if (!existsSync(tarball)) throw new Error(`Missing vendored package: ${tarball}`);
  return tarball;
}

/** The single vendored tarball of a package, whatever its version. */
export function vendoredTarball(name) {
  const prefix = tarballName(name, '').replace(/\.tgz$/, '');
  const matches = readdirSync(vendorDir).filter(
    (file) => file.startsWith(prefix) && /^\d+\.\d+\.\d+.*\.tgz$/.test(file.slice(prefix.length)),
  );

  if (matches.length !== 1) {
    throw new Error(
      `Expected one vendored tarball for ${name} in vendor/npm, found ${matches.length}.`,
    );
  }

  return path.join(vendorDir, matches[0]);
}

/** Vendored keyring binary package for the target, or an error naming what to add. */
export function keyringBinaryTarball(platform, arch, version) {
  const suffix = KEYRING_TARGETS[`${platform}-${arch}`];
  if (!suffix) throw new Error(`No vendored @napi-rs/keyring binary for ${platform}-${arch}.`);

  const name = `@napi-rs/keyring-${suffix}`;
  const tarball = path.join(vendorDir, tarballName(name, version));
  if (!existsSync(tarball)) throw new Error(`Missing vendored package: ${tarball}`);
  return { name, tarball };
}

/**
 * Unpacks an npm tarball (root folder `package/`) into `destination`.
 * On Windows the system bsdtar is used; Git Bash's GNU tar misreads `C:` paths.
 */
export function unpackTarball(tarball, destination) {
  rmSync(destination, { recursive: true, force: true });
  mkdirSync(destination, { recursive: true });

  const systemTar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
  const tar = process.platform === 'win32' && existsSync(systemTar) ? systemTar : 'tar';
  execFileSync(tar, ['-xzf', tarball, '-C', destination, '--strip-components=1'], {
    stdio: 'inherit',
  });
}
