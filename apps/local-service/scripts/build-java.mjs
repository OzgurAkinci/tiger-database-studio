#!/usr/bin/env node
/**
 * IBM i (AS400) ve JDBC sürücüleri için Java bileşenlerini hazırlar:
 *
 *   1. JTOpen (jt400.jar) JDBC sürücüsünü projedeki vendor/java/ klasöründen
 *      alır (yoksa Maven Central'dan indirir); SHA-1 özeti sabittir (java/lib/).
 *   2. JDBC köprüsünü derleyip java/dist/tukaka-jdbc-bridge.jar üretir
 *      (JDK gerekir; çıktı Java 11+ ile çalışır).
 *   3. Bu bilgisayar için gömülü JRE'yi (vendor/jre) java/jre altına açar;
 *      geliştirmede de servis paketlenmiş uygulamadaki Java 21 ile çalışır.
 *      Çalıştırmak için JDK/JRE kurulu olması gerekmez, yalnızca derlemek için.
 *
 * Kullanım:
 *   node scripts/build-java.mjs           # sürücü + köprü
 *   node scripts/build-java.mjs --test    # ayrıca testler için sqlite-jdbc
 *
 * JDK şu sırayla aranır: JAVA_HOME, macOS java_home, PATH.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ensureArchive,
  extractJre,
  markerMatches,
  readLock,
  writeMarker,
} from '../../desktop/scripts/jre.mjs';

const serviceDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const javaDir = path.join(serviceDir, 'java');
const libDir = path.join(javaDir, 'lib');
const testLibDir = path.join(libDir, 'test');
const distDir = path.join(javaDir, 'dist');
const sourceDir = path.join(javaDir, 'src');

const args = new Set(process.argv.slice(2));

const repoRoot = path.resolve(serviceDir, '../..');
/** Projeye gömülü jar'lar (Maven Central'a erişim gerekmesin diye). */
const vendorJavaDir = path.join(repoRoot, 'vendor/java');
const jreDir = path.join(javaDir, 'jre');

/**
 * Sürüm ve SHA-1 sabitlenir; güncellemek için burayı değiştirin ve yeni jar'ı
 * vendor/java/<artifact>-<sürüm>.jar olarak ekleyin.
 */
const DEPENDENCIES = [
  {
    group: 'net.sf.jt400',
    artifact: 'jt400',
    version: '21.0.7',
    sha1: 'b4f63f22cf133131b536a7d2c6a1720b289abc52',
    dir: libDir,
    file: 'jt400.jar',
  },
];

const TEST_DEPENDENCIES = [
  { group: 'org.xerial', artifact: 'sqlite-jdbc', version: '3.54.1.0', dir: testLibDir, file: 'sqlite-jdbc.jar' },
];

const log = (message) => console.log(`[build-java] ${message}`);

