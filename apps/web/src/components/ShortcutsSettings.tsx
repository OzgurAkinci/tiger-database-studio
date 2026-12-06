import { useState } from 'react';
import { AlertTriangle, Undo2, X } from '../icons';

import { formatShortcut } from '../lib/menu';
import {
  COMMANDS,
  shortcutConflicts,
  shortcutFor,
  shortcutFromEvent,
  type CommandId,
  type ShortcutOverrides,
} from '../lib/shortcuts';

const isMac = window.desktopAPI?.platform === 'darwin';

interface ShortcutsSettingsProps {
  value: ShortcutOverrides;
  onChange: (value: ShortcutOverrides) => void;
}

/** Kısayol listesi: bir satıra tıklayıp yeni tuş birleşimine basılır. */
export default function ShortcutsSettings({ value, onChange }: ShortcutsSettingsProps) {
  const [recording, setRecording] = useState<CommandId | null>(null);
  const conflicts = shortcutConflicts(value);
  const conflicting = new Set([...conflicts.values()].flat());

  const set = (id: CommandId, shortcut: string | undefined) => {
    const next = { ...value };
    const fallback = COMMANDS.find((command) => command.id === id)!.shortcut;
    if (shortcut === undefined || shortcut === fallback) delete next[id];
    else next[id] = shortcut;
    onChange(next);
  };

  const groups = [...new Set(COMMANDS.map((command) => command.group))];

  return (
    <div className="space-y-5">
      <p className="text-[11px] text-(--c-737d8d)">
        Click a shortcut and press the new key combination. Esc cancels, Backspace removes the
        shortcut. {isMac ? 'Ctrl is shown as ⌘.' : ''}
      </p>

      {groups.map((group) => (
        <div key={group}>
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-(--c-858d9b)">{group}</h3>
          <div className="divide-y divide-(--c-2b303b) rounded-md border border-(--c-2b303b)">
            {COMMANDS.filter((command) => command.group === group).map((command) => {
              const current = shortcutFor(command.id, value);
              const changed = value[command.id] !== undefined;
              const active = recording === command.id;
              return (
                <div key={command.id} className="flex items-center gap-3 px-3 py-2">
                  <span className="flex-1 text-sm text-(--c-d5d8df)">{command.label}</span>
                  {conflicting.has(command.id) && (
                    <span title="Another command uses the same shortcut" className="text-amber-400">
                      <AlertTriangle size={13} />
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => setRecording(active ? null : command.id)}
                    onBlur={() => setRecording((id) => (id === command.id ? null : id))}
                    onKeyDown={(event) => {
                      if (!active) return;
                      event.preventDefault();
                      event.stopPropagation();
                      if (event.key === 'Escape') {
                        setRecording(null);
                        return;
                      }
                      if (event.key === 'Backspace' || event.key === 'Delete') {
                        set(command.id, '');
                        setRecording(null);
                        return;
                      }
                      const shortcut = shortcutFromEvent(event.nativeEvent, isMac);
                      if (shortcut) {
                        set(command.id, shortcut);
                        setRecording(null);
                      }
                    }}
                    aria-label={`Shortcut for ${command.label}`}
                    className={`min-w-36 rounded-md border px-2.5 py-1 text-center font-mono text-xs ${
                      active
                        ? 'border-blue-500 bg-blue-500/10 text-blue-300'
                        : 'border-(--c-343a46) bg-(--c-1c2029) text-(--c-d5d8df) hover:border-(--c-4b5260)'
                    }`}
                  >
                    {active ? 'Press keys…' : current ? formatShortcut(current) : 'None'}
                  </button>
                  <button
                    type="button"
                    onClick={() => set(command.id, undefined)}
                    disabled={!changed}
                    title="Reset to default"
                    className="rounded p-1 text-(--c-858d9b) hover:text-white disabled:invisible"
                  >
                    <Undo2 size={13} />
                  </button>
                  <button
                    type="button"
                    onClick={() => set(command.id, '')}
                    disabled={!current}
                    title="Remove shortcut"
                    className="rounded p-1 text-(--c-858d9b) hover:text-white disabled:invisible"
                  >
                    <X size={13} />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      ))}

      {conflicts.size > 0 && (
        <p className="text-[11px] text-amber-400">
          Some commands share a shortcut; only one of them will respond.
        </p>
      )}
    </div>
  );
}
