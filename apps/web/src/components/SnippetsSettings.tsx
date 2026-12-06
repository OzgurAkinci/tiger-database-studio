import { useState } from 'react';
import { Plus, Trash2 } from '../icons';

import { DEFAULT_SNIPPETS, SNIPPET_TRIGGER, type Snippet } from '../lib/snippets';
import { inputClass } from './Modal';

interface SnippetsSettingsProps {
  value: Snippet[];
  onChange: (value: Snippet[]) => void;
}

/** Snippet list: triggers on the left, the selected snippet's body on the right. */
export default function SnippetsSettings({ value, onChange }: SnippetsSettingsProps) {
  const [selected, setSelected] = useState(0);
  const index = Math.min(selected, value.length - 1);
  const current = index >= 0 ? value[index] : null;

  const update = (patch: Partial<Snippet>) =>
    onChange(value.map((item, position) => (position === index ? { ...item, ...patch } : item)));

  const add = () => {
    let number = value.length + 1;
    while (value.some((item) => item.trigger === `snippet${number}`)) number += 1;
    onChange([...value, { trigger: `snippet${number}`, body: 'SELECT ${}', description: '' }]);
    setSelected(value.length);
  };

  const remove = () => {
    onChange(value.filter((_, position) => position !== index));
    setSelected(Math.max(0, index - 1));
  };

  const duplicate =
    current &&
    value.some(
      (item, position) => position !== index && item.trigger.toLowerCase() === current.trigger.toLowerCase(),
    );
  const triggerInvalid = current ? !SNIPPET_TRIGGER.test(current.trigger) : false;

  return (
    <div className="space-y-3">
      <p className="text-[11px] text-(--c-737d8d)">
        Type a trigger in the editor and press Tab (or pick it from the suggestions). In the body,{' '}
        <code className="text-(--c-d5d8df)">{'${name}'}</code> marks a field you fill in and move between
        with Tab; <code className="text-(--c-d5d8df)">{'${}'}</code> marks where the cursor stops.
      </p>

      <div className="flex h-[340px] gap-3">
        <div className="flex w-44 shrink-0 flex-col rounded-md border border-(--c-2b303b)">
          <div className="flex-1 overflow-y-auto py-1">
            {value.map((item, position) => (
              <button
                key={position}
                type="button"
                onClick={() => setSelected(position)}
                className={`block w-full truncate px-3 py-1.5 text-left font-mono text-xs ${
                  position === index ? 'bg-blue-500/10 text-blue-400' : 'text-(--c-d5d8df) hover:bg-(--c-252b36)'
                }`}
                title={item.description}
              >
                {item.trigger}
              </button>
            ))}
            {value.length === 0 && <p className="px-3 py-2 text-[11px] text-(--c-737d8d)">No snippets.</p>}
          </div>
          <div className="flex border-t border-(--c-2b303b)">
            <button
              type="button"
              onClick={add}
              className="flex flex-1 items-center justify-center gap-1 py-1.5 text-xs text-(--c-aab1bd) hover:text-white"
            >
              <Plus size={12} /> Add
            </button>
            <button
              type="button"
              onClick={() => onChange(DEFAULT_SNIPPETS)}
              className="flex-1 py-1.5 text-xs text-(--c-aab1bd) hover:text-white"
              title="Replace the list with the built-in snippets"
            >
              Defaults
            </button>
          </div>
        </div>

        {current ? (
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <div className="flex gap-2">
              <input
                value={current.trigger}
                onChange={(event) => update({ trigger: event.target.value.trim() })}
                aria-label="Trigger"
                placeholder="Trigger"
                className={`${inputClass} w-36 font-mono`}
              />
              <input
                value={current.description}
                onChange={(event) => update({ description: event.target.value })}
                aria-label="Description"
                placeholder="Description"
                className={inputClass}
              />
              <button
                type="button"
                onClick={remove}
                title="Delete snippet"
                className="shrink-0 rounded-md border border-(--c-343a46) px-2 text-(--c-aab1bd) hover:text-red-400"
              >
                <Trash2 size={14} />
              </button>
            </div>
            {(triggerInvalid || duplicate) && (
              <p className="text-[11px] text-amber-400">
                {triggerInvalid
                  ? 'Triggers are letters, digits and _ (up to 30), starting with a letter. This snippet will not be saved.'
                  : 'Another snippet uses this trigger; only the first one is kept.'}
              </p>
            )}
            <textarea
              value={current.body}
              onChange={(event) => update({ body: event.target.value })}
              aria-label="Snippet body"
              spellCheck={false}
              className={`${inputClass} flex-1 resize-none font-mono text-xs leading-5`}
            />
          </div>
        ) : (
          <div className="flex flex-1 items-center justify-center text-xs text-(--c-737d8d)">
            Add a snippet to get started.
          </div>
        )}
      </div>
    </div>
  );
}
