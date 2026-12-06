import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { decodeSqlBytes, sqlFileName } from './sqlFile.ts';

const utf8 = (text: string) => new TextEncoder().encode(text);

describe('decodeSqlBytes', () => {
  it('reads UTF-8 with and without BOM', () => {
    assert.deepEqual(decodeSqlBytes(utf8("SELECT 'Ayşe';")), { text: "SELECT 'Ayşe';", encoding: 'UTF-8' });
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8('SELECT 1;')]);
    assert.deepEqual(decodeSqlBytes(withBom), { text: 'SELECT 1;', encoding: 'UTF-8 (BOM)' });
  });

  it('reads UTF-16 LE with and without BOM', () => {
    const body = [...'SELECT ğ;'].flatMap((char) => {
      const code = char.charCodeAt(0);
      return [code & 0xff, code >> 8];
    });
    assert.deepEqual(decodeSqlBytes(new Uint8Array([0xff, 0xfe, ...body])), {
      text: 'SELECT ğ;',
      encoding: 'UTF-16 LE',
    });
    assert.equal(decodeSqlBytes(new Uint8Array(body)).text, 'SELECT ğ;');
  });

  it('falls back to Windows-1254 for Turkish text that is not UTF-8', () => {
    // "Şişli" Windows-1254'te: DE 69 FE 6C 69
    const bytes = new Uint8Array([...utf8("SELECT '"), 0xde, 0x69, 0xfe, 0x6c, 0x69, ...utf8("';")]);
    assert.deepEqual(decodeSqlBytes(bytes), { text: "SELECT 'Şişli';", encoding: 'Windows-1254' });
  });
});

describe('sqlFileName', () => {
  it('keeps extensions and adds .sql', () => {
    assert.equal(sqlFileName('query-1.sql'), 'query-1.sql');
    assert.equal(sqlFileName('Aylık rapor'), 'Aylık rapor.sql');
    assert.equal(sqlFileName('a/b:c'), 'a_b_c.sql');
  });
});
