/**
 * Özelleştirilebilir klavye kısayolları. Kısayollar "Ctrl+Shift+Enter"
 * biçiminde saklanır; macOS'ta Ctrl, Cmd tuşu demektir. Boş dize kısayolu
 * kapatır.
 */

export type CommandId =
  | 'runQuery'
  | 'explainQuery'
  | 'formatSql'
  | 'saveQuery'
  | 'openFile'
  | 'saveFileAs'
  | 'newQuery'
  | 'closeTab'
  | 'newConnection'
  | 'newCollection'
  | 'settings'
  | 'toggleSidebar'
  | 'queryHistory'
  | 'findInResults';

export interface CommandDefinition {
  id: CommandId;
  label: string;
  group: 'Editor' | 'Application' | 'Results';
  shortcut: string;
}

export const COMMANDS: CommandDefinition[] = [
  { id: 'runQuery', label: 'Run query / selection', group: 'Editor', shortcut: 'Ctrl+Enter' },
  { id: 'explainQuery', label: 'Explain query plan', group: 'Editor', shortcut: 'Ctrl+Shift+Enter' },
  { id: 'formatSql', label: 'Format SQL', group: 'Editor', shortcut: 'Shift+Alt+F' },
  { id: 'saveQuery', label: 'Save query', group: 'Editor', shortcut: 'Ctrl+S' },
  { id: 'saveFileAs', label: 'Save SQL to file', group: 'Editor', shortcut: 'Ctrl+Shift+S' },
  { id: 'openFile', label: 'Open SQL file', group: 'Application', shortcut: 'Ctrl+O' },
  { id: 'newQuery', label: 'New query tab', group: 'Application', shortcut: 'Ctrl+T' },
  { id: 'closeTab', label: 'Close tab', group: 'Application', shortcut: 'Ctrl+W' },
  { id: 'newConnection', label: 'New connection', group: 'Application', shortcut: 'Ctrl+Shift+N' },
  { id: 'newCollection', label: 'New collection', group: 'Application', shortcut: 'Ctrl+Shift+G' },
  { id: 'settings', label: 'Settings', group: 'Application', shortcut: 'Ctrl+,' },
  { id: 'toggleSidebar', label: 'Toggle sidebar', group: 'Application', shortcut: 'Ctrl+B' },
  { id: 'queryHistory', label: 'Query history & saved', group: 'Application', shortcut: 'Ctrl+H' },
  { id: 'findInResults', label: 'Search in results', group: 'Results', shortcut: 'Ctrl+F' },
];

export type ShortcutOverrides = Partial<Record<CommandId, string>>;

const MODIFIERS = ['Ctrl', 'Shift', 'Alt'] as const;

const KEY_NAMES: Record<string, string> = {
  ' ': 'Space',
  Esc: 'Escape',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
};

/** Tek tuşun adı: harfler büyük, özel tuşlar okunabilir adlarıyla. */
function keyName(key: string): string {
  const named = KEY_NAMES[key] ?? key;
  return named.length === 1 ? named.toUpperCase() : named[0].toUpperCase() + named.slice(1);
}

/** "ctrl + shift + p" → "Ctrl+Shift+P"; geçersizse null. */
export function normalizeShortcut(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value === '') return '';

  const parts = value.split('+').map((part) => part.trim());
  // "Ctrl++" gibi + tuşu için son boş parçayı topla.
  let key = parts.pop() ?? '';
  if (key === '' && parts.at(-1) === '') {
    parts.pop();
    key = '+';
  }
  if (!key || key.length > 12) return null;

  const modifiers = new Set<string>();
  for (const part of parts) {
    const modifier = MODIFIERS.find((name) => name.toLowerCase() === part.toLowerCase())
      ?? (/^(cmd|meta|mod)$/i.test(part) ? 'Ctrl' : null);
    if (!modifier) return null;
    modifiers.add(modifier);
  }

  const name = keyName(key);
  if (MODIFIERS.some((modifier) => modifier === name)) return null;
  // Değiştiricisiz yalnızca işlev tuşlarına izin verilir (harfler yazımı bozar).
  if (modifiers.size === 0 && !/^F\d{1,2}$/.test(name)) return null;

  return [...MODIFIERS.filter((modifier) => modifiers.has(modifier)), name].join('+');
}

/** Klavye olayından kısayol; yalnızca değiştirici basılıysa null. */
export function shortcutFromEvent(
  event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey' | 'code'>,
  isMac: boolean,
): string | null {
  if (['Control', 'Shift', 'Alt', 'Meta', 'OS'].includes(event.key)) return null;

  // Alt/Shift ile değişen karakterler yerine fiziksel tuş (ör. Alt+F → "ƒ" değil "F").
  const physical = /^Key([A-Z])$/.exec(event.code)?.[1] ?? /^Digit(\d)$/.exec(event.code)?.[1];
  const key = physical ?? event.key;

  const parts = [
    (isMac ? event.metaKey : event.ctrlKey) && 'Ctrl',
    event.shiftKey && 'Shift',
    event.altKey && 'Alt',
    key,
  ].filter(Boolean);

  return normalizeShortcut(parts.join('+'));
}

export function normalizeShortcutOverrides(raw: unknown): ShortcutOverrides {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const result: ShortcutOverrides = {};
  for (const command of COMMANDS) {
    const value = normalizeShortcut((raw as Record<string, unknown>)[command.id]);
    if (value !== null && value !== command.shortcut) result[command.id] = value;
  }
  return result;
}

/** Komutun geçerli kısayolu ('' = kapalı). */
export function shortcutFor(id: CommandId, overrides: ShortcutOverrides): string {
  return overrides[id] ?? COMMANDS.find((command) => command.id === id)!.shortcut;
}

/** Aynı kısayolu kullanan komutlar (çakışma uyarısı için). */
export function shortcutConflicts(overrides: ShortcutOverrides): Map<string, CommandId[]> {
  const byShortcut = new Map<string, CommandId[]>();
  for (const command of COMMANDS) {
    const shortcut = shortcutFor(command.id, overrides);
    if (!shortcut) continue;
    byShortcut.set(shortcut, [...(byShortcut.get(shortcut) ?? []), command.id]);
  }
  return new Map([...byShortcut].filter(([, ids]) => ids.length > 1));
}

/** "Ctrl+Shift+Enter" → CodeMirror "Mod-Shift-Enter"; "Shift+Alt+F" → "Shift-Alt-f". */
export function codeMirrorKey(shortcut: string): string | null {
  if (!shortcut) return null;
  const parts = shortcut.split('+');
  let key = parts.pop() ?? '';
  if (key === '') {
    parts.pop();
    key = '+';
  }
  const modifiers = parts.map((part) => (part === 'Ctrl' ? 'Mod' : part));
  const cmKey =
    key.length === 1
      ? key.toLowerCase()
      : ({ Up: 'ArrowUp', Down: 'ArrowDown', Left: 'ArrowLeft', Right: 'ArrowRight' } as Record<string, string>)[key] ?? key;
  return [...modifiers, cmKey].join('-');
}

/** Klavye olayı kısayolla eşleşiyor mu? */
export function matchesShortcut(event: KeyboardEvent, shortcut: string, isMac: boolean): boolean {
  return Boolean(shortcut) && shortcutFromEvent(event, isMac) === shortcut;
}
