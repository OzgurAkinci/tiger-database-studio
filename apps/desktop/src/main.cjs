
const {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  net,
  protocol,
  screen,
  shell,
  utilityProcess,
} = require('electron');
const { execFile, spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const netSocket = require('net');
const path = require('path');
const { pathToFileURL } = require('url');

const { initUpdater } = require('./updater.cjs');

app.setName('Tiger Database Studio');

// Windows portable build (single exe): data is kept in a folder next to the exe
// so it travels with the application (e.g. on a USB drive).
// PORTABLE_EXECUTABLE_DIR is set by electron-builder's portable launcher.
if (process.env.PORTABLE_EXECUTABLE_DIR && !process.env.TIGER_USER_DATA_DIR) {
  process.env.TIGER_USER_DATA_DIR = path.join(
    process.env.PORTABLE_EXECUTABLE_DIR,
    'Tiger Database Studio Data',
  );
}

// For tests and portable installs: redirects the app data (Chromium profile and
// studio.sqlite) to a separate folder.
if (process.env.TIGER_USER_DATA_DIR) {
  const dataDir = path.resolve(process.env.TIGER_USER_DATA_DIR);
  app.setPath('userData', dataDir);
  process.env.TIGER_DATA_DIR ??= dataDir;
}

/**
 * Production mode: the packaging script places `service/` and `renderer/` next
 * to this file. They do not exist in development, where the service runs via
 * scripts/dev-service.mjs and the UI is served by the Vite dev server.
 */
const BUNDLED_SERVICE = path.join(__dirname, 'service', 'main.cjs');
const RENDERER_DIR = path.join(__dirname, 'renderer');
const isProduction = fs.existsSync(BUNDLED_SERVICE);

const projectRoot = path.resolve(__dirname, '../../..');
// Development service port; override with TIGER_DEV_SERVICE_PORT to run a
// second development instance at the same time.
const DEV_SERVICE_PORT = Number(process.env.TIGER_DEV_SERVICE_PORT) || 4317;
const DEV_WEB_URL = 'http://127.0.0.1:5173';

/** In production the UI is loaded from this custom protocol (instead of file://). */
const APP_SCHEME = 'app';
const APP_HOST = 'tiger-database-studio';
const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;

const SERVICE_START_TIMEOUT_MS = 60_000;
/** Time allowed for a graceful service shutdown before the process tree is killed. */
const SERVICE_STOP_TIMEOUT_MS = 6_000;
/** Time allowed for a previous (orphaned) service to release the port. */
const PORT_RELEASE_TIMEOUT_MS = 10_000;

// A new session token is generated on every launch. The local service accepts
// only requests carrying this token; the UI receives it through the preload script.
const sessionToken = crypto.randomBytes(32).toString('hex');

// Identifies this launch's service: /health returns it, so a stale service
// still holding the port is not mistaken for this one.
const instanceId = crypto.randomUUID();

/** Environment shared with the service: identity and parent watchdog. */
const serviceIdentityEnv = {
  TIGER_SESSION_TOKEN: sessionToken,
  TIGER_INSTANCE_ID: instanceId,
  // The service shuts itself down when this process exits (including crashes and kills).
  TIGER_PARENT_PID: String(process.pid),
};

let mainWindow = null;
/** Extra windows by id: tabs moved out of the main window (see apps/web/src/lib/appWindow.ts). */
const extraWindows = new Map();
const WINDOW_ID_PATTERN = /^[a-z0-9-]{1,64}$/i;
let serviceProcess = null;
let serviceUrl = null;
let quitting = false;

// `app://` must be a standard, secure scheme so fetch, CORS and localStorage
// behave as on http(s). It must be registered before `app.ready`.
protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
]);

// ---------------------------------------------------------------------------
// Local service
// ---------------------------------------------------------------------------

/**
 * Java bridge and bundled JRE shipped for IBM i (AS400) support.
 * Without a bundled JRE the service uses Java from JAVA_HOME / PATH.
 */
