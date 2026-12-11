import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import { ChevronDown, ChevronRight, Copy, Pencil } from '../icons';
import {
  childEntries,
  copyText,
  documentLabel,
  editText,
  fieldKey,
  isContainer,
  isEditableField,
  PATH_SEPARATOR,
  shellText,
  typeLabel,
  valueAt,
  valuePreview,
  valueType,
} from '../lib/documentTree';

type Row = Record<string, unknown>;

interface DocumentTreeProps {
  rows: Row[];
  /** Per row, the BSON types the JSON values hide (QueryResult.valueTypes). */
  valueTypes?: Array<Record<string, string>> | null;
  /** Number of the first row (for paged data). */
  startIndex?: number;
  /** Shown when there are no rows. */
  children?: ReactNode;
  /**
   * Pending changes of the documents: row index → field key (top-level name,
   * or a nested path joined with PATH_SEPARATOR) → typed text (null for null).
   */
  edits?: Record<number, Record<string, unknown>>;
  /** Makes values editable: records the typed text of a field. */
  onEdit?: (row: number, key: string, value: string | null) => void;
  /** Drops the pending change of a field. */
  onRevert?: (row: number, key: string) => void;
  /** Why the documents cannot be edited here; shown in the header. */
  readOnlyReason?: string | null;
}

/** Children listed before a "show more" line. */
const CHILD_PAGE = 200;
/** Expand all stops after this many visible lines. */
const EXPAND_ALL_LIMIT = 5000;

interface Line {
  id: string;
  row: number;
  path: string[];
  depth: number;
  key: string;
  value: unknown;
  type: string;
  expandable: boolean;
  /** Pending (unsaved) value of the field, if it was edited. */
  pending?: { value: unknown };
  /** "Show more" line of a long array or document. */
  more?: { parent: string; hidden: number };
}

const idOf = (row: number, path: string[]) => [String(row), ...path].join(PATH_SEPARATOR);

/**
 * Tree view of MongoDB documents: each document expands into its fields
 * (Key, Value, Type). With `onEdit`, values (also nested ones) are edited in
 * place: double-click or F2. The changes stay pending until they are saved.
 */
