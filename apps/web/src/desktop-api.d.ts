export {};

declare global {
  type DesktopWindowCommand =
    | 'undo'
    | 'redo'
    | 'cut'
    | 'copy'
    | 'paste'
    | 'selectAll'
    | 'reload'
    | 'toggleDevTools'
    | 'zoomIn'
    | 'zoomOut'
    | 'resetZoom'
    | 'toggleFullScreen'
    | 'minimize'
    | 'toggleMaximize'
    | 'close'
    | 'quit';

  interface DesktopProcessMemory {
    pid: number;
    /** Electron process type: Browser (main), Tab (UI), GPU, Utility … */
    type: string;
    name: string | null;
    workingSetBytes: number;
  }

  /** Root package.json version (vite.config.ts `define`). */
  const __APP_VERSION__: string;

  interface Window {
    /**
     * Provided by the Electron preload script; undefined when running in a browser.
     */
    desktopAPI?: {
      isDesktop: boolean;
      platform: string;
      sessionToken: string | null;
      /** Local service address (e.g. http://127.0.0.1:53124); the default is used if absent. */
      serviceUrl: string | null;
      /** Native file picker; null if cancelled. */
      selectFile?: (kind: 'sqlite' | 'sqlite-new' | 'ssh-key') => Promise<string | null>;
      /** Window command from the title bar menu. */
      windowCommand?: (command: DesktopWindowCommand) => Promise<void>;
      /** Matches the window control (minimize/maximize/close) colors to the theme. */
      setTheme?: (theme: 'dark' | 'light') => void;
      /** Memory usage of the Electron processes (RAM indicator). */
      memory?: () => Promise<DesktopProcessMemory[]>;
    };
  }
}
