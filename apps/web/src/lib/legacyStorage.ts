/**
 * The app was called TUKAKA before it became Tiger Database Studio. Its saved
 * settings, tabs and layout used `tukaka.*` keys; they are copied to `tiger.*`
 * once. Imported first in main.tsx, before any module reads localStorage.
 */
const LEGACY_PREFIX = 'tukaka.';
const PREFIX = 'tiger.';

export function migrateLegacyStorage(storage: Storage): void {
  const legacyKeys: string[] = [];
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (key?.startsWith(LEGACY_PREFIX)) legacyKeys.push(key);
  }
  for (const key of legacyKeys) {
    const next = PREFIX + key.slice(LEGACY_PREFIX.length);
    const value = storage.getItem(key);
    if (storage.getItem(next) === null && value !== null) storage.setItem(next, value);
    storage.removeItem(key);
  }
}

if (typeof localStorage !== 'undefined') {
  try {
    migrateLegacyStorage(localStorage);
  } catch {
    // Storage unavailable or full: the app starts with defaults.
  }
}
