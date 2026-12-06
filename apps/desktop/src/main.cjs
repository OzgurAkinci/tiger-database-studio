
const {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  net,
  protocol,
  shell,
  utilityProcess,
} = require('electron');
const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const netSocket = require('net');
const path = require('path');
const { pathToFileURL } = require('url');

app.setName('TUKAKA Database Studio');

// Windows portable sürümü (tek exe): veriler exe'nin yanındaki klasörde durur,
// böylece uygulama klasörüyle (ör. USB bellekte) birlikte taşınır.
// PORTABLE_EXECUTABLE_DIR, electron-builder'ın portable başlatıcısı tarafından verilir.
if (process.env.PORTABLE_EXECUTABLE_DIR && !process.env.TUKAKA_USER_DATA_DIR) {
  process.env.TUKAKA_USER_DATA_DIR = path.join(
    process.env.PORTABLE_EXECUTABLE_DIR,
    'TUKAKA Database Studio Data',
  );
}

// Test ve taşınabilir kurulumlar için: uygulama verisini (Chromium profili ve
// studio.sqlite) ayrı bir klasöre yönlendirir.
if (process.env.TUKAKA_USER_DATA_DIR) {
  const dataDir = path.resolve(process.env.TUKAKA_USER_DATA_DIR);
  app.setPath('userData', dataDir);
  process.env.TUKAKA_DATA_DIR ??= dataDir;
}

/**
 * Üretim modu: paketleme betiği `service/` ve `renderer/` klasörlerini bu
 * dosyanın yanına koyar. Geliştirmede bunlar yoktur; servis scripts/dev-service.mjs ile, arayüz
 * Vite dev server'dan çalışır.
 */
const BUNDLED_SERVICE = path.join(__dirname, 'service', 'main.cjs');
const RENDERER_DIR = path.join(__dirname, 'renderer');
const isProduction = fs.existsSync(BUNDLED_SERVICE);

const projectRoot = path.resolve(__dirname, '../../..');
// Geliştirme servisinin portu; aynı anda ikinci bir geliştirme kopyası için
// TUKAKA_DEV_SERVICE_PORT ile değiştirilebilir.
const DEV_SERVICE_PORT = Number(process.env.TUKAKA_DEV_SERVICE_PORT) || 4317;
const DEV_WEB_URL = 'http://127.0.0.1:5173';

/** Üretimde arayüz bu özel protokolden yüklenir (file:// yerine). */
const APP_SCHEME = 'app';
const APP_HOST = 'tukaka';
const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;

const SERVICE_START_TIMEOUT_MS = 60_000;
/** Servisin düzgün kapanması için beklenen süre; sonra süreç ağacı zorla kapatılır. */
const SERVICE_STOP_TIMEOUT_MS = 6_000;
/** Önceki (yetim) servisin portu bırakması için beklenen süre. */
const PORT_RELEASE_TIMEOUT_MS = 10_000;

// Her açılışta yeni bir oturum token'ı üretilir. Local service yalnızca bu
// token'ı taşıyan istekleri kabul eder; arayüz token'ı preload üzerinden alır.
const sessionToken = crypto.randomBytes(32).toString('hex');

// Bu açılışın servisi: /health bunu döndürür; böylece portta kalmış eski bir
// servis bu açılışınkiyle karıştırılmaz.
const instanceId = crypto.randomUUID();

/** Servise verilen ortak ortam: kimlik ve ebeveyn bekçisi. */
const serviceIdentityEnv = {
  TUKAKA_SESSION_TOKEN: sessionToken,
  TUKAKA_INSTANCE_ID: instanceId,
  // Servis bu süreç kapandığında (çökme, zorla kapatma dahil) kendini kapatır.
  TUKAKA_PARENT_PID: String(process.pid),
};

let mainWindow = null;
let serviceProcess = null;
let serviceUrl = null;
let quitting = false;

// `app://` standart ve güvenli bir şema olmalı: fetch, CORS ve localStorage
// bu sayede http(s) gibi davranır. `app.ready` öncesinde kaydedilmelidir.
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
 * IBM i (AS400) desteği için paketle gelen Java köprüsü ve gömülü JRE.
 * Gömülü JRE yoksa servis JAVA_HOME / PATH'teki Java'yı kullanır.
 */