function javaEnvironment() {
  const env = {};
  const javaDir = path.join(process.resourcesPath, 'java');
  const jreDir = path.join(process.resourcesPath, 'jre');

  if (fs.existsSync(javaDir)) env.TIGER_JAVA_DIR = javaDir;
  if (fs.existsSync(jreDir)) env.TIGER_JAVA_HOME = jreDir;

  return env;
}

/**
 * Production: the packaged service runs in a `utilityProcess` on Electron's own
 * Node.js, picks a free port and reports it by message once ready.
 */
function startBundledService() {
  return new Promise((resolve, reject) => {
    const child = utilityProcess.fork(BUNDLED_SERVICE, [], {
      serviceName: 'Tiger Local Service',
      stdio: 'pipe',
      env: {
        ...process.env,
        NODE_ENV: 'production',
        LOCAL_SERVICE_PORT: '0',
        ...serviceIdentityEnv,
        TIGER_ALLOWED_ORIGINS: APP_ORIGIN,
        ...javaEnvironment(),
      },
    });

    serviceProcess = child;

    const timer = setTimeout(() => {
      reject(new Error('Tiger Local Service did not start in time.'));
    }, SERVICE_START_TIMEOUT_MS);

    child.stdout?.on('data', (data) => process.stdout.write(`[Local Service] ${data}`));
    child.stderr?.on('data', (data) => process.stderr.write(`[Local Service] ${data}`));

    child.on('message', (message) => {
      if (message?.type === 'ready') {
        clearTimeout(timer);
        resolve(`http://127.0.0.1:${message.port}`);
      } else if (message?.type === 'error') {
        clearTimeout(timer);
        reject(new Error(message.message));
      }
    });

    child.on('exit', (code) => {
      clearTimeout(timer);
      if (serviceProcess === child) serviceProcess = null;
      reject(new Error(`Tiger Local Service exited with code ${code}.`));
      handleServiceExit(code);
    });
  });
}

