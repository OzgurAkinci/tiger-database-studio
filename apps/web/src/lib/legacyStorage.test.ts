import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { migrateLegacyStorage } from './legacyStorage.ts';

function memoryStorage(entries: Record<string, string>): Storage {
  const data = new Map(Object.entries(entries));
  return {
    get length() {
      return data.size;
    },
    key: (index) => [...data.keys()][index] ?? null,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
    clear: () => data.clear(),
  };
}

describe('migrateLegacyStorage', () => {
  it('moves tukaka.* keys to tiger.* without overwriting newer values', () => {
    const storage = memoryStorage({
      'tukaka.settings': '{"theme":"light"}',
      'tukaka.layout': 'old',
      'tiger.layout': 'new',
      other: 'x',
    });
    migrateLegacyStorage(storage);
    assert.equal(storage.getItem('tiger.settings'), '{"theme":"light"}');
    assert.equal(storage.getItem('tiger.layout'), 'new');
    assert.equal(storage.getItem('tukaka.settings'), null);
    assert.equal(storage.getItem('tukaka.layout'), null);
    assert.equal(storage.getItem('other'), 'x');
  });
});