export default function DocumentTree({
  rows,
  valueTypes,
  startIndex = 1,
  children,
  edits,
  onEdit,
  onRevert,
  readOnlyReason,
}: DocumentTreeProps) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [shownChildren, setShownChildren] = useState<Map<string, number>>(() => new Map());
  const [selected, setSelected] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  // A new result starts collapsed.
  const [rowsSeen, setRowsSeen] = useState(rows);
  if (rowsSeen !== rows) {
    setRowsSeen(rows);
    setExpanded(new Set());
    setShownChildren(new Map());
    setSelected(null);
    setEditingId(null);
  }

  const lines = useMemo(() => {
    const result: Line[] = [];
    const visit = (row: number, path: string[], key: string, value: unknown, depth: number) => {
      const types = valueTypes?.[row];
      const type = depth === 0 ? 'object' : valueType(value, path, types);
      const rowEdits = edits?.[row];
      const pending = depth > 0 && rowEdits && fieldKey(path) in rowEdits ? { value: rowEdits[fieldKey(path)] } : undefined;
      // An edited document or array shows its new text; its old children are hidden.
      const expandable = !pending && isContainer(type, value) && childEntries(value).length > 0;
      const id = idOf(row, path);
      result.push({ id, row, path, depth, key, value, type, expandable, pending });
      if (!expandable || !expanded.has(id)) return;
      const entries = childEntries(value);
      const limit = shownChildren.get(id) ?? CHILD_PAGE;
      for (const [childKey, child] of entries.slice(0, limit)) {
        visit(row, [...path, childKey], childKey, child, depth + 1);
      }
      if (entries.length > limit) {
        result.push({
          id: `${id}${PATH_SEPARATOR}…`,
          row,
          path,
          depth: depth + 1,
          key: '',
          value: null,
          type: '',
          expandable: false,
          more: { parent: id, hidden: entries.length - limit },
        });
      }
    };
    rows.forEach((row, index) => {
      const label = documentLabel(row, valueTypes?.[index]);
      visit(index, [], `(${startIndex + index})${label ? ` ${label}` : ''}`, row, 0);
    });
    return result;
  }, [rows, valueTypes, expanded, shownChildren, startIndex, edits]);

  const canEdit = (line: Line) => Boolean(onEdit) && line.depth > 0 && !line.more && isEditableField(line.path, line.type);

  const startEdit = (line: Line) => {
    if (!canEdit(line)) return;
    setSelected(line.id);
    setEditingId(line.id);
  };

  /** Records the typed text; the original text (or null) reverts the field instead. */
  const commitEdit = (line: Line, text: string | null) => {
    setEditingId(null);
    containerRef.current?.focus();
    const key = fieldKey(line.path);
    const original = valueAt(rows[line.row], line.path);
    const types = valueTypes?.[line.row];
    const unchanged =
      text === null ? original === null || original === undefined : original !== null && original !== undefined && text === editText(original, line.path, types);

    if (unchanged) onRevert?.(line.row, key);
    else onEdit?.(line.row, key, text);

    // A new value of a document or array replaces pending changes inside it.
    for (const other of Object.keys(edits?.[line.row] ?? {})) {
      if (other.startsWith(`${key}${PATH_SEPARATOR}`)) onRevert?.(line.row, other);
    }
  };

  const cancelEdit = () => {
    setEditingId(null);
    containerRef.current?.focus();
  };

  const toggle = useCallback((id: string, open?: boolean) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (open ?? !next.has(id)) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const expandAll = () => {
    const next = new Set<string>();
    let count = 0;
    const visit = (row: number, path: string[], value: unknown, depth: number) => {
      if (count++ > EXPAND_ALL_LIMIT) return;
      const type = depth === 0 ? 'object' : valueType(value, path, valueTypes?.[row]);
      if (!isContainer(type, value)) return;
      next.add(idOf(row, path));
      for (const [key, child] of childEntries(value).slice(0, CHILD_PAGE)) visit(row, [...path, key], child, depth + 1);
    };
    rows.forEach((row, index) => visit(index, [], row, 0));
    setExpanded(next);
  };

  const copy = useCallback(
    (line: Line) => {
      const types = valueTypes?.[line.row];
      const text = line.depth === 0 ? shellText(line.value, [], types) : copyText(line.value, line.path, types);
      void navigator.clipboard.writeText(text).then(() => setCopied(line.id));
    },
    [valueTypes],
  );

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(null), 1200);
    return () => window.clearTimeout(timer);
  }, [copied]);

  // Keyboard: ↑/↓ move, → expands (or enters), ← collapses (or goes to the parent), Ctrl/⌘+C copies.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = lines.findIndex((line) => line.id === selected);
    const line = lines[index];
    const select = (next: Line | undefined) => {
      if (!next) return;
      event.preventDefault();
      setSelected(next.id);
      containerRef.current?.querySelector(`[data-line="${CSS.escape(next.id)}"]`)?.scrollIntoView({ block: 'nearest' });
    };
    if (event.key === 'ArrowDown') select(lines[index + 1] ?? lines[0]);
    else if (event.key === 'ArrowUp') select(lines[Math.max(0, index - 1)]);
    else if (!line) return;
    else if (event.key === 'ArrowRight' && line.expandable) {
      event.preventDefault();
      if (!expanded.has(line.id)) toggle(line.id, true);
      else select(lines[index + 1]);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      if (line.expandable && expanded.has(line.id)) toggle(line.id, false);
      else if (line.depth > 0) select(lines.find((item) => item.id === idOf(line.row, line.path.slice(0, -1))));
    } else if ((event.key === 'c' || event.key === 'C') && (event.ctrlKey || event.metaKey) && !window.getSelection()?.toString()) {
      event.preventDefault();
      copy(line);
    } else if (event.key === 'F2' || (event.key === 'Enter' && !line.expandable)) {
      if (canEdit(line)) {
        event.preventDefault();
        startEdit(line);
      }
    } else if (event.key === 'Enter' && line.expandable) {
      toggle(line.id);
    }
  };

  if (rows.length === 0) return <>{children}</>;

  const gridColumns = 'grid grid-cols-[minmax(200px,38%)_minmax(0,1fr)_110px]';

  return (
    <div className="flex h-full min-h-0 flex-col text-xs">
      <div className="flex h-8 shrink-0 items-center gap-3 border-b border-(--c-292d36) px-3 text-[11px] text-gray-500">
        <button type="button" onClick={expandAll} className="hover:text-white">
          Expand all
        </button>
        <button type="button" onClick={() => setExpanded(new Set())} className="hover:text-white">
          Collapse all
        </button>
        <span className="text-gray-600">
          {onEdit
            ? 'Double-click a value or press F2 to edit · values keep their BSON type · Ctrl+C copies the selected value'
            : `Read-only${readOnlyReason ? `: ${readOnlyReason}` : ''} · Ctrl+C copies the selected value`}
        </span>
      </div>

      <div
        ref={containerRef}
        role="tree"
        tabIndex={0}
        onKeyDown={(event) => {
          // Keys typed in the editor are not tree navigation.
          if (event.target !== event.currentTarget) return;
          onKeyDown(event);
        }}
        className="min-h-0 flex-1 overflow-auto font-mono outline-none"
      >
        <div className={`${gridColumns} sticky top-0 z-10 border-b border-(--c-292d36) bg-(--c-1a1e27) font-sans text-[11px] text-gray-500`}>
          <div className="px-3 py-1.5">Key</div>
          <div className="px-3 py-1.5">Value</div>
          <div className="px-3 py-1.5">Type</div>
        </div>

        {lines.map((line) => {
          const indent = { paddingLeft: 8 + line.depth * 16 };
          if (line.more) {
            const more = line.more;
            return (
              <div key={line.id} data-line={line.id} className="py-1" style={indent}>
                <button
                  type="button"
                  onClick={() =>
                    setShownChildren((current) =>
                      new Map(current).set(more.parent, (current.get(more.parent) ?? CHILD_PAGE) + CHILD_PAGE * 5),
                    )
                  }
                  className="pl-5 font-sans text-[11px] text-blue-400 hover:text-blue-300"
                >
                  Show more ({more.hidden.toLocaleString()} hidden)
                </button>
              </div>
            );
          }

          const open = expanded.has(line.id);
          const isSelected = selected === line.id;
          return (
            <div
              key={line.id}
              data-line={line.id}
              role="treeitem"
              aria-expanded={line.expandable ? open : undefined}
              aria-selected={isSelected}
              onClick={() => setSelected(line.id)}
              onDoubleClick={() => (line.expandable ? toggle(line.id) : startEdit(line))}
              // A double click toggles the node; it should not also select text.
              onMouseDown={(event) => event.detail > 1 && event.preventDefault()}
              className={`group ${gridColumns} border-b border-(--c-202530) ${
                isSelected ? 'bg-(--c-1f2b3d)' : 'hover:bg-(--c-1c2029)'
              }`}
            >
              <div className="flex min-w-0 items-center gap-1 py-1 pr-2" style={indent}>
                {line.expandable ? (
                  <button
                    type="button"
                    aria-label={open ? 'Collapse' : 'Expand'}
                    onClick={(event) => {
                      event.stopPropagation();
                      toggle(line.id);
                    }}
                    className="shrink-0 text-gray-500 hover:text-white"
                  >
                    {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  </button>
                ) : (
                  <span className="w-[13px] shrink-0" />
                )}
                <span className={`truncate ${line.depth === 0 ? 'text-gray-200' : 'text-(--tree-key)'}`} title={line.key}>
                  {line.key}
                </span>
              </div>
              {editingId === line.id ? (
                <TreeValueEditor
                  initial={
                    line.pending
                      ? line.pending.value === null
                        ? null
                        : String(line.pending.value)
                      : line.value === null || line.value === undefined
                        ? null
                        : editText(line.value, line.path, valueTypes?.[line.row])
                  }
                  multiline={isContainer(line.type, line.value)}
                  onCommit={(text) => commitEdit(line, text)}
                  onCancel={cancelEdit}
                />
              ) : (
              <div className="flex min-w-0 items-center gap-2 px-3 py-1">
                {line.pending ? (
                  <span
                    className="truncate italic text-amber-400"
                    title={`Unsaved: ${line.pending.value === null ? 'null' : String(line.pending.value)}`}
                  >
                    {line.pending.value === null ? 'null' : String(line.pending.value).replace(/\s+/g, ' ')}
                  </span>
                ) : (
                <span className={`truncate ${valueColor(line.type)}`} title={valuePreview(line.value, line.type, 2000)}>
                  {line.depth === 0 ? valuePreview(line.value, 'object') : valuePreview(line.value, line.type)}
                </span>
                )}
                {canEdit(line) && (
                  <button
                    type="button"
                    title="Edit value (F2)"
                    onClick={(event) => {
                      event.stopPropagation();
                      startEdit(line);
                    }}
                    className="ml-auto shrink-0 text-gray-500 opacity-0 hover:text-white group-hover:opacity-100"
                  >
                    <Pencil size={11} />
                  </button>
                )}
                <button
                  type="button"
                  title={line.depth === 0 ? 'Copy document' : 'Copy value'}
                  onClick={(event) => {
                    event.stopPropagation();
                    copy(line);
                  }}
                  className={`${canEdit(line) ? '' : 'ml-auto '}shrink-0 text-gray-500 opacity-0 hover:text-white group-hover:opacity-100`}
                >
                  {copied === line.id ? <span className="font-sans text-[10px] text-green-400">Copied</span> : <Copy size={12} />}
                </button>
              </div>
              )}
              <div className="truncate px-3 py-1 font-sans text-[11px] text-gray-500">
                {line.depth === 0 ? 'Document' : typeLabel(line.type)}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

interface TreeValueEditorProps {
  /** Text to edit; null for a null value. */
  initial: string | null;
  /** Documents and arrays are edited in mongosh syntax over several lines. */
  multiline: boolean;
  onCommit: (text: string | null) => void;
  onCancel: () => void;
}

/**
 * Inline editor of a tree value. Enter saves (Ctrl+Enter for documents and
 * arrays), Esc cancels, the null button sets the value to null.
 */
function TreeValueEditor({ initial, multiline, onCommit, onCancel }: TreeValueEditorProps) {
  const [text, setText] = useState(initial ?? '');
  const [isNull, setIsNull] = useState(initial === null);
  const inputRef = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const done = useRef(false);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const finish = (value: string | null | undefined) => {
    if (done.current) return;
    done.current = true;
    if (value === undefined) onCancel();
    else onCommit(value);
  };

  const common = {
    ref: inputRef,
    'aria-label': 'Field value',
    value: isNull ? '' : text,
    placeholder: isNull ? 'null' : '',
    spellCheck: false,
    onChange: (event: { target: { value: string } }) => {
      setIsNull(false);
      setText(event.target.value);
    },
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        finish(undefined);
      } else if (event.key === 'Enter' && (!multiline || event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        finish(isNull ? null : text);
      }
    },
    onBlur: () => finish(isNull ? null : text),
    onClick: (event: { stopPropagation: () => void }) => event.stopPropagation(),
    onDoubleClick: (event: { stopPropagation: () => void }) => event.stopPropagation(),
    className:
      'min-w-0 flex-1 resize-y bg-transparent px-3 py-1 font-mono text-xs text-white outline-none placeholder:italic placeholder:text-gray-600',
  };

  return (
    <div className="col-span-2 flex items-start bg-(--c-0d0f13) ring-1 ring-inset ring-blue-500">
      {multiline ? (
        <textarea {...common} rows={Math.min(12, Math.max(3, text.split('\n').length))} />
      ) : (
        <input {...common} />
      )}
      <button
        type="button"
        title="Set to null"
        // Keeps the editor focused, so blur does not save the old text first.
        onMouseDown={(event) => event.preventDefault()}
        onClick={(event) => {
          event.stopPropagation();
          finish(null);
        }}
        className="shrink-0 px-2 py-1 font-sans text-[10px] text-gray-500 hover:text-white"
      >
        null
      </button>
    </div>
  );
}

/** Value colors come from theme variables (index.css), so they read well in both themes. */
function valueColor(type: string): string {
  switch (type) {
    case 'string':
      return 'text-(--tree-string)';
    case 'int':
    case 'double':
    case 'long':
    case 'decimal':
      return 'text-(--tree-number)';
    case 'bool':
      return 'text-(--tree-bool)';
    case 'null':
      return 'text-(--tree-muted)';
    case 'array':
    case 'object':
      return 'text-gray-400';
    default:
      return 'text-(--tree-special)';
  }
}
