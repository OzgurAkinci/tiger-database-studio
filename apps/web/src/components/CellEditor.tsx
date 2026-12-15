import { Check, X } from '../icons';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { toEditableText } from '../hooks/useRowEditing';

interface CellEditorProps {
  value: unknown;
  onCommit: (value: string | null, moveNext?: boolean) => void;
  onCancel: () => void;
}

const actionClass =
  'flex size-[22px] items-center justify-center rounded text-(--c-9ca3af) hover:bg-(--c-292e39)';

/**
 * Inline cell editor with an action bar next to the cell.
 * Enter or ✓: apply · Tab: apply and move right · Esc or ✕: discard ·
 * NULL: set the value to NULL. Clicking elsewhere applies the change.
 */
export default function CellEditor({ value, onCommit, onCancel }: CellEditorProps) {
  const [text, setText] = useState(() => toEditableText(value));
  const [isNull, setIsNull] = useState(value === null);
  const inputRef = useRef<HTMLInputElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const done = useRef(false);
  // The action bar sits right of the cell; it flips to the left when it would be clipped.
  const [flip, setFlip] = useState(false);

  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar) return;
    let scroller = toolbar.parentElement;
    while (scroller && !/(auto|scroll|hidden)/.test(getComputedStyle(scroller).overflowX)) {
      scroller = scroller.parentElement;
    }
    const limit = scroller ? scroller.getBoundingClientRect().right : window.innerWidth;
    if (toolbar.getBoundingClientRect().right > limit) setFlip(true);
  }, []);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const commit = (moveNext = false, forceNull = false) => {
    if (done.current) return;
    done.current = true;
    onCommit(forceNull || isNull ? null : text, moveNext);
  };

  const cancel = () => {
    if (done.current) return;
    done.current = true;
    onCancel();
  };

  // Buttons act on mousedown so they run before the input's blur commits.
  const stop = (event: React.MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <div className="flex items-center bg-(--c-0d0f13) ring-1 ring-inset ring-blue-500">
      <input
        ref={inputRef}
        aria-label="Cell value"
        value={isNull ? '' : text}
        placeholder={isNull ? 'NULL' : ''}
        onChange={(event) => {
          setIsNull(false);
          setText(event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            commit();
          } else if (event.key === 'Tab') {
            event.preventDefault();
            commit(true);
          } else if (event.key === 'Escape') {
            event.preventDefault();
            cancel();
          }
        }}
        onBlur={() => commit()}
        className="min-w-[140px] flex-1 bg-transparent px-(--app-grid-pad-x) py-(--app-grid-pad-y) text-(--c-e5e7eb) outline-none placeholder:italic placeholder:text-gray-600"
      />
      <div
        ref={toolbarRef}
        role="toolbar"
        aria-label="Cell edit actions"
        onMouseDown={(event) => event.preventDefault()}
        className={`absolute top-1/2 z-30 flex ${flip ? 'right-full mr-1' : 'left-full ml-1'} -translate-y-1/2 items-center gap-px rounded-md border border-(--c-343a46) bg-(--c-202530) p-0.5 shadow-lg shadow-black/30`}
      >
        <button
          type="button"
          title="Set NULL"
          onMouseDown={(event) => {
            stop(event);
            commit(false, true);
          }}
          className="h-[22px] rounded px-1.5 text-[9px] font-semibold text-(--c-858d9b) hover:bg-(--c-292e39) hover:text-(--c-e5e7eb)"
        >
          NULL
        </button>
        <span className="mx-0.5 h-3.5 w-px bg-(--c-343a46)" />
        <button
          type="button"
          title="Apply (Enter)"
          aria-label="Apply"
          onMouseDown={(event) => {
            stop(event);
            commit();
          }}
          className={`${actionClass} hover:text-emerald-400`}
        >
          <Check size={13} strokeWidth={2.5} />
        </button>
        <button
          type="button"
          title="Discard (Esc)"
          aria-label="Discard"
          onMouseDown={(event) => {
            stop(event);
            cancel();
          }}
          className={`${actionClass} hover:text-red-400`}
        >
          <X size={13} strokeWidth={2.5} />
        </button>
      </div>
    </div>
  );
}
