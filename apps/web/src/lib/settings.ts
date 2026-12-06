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
}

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
  /** WHERE'siz UPDATE/DELETE, DROP ve TRUNCATE öncesi onay iste. */
  confirmDangerousQueries: boolean;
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
  },
  confirmDangerousQueries: true,
};

export const LIMITS = {
  maxRows: [1, 100_000],
  timeoutSeconds: [1, 600],
  pageSize: [1, 10_000],
  editorFontSize: [9, 32],
  lineHeight: [1, 3],
  resultFontSize: [9, 24],
} as const;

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
    },
    confirmDangerousQueries: bool(source.confirmDangerousQueries, d.confirmDangerousQueries),
  };
}

export const TAB_SIZE_OPTIONS = TAB_SIZES;
