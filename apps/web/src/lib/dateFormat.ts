/**
 * Display format of dates and times in result grids. Only the display changes:
 * copying, exporting and editing use the database value.
 *
 * Pattern tokens (case-sensitive):
 *   yyyy yy · MMMM MMM MM M · dd d · EEEE EEE · HH H (24-hour) · hh h (12-hour)
 *   mm m · ss s · SSS (milliseconds) · a (AM/PM) · XXX (+03:00)
 *   'text' in quotes is written as is; the part inside [ ] is written only
 *   when the milliseconds are non-zero (e.g. ss[.SSS]).
 */

export type DatePreset = 'iso' | 'isoMs' | 'tr' | 'eu' | 'us' | 'long' | 'raw' | 'custom';
export type DateTimeZone = 'local' | 'utc';

export interface DateDisplaySettings {
  preset: DatePreset;
  /** For `custom`: date-only values. */
  customDate: string;
  /** For `custom`: date and time. */
  customDateTime: string;
  /** Time zone used to display values with time zone information (timestamptz, Date). */
  timeZone: DateTimeZone;
}

export const DATE_PRESETS: Array<{ preset: DatePreset; label: string; date: string; dateTime: string }> = [
  { preset: 'iso', label: 'ISO (2024-05-06 14:30:00)', date: 'yyyy-MM-dd', dateTime: 'yyyy-MM-dd HH:mm:ss[.SSS]' },
  { preset: 'isoMs', label: 'ISO with milliseconds', date: 'yyyy-MM-dd', dateTime: 'yyyy-MM-dd HH:mm:ss.SSS' },
  { preset: 'tr', label: 'Turkish (06.05.2024 14:30:00)', date: 'dd.MM.yyyy', dateTime: 'dd.MM.yyyy HH:mm:ss[.SSS]' },
  { preset: 'eu', label: 'European (06/05/2024 14:30:00)', date: 'dd/MM/yyyy', dateTime: 'dd/MM/yyyy HH:mm:ss[.SSS]' },
  { preset: 'us', label: 'US (05/06/2024 2:30:00 PM)', date: 'MM/dd/yyyy', dateTime: 'MM/dd/yyyy h:mm:ss[.SSS] a' },
  { preset: 'long', label: 'Long (6 May 2024 14:30)', date: 'd MMMM yyyy', dateTime: 'd MMMM yyyy HH:mm' },
  { preset: 'raw', label: 'As returned by the database', date: '', dateTime: '' },
  { preset: 'custom', label: 'Custom…', date: '', dateTime: '' },
];

export const DEFAULT_DATE_DISPLAY: DateDisplaySettings = {
  preset: 'iso',
  customDate: 'dd.MM.yyyy',
  customDateTime: 'dd.MM.yyyy HH:mm:ss',
  timeZone: 'local',
};

export interface Temporal {
  kind: 'date' | 'datetime';
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  ms: number;
  /** UTC offset of the displayed time (minutes); null for values without a time zone. */
  offset: number | null;
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?\s?(Z|[+-]\d{2}(?::?\d{2})?)?$/;

function fromInstant(time: number, timeZone: DateTimeZone): Temporal | null {
  if (!Number.isFinite(time)) return null;
  const date = new Date(time);
  const utc = timeZone === 'utc';
  return {
    kind: 'datetime',
    year: utc ? date.getUTCFullYear() : date.getFullYear(),
    month: (utc ? date.getUTCMonth() : date.getMonth()) + 1,
    day: utc ? date.getUTCDate() : date.getDate(),
    hour: utc ? date.getUTCHours() : date.getHours(),
    minute: utc ? date.getUTCMinutes() : date.getMinutes(),
    second: utc ? date.getUTCSeconds() : date.getSeconds(),
    ms: utc ? date.getUTCMilliseconds() : date.getMilliseconds(),
    offset: utc ? 0 : -date.getTimezoneOffset(),
  };
}

/**
 * Is the value a date? `Date`, `YYYY-MM-DD` and ISO date-time strings are
 * recognized. Values with a time zone are converted to the selected zone;
 * values without one are kept as stored in the database.
 */
export function parseTemporal(value: unknown, timeZone: DateTimeZone): Temporal | null {
  if (value instanceof Date) return fromInstant(value.getTime(), timeZone);
  if (typeof value !== 'string' || value.length < 10 || value.length > 40) return null;

  const dateOnly = DATE_ONLY.exec(value);
  if (dateOnly) {
    const [, y, m, d] = dateOnly;
    if (!validDate(+y, +m, +d)) return null;
    return { kind: 'date', year: +y, month: +m, day: +d, hour: 0, minute: 0, second: 0, ms: 0, offset: null };
  }

  const match = DATE_TIME.exec(value);
  if (!match) return null;
  const [, y, mo, d, h, mi, s = '0', fraction = '', zone] = match;
  if (!validDate(+y, +mo, +d) || +h > 23 || +mi > 59 || +s > 59) return null;
  const ms = fraction ? Math.floor(Number(`0.${fraction}`) * 1000) : 0;

  if (zone) {
    const normalizedZone =
      zone === 'Z' ? 'Z' : zone.length === 3 ? `${zone}:00` : zone.includes(':') ? zone : `${zone.slice(0, 3)}:${zone.slice(3)}`;
    const iso = `${y}-${mo}-${d}T${h}:${mi}:${s.padStart(2, '0')}.${String(ms).padStart(3, '0')}${normalizedZone}`;
    return fromInstant(Date.parse(iso), timeZone);
  }

  return { kind: 'datetime', year: +y, month: +mo, day: +d, hour: +h, minute: +mi, second: +s, ms, offset: null };
}

function validDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  return day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}