async function fetchVerified({ group, artifact, version, sha1: pinned, dir, file }) {
  const target = path.join(dir, file);
  const base = `https://repo1.maven.org/maven2/${group.replace(/\./g, '/')}/${artifact}/${version}/${artifact}-${version}.jar`;
  const sha1 = (buffer) => createHash('sha1').update(buffer).digest('hex');

  if (pinned && existsSync(target) && sha1(readFileSync(target)) === pinned) {
    log(`${artifact} ${version} already present`);
    return;
  }

  // Projeye gömülü kopya (internet gerekmez).
  const vendored = path.join(vendorJavaDir, `${artifact}-${version}.jar`);
  if (pinned && existsSync(vendored)) {
    const data = readFileSync(vendored);
    if (sha1(data) !== pinned) throw new Error(`Checksum mismatch for ${vendored}.`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(target, data);
    log(`${artifact} ${version} copied from vendor/java`);
    return;
  }

  let expected = pinned;
  if (!expected) {
    const response = await fetch(`${base}.sha1`);
    if (!response.ok) throw new Error(`Checksum download failed for ${artifact}: ${response.status}`);
    expected = (await response.text()).trim().split(/\s+/)[0].toLowerCase();
  }

  if (existsSync(target) && sha1(readFileSync(target)) === expected) {
    log(`${artifact} ${version} already present`);
    return;
  }

  log(`downloading ${artifact} ${version}`);
  const jar = await fetch(base);
  if (!jar.ok) throw new Error(`Download failed for ${artifact}: ${jar.status}`);
  const buffer = Buffer.from(await jar.arrayBuffer());

  if (sha1(buffer) !== expected) {
    throw new Error(`Checksum mismatch for ${artifact} ${version}; refusing to use it.`);
  }

  mkdirSync(dir, { recursive: true });
  writeFileSync(target, buffer);
  log(`${artifact} ${version} verified (sha1 ${expected})`);
}

function findJdk() {
  const candidates = [];

  if (process.env.JAVA_HOME) candidates.push(process.env.JAVA_HOME);

  if (process.platform === 'darwin') {
    try {
      candidates.push(execFileSync('/usr/libexec/java_home', ['-v', '11+'], { encoding: 'utf8' }).trim());
    } catch {
      // java_home bulunamadı.
    }
  }

  const exe = process.platform === 'win32' ? '.exe' : '';

  for (const home of candidates) {
    const javac = path.join(home, 'bin', `javac${exe}`);
    if (existsSync(javac)) return { javac, jar: path.join(home, 'bin', `jar${exe}`) };
  }

  // PATH'te olabilir. Windows'ta Oracle kurulumu PATH'e yalnızca java/javac
  // kısayollarını koyar (Common Files\Oracle\Java\javapath), jar'ı koymaz; bu
  // yüzden javac'ın çalıştığı JDK'nın klasörü sorulup jar oradan alınır.
  try {
    execFileSync(`javac${exe}`, ['-version'], { stdio: 'ignore' });
  } catch {
    return null;
  }

  const home = javacHome(`javac${exe}`);
  const jar = home && path.join(home, 'bin', `jar${exe}`);

  return { javac: `javac${exe}`, jar: jar && existsSync(jar) ? jar : `jar${exe}` };
}

/** javac'ın kullandığı JDK klasörü (java.home); bulunamazsa null. */
function javacHome(javac) {
  // -XshowSettings çıktısı stderr'e yazılır; ikisi birlikte okunur.
  const result = spawnSync(javac, ['-J-XshowSettings:properties', '-version'], {
    encoding: 'utf8',
  });
  return parseJavaHome(`${result.stdout ?? ''}${result.stderr ?? ''}`);
}

function parseJavaHome(text) {
  return text.match(/^\s*java\.home\s*=\s*(.+?)\s*$/m)?.[1] ?? null;
}

function listSources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return listSources(full);
    return entry.name.endsWith('.java') ? [full] : [];
  });
}

function compileBridge() {
  const jdk = findJdk();

  if (!jdk) {
    log('JDK not found (set JAVA_HOME). Skipping bridge compilation; IBM i connections will be unavailable.');
    return false;
  }

  const classes = path.join(distDir, 'classes');
  rmSync(classes, { recursive: true, force: true });
  mkdirSync(classes, { recursive: true });

  execFileSync(
    jdk.javac,
    ['--release', '11', '-encoding', 'UTF-8', '-d', classes, ...listSources(sourceDir)],
    { stdio: 'inherit' },
  );

  const output = path.join(distDir, 'tukaka-jdbc-bridge.jar');
  execFileSync(jdk.jar, ['--create', '--file', output, '-C', classes, '.'], { stdio: 'inherit' });
  rmSync(classes, { recursive: true, force: true });

  log(`bridge built: ${path.relative(serviceDir, output)}`);
  return true;
}

const dependencies = [...DEPENDENCIES, ...(args.has('--test') ? TEST_DEPENDENCIES : [])];

for (const dependency of dependencies) {
  await fetchVerified(dependency);
}

compileBridge();

/**
 * Bu bilgisayar için gömülü JRE'yi java/jre altına açar. Arşiv vendor/jre'de
 * yoksa (ör. kilitte olup projeye eklenmemiş bir platform) atlanır ve servis
 * JAVA_HOME / PATH'teki Java'yı kullanır.
 */
async function prepareDevJre() {
  let lock;
  try {
    lock = readLock();
  } catch {
    return;
  }

  const key = `${process.platform}-${process.arch}`;
  if (!lock.platforms[key]) {
    log(`no bundled Java runtime is pinned for ${key}; using JAVA_HOME / PATH at runtime`);
    return;
  }

  try {
    const { entry, archive } = await ensureArchive(process.platform, process.arch, {
      allowDownload: args.has('--download-jre'),
      log,
    });

    if (markerMatches(jreDir, entry)) {
      log(`Java runtime ${lock.release} already prepared (java/jre)`);
      return;
    }

    extractJre(archive, jreDir, process.platform);
    writeMarker(jreDir, entry);
    log(`Java runtime ${lock.release} prepared: ${path.relative(serviceDir, jreDir)}`);
  } catch (error) {
    log(`${error.message} Using JAVA_HOME / PATH at runtime.`);
  }
}

if (!args.has('--no-jre')) await prepareDevJre();
