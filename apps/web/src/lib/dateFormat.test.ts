import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { dateFormatter, formatTemporal, normalizeDateDisplay, parseTemporal } from './dateFormat.ts';

const utc = (preset: string, extra = {}) =>
  dateFormatter(normalizeDateDisplay({ preset, timeZone: 'utc', ...extra }), 'en-US');

describe('date display', () => {
  it('recognizes dates, naive timestamps and instants', () => {
    assert.equal(parseTemporal('2024-02-30', 'utc'), null);
    assert.equal(parseTemporal('hello 2024-05-06', 'utc'), null);
    assert.equal(parseTemporal('12345', 'utc'), null);
    assert.equal(parseTemporal('2024-05-06', 'utc')?.kind, 'date');
    assert.deepEqual(parseTemporal('2024-05-06 14:30:05.123456', 'local'), {
      kind: 'datetime', year: 2024, month: 5, day: 6, hour: 14, minute: 30, second: 5, ms: 123, offset: null,
    });
    // A value with a time zone is converted to UTC.
    assert.equal(parseTemporal('2024-05-06 14:30:00+03', 'utc')?.hour, 11);
    assert.equal(parseTemporal('2024-05-06T14:30:00+0530', 'utc')?.minute, 0);
    assert.equal(parseTemporal(new Date(Date.UTC(2024, 0, 1, 23)), 'utc')?.day, 1);
  });

  it('formats with presets', () => {
    assert.equal(utc('iso')('2024-05-06T14:30:05.000Z'), '2024-05-06 14:30:05');
    assert.equal(utc('iso')('2024-05-06T14:30:05.120Z'), '2024-05-06 14:30:05.120');
    assert.equal(utc('tr')('2024-05-06'), '06.05.2024');
    assert.equal(utc('us')('2024-05-06 00:05:00'), '05/06/2024 12:05:00 AM');
    assert.equal(utc('long')('2024-05-06 14:30'), '6 May 2024 14:30');
    assert.equal(utc('raw')('2024-05-06'), null);
    assert.equal(utc('iso')('not a date'), null);
    assert.equal(utc('iso')(42), null);
  });

  it('formats custom patterns with literals and optional parts', () => {
    const value = parseTemporal('2024-05-06T09:03:04.007Z', 'utc')!;
    assert.equal(formatTemporal(value, "EEEE, d MMM yy 'at' h:mm a XXX", 'en-US'), 'Monday, 6 May 24 at 9:03 AM Z');
    assert.equal(formatTemporal(value, "HH:mm:ss[.SSS] 'o''clock'", 'en-US'), "09:03:04.007 o'clock");
    const custom = utc('custom', { customDate: 'yyyy/MM/dd', customDateTime: '' });
    assert.equal(custom('2024-05-06'), '2024/05/06');
    assert.equal(custom('2024-05-06 10:00:00'), '2024-05-06 10:00:00');
  });

  it('normalizes stored settings', () => {
    assert.deepEqual(normalizeDateDisplay({ preset: 'bogus', timeZone: 'mars', customDate: 5 }), {
      preset: 'iso',
      customDate: 'dd.MM.yyyy',
      customDateTime: 'dd.MM.yyyy HH:mm:ss',
      timeZone: 'local',
    });
  });
});
