import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  binaryBytes,
  describeCell,
  hexDump,
  numericValue,
  prettyXml,
  selectionStats,
  toTsv,
} from './cellValue.ts';
import { connectionSafety } from './environments.ts';
import { DEFAULT_SETTINGS, normalizeSettings } from './settings.ts';

describe('selectionStats', () => {
  it('sums numbers, including numeric text from the database', () => {
    const stats = selectionStats([1, '2.5', null, 4, '-0.5']);
    assert.equal(stats.cells, 5);
    assert.equal(stats.count, 4);
    assert.equal(stats.numeric, 4);
    assert.equal(stats.sum, 7);
    assert.equal(stats.avg, 1.75);
    assert.equal(stats.min, -0.5);
    assert.equal(stats.max, 4);
  });

  it('uses text min/max and skips sums for text', () => {
    const stats = selectionStats(['pear', 'apple', 'pear', null]);
    assert.equal(stats.count, 3);
    assert.equal(stats.distinct, 2);
    assert.equal(stats.sum, null);
    assert.equal(stats.min, 'apple');
    assert.equal(stats.max, 'pear');
  });

  it('reports a sum but no min/max for mixed values', () => {
    const stats = selectionStats([1, 'a', 2]);
    assert.equal(stats.sum, 3);
    assert.equal(stats.min, null);
  });

  it('does not treat codes like 0x1F or dates as numbers', () => {
    assert.equal(numericValue('0x1F'), null);
    assert.equal(numericValue('2024-01-02'), null);
    assert.equal(numericValue(' 42 '), 42);
  });
});

describe('toTsv', () => {
  it('quotes fields with tabs, newlines and quotes and leaves NULL empty', () => {
    const rows = [
      { a: 1, b: 'x\ty' },
      { a: null, b: 'say "hi"\nbye' },
    ];
    assert.equal(toTsv(rows, ['a', 'b']), '1\t"x\ty"\n\t"say ""hi""\nbye"');
    assert.equal(toTsv(rows.slice(0, 1), ['a'], true), 'a\n1');
    assert.equal(toTsv([{ b: { type: 'Buffer', data: [0xca, 0xfe] } }], ['b']), '0xCAFE');
  });
});

describe('describeCell', () => {
  it('pretty-prints JSON text and objects', () => {
    const detail = describeCell('{"a":[1,2]}');
    assert.equal(detail.kind, 'json');
    assert.equal(detail.text, '{\n  "a": [\n    1,\n    2\n  ]\n}');
    assert.equal(describeCell({ b: true }).kind, 'json');
  });

  it('indents XML', () => {
    assert.equal(describeCell('<a><b>1</b><c/></a>').kind, 'xml');
    assert.equal(prettyXml('<a><b>1</b><c/></a>'), '<a>\n  <b>1</b>\n  <c/>\n</a>');
  });

  it('recognises binary values and images', () => {
    const png = { type: 'Buffer', data: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a] };
    const detail = describeCell(png);
    assert.equal(detail.kind, 'binary');
    assert.equal(detail.imageMime, 'image/png');
    assert.equal(detail.length, 6);
    assert.deepEqual([...binaryBytes('\\xdeadbeef')!], [0xde, 0xad, 0xbe, 0xef]);
    assert.equal(binaryBytes('0xABC'), null);
    assert.match(hexDump(Uint8Array.from([0x41, 0x00])), /^00000000 {2}41 00 +A\.$/);
  });

  it('keeps plain text and counts lines', () => {
    const detail = describeCell('line 1\nline 2');
    assert.equal(detail.kind, 'text');
    assert.equal(detail.lines, 2);
    assert.equal(describeCell(null).kind, 'null');
  });
});

describe('connectionSafety', () => {
  it('reads the environment and read-only flag', () => {
    const safety = connectionSafety({ options_json: '{"environment":"production","readOnly":true}' });
    assert.equal(safety.info?.short, 'PROD');
    assert.equal(safety.readOnly, true);
    assert.equal(connectionSafety({ options_json: '{"environment":"moon"}' }).info, null);
    assert.equal(connectionSafety({ options_json: 'oops' }).readOnly, false);
  });
});

describe('format settings', () => {
  it('fills defaults and repairs bad values', () => {
    assert.deepEqual(normalizeSettings({}).format, DEFAULT_SETTINGS.format);
    const format = normalizeSettings({
      format: { keywordCase: 'lower', indentStyle: 'diagonal', expressionWidth: 5000, denseOperators: true },
    }).format;
    assert.equal(format.keywordCase, 'lower');
    assert.equal(format.indentStyle, 'standard');
    assert.equal(format.expressionWidth, 200);
    assert.equal(format.denseOperators, true);
  });
});
