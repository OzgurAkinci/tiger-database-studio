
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
  sessionToken: readArgument('tiger-session-token'),
  serviceUrl: readArgument('tiger-service-url'),
  /** kind: 'sqlite' | 'sqlite-new' | 'ssh-key'; returns null if cancelled. */
  selectFile: (kind) => ipcRenderer.invoke('tiger:select-file', kind),
  /** Window command from the menu (copy, reload, zoomIn, minimize, quit …). */
  windowCommand: (command) => ipcRenderer.invoke('tiger:window-command', command),
  /** Matches the title bar button colors to the theme. */
  setTheme: (theme) => ipcRenderer.send('tiger:set-theme', theme),
  /** Memory usage of the Electron processes. */
  memory: () => ipcRenderer.invoke('tiger:memory'),
});
