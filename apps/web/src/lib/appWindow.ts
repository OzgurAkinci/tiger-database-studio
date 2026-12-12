/**
 * Extra windows: a tab moved to a new window opens the app with `?window=<id>`.
 * Each window keeps its tabs under its own storage key. When an extra window
 * closes, the main window takes its tabs back, so nothing is lost; tabs of
 * windows that were open when the app quit come back on the next start.
 */

const WINDOW_ID_PATTERN = /^[a-z0-9-]{1,64}$/i;
const MAIN_KEY = 'tiger.workspace';
const WINDOW_KEY_PREFIX = 'tiger.workspace.window.';
const HEARTBEAT_PREFIX = 'tiger.window.alive.';
/** Browser only: a window whose heartbeat is older than this is considered closed. */
const HEARTBEAT_STALE_MS = 3 * 60_000;
const HEARTBEAT_MS = 10_000;

function readWindowId(): string | null {
  try {
    const id = new URLSearchParams(window.location.search).get('window');
    return id && WINDOW_ID_PATTERN.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** Id of this window; null in the main window. */
export const WINDOW_ID = readWindowId();
export const isExtraWindow = WINDOW_ID !== null;

/** Storage key of a window's tabs. */
export const workspaceKey = (id: string | null = WINDOW_ID) => (id ? `${WINDOW_KEY_PREFIX}${id}` : MAIN_KEY);

export const newWindowId = () => crypto.randomUUID();

/** Ids of extra windows that have stored tabs. */
export function storedWindowIds(): string[] {
  const ids: string[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(WINDOW_KEY_PREFIX)) {
        const id = key.slice(WINDOW_KEY_PREFIX.length);
        if (WINDOW_ID_PATTERN.test(id)) ids.push(id);
      }
    }
  } catch {
    // Storage blocked.
  }
  return ids;
}

/** Takes the stored tabs of a window (the key is removed). */
export function takeWindowTabs<T>(id: string): T | null {
  try {
    const raw = localStorage.getItem(workspaceKey(id));
    localStorage.removeItem(workspaceKey(id));
    localStorage.removeItem(`${HEARTBEAT_PREFIX}${id}`);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

/** Browser windows opened from this page (Electron reports closes itself). */
const browserWindows = new Map<string, Window>();

/** Opens an extra window for the given id; `position` is a screen point (where a tab was dropped). */
export async function openAppWindow(id: string, position?: { x: number; y: number }): Promise<boolean> {
  const desktop = window.desktopAPI?.windows;
  if (desktop) {
    await desktop.open(id, position);
    return true;
  }
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('window', id);
  const features = ['popup', 'width=1100', 'height=760'];
  if (position) features.push(`left=${Math.round(position.x - 120)}`, `top=${Math.round(position.y - 20)}`);
  const opened = window.open(url.toString(), `tiger-${id}`, features.join(','));
  if (!opened) return false;
  browserWindows.set(id, opened);
  return true;
}

/**
 * Main window: calls `onClosed` with the id of every extra window that closed
 * (and, at start, of windows that are no longer open). Returns a stop function.
 */
export function watchExtraWindows(onClosed: (id: string) => void): () => void {
  const desktop = window.desktopAPI?.windows;
  if (desktop) {
    void desktop.list().then((open) => {
      for (const id of storedWindowIds()) if (!open.includes(id)) onClosed(id);
    });
    return desktop.onClosed(onClosed);
  }

  const check = () => {
    for (const [id, opened] of browserWindows) {
      if (opened.closed) {
        browserWindows.delete(id);
        onClosed(id);
      }
    }
    // Windows not opened from this page (it was reloaded): closed once their heartbeat is stale.
    for (const id of storedWindowIds()) {
      if (browserWindows.has(id)) continue;
      const beat = Number(localStorage.getItem(`${HEARTBEAT_PREFIX}${id}`) ?? 0);
      if (Date.now() - beat > HEARTBEAT_STALE_MS) onClosed(id);
    }
  };
  check();
  const timer = window.setInterval(check, 1000);
  return () => window.clearInterval(timer);
}

/** Extra window in a browser: tells the main window it is still open. */
export function startHeartbeat(): () => void {
  if (!WINDOW_ID || window.desktopAPI?.windows) return () => undefined;
  const beat = () => {
    try {
      localStorage.setItem(`${HEARTBEAT_PREFIX}${WINDOW_ID}`, String(Date.now()));
    } catch {
      // Ignore.
    }
  };
  beat();
  const timer = window.setInterval(beat, HEARTBEAT_MS);
  return () => window.clearInterval(timer);
}