function javaEnvironment() {
  const env = {};
  const javaDir = path.join(process.resourcesPath, 'java');
  const jreDir = path.join(process.resourcesPath, 'jre');

  if (fs.existsSync(javaDir)) env.TUKAKA_JAVA_DIR = javaDir;
  if (fs.existsSync(jreDir)) env.TUKAKA_JAVA_HOME = jreDir;

  return env;
}

/**
 * Üretim: paketlenmiş servis Electron'un kendi Node.js'i ile `utilityProcess`
 * içinde çalışır, boş bir port seçer ve hazır olunca portu mesajla bildirir.
 */
function startBundledService() {
  return new Promise((resolve, reject) => {
    const child = utilityProcess.fork(BUNDLED_SERVICE, [], {
      serviceName: 'TUKAKA Local Service',
      stdio: 'pipe',
      env: {
        ...process.env,
        NODE_ENV: 'production',
        LOCAL_SERVICE_PORT: '0',
        ...serviceIdentityEnv,
        TUKAKA_ALLOWED_ORIGINS: APP_ORIGIN,
        ...javaEnvironment(),
      },
    });

    serviceProcess = child;

    const timer = setTimeout(() => {
      reject(new Error('TUKAKA Local Service did not start in time.'));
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
      reject(new Error(`TUKAKA Local Service exited with code ${code}.`));
      handleServiceExit(code);
    });
  });
}

/** Portta dinleyen biri var mı? */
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
 * Geliştirme portu önceki bir çalıştırmadan kalmış bir serviste olabilir.
 * Servisler ebeveynleri (Electron) kapanınca kendilerini kapattığından kısa
 * süre beklenir; port hâlâ doluysa ne olduğu açıkça söylenir.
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
          ? `another TUKAKA Local Service (process ${health.pid ?? 'unknown'}) is still running there — close the other TUKAKA window or end that process`
          : 'another program is using it';

      throw new Error(`Port ${port} is already in use: ${owner}.`);
    }

    await sleep(500);
  }
}

/**
 * Geliştirme: servis `nest start --watch` ile sabit portta çalışır; böylece
 * tarayıcıdan da aynı servise erişilebilir. Başlatıcı → nest → node zinciri
 * oluştuğundan kapatırken tüm süreç ağacı kapatılır (stopLocalService).
 */
