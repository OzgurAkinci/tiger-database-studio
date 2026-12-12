/**
 * Application updates from GitHub Releases.
 *
 * Two modes, depending on how the app was installed:
 *
 * - auto:   Windows installer (NSIS) and Linux AppImage. electron-updater reads
 *           latest.yml from the newest release, downloads the update in the
 *           background (only the changed blocks) and installs it on restart.
 * - manual: macOS (the app is not signed with an Apple Developer ID, which
 *           Squirrel.Mac requires), the Windows portable exe and zip builds.
 *           The newest release is looked up through the GitHub API and the
 *           user is sent to its download page.
 *
 * Disabled in development (unpackaged app). The renderer reads and drives the
 * state through the tiger:update-* IPC channels (see preload.cjs).
 */
const { app, ipcMain, net, shell } = require('electron');
const fs = require('fs');
const path = require('path');

/** Must match "publish" in electron-builder.json. */
const OWNER = 'tiger-database-studio';
const REPO = 'tiger-database-studio';
const RELEASES_URL = `https://github.com/${OWNER}/${REPO}/releases`;

const FIRST_CHECK_DELAY_MS = 10_000;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

function detectMode() {
  if (!app.isPackaged) return 'disabled';
  if (process.platform === 'win32') {
    if (process.env.PORTABLE_EXECUTABLE_DIR) return 'manual';
    // Only the NSIS installer puts an uninstaller next to the exe; the zip
    // build (which also carries app-update.yml) has none.
    const installed = fs.existsSync(
      path.join(path.dirname(process.execPath), `Uninstall ${app.getName()}.exe`),
    );
    const configured = fs.existsSync(path.join(process.resourcesPath, 'app-update.yml'));
    return installed && configured ? 'auto' : 'manual';
  }
  if (process.platform === 'linux') return process.env.APPIMAGE ? 'auto' : 'manual';
  return 'manual';
}

/** Compares dotted versions ("1.10.0" > "1.9.2"); a leading "v" is ignored. */
function isNewer(candidate, current) {
  const parts = (version) => version.replace(/^v/, '').split(/[.-]/).slice(0, 3).map((part) => Number(part) || 0);
  const [a, b] = [parts(candidate), parts(current)];
  for (let index = 0; index < 3; index++) {
    if (a[index] !== b[index]) return a[index] > b[index];
  }
  return false;
}

const releasePage = (version) => `${RELEASES_URL}/tag/v${version.replace(/^v/, '')}`;

/**
 * @param {{ getWindow: () => import('electron').BrowserWindow | null }} options
 */
function initUpdater({ getWindow }) {
  const mode = detectMode();
  let state = { mode, status: mode === 'disabled' ? 'disabled' : 'idle', currentVersion: app.getVersion() };
  let checking = null;

  const setState = (patch) => {
    state = { ...state, ...patch };
    const window = getWindow();
    if (window && !window.isDestroyed()) window.webContents.send('tiger:update-state', state);
  };

  let autoUpdater = null;
  if (mode === 'auto') {
    ({ autoUpdater } = require('electron-updater'));
    // The user decides when to download and when to restart.
    autoUpdater.autoDownload = false;
    // A downloaded update is also installed when the app is closed normally.
    autoUpdater.autoInstallOnAppQuit = true;

    autoUpdater.on('checking-for-update', () => setState({ status: 'checking', error: undefined }));
    autoUpdater.on('update-not-available', () => setState({ status: 'not-available' }));
    autoUpdater.on('update-available', (info) =>
      setState({ status: 'available', version: info.version, releaseUrl: releasePage(info.version) }),
    );
    autoUpdater.on('download-progress', (progress) =>
      setState({ status: 'downloading', progress: Math.round(progress.percent) }),
    );
    autoUpdater.on('update-downloaded', (info) =>
      setState({ status: 'downloaded', version: info.version, progress: 100 }),
    );
    autoUpdater.on('error', (error) => setState({ status: 'error', error: error?.message ?? String(error) }));
  }

  async function checkManually() {
    setState({ status: 'checking', error: undefined });
    const response = await net.fetch(`https://api.github.com/repos/${OWNER}/${REPO}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Tiger-Database-Studio-Updater' },
    });
    if (response.status === 404) {
      setState({ status: 'not-available' });
      return;
    }
    if (!response.ok) throw new Error(`GitHub responded with ${response.status}.`);
    const release = await response.json();
    const version = String(release.tag_name ?? '').replace(/^v/, '');
    if (version && isNewer(version, state.currentVersion)) {
      setState({ status: 'available', version, releaseUrl: release.html_url ?? releasePage(version) });
    } else {
      setState({ status: 'not-available' });
    }
  }

  function check() {
    if (mode === 'disabled' || state.status === 'downloading' || state.status === 'downloaded') {
      return Promise.resolve(state);
    }
    checking ??= (mode === 'auto' ? autoUpdater.checkForUpdates() : checkManually())
      .catch((error) => setState({ status: 'error', error: error?.message ?? String(error) }))
      .finally(() => {
        checking = null;
      });
    return checking.then(() => state);
  }

  ipcMain.handle('tiger:update-state', () => state);
  ipcMain.handle('tiger:update-check', () => check());
  ipcMain.handle('tiger:update-download', async () => {
    if (mode === 'auto' && state.status === 'available') {
      setState({ status: 'downloading', progress: 0 });
      await autoUpdater.downloadUpdate().catch((error) =>
        setState({ status: 'error', error: error?.message ?? String(error) }),
      );
    } else if (state.releaseUrl) {
      await shell.openExternal(state.releaseUrl);
    }
    return state;
  });
  ipcMain.handle('tiger:update-install', () => {
    // Silent install into the existing folder, then start the new version.
    if (mode === 'auto' && state.status === 'downloaded') autoUpdater.quitAndInstall(true, true);
  });
  ipcMain.handle('tiger:update-open-releases', () => shell.openExternal(state.releaseUrl ?? RELEASES_URL));

  if (mode !== 'disabled') {
    setTimeout(() => void check(), FIRST_CHECK_DELAY_MS).unref();
    setInterval(() => void check(), CHECK_INTERVAL_MS).unref();
  }
}

module.exports = { initUpdater, isNewer };
