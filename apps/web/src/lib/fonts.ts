import type { FontRole } from './settings.ts';

/**
 * Font management:
 * - Default font stacks per section.
 * - User-added font files (TTF/OTF/WOFF/WOFF2): stored in IndexedDB and
 *   registered with the FontFace API at startup (using the file bytes rather
 *   than a URL, so CSP does not block them).
 * - Detection of fonts installed on the machine.
 */

// ---------------------------------------------------------------------------
// Font stacks
// ---------------------------------------------------------------------------

const SANS = 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
const MONO = 'Menlo, Monaco, Consolas, "Cascadia Mono", "Courier New", monospace';

export const DEFAULT_STACKS: Record<FontRole, string> = {
  ui: SANS,
  editor: MONO,
  grid: SANS,
  code: MONO,
};

export const ROLE_LABELS: Record<FontRole, { title: string; description: string }> = {
  ui: { title: 'Interface', description: 'Menus, sidebar, dialogs and tabs' },
  editor: { title: 'Query editor', description: 'SQL editor in query tabs' },
  grid: { title: 'Result grid', description: 'Query results and the data viewer' },
  code: { title: 'Code & DDL', description: 'DDL, plans, history and other code blocks' },
};

/** Selected family + the section's default (fallback if it cannot load). */
export function fontStack(family: string, role: FontRole): string {
  const fallback = DEFAULT_STACKS[role];
  return family ? `"${family}", ${fallback}` : fallback;
}

/** Built-in suggestions: installed ones are marked in the picker. */
export const SUGGESTED_FONTS: Record<'sans' | 'mono', string[]> = {
  sans: [
    'Inter', 'Segoe UI', 'Roboto', 'Helvetica Neue', 'Arial', 'Noto Sans', 'Open Sans',
    'Source Sans 3', 'IBM Plex Sans', 'Ubuntu', 'Verdana', 'Tahoma', 'Calibri',
  ],
  mono: [
    'JetBrains Mono', 'Fira Code', 'Cascadia Code', 'Cascadia Mono', 'Consolas',
    'Source Code Pro', 'IBM Plex Mono', 'Hack', 'Menlo', 'Monaco', 'SF Mono',
    'Ubuntu Mono', 'Roboto Mono', 'Courier New', 'Lucida Console',
  ],
};

export const roleKind = (role: FontRole): 'sans' | 'mono' =>
  role === 'editor' || role === 'code' ? 'mono' : 'sans';

// ---------------------------------------------------------------------------
// Installed font detection
// ---------------------------------------------------------------------------

let measureContext: CanvasRenderingContext2D | null | undefined;
const SAMPLE = 'mmmmmmmmmmlli WW@#0O–ğüşİ';
const availability = new Map<string, boolean>();

/**
 * Whether the family exists on this machine (or among added fonts). Text width
 * is compared against generic fallback families.
 */
export function isFontAvailable(family: string): boolean {
  if (!family) return true;
  if (customFamilies().has(family.toLowerCase())) return true;

  const cached = availability.get(family);
  if (cached !== undefined) return cached;

  if (measureContext === undefined) {
    measureContext = typeof document === 'undefined'
      ? null
      : document.createElement('canvas').getContext('2d');
  }
  if (!measureContext) return true;

  const context = measureContext;
  const available = ['monospace', 'serif', 'sans-serif'].some((generic) => {
    context.font = `72px ${generic}`;
    const base = context.measureText(SAMPLE).width;
    context.font = `72px "${family}", ${generic}`;
    return context.measureText(SAMPLE).width !== base;
  });

  availability.set(family, available);
  return available;
}

interface LocalFontData {
  family: string;
}

type QueryLocalFonts = () => Promise<LocalFontData[]>;

export const canListInstalledFonts = () =>
  typeof window !== 'undefined' && 'queryLocalFonts' in window;

/** Installed font families (Local Font Access API; may prompt for permission). */
export async function listInstalledFonts(): Promise<string[]> {
  const query = (window as unknown as { queryLocalFonts?: QueryLocalFonts }).queryLocalFonts;
  if (!query) return [];
  const fonts = await query();
  return [...new Set(fonts.map((font) => font.family))].sort((a, b) => a.localeCompare(b));
}

// ---------------------------------------------------------------------------
// Added fonts
// ---------------------------------------------------------------------------

export interface CustomFontFile {
  id: string;
  family: string;
  fileName: string;
  /** CSS font-weight (100–900). */
  weight: number;
  style: 'normal' | 'italic';
  size: number;
  addedAt: string;
}

export const FONT_EXTENSIONS = ['.ttf', '.otf', '.woff', '.woff2'];
export const MAX_FONT_BYTES = 20 * 1024 * 1024;

