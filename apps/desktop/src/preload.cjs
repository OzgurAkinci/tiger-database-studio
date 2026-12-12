
const { contextBridge, ipcRenderer, webUtils } = require('electron');

function readArgument(name) {
  const prefix = `--${name}=`;
  const value = process.argv
    .find((arg) => arg.startsWith(prefix))
    ?.slice(prefix.length);

  return value && value !== 'null' ? value : null;
}

contextBridge.exposeInMainWorld('desktopAPI', {
  isDesktop: true,
  platform: process.platform,
  sessionToken: readArgument('tiger-session-token'),
  serviceUrl: readArgument('tiger-service-url'),
  /** kind: 'sqlite' | 'sqlite-new' | 'ssh-key'; returns null if cancelled. */
  selectFile: (kind) => ipcRenderer.invoke('tiger:select-file', kind),
  /** SQL script files on disk (open / save / save as, remembered per tab). */
  files: {
    open: (options) => ipcRenderer.invoke('tiger:sql-open', options ?? {}),
    /** Reads a file dropped on the window (by its path). */
    read: (filePath) => ipcRenderer.invoke('tiger:sql-read', filePath),
    saveAs: (options) => ipcRenderer.invoke('tiger:sql-save-as', options),
    save: (options) => ipcRenderer.invoke('tiger:sql-save', options),
    rename: (options) => ipcRenderer.invoke('tiger:sql-rename', options),
    reveal: (filePath) => ipcRenderer.invoke('tiger:sql-reveal', filePath),
    /** Path of a dropped File object (empty when it has none). */
    pathFor: (file) => {
      try {
        return webUtils.getPathForFile(file) || null;
      } catch {
        return null;
      }
    },
  },
  /** Window command from the menu (copy, reload, zoomIn, minimize, quit …). */
  windowCommand: (command) => ipcRenderer.invoke('tiger:window-command', command),
  /** Matches the title bar button colors to the theme. */
  setTheme: (theme) => ipcRenderer.send('tiger:set-theme', theme),
  /** Memory usage of the Electron processes. */
  memory: () => ipcRenderer.invoke('tiger:memory'),
  /** App updates from GitHub Releases (see updater.cjs). */
  updates: {
    getState: () => ipcRenderer.invoke('tiger:update-state'),
    check: () => ipcRenderer.invoke('tiger:update-check'),
    /** Downloads the update, or opens the release page when it cannot be installed automatically. */
    download: () => ipcRenderer.invoke('tiger:update-download'),
    /** Restarts into the downloaded update. */
    install: () => ipcRenderer.invoke('tiger:update-install'),
    openReleases: () => ipcRenderer.invoke('tiger:update-open-releases'),
    /** Returns a function that stops listening. */
    onState: (listener) => {
      const handler = (_event, state) => listener(state);
      ipcRenderer.on('tiger:update-state', handler);
      return () => ipcRenderer.removeListener('tiger:update-state', handler);
    },
  },
});
