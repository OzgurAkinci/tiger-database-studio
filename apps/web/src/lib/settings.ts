import { DEFAULT_DATE_DISPLAY, normalizeDateDisplay, type DateDisplaySettings } from './dateFormat.ts';
import { normalizeShortcutOverrides, type ShortcutOverrides } from './shortcuts.ts';
import { DEFAULT_SNIPPETS, normalizeSnippets, type Snippet } from './snippets.ts';
import type { ThemePreference } from './theme.ts';

/**
 * Application settings, stored on the device (localStorage). Flat settings of
 * older versions and invalid values are read safely by `normalizeSettings`.
 */

/** Sections whose font can be chosen separately. */
export type FontRole = 'ui' | 'editor' | 'grid' | 'code';

export type RowDensity = 'compact' | 'normal' | 'comfortable';

export interface EditorSettings {
  fontSize: number;
  lineHeight: number;
  tabSize: number;
  wordWrap: boolean;
  lineNumbers: boolean;
  highlightActiveLine: boolean;
  /** Programming ligatures (e.g. `!=` → ≠ in Fira Code). */
  ligatures: boolean;
  /** Open the suggestion list automatically while typing (otherwise Ctrl+Space). */
  autocompleteOnTyping: boolean;
}

/** Space around the text of result grid cells (px). */
export interface CellPadding {
  vertical: number;
  horizontal: number;
}

export interface ResultSettings {
  fontSize: number;
  padding: CellPadding;
  /** Text shown in NULL cells. */
  nullText: string;
  /** Display format of dates and times. */
  dates: DateDisplaySettings;
}

export type LetterCase = 'upper' | 'lower' | 'preserve';

/** SQL formatting (Shift+Alt+F) options; indentation follows the editor tab width. */
export interface FormatSettings {
  keywordCase: LetterCase;
  functionCase: LetterCase;
  dataTypeCase: LetterCase;
  /** `standard` or tabular styles that align keywords like columns. */
  indentStyle: 'standard' | 'tabularLeft' | 'tabularRight';
  /** AND/OR at the start or end of the line. */
  logicalOperatorNewline: 'before' | 'after';
  /** Parenthesized expressions stay on one line if they fit this width. */
  expressionWidth: number;
  /** Blank lines between statements. */
  linesBetweenQueries: number;
  /** No spaces around operators (`a=b`). */
  denseOperators: boolean;
  /** `;` on a separate line. */
  newlineBeforeSemicolon: boolean;
}

/**
 * Transaction mode of new query tabs: always auto-commit, always manual, or
 * manual only on connections labeled Production.
 */
export type TransactionMode = 'auto' | 'manual' | 'production';

/** Confirm UPDATE/DELETE with the affected row count. */
export type ConfirmDataChanges = 'never' | 'production' | 'always';
/** When a statement in a script fails: stop, or continue with the rest. */
export type ScriptErrorMode = 'stop' | 'continue';

export interface AppSettings {
  /** Maximum rows returned for queries run from the SQL editor. */
  maxRows: number;
  /** Query timeout (seconds). */
  timeoutSeconds: number;
  /** Data Viewer page size. */
  pageSize: number;
  /** UI theme. */
  theme: ThemePreference;
  /** Font family per section; an empty string means the default font. */
  fonts: Record<FontRole, string>;
  editor: EditorSettings;
  results: ResultSettings;
  format: FormatSettings;
  /** Ask for confirmation before UPDATE/DELETE without WHERE, DROP and TRUNCATE. */
  confirmDangerousQueries: boolean;
  confirmDataChanges: ConfirmDataChanges;
  scriptOnError: ScriptErrorMode;
  transactionMode: TransactionMode;
  /** Ask for values in queries containing :name and ?. */
  queryParameters: boolean;
  /** Current memory usage of the app in the status bar. */
  showMemoryUsage: boolean;
  snippets: Snippet[];
  /** Shortcuts that differ from the defaults ('' = disabled). */
  shortcuts: ShortcutOverrides;
}

