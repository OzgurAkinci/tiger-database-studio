/**
 * localStorage access; fails silently in private windows or when storage is
 * blocked.
 */
export function readStorage<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

export function writeStorage(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore.
  }
}

/** Writes already serialized JSON. */
export function writeStorageText(key: string, text: string): void {
  try {
    window.localStorage.setItem(key, text);
  } catch {
    // Ignore.
  }
}