// Kept from the app's former name, so fonts added earlier stay available.
const DB_NAME = 'tukaka-fonts';
const STORE = 'files';
const LIST_KEY = 'tiger.customFonts';

const WEIGHTS: Array<[RegExp, number]> = [
  [/thin|hairline/i, 100],
  [/extra[-\s]?light|ultra[-\s]?light/i, 200],
  [/light/i, 300],
  [/medium/i, 500],
  [/semi[-\s]?bold|demi[-\s]?bold/i, 600],
  [/extra[-\s]?bold|ultra[-\s]?bold/i, 800],
  [/black|heavy/i, 900],
  [/bold/i, 700],
];

const STYLE_WORDS =
  /[-_\s]*(thin|hairline|extra[-\s]?light|ultra[-\s]?light|light|regular|normal|book|medium|semi[-\s]?bold|demi[-\s]?bold|extra[-\s]?bold|ultra[-\s]?bold|bold|black|heavy|italic|oblique)\b/gi;

/**
 * Guesses family, weight and style from a file name:
 * `JetBrainsMono-BoldItalic.ttf` → "JetBrains Mono", 700, italic.
 */
export function describeFontFile(fileName: string): Pick<CustomFontFile, 'family' | 'weight' | 'style'> {
  const base = fileName.replace(/\.[^.]+$/, '');
  const [rawFamily, rawStyle = ''] = base.includes('-') ? [base.slice(0, base.lastIndexOf('-')), base.slice(base.lastIndexOf('-') + 1)] : [base, ''];
  const styleText = `${rawStyle} ${base}`;

  // Words such as "Regular" and "Bold" are removed from the family name.
  const family = rawFamily
    .replace(/[_]+/g, ' ')
    .replace(STYLE_WORDS, '')
    .replace(/\s+/g, ' ')
    .trim();

  // Weight from the style part first (e.g. "-SemiBold"), otherwise from the whole name.
  const weightFrom = (text: string) => WEIGHTS.find(([pattern]) => pattern.test(text))?.[1];
  const weight = weightFrom(rawStyle.replace(/italic|oblique/gi, '')) ?? weightFrom(rawFamily) ?? 400;

  return {
    family: family || base,
    weight,
    style: /italic|oblique/i.test(styleText) ? 'italic' : 'normal',
  };
}

type FontInfo = Partial<Pick<CustomFontFile, 'family' | 'weight' | 'style'>>;

/**
 * Family name, weight and style inside a TTF/OTF file (`name` and `OS/2`
 * tables). WOFF/WOFF2 are compressed and not read (returns null).
 */
export function readFontInfo(data: ArrayBuffer): FontInfo | null {
  try {
    const view = new DataView(data);
    const tag = view.getUint32(0);
    // 0x00010000 TrueType, 'OTTO' CFF, 'true' legacy Mac TrueType.
    if (tag !== 0x00010000 && tag !== 0x4f54544f && tag !== 0x74727565) return null;

    const tables = new Map<string, number>();
    const count = view.getUint16(4);
    for (let i = 0; i < count; i++) {
      const record = 12 + i * 16;
      const name = String.fromCharCode(
        view.getUint8(record),
        view.getUint8(record + 1),
        view.getUint8(record + 2),
        view.getUint8(record + 3),
      );
      tables.set(name, view.getUint32(record + 8));
    }

    const info: FontInfo = {};

    const os2 = tables.get('OS/2');
    if (os2 !== undefined) {
      const weight = view.getUint16(os2 + 4);
      if (weight >= 1 && weight <= 1000) {
        info.weight = Math.min(900, Math.max(100, Math.round(weight / 100) * 100));
      }
      info.style = view.getUint16(os2 + 62) & 1 ? 'italic' : 'normal';
    }

    const nameTable = tables.get('name');
    if (nameTable !== undefined) {
      const records = view.getUint16(nameTable + 2);
      const strings = nameTable + view.getUint16(nameTable + 4);
      const found = new Map<number, string>();

      for (let i = 0; i < records; i++) {
        const record = nameTable + 6 + i * 12;
        const platform = view.getUint16(record);
        const language = view.getUint16(record + 4);
        const nameId = view.getUint16(record + 6);
        const length = view.getUint16(record + 8);
        const offset = strings + view.getUint16(record + 10);
        if ((nameId !== 1 && nameId !== 16) || found.has(nameId)) continue;

        let text = '';
        if (platform === 0 || (platform === 3 && language === 0x409)) {
          // Unicode / Windows (English): UTF-16BE.
          for (let j = 0; j + 1 < length; j += 2) {
            text += String.fromCharCode(view.getUint16(offset + j));
          }
        } else if (platform === 1 && language === 0) {
          for (let j = 0; j < length; j++) text += String.fromCharCode(view.getUint8(offset + j));
        }
        if (text.trim()) found.set(nameId, text);
      }

      // 16: typographic family (e.g. "JetBrains Mono"); otherwise 1: family.
      const family = found.get(16) ?? found.get(1);
      if (family) info.family = family.replace(/["';{}<>\\]/g, '').trim();
    }

    return info;
  } catch {
    return null;
  }
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Font storage is unavailable.'));
  });
}

