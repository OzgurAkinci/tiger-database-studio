import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { Check, ChevronDown, X } from '../icons';

interface FontComboboxProps {
  id: string;
  value: string;
  onChange: (value: string) => void;
  choices: string[];
  placeholder: string;
  /** CSS fallback after the previewed family (e.g. monospace). */
  previewFallback: string;
  className: string;
}

/** Gap between the field and the list, and the list's distance from the window edge. */
const GAP = 4;
const MARGIN = 8;
const MAX_HEIGHT = 300;

/**
 * Font family field with a themed, scrollable suggestion list (the native
 * datalist popup is white and cannot be scrolled reliably with many fonts).
 * Any family can be typed; typing filters the list.
 */
export default function FontCombobox({
  id,
  value,
  onChange,
  choices,
  placeholder,
  previewFallback,
  className,
}: FontComboboxProps) {
  const fieldRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const [open, setOpen] = useState(false);
  /** Text typed since the list opened; null shows every choice. */
  const [query, setQuery] = useState<string | null>(null);
  const [active, setActive] = useState(-1);
  const [position, setPosition] = useState<{ left: number; width: number; top?: number; bottom?: number; maxHeight: number } | null>(null);

  const filtered = useMemo(() => {
    const needle = query?.trim().toLowerCase();
    return needle ? choices.filter((choice) => choice.toLowerCase().includes(needle)) : choices;
  }, [choices, query]);

  const show = (fromTyping: boolean) => {
    if (!open) {
      setOpen(true);
      if (!fromTyping) {
        setQuery(null);
        setActive(choices.indexOf(value));
      }
    }
  };

  const close = () => {
    setOpen(false);
    setQuery(null);
    setActive(-1);
  };

  const pick = (choice: string) => {
    onChange(choice);
    close();
  };

  // Below the field, or above it when there is clearly more room there.
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const field = fieldRef.current?.getBoundingClientRect();
      if (!field) return;
      const below = window.innerHeight - field.bottom - GAP - MARGIN;
      const above = field.top - GAP - MARGIN;
      const up = below < 160 && above > below;
      setPosition({
        left: field.left,
        width: field.width,
        ...(up ? { bottom: window.innerHeight - field.top + GAP } : { top: field.bottom + GAP }),
        maxHeight: Math.max(80, Math.min(MAX_HEIGHT, up ? above : below)),
      });
    };
    place();
    // The dialog body scrolls: the list follows the field (not when the list itself scrolls).
    const onScroll = (event: Event) => {
      if (!listRef.current?.contains(event.target as Node)) place();
    };
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', place);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!fieldRef.current?.contains(target) && !listRef.current?.contains(target)) close();
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('blur', close);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('blur', close);
    };
  }, [open]);

  // Keeps the highlighted choice visible when the list opens and while moving with the arrow keys.
  const placed = open && position !== null;
  useEffect(() => {
    if (!placed || active < 0) return;
    listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [placed, active]);

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) {
        show(false);
        return;
      }
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActive((current) => Math.max(0, Math.min(filtered.length - 1, current + step)));
    } else if (event.key === 'Enter' && open) {
      event.preventDefault();
      if (active >= 0 && filtered[active] !== undefined) pick(filtered[active]);
      else close();
    } else if (event.key === 'Escape' && open) {
      // Closes the list, not the dialog.
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === 'Tab') {
      close();
    }
  };

  const listId = `${id}-choices`;

  return (
    <div ref={fieldRef} className="relative flex-1">
      <input
        id={id}
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={open && active >= 0 ? `${listId}-${active}` : undefined}
        value={value}
        placeholder={placeholder}
        onChange={(event) => {
          onChange(event.target.value);
          setQuery(event.target.value);
          setActive(0);
          show(true);
        }}
        onClick={() => show(false)}
        onKeyDown={onKeyDown}
        className={`${className} ${value ? 'pr-14' : 'pr-8'}`}
        spellCheck={false}
        autoComplete="off"
      />
      <div className="absolute right-1.5 top-1/2 flex -translate-y-1/2 items-center gap-0.5">
        {value && (
          <button
            type="button"
            onClick={() => onChange('')}
            title="Use the default font"
            className="rounded p-0.5 text-(--c-737d8d) hover:text-white"
          >
            <X size={13} />
          </button>
        )}
        <button
          type="button"
          tabIndex={-1}
          aria-label="Show fonts"
          onClick={() => (open ? close() : show(false))}
          className="rounded p-0.5 text-(--c-737d8d) hover:text-white"
        >
          <ChevronDown size={14} />
        </button>
      </div>

      {open &&
        position &&
        createPortal(
          <ul
            ref={listRef}
            id={listId}
            role="listbox"
            onMouseDown={(event) => event.preventDefault()}
            style={position}
            className="fixed z-[80] overflow-y-auto overscroll-contain rounded-md border border-(--c-343a46) bg-(--c-1a1e27) p-1 shadow-[0_12px_32px_rgba(0,0,0,0.45)]"
          >
            {filtered.length === 0 ? (
              <li className="px-2.5 py-1.5 text-xs text-(--c-737d8d)">
                No matching fonts. The typed name is used as is.
              </li>
            ) : (
              filtered.map((choice, index) => (
                <li
                  key={choice}
                  id={`${listId}-${index}`}
                  data-index={index}
                  role="option"
                  aria-selected={choice === value}
                  onMouseEnter={() => setActive(index)}
                  onClick={() => pick(choice)}
                  className={`flex cursor-pointer items-center gap-2 rounded px-2.5 py-1.5 text-sm text-(--c-d5d8df) ${
                    index === active ? 'bg-(--c-252b36)' : ''
                  }`}
                >
                  <span className="min-w-0 flex-1 truncate" style={{ fontFamily: `"${choice}", ${previewFallback}` }}>
                    {choice}
                  </span>
                  {choice === value && <Check size={13} className="shrink-0 text-blue-400" />}
                </li>
              ))
            )}
          </ul>,
          document.body,
        )}
    </div>
  );
}
