#!/usr/bin/env node
/**
 * Writes the application artwork (scripts/icon-artwork.mjs) and renders the icons:
 *
 *   build-resources/icon.svg        full icon (source of the 48 px and larger sizes)
 *   build-resources/icon-small.svg  simplified icon for 16–32 px
 *   build-resources/icon.png        1024×1024 (Linux, dock/window icon in development)
 *   build-resources/icon.icns       macOS
 *   build-resources/icon.ico        Windows (16–256 px)
 *   apps/web/public/favicon.svg     UI header and browser tab
 *
 * Each size is rendered from the vector artwork by headless Chrome or Edge, so
 * small sizes stay sharp. Runs on Windows, macOS and Linux; set CHROME_PATH if
 * the browser is not found. The outputs are committed; packaging does not run
 * this script.
 *
 * Usage: node apps/desktop/scripts/build-icons.mjs
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { faviconSvg, iconSmallSvg, iconSvg } from './icon-artwork.mjs';

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const resources = path.join(desktopDir, 'build-resources');
const webPublic = path.resolve(desktopDir, '../web/public');

/** Sizes up to this use the simplified artwork. */
const SMALL_MAX = 32;

function findBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  const found = candidates.find((candidate) => candidate && existsSync(candidate));
  if (!found) throw new Error('Chrome or Edge not found; set CHROME_PATH.');
  return found;
}

const browser = findBrowser();
const work = mkdtempSync(path.join(os.tmpdir(), 'tiger-icons-'));

/** Renders an SVG file at size×size px into a transparent PNG. */
function render(svgFile, size) {
  const page = path.join(work, `page-${size}.html`);
  writeFileSync(
    page,
    `<!doctype html><html><body style="margin:0;background:transparent">` +
      `<img src="${pathToFileURL(svgFile).href}" width="${size}" height="${size}" style="display:block"></body></html>`,
  );
  const output = path.join(work, `icon-${size}.png`);
  execFileSync(browser, [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--force-device-scale-factor=1',
    '--default-background-color=00000000',
    `--window-size=${size},${size}`,
    `--user-data-dir=${path.join(work, 'browser')}`,
    `--screenshot=${output}`,
    pathToFileURL(page).href,
  ], { stdio: 'ignore' });

  const png = readFileSync(output);
  // PNG IHDR: width and height at bytes 16–23.
  if (png.readUInt32BE(16) !== size || png.readUInt32BE(20) !== size) {
    throw new Error(`Rendered ${size} px icon has the wrong size.`);
  }
  return png;
}

try {
  // 1) Artwork.
  const full = path.join(resources, 'icon.svg');
  const small = path.join(resources, 'icon-small.svg');
  writeFileSync(full, iconSvg());
  writeFileSync(small, iconSmallSvg());
  writeFileSync(path.join(webPublic, 'favicon.svg'), faviconSvg());

  const cache = new Map();
  const png = (size) => {
    if (!cache.has(size)) cache.set(size, render(size <= SMALL_MAX ? small : full, size));
    return cache.get(size);
  };

  // 2) 1024 px PNG.
  writeFileSync(path.join(resources, 'icon.png'), png(1024));

  // 3) macOS .icns with PNG entries.
  const icnsTypes = [
    ['icp4', 16], ['icp5', 32], ['icp6', 64], ['ic07', 128], ['ic08', 256], ['ic09', 512],
    ['ic10', 1024], ['ic11', 32], ['ic12', 64], ['ic13', 256], ['ic14', 512],
  ];
  const chunks = icnsTypes.map(([type, size]) => {
    const data = png(size);
    const head = Buffer.alloc(8);
    head.write(type, 0, 'ascii');
    head.writeUInt32BE(data.length + 8, 4);
    return Buffer.concat([head, data]);
  });
  const icnsHead = Buffer.alloc(8);
  icnsHead.write('icns', 0, 'ascii');
  icnsHead.writeUInt32BE(8 + chunks.reduce((sum, chunk) => sum + chunk.length, 0), 4);
  writeFileSync(path.join(resources, 'icon.icns'), Buffer.concat([icnsHead, ...chunks]));

  // 4) Windows .ico: PNG-compressed entries (supported since Vista).
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const images = sizes.map(png);
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(sizes.length, 4);

  let offset = 6 + 16 * sizes.length;
  const directory = sizes.map((size, index) => {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size >= 256 ? 0 : size, 0); // width (0 = 256)
    entry.writeUInt8(size >= 256 ? 0 : size, 1); // height
    entry.writeUInt8(0, 2); // palette
    entry.writeUInt8(0, 3);
    entry.writeUInt16LE(1, 4); // color planes
    entry.writeUInt16LE(32, 6); // bits per pixel
    entry.writeUInt32LE(images[index].length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += images[index].length;
    return entry;
  });
  writeFileSync(path.join(resources, 'icon.ico'), Buffer.concat([header, ...directory, ...images]));

  console.log('Icons written to', path.relative(process.cwd(), resources), 'and apps/web/public/favicon.svg');
} finally {
  rmSync(work, { recursive: true, force: true });
}
