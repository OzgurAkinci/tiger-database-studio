import { DEFAULT_DATE_DISPLAY, normalizeDateDisplay, type DateDisplaySettings } from './dateFormat.ts';
import { normalizeShortcutOverrides, type ShortcutOverrides } from './shortcuts.ts';
import { DEFAULT_SNIPPETS, normalizeSnippets, type Snippet } from './snippets.ts';
import type { ThemePreference } from './theme.ts';

/**
 * Uygulama ayarları: cihazda (localStorage) saklanır. Eski sürümlerin düz
 * ayarları ve bozuk değerler `normalizeSettings` ile güvenle okunur.
 */

/** Fontu ayrı seçilebilen bölümler. */
export type FontRole = 'ui' | 'editor' | 'grid' | 'code';

export type RowDensity = 'compact' | 'normal' | 'comfortable';

export interface EditorSettings {
  fontSize: number;
  lineHeight: number;
  tabSize: number;
  wordWrap: boolean;
  lineNumbers: boolean;
  highlightActiveLine: boolean;
  /** Programlama bağlaçları (ör. Fira Code'da `!=` → ≠). */
  ligatures: boolean;
  /** Yazarken öneri listesini otomatik aç (kapalıysa Ctrl+Space). */
  autocompleteOnTyping: boolean;
}

export interface ResultSettings {
  fontSize: number;
  density: RowDensity;
  /** NULL hücrelerde gösterilecek metin. */
  nullText: string;
  /** Tarih ve saatlerin gösterim biçimi. */
  dates: DateDisplaySettings;
}

export type LetterCase = 'upper' | 'lower' | 'preserve';

/** SQL biçimlendirme (Shift+Alt+F) seçenekleri; girinti editörün sekme genişliğini izler. */
export interface FormatSettings {
  keywordCase: LetterCase;
  functionCase: LetterCase;
  dataTypeCase: LetterCase;
  /** `standard` ya da anahtar kelimeleri sütun gibi hizalayan tablo biçimleri. */
  indentStyle: 'standard' | 'tabularLeft' | 'tabularRight';
  /** AND/OR satırın başında mı sonunda mı. */
  logicalOperatorNewline: 'before' | 'after';
  /** Parantez içi ifadeler bu genişliğe sığıyorsa tek satırda kalır. */
  expressionWidth: number;
  /** İfadeler arası boş satır. */
  linesBetweenQueries: number;
  /** Operatörlerin çevresinde boşluk bırakma (`a=b`). */
  denseOperators: boolean;
  /** `;` ayrı satırda. */
  newlineBeforeSemicolon: boolean;
}

/**
 * Yeni sorgu sekmelerinin transaction modu: her zaman auto-commit, her zaman
 * manual ya da yalnızca Production etiketli bağlantılarda manual.
 */
export type TransactionMode = 'auto' | 'manual' | 'production';

/** UPDATE/DELETE öncesi etkilenecek satır sayısıyla onay. */
export type ConfirmDataChanges = 'never' | 'production' | 'always';
/** Betikte bir ifade hata verince: dur ya da sonrakilerle devam et. */
export type ScriptErrorMode = 'stop' | 'continue';

export interface AppSettings {
  /** SQL editöründen çalışan sorgularda döndürülecek en fazla satır. */
  maxRows: number;
  /** Sorgu zaman aşımı (saniye). */
  timeoutSeconds: number;
  /** Data Viewer sayfa boyutu. */
  pageSize: number;
  /** Arayüz teması. */
  theme: ThemePreference;
  /** Bölümlere göre font ailesi; boş dize varsayılan font demektir. */
  fonts: Record<FontRole, string>;
  editor: EditorSettings;
  results: ResultSettings;
  format: FormatSettings;
  /** WHERE'siz UPDATE/DELETE, DROP ve TRUNCATE öncesi onay iste. */
  confirmDangerousQueries: boolean;
  confirmDataChanges: ConfirmDataChanges;
  scriptOnError: ScriptErrorMode;
  transactionMode: TransactionMode;
  /** :ad ve ? içeren sorgularda değerleri sor. */
  queryParameters: boolean;
  /** Durum çubuğunda uygulamanın anlık bellek kullanımı. */
  showMemoryUsage: boolean;
  snippets: Snippet[];
  /** Varsayılandan farklı kısayollar ('' = kapalı). */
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
    fontSize: 12,
    density: 'normal',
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
  expressionWidth: [20, 200],
  linesBetweenQueries: [0, 5],
} as const;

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

/** Font ailesi adı: tırnak ve noktalı virgül gibi CSS'i bozacak karakterler atılır. */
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

  return {
    maxRows: number(source.maxRows, d.maxRows, LIMITS.maxRows),
    timeoutSeconds: number(source.timeoutSeconds, d.timeoutSeconds, LIMITS.timeoutSeconds),
    pageSize: number(source.pageSize, d.pageSize, LIMITS.pageSize),
    theme: oneOf(source.theme, ['dark', 'light', 'system'] as const, d.theme),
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
      density: oneOf(results.density, ['compact', 'normal', 'comfortable'] as const, d.results.density),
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
