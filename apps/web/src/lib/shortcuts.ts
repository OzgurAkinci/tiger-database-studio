/**
 * Customizable keyboard shortcuts. Shortcuts are stored as "Ctrl+Shift+Enter";
 * on macOS, Ctrl means the Cmd key. An empty string disables the shortcut.
 */

export type CommandId =
  | 'runQuery'
  | 'runScript'
  | 'explainQuery'
  | 'formatSql'
  | 'indentMore'
  | 'indentLess'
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
  | 'quickOpen'
  | 'commandPalette'
  | 'splitEditor'
  | 'findInResults';

export interface CommandDefinition {
  id: CommandId;
  label: string;
  group: 'Editor' | 'Application' | 'Results';
  shortcut: string;
}

export const COMMANDS: CommandDefinition[] = [
  { id: 'runQuery', label: 'Run statement at cursor / selection', group: 'Editor', shortcut: 'Ctrl+Enter' },
  { id: 'runScript', label: 'Run script (whole editor)', group: 'Editor', shortcut: 'Alt+X' },
  { id: 'explainQuery', label: 'Explain query plan', group: 'Editor', shortcut: 'Ctrl+Shift+Enter' },
  { id: 'formatSql', label: 'Format SQL', group: 'Editor', shortcut: 'Shift+Alt+F' },
  { id: 'indentMore', label: 'Indent line / selection', group: 'Editor', shortcut: 'Tab' },
  { id: 'indentLess', label: 'Outdent line / selection', group: 'Editor', shortcut: 'Shift+Tab' },
  { id: 'saveQuery', label: 'Save', group: 'Editor', shortcut: 'Ctrl+S' },
  { id: 'saveFileAs', label: 'Save as file', group: 'Editor', shortcut: 'Ctrl+Shift+S' },
  { id: 'openFile', label: 'Open SQL file', group: 'Application', shortcut: 'Ctrl+O' },
  { id: 'newQuery', label: 'New query tab', group: 'Application', shortcut: 'Ctrl+T' },
  { id: 'closeTab', label: 'Close tab', group: 'Application', shortcut: 'Ctrl+W' },
  { id: 'newConnection', label: 'New connection', group: 'Application', shortcut: 'Ctrl+Shift+N' },
  { id: 'newCollection', label: 'New collection', group: 'Application', shortcut: 'Ctrl+Shift+G' },
  { id: 'settings', label: 'Settings', group: 'Application', shortcut: 'Ctrl+,' },
  { id: 'toggleSidebar', label: 'Toggle sidebar', group: 'Application', shortcut: 'Ctrl+B' },
  { id: 'queryHistory', label: 'Query history & saved', group: 'Application', shortcut: 'Ctrl+H' },
  { id: 'quickOpen', label: 'Quick Open (search everything)', group: 'Application', shortcut: 'Ctrl+P' },
  { id: 'commandPalette', label: 'Command palette', group: 'Application', shortcut: 'Ctrl+Shift+P' },
  { id: 'splitEditor', label: 'Split editor (open the tab to the side)', group: 'Application', shortcut: 'Ctrl+\\' },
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

/** Name of a single key: letters uppercase, special keys with readable names. */
function keyName(key: string): string {
  const named = KEY_NAMES[key] ?? key;
  return named.length === 1 ? named.toUpperCase() : named[0].toUpperCase() + named.slice(1);
}

/** "ctrl + shift + p" → "Ctrl+Shift+P"; null if invalid. */
export function normalizeShortcut(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value === '') return '';

  const parts = value.split('+').map((part) => part.trim());
  // Collect the empty last part for the + key, as in "Ctrl++".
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
  // Without modifiers only function keys and Tab are allowed (letters would break typing).
  if (modifiers.size === 0 && !/^(F\d{1,2}|Tab)$/.test(name)) return null;

  return [...MODIFIERS.filter((modifier) => modifiers.has(modifier)), name].join('+');
}

/** Shortcut from a keyboard event; null if only a modifier is pressed. */
export function shortcutFromEvent(
  event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey' | 'code'>,
  isMac: boolean,
): string | null {
  if (['Control', 'Shift', 'Alt', 'Meta', 'OS'].includes(event.key)) return null;

  // Physical key instead of characters altered by Alt/Shift (e.g. Alt+F → "F", not "ƒ").
  // The backslash key by position too: some layouts (e.g. Turkish Q) need AltGr to type it.
  const physical =
    /^Key([A-Z])$/.exec(event.code)?.[1] ??
    /^Digit(\d)$/.exec(event.code)?.[1] ??
    (event.code === 'Backslash' && !event.altKey ? '\\' : undefined);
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

/** Current shortcut of a command ('' = disabled). */
export function shortcutFor(id: CommandId, overrides: ShortcutOverrides): string {
  return overrides[id] ?? COMMANDS.find((command) => command.id === id)!.shortcut;
}

/** Commands using the same shortcut (for the conflict warning). */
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

/** Whether a keyboard event matches the shortcut. */
export function matchesShortcut(event: KeyboardEvent, shortcut: string, isMac: boolean): boolean {
  return Boolean(shortcut) && shortcutFromEvent(event, isMac) === shortcut;
}
