#!/usr/bin/env node
/**
 * Desktop packaging script for Tiger Database Studio.
 *
 * Usage (from the repository root):
 *   pnpm package:desktop             # installer for this platform (dmg/zip, nsis, AppImage)
 *   pnpm package:desktop -- --dir    # unpacked .app/folder only (quick test)
 *   pnpm package:desktop -- --stage  # prepare the staging folder only
 *   ... --win | --mac | --linux      # target platform (default: this machine)
 *   ... --x64 | --arm64              # target architecture (default: this machine)
 *   ... --skip-build                 # skip the web/service build
 *   ... --clean                      # empty release/ first (removes old versions)
 *   ... --no-jre                     # do not bundle a Java runtime (IBM i/JDBC then need the user's Java)
 *   ... --offline                    # fail instead of downloading a JRE missing from vendor/jre
 *   ... --publish                    # upload to GitHub Releases (needs GH_TOKEN)
 *
 * Steps:
 *   1. Build the web UI (Vite) and the service (tsc).
 *   2. Bundle the service into a single file with rolldown. The tsc output is
 *      used because it contains the decorator metadata Nest DI needs. The
 *      Electron main process is bundled too, with electron-updater.
 *   3. Create a staging folder under build/app with runtime files only; native
 *      modules (better-sqlite3, keyring) are unpacked there from the tarballs
 *      in vendor/npm, so no npm registry is needed. The development
 *      node_modules is left untouched.
 *   4. Package with electron-builder. Native modules use N-API and ship
 *      prebuilt binaries, so no rebuild for Electron is needed (which also
 *      allows building the Windows package on macOS).
 */
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildMemoryProbe } from './build-memory-probe.mjs';
import { ensureArchive, extractJre, pruneJreTools, readLock } from './jre.mjs';
import {
  keyringBinaryTarball,
  serviceTarball,
  unpackTarball,
  vendoredTarball,
} from './npm-vendor.mjs';

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(desktopDir, '../..');
const webDir = path.join(repoRoot, 'apps/web');
const serviceDir = path.join(repoRoot, 'apps/local-service');
const stagingDir = path.join(desktopDir, 'build/app');

const args = new Set(process.argv.slice(2));
const require = createRequire(import.meta.url);

/** Native modules kept out of the service bundle and unpacked into staging from vendor/npm. */
const NATIVE_MODULES = ['better-sqlite3', '@napi-rs/keyring'];

/**
 * Optional packages that Nest and the drivers `require` only when installed.
 * They are skipped silently at runtime when missing.
 */
const OPTIONAL_MODULES = [
  /^@nestjs\/microservices(\/|$)/,
  /^@nestjs\/websockets(\/|$)/,
  /^@nestjs\/platform-socket\.io/,
  /^@fastify\//,
  /^pg-native$/,
  /^cloudflare:sockets$/,
  // ssh2: optional CPU feature detection; falls back to pure JS.
  /^cpu-features$/,
];

/**
 * Compiled add-ons (`*.node`) that cannot be bundled. Optional add-ons such as
 * ssh2's `sshcrypto.node` are loaded inside try/catch; when missing, the
 * library uses its pure JavaScript implementation.
 */
const isNativeAddon = (id) => id.endsWith('.node');

/** Target platform and architecture (default: this machine). */
const targetPlatform =
  args.has('--win') ? 'win32'
  : args.has('--linux') ? 'linux'
  : args.has('--mac') ? 'darwin'
  : process.platform;

const targetArch =
  args.has('--x64') ? 'x64'
  : args.has('--arm64') ? 'arm64'
  : process.arch;

const step = (message) => console.log(`\n\u001b[36m▸ ${message}\u001b[0m`);