/** Whether something is listening on the port. */
function isPortInUse(port) {
  return new Promise((resolve) => {
    const socket = netSocket.connect({ host: '127.0.0.1', port });
    socket.setTimeout(1000);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function readHealth(url) {
  try {
    const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(2000) });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

/**
 * The development port may still be held by a service from a previous run.
 * Services exit when their parent (Electron) exits, so wait briefly; if the
 * port is still in use, report what is holding it.
 */
async function waitForFreePort(port) {
  const deadline = Date.now() + PORT_RELEASE_TIMEOUT_MS;
  let announced = false;

  while (await isPortInUse(port)) {
    if (!announced) {
      console.log(`Port ${port} is in use; waiting for the previous Local Service to stop...`);
      announced = true;
    }

    if (Date.now() > deadline) {
      const health = await readHealth(`http://127.0.0.1:${port}`);
      const owner =
        health?.service === 'local-service'
          ? `another Tiger Local Service (process ${health.pid ?? 'unknown'}) is still running there — close the other Tiger Database Studio window or end that process`
          : 'another program is using it';

      throw new Error(`Port ${port} is already in use: ${owner}.`);
    }

    await sleep(500);
  }
}

/**
 * Development: the service runs with `nest start --watch` on a fixed port, so
 * it is also reachable from a browser. The launcher → nest → node chain means
 * the whole process tree is killed on shutdown (stopLocalService).
 */
async function startDevService() {
  await waitForFreePort(DEV_SERVICE_PORT);

  console.log('Starting Tiger Local Service (development)...');

  // No shell or pnpm: the launcher manages the nest watcher and also stops it
  // if Electron is killed (scripts/dev-service.mjs).
  const child = spawn('node', [path.join(projectRoot, 'apps/local-service/scripts/dev-service.mjs')], {
    cwd: path.join(projectRoot, 'apps/local-service'),
    windowsHide: true,
    // POSIX: separate process group; signals are sent to the whole group on shutdown.
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      LOCAL_SERVICE_PORT: String(DEV_SERVICE_PORT),
      ...serviceIdentityEnv,
    },
  });

  serviceProcess = child;

  child.stdout.on('data', (data) => process.stdout.write(`[Local Service] ${data}`));
  child.stderr.on('data', (data) => process.stderr.write(`[Local Service] ${data}`));
  child.on('error', (error) => console.error('Local Service process error:', error));
  child.on('exit', (code, signal) => {
    if (serviceProcess === child) serviceProcess = null;
    handleServiceExit(code ?? signal);
  });

  const url = `http://127.0.0.1:${DEV_SERVICE_PORT}`;
  const deadline = Date.now() + SERVICE_START_TIMEOUT_MS;

  while (Date.now() < deadline) {
    // Only this launch's service is accepted.
    const health = await readHealth(url);
    if (health?.instance === instanceId) return url;

    if (!serviceProcess) {
      throw new Error('Tiger Local Service exited during startup. See the terminal output.');
    }

    await sleep(500);
  }

  throw new Error('Tiger Local Service could not be started within 60 seconds.');
}

function handleServiceExit(code) {
  if (quitting) return;

  console.log(`Local Service exited with code: ${code}`);

  // Warn the user if the service exits unexpectedly while the app is running.
  if (serviceUrl) {
    dialog.showErrorBox(
      'Tiger Local Service stopped',
      'The local database service stopped unexpectedly. The application will now close.',
    );
    app.quit();
  }
}

/** Kills the process and all its children (launcher → nest → node → java). */
function killProcessTree(child) {
  if (!child?.pid || child.exitCode !== null) return;

  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    return;
  }

  try {
    // Started detached: a negative pid addresses the whole process group.
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

/**
 * Shuts the service down gracefully (pools, Java bridge and studio.sqlite are
 * closed and the port is released); kills the process tree if it times out.
 */
async function stopLocalService() {
  const child = serviceProcess;
  if (!child) return;

  serviceProcess = null;
  console.log('Stopping Tiger Local Service...');

  if (isProduction) {
    // utilityProcess: send the shutdown message, then wait for exit.
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.postMessage({ type: 'shutdown' });

    const stopped = await Promise.race([
      exited.then(() => true),
      sleep(SERVICE_STOP_TIMEOUT_MS).then(() => false),
    ]);

    if (!stopped) child.kill();
    console.log('Tiger Local Service stopped.');
    return;
  }

  // Development: ask the service to shut down and wait for the port to free up.
  if (serviceUrl) {
    try {
      await fetch(`${serviceUrl}/internal/shutdown`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sessionToken}` },
        signal: AbortSignal.timeout(2000),
      });
    } catch {
      // The service may already be gone.
    }

    const deadline = Date.now() + SERVICE_STOP_TIMEOUT_MS;
    while (Date.now() < deadline && (await isPortInUse(DEV_SERVICE_PORT))) {
      await sleep(200);
    }
  }

  // nest --watch keeps watching after the service exits; the launcher, the
  // watcher and anything left over are killed.
  killProcessTree(child);
  console.log('Tiger Local Service stopped.');
}

// ---------------------------------------------------------------------------
// UI
// ---------------------------------------------------------------------------

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  // CodeMirror injects styles at runtime.
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  'connect-src http://127.0.0.1:*',
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

/**
 * Serves `app://tiger-database-studio/...` requests from the `renderer/` folder. Paths outside
 * the folder are rejected; unknown paths fall back to index.html.
 */
function registerAppProtocol() {
  protocol.handle(APP_SCHEME, async (request) => {
    const { host, pathname } = new URL(request.url);

    if (host !== APP_HOST) {
      return new Response('Not found', { status: 404 });
    }

    const relative = decodeURIComponent(pathname).replace(/^\/+/, '');
    let filePath = path.resolve(RENDERER_DIR, relative || 'index.html');

    if (!filePath.startsWith(RENDERER_DIR + path.sep)) {
      return new Response('Forbidden', { status: 403 });
    }

    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(RENDERER_DIR, 'index.html');
    }

    const response = await net.fetch(pathToFileURL(filePath).toString());
    const headers = new Headers(response.headers);

    headers.set('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    headers.set('X-Content-Type-Options', 'nosniff');

    return new Response(response.body, {
      status: response.status,
      headers,
    });
  });
}

// ---------------------------------------------------------------------------
// File picker (IPC from the UI)
// ---------------------------------------------------------------------------

const FILE_DIALOGS = {
  sqlite: {
    kind: 'open',
    options: {
      title: 'Open SQLite database',
      properties: ['openFile'],
      filters: [
        { name: 'SQLite databases', extensions: ['sqlite', 'sqlite3', 'db', 'db3', 's3db'] },
        { name: 'All files', extensions: ['*'] },
      ],
    },
  },
  'sqlite-new': {
    kind: 'save',
    options: {
      title: 'Create SQLite database',
      defaultPath: 'database.sqlite',
      buttonLabel: 'Create',
      filters: [{ name: 'SQLite databases', extensions: ['sqlite', 'db'] }],
    },
  },
  'ssh-key': {
    kind: 'open',
    options: {
      title: 'Choose SSH private key',
      defaultPath: path.join(app.getPath('home'), '.ssh'),
      properties: ['openFile', 'showHiddenFiles'],
    },
  },
};

ipcMain.handle('tiger:select-file', async (event, kind) => {
  // Only the app's own page may open a file dialog.
  if (!event.senderFrame || !isAllowedNavigation(event.senderFrame.url)) {
    throw new Error('File dialogs are not allowed from this page.');
  }

  const spec = FILE_DIALOGS[kind];

  if (!spec) {
    throw new Error(`Unknown file dialog: ${kind}`);
  }

  const window = BrowserWindow.fromWebContents(event.sender) ?? undefined;

  if (spec.kind === 'save') {
    const result = await dialog.showSaveDialog(window, spec.options);

    if (result.canceled || !result.filePath) return null;

    // An empty file is a valid (empty) SQLite database.
    if (!fs.existsSync(result.filePath)) {
      fs.closeSync(fs.openSync(result.filePath, 'a'));
    }

    return result.filePath;
  }

  const result = await dialog.showOpenDialog(window, spec.options);

  return result.canceled ? null : (result.filePaths[0] ?? null);
});

// ---------------------------------------------------------------------------
// SQL script files (IPC from the UI): open, save, save as
// ---------------------------------------------------------------------------

const SQL_EXTENSIONS = ['sql', 'txt', 'ddl', 'dml', 'psql', 'pgsql', 'mysql', 'tsql', 'pls', 'pks', 'pkb', 'plsql', 'prc', 'fnc', 'trg', 'vw'];
const SQL_FILTERS = [
  { name: 'SQL scripts', extensions: SQL_EXTENSIONS },
  { name: 'All files', extensions: ['*'] },
];
/** Largest script that is read into the editor. */
const MAX_SQL_FILE_BYTES = 20 * 1024 * 1024;

/**
 * Files the user picked in a dialog this session (or dropped on the window).
 * The UI may write back only to these, or to an existing script file
 * (a tab restored after a restart).
 */
const approvedSqlFiles = new Set();

function isScriptPath(filePath) {
  return SQL_EXTENSIONS.includes(path.extname(filePath).slice(1).toLowerCase());
}

function canWriteSqlFile(filePath) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) return false;
  const resolved = path.resolve(filePath);
  if (approvedSqlFiles.has(resolved)) return true;
  return isScriptPath(resolved) && fs.existsSync(resolved) && fs.statSync(resolved).isFile();
}

function defaultScriptDirectory(directory) {
  if (typeof directory === 'string' && path.isAbsolute(directory) && fs.existsSync(directory)) return directory;
  return app.getPath('documents');
}

/** Writes text as UTF-8 (with a BOM when asked, to keep the file's original encoding marker). */
function writeSqlText(filePath, text, bom) {
  const body = Buffer.from(String(text), 'utf8');
  fs.writeFileSync(filePath, bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]) : body);
}

function readSqlBytes(filePath) {
  const stat = fs.statSync(filePath);
  if (stat.size > MAX_SQL_FILE_BYTES) {
    throw new Error(`${path.basename(filePath)} is larger than 20 MB.`);
  }
  approvedSqlFiles.add(path.resolve(filePath));
  return { filePath, name: path.basename(filePath), bytes: new Uint8Array(fs.readFileSync(filePath)) };
}

function checkSender(event) {
  if (!event.senderFrame || !isAllowedNavigation(event.senderFrame.url)) {
    throw new Error('File access is not allowed from this page.');
  }
  return BrowserWindow.fromWebContents(event.sender) ?? undefined;
}

ipcMain.handle('tiger:sql-open', async (event, options = {}) => {
  const window = checkSender(event);
  const result = await dialog.showOpenDialog(window, {
    title: 'Open SQL script',
    defaultPath: defaultScriptDirectory(options.directory),
    properties: ['openFile'],
    filters: SQL_FILTERS,
  });
  if (result.canceled || !result.filePaths[0]) return null;
  return readSqlBytes(result.filePaths[0]);
});

ipcMain.handle('tiger:sql-read', async (event, filePath) => {
  checkSender(event);
  // Only files the user dropped or picked (the UI resolves dropped files to a path).
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || !isScriptPath(filePath)) return null;
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return null;
  return readSqlBytes(filePath);
});

ipcMain.handle('tiger:sql-save-as', async (event, options = {}) => {
  const window = checkSender(event);
  const name = path.basename(String(options.suggestedName || 'query.sql'));
  const result = await dialog.showSaveDialog(window, {
    title: 'Save SQL script',
    defaultPath: path.join(defaultScriptDirectory(options.directory), name),
    filters: SQL_FILTERS,
    properties: ['showOverwriteConfirmation', 'createDirectory'],
  });
  if (result.canceled || !result.filePath) return null;
  writeSqlText(result.filePath, options.text ?? '', options.bom === true);
  approvedSqlFiles.add(path.resolve(result.filePath));
  return { filePath: result.filePath, name: path.basename(result.filePath) };
});

ipcMain.handle('tiger:sql-save', async (event, options = {}) => {
  checkSender(event);
  if (!canWriteSqlFile(options.filePath)) {
    throw new Error('This file cannot be written; use Save As to choose a location.');
  }
  writeSqlText(options.filePath, options.text ?? '', options.bom === true);
  return { filePath: options.filePath, name: path.basename(options.filePath) };
});

/** Renames a script file in its folder (tab rename); never overwrites another file. */
ipcMain.handle('tiger:sql-rename', async (event, options = {}) => {
  checkSender(event);
  if (!canWriteSqlFile(options.filePath)) throw new Error('This file cannot be renamed here.');
  let name = path.basename(String(options.name || '').trim());
  if (!name || name === '.' || name === '..' || /[<>:"/\\|?*\u0000-\u001f]/.test(name)) {
    throw new Error('Enter a valid file name.');
  }
  if (!isScriptPath(name)) name += '.sql';
  const target = path.join(path.dirname(options.filePath), name);
  if (path.resolve(target) === path.resolve(options.filePath)) return { filePath: options.filePath, name };
  // A different file with that name exists (a case-only change on Windows is the same file).
  const caseOnly = path.resolve(target).toLowerCase() === path.resolve(options.filePath).toLowerCase();
  if (fs.existsSync(target) && !caseOnly) throw new Error(`${name} already exists in this folder.`);
  fs.renameSync(options.filePath, target);
  approvedSqlFiles.add(path.resolve(target));
  return { filePath: target, name };
});

ipcMain.handle('tiger:sql-reveal', (event, filePath) => {
  checkSender(event);
  if (typeof filePath === 'string' && path.isAbsolute(filePath) && fs.existsSync(filePath)) {
    shell.showItemInFolder(filePath);
  }
});

// ---------------------------------------------------------------------------
// Custom title bar and menu (IPC from the UI)
// ---------------------------------------------------------------------------

/** Height of the window controls (minimize/maximize/close) on Windows/Linux. */
const TITLE_BAR_HEIGHT = 40;
const usesCustomTitleBar = process.platform !== 'darwin';

const TITLE_BAR_THEMES = {
  dark: { color: '#171a21', symbolColor: '#9ca3af' },
  dimmed: { color: '#262a33', symbolColor: '#9ca2ad' },
  tiger: { color: '#1f1d1a', symbolColor: '#aaa097' },
  light: { color: '#dfe1e7', symbolColor: '#4b5563' },
};

/** Window background behind the page, per theme (matches --c-111318). */
const WINDOW_BACKGROUNDS = { dark: '#111318', dimmed: '#21242c', tiger: '#171513', light: '#e8e9ed' };

const ZOOM_STEP = 0.5;

/** Window commands the UI menu may trigger. */
const WINDOW_COMMANDS = {
  undo: (contents) => contents.undo(),
  redo: (contents) => contents.redo(),
  cut: (contents) => contents.cut(),
  copy: (contents) => contents.copy(),
  paste: (contents) => contents.paste(),
  selectAll: (contents) => contents.selectAll(),
  reload: (contents) => contents.reload(),
  toggleDevTools: (contents) => contents.toggleDevTools(),
  zoomIn: (contents) => contents.setZoomLevel(contents.getZoomLevel() + ZOOM_STEP),
  zoomOut: (contents) => contents.setZoomLevel(contents.getZoomLevel() - ZOOM_STEP),
  resetZoom: (contents) => contents.setZoomLevel(0),
  toggleFullScreen: (_contents, window) => window.setFullScreen(!window.isFullScreen()),
  minimize: (_contents, window) => window.minimize(),
  toggleMaximize: (_contents, window) =>
    window.isMaximized() ? window.unmaximize() : window.maximize(),
  close: (_contents, window) => window.close(),
  quit: () => app.quit(),
};

function senderWindow(event) {
  // Only the app's own page may control the window.
  if (!event.senderFrame || !isAllowedNavigation(event.senderFrame.url)) return null;
  return BrowserWindow.fromWebContents(event.sender);
}

ipcMain.handle('tiger:window-command', (event, command) => {
  const window = senderWindow(event);
  const run = WINDOW_COMMANDS[command];

  if (!window || !run) return;

  run(event.sender, window);
});

/**
 * Windows helper that reads the private working set of this process and all of
 * its descendants (apps/desktop/native/memory-probe.cs). Packaged into
 * resources; built into build/native in development.
 */
const MEMORY_PROBE =
  process.platform !== 'win32' ? null
  : app.isPackaged ? path.join(process.resourcesPath, 'memory-probe.exe')
  : path.join(__dirname, '../build/native/memory-probe.exe');

/**
 * Private working set (bytes) of this process tree by pid: the physical memory
 * each process holds alone, without the DLL pages shared between them.
 * Resolves to null when the probe is unavailable or fails.
 */
function readPrivateMemory() {
  if (!MEMORY_PROBE || !fs.existsSync(MEMORY_PROBE)) return Promise.resolve(null);

  return new Promise((resolve) => {
    execFile(
      MEMORY_PROBE,
      [String(process.pid)],
      { windowsHide: true, timeout: 5_000 },
      (error, stdout) => {
        if (error) return resolve(null);
        const processes = new Map();
        for (const line of stdout.split(/\r?\n/)) {
          const [pid, , privateBytes, workingSet, name] = line.split('\t');
          if (!name) continue;
          processes.set(Number(pid), {
            name,
            privateBytes: Number(privateBytes) >= 0 ? Number(privateBytes) : null,
            workingSetBytes: Math.max(Number(workingSet), 0),
          });
        }
        resolve(processes);
      },
    );
  });
}

/**
 * Memory usage of the app's processes (RAM indicator in the status bar).
 * workingSetBytes includes pages shared with other processes, so it must not
 * be summed; privateBytes (Windows, through the probe) is what the process
 * holds alone and matches Task Manager. On Windows, non-Electron descendants
 * such as the Java bridge are listed with type "Child".
 */
ipcMain.handle('tiger:memory', async (event) => {
  if (!senderWindow(event)) return [];

  const metrics = app.getAppMetrics();
  const tree = await readPrivateMemory();

  const processes = metrics.map((metric) => ({
    pid: metric.pid,
    type: metric.type,
    name: metric.serviceName || metric.name || null,
    workingSetBytes: (metric.memory?.workingSetSize ?? 0) * 1024,
    privateBytes: tree?.get(metric.pid)?.privateBytes ?? null,
  }));

  if (tree) {
    const known = new Set(metrics.map((metric) => metric.pid));
    for (const [pid, item] of tree) {
      if (known.has(pid)) continue;
      processes.push({ pid, type: 'Child', name: item.name, ...item });
    }
  }

  return processes;
});

ipcMain.on('tiger:set-theme', (event, theme) => {
  const window = senderWindow(event);
  const colors = TITLE_BAR_THEMES[theme];

  if (!window || !colors) return;

  window.setBackgroundColor(WINDOW_BACKGROUNDS[theme]);

  if (usesCustomTitleBar) {
    window.setTitleBarOverlay({ ...colors, height: TITLE_BAR_HEIGHT });
  }
});

function isAllowedNavigation(url) {
  return isProduction ? url.startsWith(`${APP_ORIGIN}/`) : url.startsWith(DEV_WEB_URL);
}

/**
 * App icon in development (in the packaged app electron-builder embeds the
 * icon into the application itself).
 */
const DEV_ICON = path.join(__dirname, '..', 'build-resources', 'icon.png');
const devIcon = !app.isPackaged && fs.existsSync(DEV_ICON) ? DEV_ICON : undefined;

/** Top-left corner for a window opened where a tab was dropped, kept on that display. */
function windowPosition(point, width, height) {
  if (!point) return {};
  const area = screen.getDisplayNearestPoint(point).workArea;
  const x = Math.min(Math.max(Math.round(point.x - 120), area.x), area.x + Math.max(area.width - width, 0));
  const y = Math.min(Math.max(Math.round(point.y - 20), area.y), area.y + Math.max(area.height - height, 0));
  return { x, y };
}

/**
 * Creates the main window (windowId null) or an extra window. Extra windows
 * load the app with ?window=<id> and keep their own tabs; when one closes, the
 * main window is told so it can take the tabs back. Closing the main window
 * closes the extra windows too.
 */
function createWindow(windowId = null, point = null) {
  const extra = windowId !== null;
  const width = extra ? 1100 : 1440;
  const height = extra ? 760 : 900;
  const window = new BrowserWindow({
    ...(devIcon && process.platform !== 'darwin' && { icon: devIcon }),
    width,
    height,
    ...(extra && windowPosition(point, width, height)),
    minWidth: extra ? 760 : 1100,
    minHeight: extra ? 480 : 700,
    backgroundColor: '#111318',
    title: 'Tiger Database Studio',
    show: false,
    // The title bar is drawn by the UI (menu + app theme). On Windows/Linux the
    // window controls are native with theme colors; macOS keeps its traffic lights.
    titleBarStyle: 'hidden',
    ...(usesCustomTitleBar
      ? { titleBarOverlay: { ...TITLE_BAR_THEMES.dark, height: TITLE_BAR_HEIGHT } }
      : { trafficLightPosition: { x: 14, y: 13 } }),

    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // The editor and grid manage their own text; the spell checker would only
      // load dictionaries and check every keystroke.
      spellcheck: false,
      additionalArguments: [
        `--tiger-session-token=${sessionToken}`,
        `--tiger-service-url=${serviceUrl}`,
      ],
    },
  });

  window.once('ready-to-show', () => window.show());

  // External links open in the default browser; the page itself creates no windows.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }

    return { action: 'deny' };
  });

  // The UI blocks closing (beforeunload) while a transaction is uncommitted:
  // the user is asked, and if confirmed the app closes and the service rolls back.
  // (Extra windows never block: their tabs and transactions move to the main window.)
  window.webContents.on('will-prevent-unload', (event) => {
    const choice = dialog.showMessageBoxSync(window, {
      type: 'warning',
      buttons: ['Close and roll back', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      title: 'Uncommitted transactions',
      message: 'Some query tabs have uncommitted changes.',
      detail:
        'Closing or reloading rolls these changes back. Commit them first in each tab to keep them.',
    });

    if (choice === 0) event.preventDefault();
  });

  window.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedNavigation(url)) {
      event.preventDefault();
    }
  });

  const query = extra ? `?window=${encodeURIComponent(windowId)}` : '';
  if (isProduction) {
    void window.loadURL(`${APP_ORIGIN}/index.html${query}`);
  } else {
    void window.loadURL(`${DEV_WEB_URL}/${query}`);
  }

  if (extra) {
    extraWindows.set(windowId, window);
    window.on('closed', () => {
      extraWindows.delete(windowId);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('tiger:window-closed', windowId);
      }
    });
  } else {
    mainWindow = window;
    window.on('closed', () => {
      mainWindow = null;
      // Their tabs stay stored and return to the main window on the next start.
      for (const other of extraWindows.values()) other.close();
    });
  }

  return window;
}

