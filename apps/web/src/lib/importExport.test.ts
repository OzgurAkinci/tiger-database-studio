import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { DatabaseColumn } from '@tiger-database-studio/contracts';

import { autoMap, batchSize, columnFamily, convertValue, guessDecimalComma } from './importData.ts';
import { serializer } from './streamExport.ts';
import { dateStyles, detectDelimiter, excelDate, parseCsv, parseSheet, readXlsx } from './tabularFile.ts';
import { toXlsx } from './xlsx.ts';

const column = (name: string, dataType = 'text'): DatabaseColumn => ({
  name,
  dataType,
  nullable: true,
  defaultValue: null,
  isPrimaryKey: false,
  isForeignKey: false,
  position: 1,
});

const options = { emptyAsNull: true, decimalComma: false };

describe('CSV parsing', () => {
  it('handles quotes, escaped quotes, newlines in fields and CRLF', () => {
    assert.deepEqual(parseCsv('a,b\r\n"x, y","say ""hi"""\r\n"multi\nline",\n\n', ','), [
      ['a', 'b'],
      ['x, y', 'say "hi"'],
      ['multi\nline', ''],
    ]);
  });

  it('detects the delimiter', () => {
    assert.equal(detectDelimiter('ad;soyad;yaş\nAli;Veli;3\n'), ';');
    assert.equal(detectDelimiter('a\tb\n1\t2\n'), '\t');
    assert.equal(detectDelimiter('"a,b";c\n"1,2";3\n'), ';');
  });
});

describe('XLSX reading', () => {
  it('reads back a workbook written by the exporter (stored entries)', async () => {
    const bytes = toXlsx(['id', 'name'], [{ id: 1, name: 'Çağrı & Ömer' }, { id: 2, name: null }], 'Data');
    const sheets = await readXlsx(bytes);
    assert.equal(sheets[0].name, 'Data');
    assert.deepEqual(sheets[0].rows, [['id', 'name'], [1, 'Çağrı & Ömer'], [2]]);
  });

  it('parses shared strings, booleans, gaps and date styles', () => {
    const styles =
      '<numFmts><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/><numFmt numFmtId="165" formatCode="&quot;Total&quot; 0"/></numFmts>' +
      '<cellXfs count="4"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="165"/></cellXfs>';
    const dates = dateStyles(styles);
    assert.deepEqual([...dates].sort(), [1, 2]);

    const xml =
      '<sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="b"><v>1</v></c></row>' +
      '<row r="3"><c r="A3" s="1"><v>45292</v></c><c r="B3" s="3"><v>7</v></c><c r="C3" t="inlineStr"><is><t>x&lt;y</t></is></c></row></sheetData>';
    assert.deepEqual(parseSheet(xml, ['Ad'], dates), [
      ['Ad', null, true],
      [],
      ['2024-01-01', 7, 'x<y'],
    ]);
    assert.equal(excelDate(45292.5), '2024-01-01 12:00:00');
  });
});

describe('import mapping and conversion', () => {
  it('maps columns by name, loosely, or by position without a header', () => {
    const columns = [column('id'), column('first_name'), column('şehir')];
    assert.deepEqual(autoMap(['First Name', 'ID', 'Sehir'], columns, true), [1, 0, 2]);
    assert.deepEqual(autoMap(['a', 'b'], columns, false), [0, 1, null]);
  });

  it('classifies column types', () => {
    assert.equal(columnFamily('integer'), 'number');
    assert.equal(columnFamily('NUMBER(10,2)'), 'number');
    assert.equal(columnFamily('tinyint(1)'), 'boolean');
    assert.equal(columnFamily('timestamp with time zone'), 'date');
    assert.equal(columnFamily('interval'), 'text');
    assert.equal(columnFamily('varchar(20)'), 'text');
  });

  it('converts values for the target type', () => {
    const number = column('n', 'numeric');
    assert.deepEqual(convertValue(' 1,234.5 ', number, options), { value: 1234.5 });
    assert.deepEqual(convertValue('1.234,5', number, { ...options, decimalComma: true }), { value: 1234.5 });
    assert.deepEqual(convertValue('9007199254740993', number, options), { value: '9007199254740993' });
    assert.deepEqual(convertValue('0.1000000000000000055511', number, options), { value: '0.1000000000000000055511' });
    assert.equal(convertValue('abc', number, options).problem, '"abc" is not a number');
    assert.deepEqual(convertValue('', number, { ...options, emptyAsNull: false }), { value: null });
    assert.deepEqual(convertValue('Evet', column('b', 'boolean'), options), { value: true });
    assert.deepEqual(convertValue('', column('t'), { ...options, emptyAsNull: false }), { value: '' });
    assert.deepEqual(convertValue(12, column('t'), options), { value: '12' });
  });

  it('guesses the decimal separator and batch size', () => {
    assert.equal(guessDecimalComma([['1.234,50', '3,5']]), true);
    assert.equal(guessDecimalComma([['3.5', '1,234']]), false);
    assert.equal(batchSize(5), 2000);
    assert.equal(batchSize(100), 500);
  });
});

describe('streaming export', () => {
  it('writes CSV and JSON pages that join into one valid file', () => {
    const columns = ['id', 'name'];
    const csv = serializer('csv');
    const text =
      csv.start(columns) +
      csv.rows(columns, [{ id: 1, name: 'a,b' }], true) +
      csv.rows(columns, [{ id: 2, name: null }], false) +
      csv.end();
    assert.equal(text, '\uFEFFid,name\r\n1,"a,b"\r\n2,\r\n');

    const json = serializer('json');
    const body =
      json.start(columns) +
      json.rows(columns, [{ id: 1, name: 'x' }, { id: 2 }], true) +
      json.rows(columns, [{ id: 3, name: 'z' }], false) +
      json.end();
    assert.deepEqual(JSON.parse(body), [
      { id: 1, name: 'x' },
      { id: 2, name: null },
      { id: 3, name: 'z' },
    ]);
  });
});