async function withStore<T>(
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDatabase();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(STORE, mode);
      const request = action(transaction.objectStore(STORE));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = () => reject(transaction.error ?? new Error('Font storage failed.'));
      transaction.onabort = () => reject(transaction.error ?? new Error('Font storage failed.'));
    });
  } finally {
    db.close();
  }
}

// --- List (subscribable) ---

let fonts: CustomFontFile[] = readList();
const listeners = new Set<() => void>();

function readList(): CustomFontFile[] {
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(LIST_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? (parsed as CustomFontFile[]) : [];
  } catch {
    return [];
  }
}

function setList(next: CustomFontFile[]) {
  fonts = next;
  try {
    localStorage.setItem(LIST_KEY, JSON.stringify(next));
  } catch {
    // Ignore.
  }
  listeners.forEach((listener) => listener());
}

export const customFontStore = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  getSnapshot: () => fonts,
};

function customFamilies(): Set<string> {
  return new Set(fonts.map((font) => font.family.toLowerCase()));
}

/** Added font families (sorted by name, unique). */
export function customFamilyNames(list: CustomFontFile[] = fonts): string[] {
  return [...new Set(list.map((font) => font.family))].sort((a, b) => a.localeCompare(b));
}

// --- Document registration ---

const registered = new Map<string, FontFace>();

async function register(font: CustomFontFile, data: ArrayBuffer): Promise<void> {
  const face = new FontFace(font.family, data, {
    weight: String(font.weight),
    style: font.style,
  });
  await face.load();
  document.fonts.add(face);
  registered.set(font.id, face);
  availability.delete(font.family);
}

function unregister(id: string) {
  const face = registered.get(id);
  if (face) document.fonts.delete(face);
  registered.delete(id);
}

let loading: Promise<void> | null = null;

/** Once at startup: loads all stored fonts. Broken ones are skipped. */
export function loadCustomFonts(): Promise<void> {
  loading ??= (async () => {
    if (typeof indexedDB === 'undefined') return;
    await Promise.all(
      fonts.map(async (font) => {
        try {
          const data = await withStore<ArrayBuffer | undefined>('readonly', (store) => store.get(font.id));
          if (data) await register(font, data);
        } catch (error) {
          console.warn(`Font "${font.fileName}" could not be loaded.`, error);
        }
      }),
    );
  })();
  return loading;
}

const newId = () =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

/**
 * Adds a font file. If it is not a valid font (the browser cannot load it), an
 * error is thrown and nothing is stored.
 */
export async function addCustomFont(
  file: File,
  overrides: Partial<Pick<CustomFontFile, 'family' | 'weight' | 'style'>> = {},
): Promise<CustomFontFile> {
  const extension = file.name.slice(file.name.lastIndexOf('.')).toLowerCase();
  if (!FONT_EXTENSIONS.includes(extension)) {
    throw new Error(`${file.name}: only ${FONT_EXTENSIONS.join(', ')} files can be added.`);
  }
  if (file.size > MAX_FONT_BYTES) {
    throw new Error(`${file.name}: the file is larger than ${MAX_FONT_BYTES / 1024 / 1024} MB.`);
  }

  const data = await file.arrayBuffer();
  // The file's own metadata first (TTF/OTF), otherwise a guess from the file name.
  const guessed = { ...describeFontFile(file.name), ...readFontInfo(data) };
  const family = overrides.family?.replace(/["';{}<>\\]/g, '').trim() || guessed.family;
  const font: CustomFontFile = {
    id: newId(),
    family,
    fileName: file.name,
    weight: overrides.weight ?? guessed.weight,
    style: overrides.style ?? guessed.style,
    size: file.size,
    addedAt: new Date().toISOString(),
  };
  try {
    await register(font, data);
  } catch {
    throw new Error(`${file.name} is not a valid font file.`);
  }

  try {
    await withStore('readwrite', (store) => store.put(data, font.id));
  } catch (error) {
    unregister(font.id);
    throw error;
  }

  setList([...fonts, font]);
  return font;
}

export async function removeCustomFont(id: string): Promise<void> {
  await withStore('readwrite', (store) => store.delete(id));
  unregister(id);
  const removed = fonts.find((font) => font.id === id);
  setList(fonts.filter((font) => font.id !== id));
  if (removed) availability.delete(removed.family);
}

/** Removes all files of a family. */
export async function removeCustomFamily(family: string): Promise<void> {
  for (const font of fonts.filter((entry) => entry.family === family)) {
    await removeCustomFont(font.id);
  }
}