const TOKEN =
  /'((?:[^']|'')*)'|\[([^\]]*)\]|yyyy|yy|MMMM|MMM|MM|M|dd|d|EEEE|EEE|HH|H|hh|h|mm|m|ss|s|SSS|a|XXX/g;

const pad = (value: number, length = 2) => String(value).padStart(length, '0');

function names(kind: 'month' | 'weekday', width: 'long' | 'short', locale?: string): string[] {
  const formatter = new Intl.DateTimeFormat(locale, kind === 'month' ? { month: width, timeZone: 'UTC' } : { weekday: width, timeZone: 'UTC' });
  return kind === 'month'
    ? Array.from({ length: 12 }, (_, index) => formatter.format(Date.UTC(2021, index, 1)))
    : // 2021-01-03 is a Sunday.
      Array.from({ length: 7 }, (_, index) => formatter.format(Date.UTC(2021, 0, 3 + index)));
}

const nameCache = new Map<string, string[]>();
function cachedNames(kind: 'month' | 'weekday', width: 'long' | 'short', locale?: string): string[] {
  const key = `${kind}|${width}|${locale ?? ''}`;
  let list = nameCache.get(key);
  if (!list) {
    list = names(kind, width, locale);
    nameCache.set(key, list);
  }
  return list;
}

/** Formats a date with a pattern. */
export function formatTemporal(value: Temporal, pattern: string, locale?: string): string {
  const hour12 = value.hour % 12 || 12;
  const weekday = new Date(Date.UTC(value.year, value.month - 1, value.day)).getUTCDay();

  const replace = (text: string): string =>
    text.replace(TOKEN, (token, literal: string | undefined, optional: string | undefined) => {
      if (literal !== undefined) return literal === '' ? "'" : literal.replace(/''/g, "'");
      if (optional !== undefined) return value.ms ? replace(optional) : '';
      switch (token) {
        case 'yyyy': return pad(value.year, 4);
        case 'yy': return pad(value.year % 100);
        case 'MMMM': return cachedNames('month', 'long', locale)[value.month - 1];
        case 'MMM': return cachedNames('month', 'short', locale)[value.month - 1];
        case 'MM': return pad(value.month);
        case 'M': return String(value.month);
        case 'dd': return pad(value.day);
        case 'd': return String(value.day);
        case 'EEEE': return cachedNames('weekday', 'long', locale)[weekday];
        case 'EEE': return cachedNames('weekday', 'short', locale)[weekday];
        case 'HH': return pad(value.hour);
        case 'H': return String(value.hour);
        case 'hh': return pad(hour12);
        case 'h': return String(hour12);
        case 'mm': return pad(value.minute);
        case 'm': return String(value.minute);
        case 'ss': return pad(value.second);
        case 's': return String(value.second);
        case 'SSS': return pad(value.ms, 3);
        case 'a': return value.hour < 12 ? 'AM' : 'PM';
        case 'XXX': {
          if (value.offset === null) return '';
          if (value.offset === 0) return 'Z';
          const sign = value.offset > 0 ? '+' : '-';
          const abs = Math.abs(value.offset);
          return `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
        }
        default: return token;
      }
    });

  return replace(pattern);
}

/** Patterns to use for the settings; null for `raw`. */
export function datePatterns(settings: DateDisplaySettings): { date: string; dateTime: string } | null {
  if (settings.preset === 'raw') return null;
  if (settings.preset === 'custom') {
    const fallback = DATE_PRESETS[0];
    return {
      date: settings.customDate.trim() || fallback.date,
      dateTime: settings.customDateTime.trim() || fallback.dateTime,
    };
  }
  const preset = DATE_PRESETS.find((item) => item.preset === settings.preset) ?? DATE_PRESETS[0];
  return { date: preset.date, dateTime: preset.dateTime };
}

/**
 * Returns a function that formats a cell value for display; it returns null
 * for non-date values (the caller then uses the default display).
 */
export function dateFormatter(settings: DateDisplaySettings, locale?: string): (value: unknown) => string | null {
  const patterns = datePatterns(settings);
  if (!patterns) return () => null;
  return (value) => {
    const temporal = parseTemporal(value, settings.timeZone);
    if (!temporal) return null;
    return formatTemporal(temporal, temporal.kind === 'date' ? patterns.date : patterns.dateTime, locale);
  };
}

export function normalizeDateDisplay(raw: unknown): DateDisplaySettings {
  const source = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const d = DEFAULT_DATE_DISPLAY;
  const text = (value: unknown, fallback: string) =>
    typeof value === 'string' ? value.slice(0, 80) : fallback;
  return {
    preset: DATE_PRESETS.some((item) => item.preset === source.preset) ? (source.preset as DatePreset) : d.preset,
    customDate: text(source.customDate, d.customDate),
    customDateTime: text(source.customDateTime, d.customDateTime),
    timeZone: source.timeZone === 'utc' ? 'utc' : 'local',
  };
}
