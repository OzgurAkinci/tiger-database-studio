
const { contextBridge, ipcRenderer } = require('electron');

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
  sessionToken: readArgument('tukaka-session-token'),
  serviceUrl: readArgument('tukaka-service-url'),
  /** kind: 'sqlite' | 'sqlite-new' | 'ssh-key'; returns null if cancelled. */
  selectFile: (kind) => ipcRenderer.invoke('tukaka:select-file', kind),
  /** Window command from the menu (copy, reload, zoomIn, minimize, quit …). */
  windowCommand: (command) => ipcRenderer.invoke('tukaka:window-command', command),
  /** Matches the title bar button colors to the theme. */
  setTheme: (theme) => ipcRenderer.send('tukaka:set-theme', theme),
  /** Memory usage of the Electron processes. */
  memory: () => ipcRenderer.invoke('tukaka:memory'),
});
