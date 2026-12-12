/**
 * Opening/saving SQL files: encoding detection (UTF-8, UTF-16, Turkish
 * Windows-1254), file picker and save dialog.
 */

/** Extensions shown in the file picker. */
export const SQL_FILE_ACCEPT =
  '.sql,.txt,.ddl,.dml,.psql,.pgsql,.mysql,.tsql,.pls,.pks,.pkb,.plsql,.prc,.fnc,.trg,.vw,text/plain,application/sql';

/** Largest file that can be loaded into the editor. */
export const MAX_SQL_FILE_BYTES = 20 * 1024 * 1024;

export interface DecodedText {
  text: string;
  /** Detected encoding (shown to the user). */
  encoding: 'UTF-8' | 'UTF-8 (BOM)' | 'UTF-16 LE' | 'UTF-16 BE' | 'Windows-1254';
}

/** UTF-16 LE without BOM: the second byte of ASCII characters is zero. */
function looksUtf16le(bytes: Uint8Array): boolean {
  const sample = Math.min(bytes.length, 1024) & ~1;
  if (sample < 4) return false;
  let zeros = 0;
  for (let i = 1; i < sample; i += 2) if (bytes[i] === 0) zeros++;
  return zeros / (sample / 2) > 0.6;
}

export function decodeSqlBytes(bytes: Uint8Array): DecodedText {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { text: new TextDecoder('utf-8').decode(bytes.subarray(3)), encoding: 'UTF-8 (BOM)' };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: new TextDecoder('utf-16le').decode(bytes.subarray(2)), encoding: 'UTF-16 LE' };
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { text: new TextDecoder('utf-16be').decode(bytes.subarray(2)), encoding: 'UTF-16 BE' };
  }
  if (looksUtf16le(bytes)) {
    return { text: new TextDecoder('utf-16le').decode(bytes), encoding: 'UTF-16 LE' };
  }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), encoding: 'UTF-8' };
  } catch {
    // Not valid UTF-8: the Turkish code page of older Windows tools.
    return { text: new TextDecoder('windows-1254').decode(bytes), encoding: 'Windows-1254' };
  }
}

export interface SqlFile extends DecodedText {
  name: string;
}

export async function readSqlFile(file: File): Promise<SqlFile> {
  if (file.size > MAX_SQL_FILE_BYTES) {
    const mb = (file.size / 1024 / 1024).toFixed(1);
    throw new Error(`${file.name} is ${mb} MB; files up to 20 MB can be opened in the editor.`);
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.subarray(0, 8000).includes(0) && !looksUtf16le(bytes) && bytes[0] !== 0xff && bytes[0] !== 0xfe) {
    throw new Error(`${file.name} does not look like a text file.`);
  }
  return { name: file.name, ...decodeSqlBytes(bytes) };
}

/** Opens a file picker; null if cancelled. Must be called within a user gesture. */
export function pickSqlFile(): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = SQL_FILE_ACCEPT;
    input.addEventListener('change', () => resolve(input.files?.[0] ?? null), { once: true });
    input.addEventListener('cancel', () => resolve(null), { once: true });
    input.click();
  });
}

/** Whether the dragged data is a file. */
export const hasFiles = (event: { dataTransfer: DataTransfer | null }) =>
  Boolean(event.dataTransfer?.types.includes('Files'));

/** File name from the tab name: .sql is appended if there is no extension. */
export function sqlFileName(title: string): string {
  const base = title.trim().replace(/[\\/:*?"<>|]+/g, '_') || 'query';
  return /\.[a-z0-9]{1,6}$/i.test(base) ? base : `${base}.sql`;
}

interface SaveFilePicker {
  showSaveFilePicker?: (options: {
    suggestedName: string;
    types: Array<{ description: string; accept: Record<string, string[]> }>;
  }) => Promise<{ createWritable: () => Promise<{ write: (data: Blob) => Promise<void>; close: () => Promise<void> }> }>;
}

/**
 * Saves text to a file: the system save dialog if supported, otherwise a
 * download. false if cancelled.
 */
export async function saveSqlFile(name: string, text: string): Promise<boolean> {
  return saveTextFile(name, text, { description: 'SQL file', mime: 'text/plain', extensions: ['.sql', '.txt'] });
}

export interface SaveFileType {
  description: string;
  mime: string;
  extensions: string[];
}

/** Saves text with the system save dialog when supported, otherwise as a download; false if cancelled. */
export async function saveTextFile(name: string, text: string, type: SaveFileType): Promise<boolean> {
  return saveBlobFile(name, new Blob([text], { type: `${type.mime};charset=utf-8` }), type);
}

/** Saves data (such as binary cell values) like saveTextFile. */
export async function saveBlobFile(name: string, blob: Blob, type: SaveFileType): Promise<boolean> {
  const picker = (window as Window & SaveFilePicker).showSaveFilePicker;

  if (picker) {
    try {
      const handle = await picker({
        suggestedName: name,
        types: [{ description: type.description, accept: { [type.mime]: type.extensions } }],
      });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return true;
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return false;
      // If the dialog cannot be opened (permission, iframe), fall back to a download.
    }
  }

  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}

/** Folder of a file path (Windows or POSIX separators). */
export function directoryOf(filePath: string): string {
  const index = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return index > 0 ? filePath.slice(0, index) : filePath;
}

const LAST_DIRECTORY_KEY = 'tiger.lastScriptDirectory';

/** Folder of the last opened or saved script; the file dialogs start there. */
export function lastScriptDirectory(): string | null {
  try {
    return window.localStorage.getItem(LAST_DIRECTORY_KEY);
  } catch {
    return null;
  }
}

export function rememberScriptDirectory(filePath: string): void {
  try {
    window.localStorage.setItem(LAST_DIRECTORY_KEY, directoryOf(filePath));
  } catch {
    // Ignore.
  }
}