async function startDevService() {
  await waitForFreePort(DEV_SERVICE_PORT);

  console.log('Starting TUKAKA Local Service (development)...');

  // Kabuk ya da pnpm olmadan; başlatıcı nest izleyicisini yönetir ve Electron
  // zorla kapanırsa izleyiciyi de kapatır (scripts/dev-service.mjs).
  const child = spawn('node', [path.join(projectRoot, 'apps/local-service/scripts/dev-service.mjs')], {
    cwd: path.join(projectRoot, 'apps/local-service'),
    windowsHide: true,
    // POSIX: ayrı süreç grubu; kapatırken grubun tamamına sinyal gönderilir.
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
    // Yalnızca bu açılışın servisi kabul edilir.
    const health = await readHealth(url);
    if (health?.instance === instanceId) return url;

    if (!serviceProcess) {
      throw new Error('TUKAKA Local Service exited during startup. See the terminal output.');
    }

    await sleep(500);
  }

  throw new Error('TUKAKA Local Service could not be started within 60 seconds.');
}

function handleServiceExit(code) {
  if (quitting) return;

  console.log(`Local Service exited with code: ${code}`);

  // Uygulama çalışırken servis beklenmedik şekilde kapandıysa kullanıcıyı uyar.
  if (serviceUrl) {
    dialog.showErrorBox(
      'TUKAKA Local Service stopped',
      'The local database service stopped unexpectedly. The application will now close.',
    );
    app.quit();
  }
}

/** Sürecin ve tüm alt süreçlerinin (başlatıcı → nest → node → java) zorla kapatılması. */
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
    // detached ile başlatıldı: negatif pid süreç grubunun tamamıdır.
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

/**
 * Servisi düzgünce kapatır (havuzlar, Java köprüsü, studio.sqlite kapanır ve
 * port serbest kalır); süresinde kapanmazsa süreç ağacını zorla kapatır.
 */
async function stopLocalService() {
  const child = serviceProcess;
  if (!child) return;

  serviceProcess = null;
  console.log('Stopping TUKAKA Local Service...');

  if (isProduction) {
    // utilityProcess: kapanış mesajı, sonra çıkışı bekle.
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.postMessage({ type: 'shutdown' });

    const stopped = await Promise.race([
      exited.then(() => true),
      sleep(SERVICE_STOP_TIMEOUT_MS).then(() => false),
    ]);

    if (!stopped) child.kill();
    console.log('TUKAKA Local Service stopped.');
    return;
  }

  // Geliştirme: servise kapanmasını söyle, portun boşalmasını bekle.
  if (serviceUrl) {
    try {
      await fetch(`${serviceUrl}/internal/shutdown`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sessionToken}` },
        signal: AbortSignal.timeout(2000),
      });
    } catch {
      // Servis zaten kapanmış olabilir.
    }

    const deadline = Date.now() + SERVICE_STOP_TIMEOUT_MS;
    while (Date.now() < deadline && (await isPortInUse(DEV_SERVICE_PORT))) {
      await sleep(200);
    }
  }

  // nest --watch servis kapandıktan sonra da izlemeye devam eder; başlatıcı,
  // izleyici ve kalan her şey kapatılır.
  killProcessTree(child);
  console.log('TUKAKA Local Service stopped.');
}

// ---------------------------------------------------------------------------
// Arayüz
// ---------------------------------------------------------------------------

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  // CodeMirror stilleri çalışma anında ekler.
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  'connect-src http://127.0.0.1:*',
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

/**
 * `app://tukaka/...` isteklerini `renderer/` klasöründen karşılar. Klasör
 * dışına çıkan yollar reddedilir; bilinmeyen yollar index.html'e düşer.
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
// Dosya seçici (arayüzden IPC ile)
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

ipcMain.handle('tukaka:select-file', async (event, kind) => {
  // Yalnızca uygulamanın kendi sayfası dosya penceresi açabilir.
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

    // Boş bir dosya geçerli (boş) bir SQLite veritabanıdır.
    if (!fs.existsSync(result.filePath)) {
      fs.closeSync(fs.openSync(result.filePath, 'a'));
    }

    return result.filePath;
  }

  const result = await dialog.showOpenDialog(window, spec.options);

  return result.canceled ? null : (result.filePaths[0] ?? null);
});

// ---------------------------------------------------------------------------
// Özel başlık çubuğu ve menü (arayüzden IPC ile)
// ---------------------------------------------------------------------------

/** Windows/Linux'ta pencere düğmeleri (küçült/büyüt/kapat) bu yükseklikte çizilir. */
const TITLE_BAR_HEIGHT = 40;
const usesCustomTitleBar = process.platform !== 'darwin';

const TITLE_BAR_THEMES = {
  dark: { color: '#171a21', symbolColor: '#9ca3af' },
  light: { color: '#dfe1e7', symbolColor: '#4b5563' },
};

const ZOOM_STEP = 0.5;

/** Arayüzdeki menünün tetikleyebileceği pencere komutları. */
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
  // Yalnızca uygulamanın kendi sayfası pencereyi yönetebilir.
  if (!event.senderFrame || !isAllowedNavigation(event.senderFrame.url)) return null;
  return BrowserWindow.fromWebContents(event.sender);
}

ipcMain.handle('tukaka:window-command', (event, command) => {
  const window = senderWindow(event);
  const run = WINDOW_COMMANDS[command];

  if (!window || !run) return;

  run(event.sender, window);
});

/**
 * Uygulamanın Electron süreçlerinin bellek kullanımı (durum çubuğundaki RAM
 * göstergesi). workingSetSize KB'dir; Node'un process.memoryUsage().rss
 * değeriyle aynı ölçüdür.
 */
ipcMain.handle('tukaka:memory', (event) => {
  if (!senderWindow(event)) return [];
  return app.getAppMetrics().map((metric) => ({
    pid: metric.pid,
    type: metric.type,
    name: metric.serviceName || metric.name || null,
    workingSetBytes: (metric.memory?.workingSetSize ?? 0) * 1024,
  }));
});

ipcMain.on('tukaka:set-theme', (event, theme) => {
  const window = senderWindow(event);
  const colors = TITLE_BAR_THEMES[theme];

  if (!window || !colors) return;

  window.setBackgroundColor(theme === 'light' ? '#e8e9ed' : '#111318');

  if (usesCustomTitleBar) {
    window.setTitleBarOverlay({ ...colors, height: TITLE_BAR_HEIGHT });
  }
});

function isAllowedNavigation(url) {
  return isProduction ? url.startsWith(`${APP_ORIGIN}/`) : url.startsWith(DEV_WEB_URL);
}

/**
 * Geliştirmede uygulama ikonu (paketlenmiş uygulamada electron-builder ikonu
 * uygulamanın kendisine gömer).
 */
const DEV_ICON = path.join(__dirname, '..', 'build-resources', 'icon.png');
const devIcon = !app.isPackaged && fs.existsSync(DEV_ICON) ? DEV_ICON : undefined;

function createWindow() {
  mainWindow = new BrowserWindow({
    ...(devIcon && process.platform !== 'darwin' && { icon: devIcon }),
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: '#111318',
    title: 'TUKAKA Database Studio',
    show: false,
    // Başlık çubuğu arayüzde çizilir (menü + uygulama teması). Windows/Linux'ta
    // pencere düğmeleri sistemin, renkleri temadan gelir; macOS'ta trafik ışıkları kalır.
    titleBarStyle: 'hidden',
    ...(usesCustomTitleBar
      ? { titleBarOverlay: { ...TITLE_BAR_THEMES.dark, height: TITLE_BAR_HEIGHT } }
      : { trafficLightPosition: { x: 14, y: 13 } }),

    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments: [
        `--tukaka-session-token=${sessionToken}`,
        `--tukaka-service-url=${serviceUrl}`,
      ],
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow?.show());

  // Harici bağlantılar varsayılan tarayıcıda açılır; yeni pencere açılmaz.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }

    return { action: 'deny' };
  });

  // Arayüz commit edilmemiş transaction varken kapanmayı (beforeunload) engeller:
  // kullanıcıya sorulur, onaylarsa kapanır ve servis değişiklikleri geri alır.
  mainWindow.webContents.on('will-prevent-unload', (event) => {
    const choice = dialog.showMessageBoxSync(mainWindow, {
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

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedNavigation(url)) {
      event.preventDefault();
    }
  });

  if (isProduction) {
    void mainWindow.loadURL(`${APP_ORIGIN}/index.html`);
  } else {
    void mainWindow.loadURL(DEV_WEB_URL);
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// ---------------------------------------------------------------------------
// Uygulama yaşam döngüsü
// ---------------------------------------------------------------------------

// Aynı anda tek örnek: ikinci açılış mevcut pencereyi öne getirir.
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

      // Windows/Linux'ta menü arayüzdeki başlık çubuğunda; yerel menü çubuğu kaldırılır.
      // macOS'ta varsayılan (sistem) menü kalır.
      if (usesCustomTitleBar) {
        Menu.setApplicationMenu(null);
      }

      if (devIcon && process.platform === 'darwin') {
        app.dock?.setIcon(devIcon);
      }

      serviceUrl = isProduction
        ? await startBundledService()
        : await startDevService();

      createWindow();

      app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
          createWindow();
        }
      });
    } catch (error) {
      console.error(error);
      dialog.showErrorBox('TUKAKA Startup Error', error.message);
      app.quit();
    }
  });
}

// Çıkışta servis düzgünce kapatılana kadar beklenir, sonra uygulama kapanır.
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

// Terminalde Ctrl+C (geliştirme) ya da sistemden kapatma: aynı düzgün çıkış.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => app.quit());
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