export const DEFAULT_SETTINGS: AppSettings = {
  maxRows: 1000,
  timeoutSeconds: 30,
  pageSize: 100,
  theme: 'dark',
  fonts: { ui: '', editor: '', grid: '', code: '' },
  editor: {
    fontSize: 13,
    lineHeight: 1.8,
    tabSize: 2,
    wordWrap: true,
    lineNumbers: true,
    highlightActiveLine: true,
    ligatures: false,
    autocompleteOnTyping: true,
  },
  results: {
    fontSize: 11,
    padding: { vertical: 6, horizontal: 10 },
    nullText: 'NULL',
    dates: DEFAULT_DATE_DISPLAY,
  },
  format: {
    keywordCase: 'upper',
    functionCase: 'upper',
    dataTypeCase: 'upper',
    indentStyle: 'standard',
    logicalOperatorNewline: 'before',
    expressionWidth: 50,
    linesBetweenQueries: 1,
    denseOperators: false,
    newlineBeforeSemicolon: false,
  },
  confirmDangerousQueries: true,
  confirmDataChanges: 'production',
  scriptOnError: 'stop',
  transactionMode: 'auto',
  queryParameters: true,
  showMemoryUsage: true,
  snippets: DEFAULT_SNIPPETS,
  shortcuts: {},
};

export const LIMITS = {
  maxRows: [1, 100_000],
  timeoutSeconds: [1, 600],
  pageSize: [1, 10_000],
  editorFontSize: [9, 32],
  lineHeight: [1, 3],
  resultFontSize: [9, 24],
  cellPaddingVertical: [0, 20],
  cellPaddingHorizontal: [0, 32],
  expressionWidth: [20, 200],
  linesBetweenQueries: [0, 5],
} as const;

/** Cell padding presets offered next to the exact values. */
export const ROW_DENSITY_PADDING: Record<RowDensity, CellPadding> = {
  compact: { vertical: 3, horizontal: 6 },
  normal: DEFAULT_SETTINGS.results.padding,
  comfortable: { vertical: 10, horizontal: 14 },
};

/** The preset matching the padding, or null for custom values. */
export function rowDensityOf(padding: CellPadding): RowDensity | null {
  const match = (Object.keys(ROW_DENSITY_PADDING) as RowDensity[]).find(
    (density) =>
      ROW_DENSITY_PADDING[density].vertical === padding.vertical &&
      ROW_DENSITY_PADDING[density].horizontal === padding.horizontal,
  );
  return match ?? null;
}

const CASES = ['upper', 'lower', 'preserve'] as const;

const TAB_SIZES = [2, 4, 8];

type Raw = Record<string, unknown>;

const isObject = (value: unknown): value is Raw =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function number(value: unknown, fallback: number, [min, max]: readonly [number, number], step = 1) {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  const rounded = Math.round(parsed / step) * step;
  return Math.min(max, Math.max(min, Number(rounded.toFixed(2))));
}

const bool = (value: unknown, fallback: boolean) =>
  typeof value === 'boolean' ? value : fallback;

function oneOf<T extends string | number>(value: unknown, options: readonly T[], fallback: T): T {
  return options.includes(value as T) ? (value as T) : fallback;
}