ipcMain.handle('tiger:open-window', (event, windowId, point) => {
  if (!senderWindow(event)) return;
  if (typeof windowId !== 'string' || !WINDOW_ID_PATTERN.test(windowId)) return;

  const existing = extraWindows.get(windowId);
  if (existing) {
    existing.focus();
    return;
  }

  const valid =
    point && typeof point === 'object' && Number.isFinite(point.x) && Number.isFinite(point.y);
  createWindow(windowId, valid ? { x: point.x, y: point.y } : null);
});

ipcMain.handle('tiger:list-windows', (event) => (senderWindow(event) ? [...extraWindows.keys()] : []));

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------

// Single instance: a second launch focuses the existing window.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    try {
      if (isProduction) {
        registerAppProtocol();
      }

      // On Windows/Linux the menu lives in the UI title bar; the native menu bar is removed.
      // macOS keeps the default (system) menu.
      if (usesCustomTitleBar) {
        Menu.setApplicationMenu(null);
      }

      if (devIcon && process.platform === 'darwin') {
        app.dock?.setIcon(devIcon);
      }

      serviceUrl = isProduction
        ? await startBundledService()
        : await startDevService();

      initUpdater({ getWindow: () => mainWindow });
      createWindow();

      app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
          createWindow();
        }
      });
    } catch (error) {
      console.error(error);
      dialog.showErrorBox('Tiger Database Studio Startup Error', error.message);
      app.quit();
    }
  });
}

// On quit, wait for the service to shut down gracefully, then exit.
let serviceStopped = false;

app.on('before-quit', (event) => {
  quitting = true;
  if (serviceStopped) return;

  event.preventDefault();

  void stopLocalService()
    .catch((error) => console.error('Local Service shutdown failed:', error))
    .finally(() => {
      serviceStopped = true;
      app.quit();
    });
});

// Ctrl+C in the terminal (development) or a system shutdown: same graceful exit.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => app.quit());
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
