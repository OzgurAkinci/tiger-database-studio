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
    /** Electron process type: Browser (main), Tab (UI), GPU, Utility …; Child for other descendants (Windows). */
    type: string;
    name: string | null;
    /** Physical memory including pages shared with other processes (DLLs). */
    workingSetBytes: number;
    /** Private working set: physical memory the process holds alone (Windows); null if unknown. */
    privateBytes: number | null;
  }

  /**
   * App update state (apps/desktop/src/updater.cjs). mode 'auto' downloads and
   * installs; 'manual' only links to the release page; 'disabled' in development.
   */
  interface DesktopUpdateState {
    mode: 'auto' | 'manual' | 'disabled';
    status:
      | 'disabled'
      | 'idle'
      | 'checking'
      | 'not-available'
      | 'available'
      | 'downloading'
      | 'downloaded'
      | 'error';
    currentVersion: string;
    /** Newest version, once found. */
    version?: string;
    releaseUrl?: string;
    /** Download progress, 0–100. */
    progress?: number;
    error?: string;
  }

  /** SQL script file read from disk. */
  interface DesktopSqlFile {
    filePath: string;
    name: string;
    bytes: Uint8Array;
  }

  interface DesktopSavedFile {
    filePath: string;
    name: string;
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
      /** SQL script files on disk; the dialogs open in `directory` (else Documents). */
      files?: {
        open: (options?: { directory?: string | null }) => Promise<DesktopSqlFile | null>;
        read: (filePath: string) => Promise<DesktopSqlFile | null>;
        saveAs: (options: {
          suggestedName: string;
          text: string;
          directory?: string | null;
          bom?: boolean;
        }) => Promise<DesktopSavedFile | null>;
        /** Writes back to a file picked earlier (or an existing script file). */
        save: (options: { filePath: string; text: string; bom?: boolean }) => Promise<DesktopSavedFile>;
        /** Renames the file in its folder (adds .sql when there is no script extension). */
        rename: (options: { filePath: string; name: string }) => Promise<DesktopSavedFile>;
        reveal: (filePath: string) => Promise<void>;
        pathFor: (file: File) => string | null;
      };
      /** Window command from the title bar menu. */
      windowCommand?: (command: DesktopWindowCommand) => Promise<void>;
      /** Matches the window control (minimize/maximize/close) colors to the theme. */
      setTheme?: (theme: 'dark' | 'dimmed' | 'tiger' | 'light') => void;
      /** Memory usage of the Electron processes (RAM indicator). */
      memory?: () => Promise<DesktopProcessMemory[]>;
      /** Extra app windows (tabs moved to a new window). */
      windows?: {
        /** Opens (or focuses) the window with this id, optionally at a screen point. */
        open: (id: string, position?: { x: number; y: number }) => Promise<void>;
        /** Ids of the extra windows that are open. */
        list: () => Promise<string[]>;
        /** Main window: an extra window closed. Returns a function that stops listening. */
        onClosed: (listener: (id: string) => void) => () => void;
      };
      /** App updates from GitHub Releases. */
      updates?: {
        getState: () => Promise<DesktopUpdateState>;
        check: () => Promise<DesktopUpdateState>;
        download: () => Promise<DesktopUpdateState>;
        install: () => Promise<void>;
        openReleases: () => Promise<void>;
        onState: (listener: (state: DesktopUpdateState) => void) => () => void;
      };
    };
  }
}