function run(command, commandArgs, cwd = repoRoot) {
  execFileSync(command, commandArgs, {
    cwd,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** Electron main process with its modules (updater.cjs, electron-updater) in one file. */
async function bundleMain() {
  const { build } = await import('rolldown');

  await build({
    input: path.join(desktopDir, 'src/main.cjs'),
    platform: 'node',
    external: (id) => id === 'electron' || id.startsWith('electron/'),
    logLevel: 'warn',
    output: {
      file: path.join(stagingDir, 'main.cjs'),
      format: 'cjs',
      codeSplitting: false,
      minify: false,
    },
  });
}

async function bundleService() {
  const { build } = await import('rolldown');

  const patterns = [
    ...NATIVE_MODULES.map((name) => new RegExp(`^${name.replace('/', '\\/')}(\\/|$)`)),
    ...OPTIONAL_MODULES,
  ];

  const external = (id) => isNativeAddon(id) || patterns.some((pattern) => pattern.test(id));

  await build({
    input: path.join(serviceDir, 'dist/main.js'),
    platform: 'node',
    external,
    logLevel: 'warn',
    output: {
      file: path.join(stagingDir, 'service/main.cjs'),
      format: 'cjs',
      codeSplitting: false,
      // Keep Nest class names (logger contexts, error messages).
      minify: false,
    },
  });
}

function writeStagingPackageJson() {
  const rootPackage = readJson(path.join(repoRoot, 'package.json'));
  const servicePackage = readJson(path.join(serviceDir, 'package.json'));

  const dependencies = Object.fromEntries(
    NATIVE_MODULES.map((name) => {
      const installed = readJson(
        path.join(serviceDir, 'node_modules', name, 'package.json'),
      ).version;

      if (!servicePackage.dependencies[name]) {
        throw new Error(`${name} is not a dependency of local-service.`);
      }

      return [name, installed];
    }),
  );

  writeFileSync(
    path.join(stagingDir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'tiger-database-studio',
        productName: 'Tiger Database Studio',
        version: rootPackage.version,
        description: 'Desktop database client',
        author: 'Tiger Database Studio',
        private: true,
        main: 'main.cjs',
        dependencies,
      },
      null,
      2,
    )}\n`,
  );

  return dependencies;
}

/**
 * Unpacks the native modules into staging/node_modules from vendor/npm, with
 * their dependencies (e.g. node-addon-api for better-sqlite3). The
 * dependencies are not loaded at runtime, but electron-builder requires every
 * declared dependency to be present. Keyring also needs the binary package of
 * the target platform (e.g. @napi-rs/keyring-win32-x64-msvc).
 */
function installNativeModules(dependencies) {
  const modulesDir = path.join(stagingDir, 'node_modules');

  for (const name of NATIVE_MODULES) {
    const target = path.join(modulesDir, name);
    unpackTarball(serviceTarball(name), target);

    const { dependencies: moduleDependencies = {} } = readJson(path.join(target, 'package.json'));
    for (const dependency of Object.keys(moduleDependencies)) {
      unpackTarball(vendoredTarball(dependency), path.join(modulesDir, dependency));
    }
  }

  const binary = keyringBinaryTarball(
    targetPlatform,
    targetArch,
    dependencies['@napi-rs/keyring'],
  );
  unpackTarball(binary.tarball, path.join(modulesDir, binary.name));
}

/**
 * better-sqlite3 ships binaries for every platform; keep only the target
 * platform's.
 */
function pruneForeignPrebuilds() {
  const prebuildDir = path.join(stagingDir, 'node_modules/better-sqlite3/prebuilds');
  const keep = `${targetPlatform}-${targetArch}.node`;

  if (!existsSync(path.join(prebuildDir, keep))) {
    throw new Error(`better-sqlite3 has no prebuilt binary for ${keep}.`);
  }

  for (const file of readdirSync(prebuildDir)) {
    if (file !== keep) {
      rmSync(path.join(prebuildDir, file));
    }
  }
}

const javaBuildDir = path.join(desktopDir, 'build/java');
const jreBuildDir = path.join(desktopDir, 'build/jre');

/**
 * Java bridge and jt400 driver for IBM i (AS400). Building the bridge requires
 * a JDK; without one the package is built without IBM i support (with a warning).
 */
function prepareJava() {
  step('Preparing IBM i (AS400) JDBC bridge');
  run('node', [path.join(serviceDir, 'scripts/build-java.mjs')]);

  const bridge = path.join(serviceDir, 'java/dist/tiger-jdbc-bridge.jar');
  const driver = path.join(serviceDir, 'java/lib/jt400.jar');

  rmSync(javaBuildDir, { recursive: true, force: true });

  if (!existsSync(bridge) || !existsSync(driver)) {
    console.warn('  ! JDBC bridge not available (no JDK); IBM i connections will not work in this build.');
    return false;
  }

  mkdirSync(path.join(javaBuildDir, 'lib'), { recursive: true });
  cpSync(bridge, path.join(javaBuildDir, 'tiger-jdbc-bridge.jar'));
  cpSync(driver, path.join(javaBuildDir, 'lib/jt400.jar'));
  return true;
}

/**
 * Extracts the bundled Temurin 21 JRE for the target platform (vendor/jre,
 * SHA-256 pinned) into build/jre, so users do not need Java. If the archive is
 * missing from the repository, the pinned release is downloaded into vendor/jre
 * (with --offline, the build fails instead).
 */
async function prepareJre() {
  step(`Preparing Java runtime (${targetPlatform}-${targetArch})`);

  const { entry, archive } = await ensureArchive(targetPlatform, targetArch, {
    allowDownload: !args.has('--offline'),
  });

  extractJre(archive, jreBuildDir, targetPlatform);

  // CDS archives (classes*.jsa) only speed up startup, and macOS codesign
  // cannot sign them. The JVM runs fine without them.
  const serverDir = path.join(jreBuildDir, 'lib/server');
  if (existsSync(serverDir)) {
    for (const file of readdirSync(serverDir)) {
      if (file.endsWith('.jsa')) rmSync(path.join(serverDir, file));
    }
  }

  const removed = pruneJreTools(jreBuildDir, targetPlatform);
  console.log(`  bundled ${readLock().release} (${entry.file}); removed ${removed.length} unused tools`);
}

async function main() {
  if (args.has('--clean')) {
    step('Cleaning previous release artifacts');
    rmSync(path.join(desktopDir, 'release'), { recursive: true, force: true });
  }

  if (!args.has('--skip-build')) {
    step('Building web UI');
    run('pnpm', ['--filter', 'web', 'build']);

    step('Building local service');
    run('pnpm', ['--filter', 'local-service', 'build']);
  }

  step(`Preparing staging directory (${path.relative(repoRoot, stagingDir)})`);
  rmSync(stagingDir, { recursive: true, force: true });
  mkdirSync(stagingDir, { recursive: true });

  step('Bundling main process');
  await bundleMain();
  cpSync(path.join(desktopDir, 'src/preload.cjs'), path.join(stagingDir, 'preload.cjs'));
  cpSync(path.join(webDir, 'dist'), path.join(stagingDir, 'renderer'), {
    recursive: true,
  });

  step('Bundling local service');
  await bundleService();

  const nativeDependencies = writeStagingPackageJson();

  step(`Unpacking native modules into staging (${targetPlatform}-${targetArch})`);
  // Native modules ship prebuilt N-API binaries, so nothing is compiled. The
  // target's keyring binary is picked explicitly, which keeps cross-packaging
  // possible.
  installNativeModules(nativeDependencies);

  pruneForeignPrebuilds();

  const javaReady = prepareJava();
  const bundleJre = javaReady && !args.has('--no-jre');

  if (bundleJre) {
    await prepareJre();
  } else {
    rmSync(jreBuildDir, { recursive: true, force: true });
  }

  // Windows: helper for the RAM indicator (private working set per process).
  // It is compiled with the .NET Framework compiler that ships with Windows,
  // so it is only built on a Windows machine.
  let memoryProbe = null;
  if (targetPlatform === 'win32') {
    step('Building memory probe');
    memoryProbe = buildMemoryProbe();
    if (!memoryProbe) {
      console.warn(
        '⚠ Memory probe not built (needs Windows): the RAM indicator will count shared memory.',
      );
    }
  }

  if (args.has('--stage')) {
    console.log(`\nStaging ready: ${stagingDir}`);
    return;
  }

  step('Packaging with electron-builder');
  const { Arch, build, Platform } = require('electron-builder');
  const config = readJson(path.join(desktopDir, 'electron-builder.json'));
  delete config.$schema;

  config.electronVersion = require('electron/package.json').version;
  config.extraMetadata = { main: 'main.cjs' };
  // Java files must stay outside the asar archive (the JVM cannot read from it).
  config.extraResources = [
    ...(javaReady ? [{ from: 'build/java', to: 'java' }] : []),
    ...(bundleJre ? [{ from: 'build/jre', to: 'jre' }] : []),
    ...(memoryProbe ? [{ from: memoryProbe, to: 'memory-probe.exe' }] : []),
  ];

  const platform = {
    win32: Platform.WINDOWS,
    linux: Platform.LINUX,
    darwin: Platform.MAC,
  }[targetPlatform];

  const result = await build({
    projectDir: desktopDir,
    config,
    targets: platform.createTarget(
      args.has('--dir') ? ['dir'] : undefined,
      Arch[targetArch],
    ),
    // Uploads the installers and latest*.yml (read by electron-updater) to the
    // draft GitHub release of this version; the release workflow publishes it
    // once every platform is uploaded.
    publish: args.has('--publish') ? 'always' : 'never',
  });

  console.log('\nArtifacts:');
  for (const file of result) {
    console.log(`  ${path.relative(repoRoot, file)}`);
  }

  console.log(`\nOutput directory: ${path.relative(repoRoot, path.join(desktopDir, 'release'))}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
