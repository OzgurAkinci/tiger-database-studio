import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  guessTableName,
  sqlLiteral,
  toCsvText,
  toInsertStatements,
  toJsonText,
  toMarkdown,
} from './resultFormats.ts';
import {
  codeMirrorKey,
  normalizeShortcut,
  normalizeShortcutOverrides,
  shortcutConflicts,
  shortcutFromEvent,
} from './shortcuts.ts';
import { DEFAULT_SNIPPETS, findSnippet, normalizeSnippets, snippetPreview } from './snippets.ts';
import { columnName, crc32, sheetXml, toXlsx } from './xlsx.ts';

const rows = [
  { id: 1, name: "O'Brien", active: true, note: null },
  { id: 2, name: 'a|b\nc', active: false, note: { x: 1 } },
];
const columns = ['id', 'name', 'active', 'note'];

describe('result formats', () => {
  it('writes INSERT statements per database', () => {
    assert.equal(
      toInsertStatements('public.users', columns, rows.slice(0, 1), 'postgresql'),
      `INSERT INTO "public"."users" ("id", "name", "active", "note") VALUES (1, 'O''Brien', TRUE, NULL);`,
    );
    assert.match(toInsertStatements('users', ['id'], rows, 'mysql'), /^INSERT INTO `users` \(`id`\)/);
    assert.match(toInsertStatements('dbo.users', ['active'], rows, 'mssql'), /\[dbo\]\.\[users\].*VALUES \(1\)/);
  });

  it('formats literals', () => {
    assert.equal(sqlLiteral({ type: 'Buffer', data: [1, 255] }, 'postgresql'), "'\\x01ff'");
    assert.equal(sqlLiteral({ type: 'Buffer', data: [1, 255] }, 'mssql'), '0x01ff');
    assert.equal(sqlLiteral('a\\b', 'mysql'), "'a\\\\b'");
    assert.equal(sqlLiteral({ a: 1 }, 'sqlite'), `'{"a":1}'`);
  });

  it('writes Markdown, JSON and CSV', () => {
    const markdown = toMarkdown(columns, rows).split('\n');
    assert.equal(markdown[0], '| id | name | active | note |');
    assert.equal(markdown[1], '| ---: | --- | --- | --- |');
    assert.equal(markdown[3], '| 2 | a\\|b<br>c | false | {"x":1} |');
    assert.deepEqual(JSON.parse(toJsonText(['id', 'note'], rows)), [
      { id: 1, note: null },
      { id: 2, note: { x: 1 } },
    ]);
    assert.equal(toCsvText(['id', 'name'], rows), 'id,name\r\n1,O\'Brien\r\n2,"a|b\nc"');
  });

  it('guesses the table of simple queries', () => {
    assert.equal(guessTableName('SELECT * FROM public.users WHERE id = 1'), 'public.users');
    assert.equal(guessTableName('select a from "My Table" t'), '"My Table"');
    assert.equal(guessTableName('SELECT * FROM a, b'), null);
    assert.equal(guessTableName('SELECT * FROM a JOIN b ON a.id = b.id'), null);
    assert.equal(guessTableName('SELECT 1'), null);
  });
});

describe('xlsx', () => {
  it('computes CRC-32 and column names', () => {
    assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
    assert.deepEqual([0, 25, 26, 701, 702].map(columnName), ['A', 'Z', 'AA', 'ZZ', 'AAA']);
  });

  it('writes cells by type', () => {
    const xml = sheetXml(['n', 't'], [{ n: 5, t: 'a<b & "c"\u0001' }, { n: null, t: true }]);
    assert.match(xml, /<c r="A2"><v>5<\/v><\/c>/);
    assert.match(xml, /<t xml:space="preserve">a&lt;b &amp; "c"<\/t>/);
    assert.match(xml, /<c r="B3" t="b"><v>1<\/v><\/c>/);
    assert.doesNotMatch(xml, /r="A3"/);
    assert.match(xml, /<dimension ref="A1:B3"\/>/);
  });

  it('builds a zip archive', () => {
    const file = toXlsx(['a'], [{ a: 1 }]);
    const view = new DataView(file.buffer);
    assert.equal(view.getUint32(0, true), 0x04034b50);
    // End record: 6 files in the central directory.
    assert.equal(view.getUint32(file.length - 22, true), 0x06054b50);
    assert.equal(view.getUint16(file.length - 22 + 10, true), 6);
  });
});