/** Font family name: characters that would break CSS, such as quotes and semicolons, are removed. */
export function cleanFontFamily(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/["';{}<>\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 100);
}

export function normalizeSettings(raw: unknown): AppSettings {
  const source = isObject(raw) ? raw : {};
  const d = DEFAULT_SETTINGS;
  const fonts = isObject(source.fonts) ? source.fonts : {};
  const editor = isObject(source.editor) ? source.editor : {};
  const results = isObject(source.results) ? source.results : {};
  const format = isObject(source.format) ? source.format : {};
  // Earlier versions stored only a density preset.
  const padding = isObject(results.padding)
    ? results.padding
    : ROW_DENSITY_PADDING[oneOf(results.density, ['compact', 'normal', 'comfortable'] as const, 'normal')];

  return {
    maxRows: number(source.maxRows, d.maxRows, LIMITS.maxRows),
    timeoutSeconds: number(source.timeoutSeconds, d.timeoutSeconds, LIMITS.timeoutSeconds),
    pageSize: number(source.pageSize, d.pageSize, LIMITS.pageSize),
    theme: oneOf(source.theme, ['dark', 'dimmed', 'tiger', 'light', 'system'] as const, d.theme),
    fonts: {
      ui: cleanFontFamily(fonts.ui),
      editor: cleanFontFamily(fonts.editor),
      grid: cleanFontFamily(fonts.grid),
      code: cleanFontFamily(fonts.code),
    },
    editor: {
      fontSize: number(editor.fontSize, d.editor.fontSize, LIMITS.editorFontSize),
      lineHeight: number(editor.lineHeight, d.editor.lineHeight, LIMITS.lineHeight, 0.1),
      tabSize: oneOf(Number(editor.tabSize), TAB_SIZES, d.editor.tabSize),
      wordWrap: bool(editor.wordWrap, d.editor.wordWrap),
      lineNumbers: bool(editor.lineNumbers, d.editor.lineNumbers),
      highlightActiveLine: bool(editor.highlightActiveLine, d.editor.highlightActiveLine),
      ligatures: bool(editor.ligatures, d.editor.ligatures),
      autocompleteOnTyping: bool(editor.autocompleteOnTyping, d.editor.autocompleteOnTyping),
    },
    results: {
      fontSize: number(results.fontSize, d.results.fontSize, LIMITS.resultFontSize),
      padding: {
        vertical: number(padding.vertical, d.results.padding.vertical, LIMITS.cellPaddingVertical),
        horizontal: number(padding.horizontal, d.results.padding.horizontal, LIMITS.cellPaddingHorizontal),
      },
      nullText:
        typeof results.nullText === 'string' ? results.nullText.slice(0, 20) : d.results.nullText,
      dates: normalizeDateDisplay(results.dates),
    },
    format: {
      keywordCase: oneOf(format.keywordCase, CASES, d.format.keywordCase),
      functionCase: oneOf(format.functionCase, CASES, d.format.functionCase),
      dataTypeCase: oneOf(format.dataTypeCase, CASES, d.format.dataTypeCase),
      indentStyle: oneOf(
        format.indentStyle,
        ['standard', 'tabularLeft', 'tabularRight'] as const,
        d.format.indentStyle,
      ),
      logicalOperatorNewline: oneOf(
        format.logicalOperatorNewline,
        ['before', 'after'] as const,
        d.format.logicalOperatorNewline,
      ),
      expressionWidth: number(format.expressionWidth, d.format.expressionWidth, LIMITS.expressionWidth),
      linesBetweenQueries: number(
        format.linesBetweenQueries,
        d.format.linesBetweenQueries,
        LIMITS.linesBetweenQueries,
      ),
      denseOperators: bool(format.denseOperators, d.format.denseOperators),
      newlineBeforeSemicolon: bool(format.newlineBeforeSemicolon, d.format.newlineBeforeSemicolon),
    },
    confirmDangerousQueries: bool(source.confirmDangerousQueries, d.confirmDangerousQueries),
    confirmDataChanges: oneOf(
      source.confirmDataChanges,
      ['never', 'production', 'always'] as const,
      d.confirmDataChanges,
    ),
    scriptOnError: oneOf(source.scriptOnError, ['stop', 'continue'] as const, d.scriptOnError),
    transactionMode: oneOf(
      source.transactionMode,
      ['auto', 'manual', 'production'] as const,
      d.transactionMode,
    ),
    queryParameters: bool(source.queryParameters, d.queryParameters),
    showMemoryUsage: bool(source.showMemoryUsage, d.showMemoryUsage),
    snippets: normalizeSnippets(source.snippets),
    shortcuts: normalizeShortcutOverrides(source.shortcuts),
  };
}

export const TAB_SIZE_OPTIONS = TAB_SIZES;