describe('shortcuts', () => {
  it('normalizes shortcuts', () => {
    assert.equal(normalizeShortcut('ctrl + shift + p'), 'Ctrl+Shift+P');
    assert.equal(normalizeShortcut('Alt+Ctrl+Enter'), 'Ctrl+Alt+Enter');
    assert.equal(normalizeShortcut('Cmd+K'), 'Ctrl+K');
    assert.equal(normalizeShortcut('F5'), 'F5');
    assert.equal(normalizeShortcut('Ctrl++'), 'Ctrl++');
    assert.equal(normalizeShortcut('P'), null);
    assert.equal(normalizeShortcut('Ctrl+Shift'), null);
    assert.equal(normalizeShortcut(''), '');
  });

  it('reads keyboard events', () => {
    const event = { key: 'ƒ', code: 'KeyF', ctrlKey: false, metaKey: false, shiftKey: true, altKey: true };
    assert.equal(shortcutFromEvent(event, false), 'Shift+Alt+F');
    assert.equal(shortcutFromEvent({ ...event, key: 'Shift', code: 'ShiftLeft' }, false), null);
    // The backslash key by position (Turkish Q types "," there without AltGr).
    const backslash = { key: ',', code: 'Backslash', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false };
    assert.equal(shortcutFromEvent(backslash, false), 'Ctrl+\\');
    assert.equal(
      shortcutFromEvent({ key: 'Enter', code: 'Enter', ctrlKey: false, metaKey: true, shiftKey: false, altKey: false }, true),
      'Ctrl+Enter',
    );
  });

  it('converts to CodeMirror keys and finds conflicts', () => {
    assert.equal(codeMirrorKey('Ctrl+Shift+Enter'), 'Mod-Shift-Enter');
    assert.equal(codeMirrorKey('Shift+Alt+F'), 'Shift-Alt-f');
    assert.equal(codeMirrorKey(''), null);
    assert.equal(normalizeShortcut('tab'), 'Tab');
    assert.equal(normalizeShortcut('shift+tab'), 'Shift+Tab');
    assert.equal(normalizeShortcut('Q'), null);
    assert.equal(codeMirrorKey('Shift+Tab'), 'Shift-Tab');
    assert.deepEqual(normalizeShortcutOverrides({ runQuery: 'Ctrl+Enter', newQuery: 'ctrl+n', bogus: 'Ctrl+X' }), {
      newQuery: 'Ctrl+N',
    });
    assert.deepEqual([...shortcutConflicts({ newQuery: 'Ctrl+W' }).values()], [['newQuery', 'closeTab']]);
  });
});

describe('snippets', () => {
  it('keeps valid, unique snippets', () => {
    assert.equal(normalizeSnippets(undefined), DEFAULT_SNIPPETS);
    assert.deepEqual(
      normalizeSnippets([
        { trigger: 'a', body: 'SELECT 1' },
        { trigger: 'A', body: 'SELECT 2' },
        { trigger: '1x', body: 'x' },
        { trigger: 'b', body: '  ' },
      ]),
      [{ trigger: 'a', body: 'SELECT 1', description: '' }],
    );
  });

  it('finds and previews snippets', () => {
    assert.equal(findSnippet(DEFAULT_SNIPPETS, 'SEL')?.body, 'SELECT * FROM ${}');
    assert.equal(snippetPreview('UPDATE ${table} SET ${1:col} = ${}'), 'UPDATE table SET col = ');
  });
});
