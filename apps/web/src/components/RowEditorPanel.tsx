import { useEffect, useRef, useState } from 'react';
import { Key, Loader2, Lock, Save, Undo2, X } from '../icons';
import type { DatabaseColumn } from '@tiger-database-studio/contracts';

import { toEditableText } from '../hooks/useRowEditing';

/** State of a field in the panel. */
export interface RowField {
  column: string;
  /** Matching table column (type, nullability); undefined if unknown. */
  info?: DatabaseColumn;
  /** null: writable; text: why it is read-only. */
  readOnly: string | null;
  isKey: boolean;
}

interface RowEditorPanelProps {
  rowNumber: number;
  /** Table name shown in the header (e.g. public.users). */
  tableLabel: string;
  fields: RowField[];
  /** The row's values in the database. */
  original: Record<string, unknown>;
  /** Values shown, including pending changes. */
  current: Record<string, unknown>;
  /** Column focused in the grid: its field is scrolled into view and highlighted. */
  focusColumn: string;
  /** true: keyboard focus moves to the focused column's field (double-click / Enter). */
  focusField: boolean;
  onFieldFocused: () => void;
  isChanged: (column: string) => boolean;
  onChange: (column: string, value: string | null) => void;
  /** Number of rows with unsaved changes across the result. */
  pendingCount: number;
  rowChanged: boolean;
  onRevertRow: () => void;
  onDiscard: () => void;
  onSave: () => void;
  saving: boolean;
  error: string | null;
  /** Why the result cannot be edited, if so (the panel is then display-only). */
  readOnlyReason: string | null;
  onClose: () => void;
}

const BOOLEAN_TYPE = /^(bool|boolean|bit)$/i;
const LONG_TYPE = /json|xml|clob|array|\[\]/i;

/**
 * Edits a query result row in a side panel. Values go into the pending changes;
 * "Save" sends them all to the database in one operation. No SQL is shown.
 */
export default function RowEditorPanel({
  rowNumber,
  tableLabel,
  fields,
  original,
  current,
  focusColumn,
  focusField,
  onFieldFocused,
  isChanged,
  onChange,
  pendingCount,
  rowChanged,
  onRevertRow,
  onDiscard,
  onSave,
  saving,
  error,
  readOnlyReason,
  onClose,
}: RowEditorPanelProps) {
  const listRef = useRef<HTMLDivElement>(null);
  // Ctrl+Enter: call the latest save function (after the field has been committed).
  const saveRef = useRef(onSave);
  const focusedRef = useRef(onFieldFocused);
  useEffect(() => {
    saveRef.current = onSave;
    focusedRef.current = onFieldFocused;
  });

  // The focused column's field is scrolled into view; on double-click / Enter the
  // keyboard moves to it as well (arrow keys in the grid keep focus in the grid).
  useEffect(() => {
    const field = listRef.current?.querySelector<HTMLElement>(`[data-field="${CSS.escape(focusColumn)}"]`);
    if (!field) return;
    field.scrollIntoView({ block: 'nearest' });
    if (focusField) {
      focusedRef.current();
      const target = field.querySelector<HTMLElement>('input:not([readonly]), textarea:not([readonly]), button[data-value]');
      target?.focus();
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) target.select();
    }
  }, [focusColumn, focusField]);

  const editable = !readOnlyReason && fields.some((field) => !field.readOnly);

  return (
    <aside
      className="flex w-[min(420px,48%)] shrink-0 flex-col border-l border-(--c-292d36) bg-(--c-14171d)"
      aria-label="Row editor"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          onClose();
        } else if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
          // Commit the open field first (blur), then save.
          event.preventDefault();
          (document.activeElement as HTMLElement | null)?.blur();
          window.setTimeout(() => saveRef.current(), 0);
        }
      }}
    >
      <div className="flex items-center gap-2 border-b border-(--c-292d36) px-3 py-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-xs font-semibold text-(--c-e5e7eb)" title={tableLabel}>
            {editable ? 'Edit row' : 'Row'} · {tableLabel}
          </div>
          <div className="mt-0.5 text-[10px] text-gray-500">
            Row {rowNumber.toLocaleString()}
            {editable && ' · changes are saved when you click Save'}
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          title="Close (Esc)"
          className="rounded p-1 text-gray-500 hover:bg-(--c-292e39) hover:text-white"
        >
          <X size={13} />
        </button>
      </div>

      {readOnlyReason && (
        <div className="flex items-start gap-2 border-b border-(--c-292d36) bg-amber-500/5 px-3 py-2 text-[11px] text-amber-300">
          <Lock size={12} className="mt-0.5 shrink-0" />
          <span>Read-only: {readOnlyReason}.</span>
        </div>
      )}

      <div ref={listRef} className="min-h-0 flex-1 space-y-2.5 overflow-auto p-3">
        {fields.map((field) => (
          <Field
            key={field.column}
            field={field}
            readOnly={readOnlyReason ? readOnlyReason : field.readOnly}
            value={current[field.column]}
            originalValue={original[field.column]}
            changed={isChanged(field.column)}
            focused={field.column === focusColumn}
            onChange={(value) => onChange(field.column, value)}
          />
        ))}
      </div>

      {error && (
        <div className="max-h-28 shrink-0 overflow-auto border-t border-red-500/30 bg-red-500/5 px-3 py-2 text-[11px] whitespace-pre-wrap text-red-300">
          {error}
        </div>
      )}

      {editable && (
        <div className="flex shrink-0 items-center gap-2 border-t border-(--c-292d36) px-3 py-2">
          <span className="min-w-0 flex-1 truncate text-[11px] text-gray-500">
            {pendingCount > 0
              ? `${pendingCount} unsaved row${pendingCount === 1 ? '' : 's'}`
              : 'No changes'}
          </span>
          {rowChanged && (
            <button
              type="button"
              onClick={onRevertRow}
              disabled={saving}
              title="Undo the changes in this row"
              className="flex items-center gap-1 rounded px-2 py-1 text-[11px] text-gray-400 hover:bg-(--c-292e39) hover:text-white disabled:opacity-40"
            >
              <Undo2 size={11} />
              Revert row
            </button>
          )}
          {pendingCount > 0 && (
            <button
              type="button"
              onClick={onDiscard}
              disabled={saving}
              title="Discard all unsaved changes"
              className="rounded px-2 py-1 text-[11px] text-gray-400 hover:bg-(--c-292e39) hover:text-white disabled:opacity-40"
            >
              Discard
            </button>
          )}
          <button
            type="button"
            onClick={onSave}
            disabled={saving || pendingCount === 0}
            title="Save all changes to the database (Ctrl+Enter)"
            className="flex items-center gap-1.5 rounded bg-blue-600 px-3 py-1 text-[11px] font-medium text-white hover:bg-blue-500 disabled:opacity-40 disabled:hover:bg-blue-600"
          >
            {saving ? <Loader2 size={11} className="animate-spin" /> : <Save size={11} />}
            Save
          </button>
        </div>
      )}
    </aside>
  );
}

function Field({
  field,
  readOnly,
  value,
  originalValue,
  changed,
  focused,
  onChange,
}: {
  field: RowField;
  readOnly: string | null;
  value: unknown;
  originalValue: unknown;
  changed: boolean;
  focused: boolean;
  onChange: (value: string | null) => void;
}) {
  const isNull = value === null || value === undefined;
  const text = isNull ? '' : toEditableText(value);
  const dataType = field.info?.dataType ?? '';
  const nullable = field.info?.nullable ?? true;
  const isBoolean = BOOLEAN_TYPE.test(dataType) || typeof originalValue === 'boolean';
  const multiline =
    LONG_TYPE.test(dataType) || text.length > 60 || text.includes('\n') || (typeof value === 'object' && !isNull);

  // Typed text becomes a pending change when the field loses focus (or on Enter),
  // so the whole table is not re-rendered on every keystroke.
  const [draft, setDraft] = useState<string | null>(null);
  const [lastValue, setLastValue] = useState(value);
  if (value !== lastValue) {
    setLastValue(value);
    setDraft(null);
  }
  const commit = () => {
    if (draft === null) return;
    if (draft !== text || isNull) onChange(draft);
    setDraft(null);
  };

  const ring = focused ? 'border-blue-500/70' : changed ? 'border-amber-500/60' : 'border-(--c-303541)';
  const inputClass = `w-full rounded border ${ring} bg-(--c-0d0f13) px-2 py-1.5 font-mono text-[12px] text-(--c-e5e7eb) outline-none placeholder:italic placeholder:text-gray-600 focus:border-blue-500 disabled:cursor-not-allowed disabled:bg-transparent disabled:text-gray-400`;

  return (
    <div data-field={field.column}>
      <div className="mb-1 flex items-center gap-1.5 text-[11px]">
        {field.isKey && <Key size={10} className="shrink-0 text-amber-400" />}
        <span
          className={`truncate font-medium ${changed ? 'text-amber-300' : 'text-gray-300'}`}
          title={field.column}
        >
          {field.column}
        </span>
        {dataType && <span className="shrink-0 truncate text-[10px] text-gray-600">{dataType}</span>}
        {!nullable && <span className="shrink-0 text-[10px] text-gray-600">not null</span>}
        <span className="flex-1" />
        {readOnly && (
          <span className="flex shrink-0 items-center gap-1 text-[10px] text-gray-600" title={readOnly}>
            <Lock size={9} />
            read-only
          </span>
        )}
        {changed && !readOnly && (
          <button
            type="button"
            onClick={() => onChange(originalValue === null || originalValue === undefined ? null : toEditableText(originalValue))}
            title={`Undo · was ${originalValue === null || originalValue === undefined ? 'NULL' : toEditableText(originalValue)}`}
            className="flex shrink-0 items-center gap-1 text-[10px] text-amber-400 hover:text-white"
          >
            <Undo2 size={9} />
            Undo
          </button>
        )}
        {!readOnly && nullable && !isBoolean && (
          <button
            type="button"
            onClick={() => {
              setDraft(null);
              onChange(null);
            }}
            disabled={isNull && draft === null}
            title="Set to NULL"
            className="shrink-0 rounded px-1 text-[10px] text-gray-500 hover:bg-(--c-292e39) hover:text-white disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-gray-500"
          >
            NULL
          </button>
        )}
      </div>

      {isBoolean && !readOnly ? (
        <div className="flex gap-1" role="radiogroup" aria-label={field.column}>
          {(
            [
              ['true', 'true'],
              ['false', 'false'],
              ...(nullable ? [[null, 'NULL']] : []),
            ] as Array<['true' | 'false' | null, string]>
          ).map(([option, label]) => {
            const active = option === null ? isNull : !isNull && booleanText(value) === option;
            return (
              <button
                key={label}
                type="button"
                role="radio"
                aria-checked={active}
                data-value
                onClick={() => onChange(option === null ? null : booleanValue(option, originalValue))}
                className={`rounded border px-3 py-1 text-[11px] ${
                  active
                    ? 'border-blue-500 bg-blue-500/15 text-white'
                    : 'border-(--c-303541) text-gray-400 hover:text-white'
                } ${option === null ? 'italic' : ''}`}
              >
                {label}
              </button>
            );
          })}
        </div>
      ) : multiline ? (
        <textarea
          aria-label={field.column}
          value={draft ?? text}
          placeholder={isNull ? 'NULL' : ''}
          readOnly={Boolean(readOnly)}
          rows={Math.min(8, Math.max(3, (draft ?? text).split('\n').length))}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          title={readOnly ?? undefined}
          className={`${inputClass} resize-y ${readOnly ? 'cursor-default border-transparent bg-(--c-1c2029)/60 text-gray-400' : ''}`}
        />
      ) : (
        <input
          aria-label={field.column}
          value={draft ?? text}
          placeholder={isNull ? 'NULL' : ''}
          readOnly={Boolean(readOnly)}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey) {
              event.preventDefault();
              commit();
            } else if (event.key === 'Escape' && draft !== null) {
              event.stopPropagation();
              setDraft(null);
            }
          }}
          title={readOnly ?? undefined}
          className={`${inputClass} ${readOnly ? 'cursor-default border-transparent bg-(--c-1c2029)/60 text-gray-400' : ''}`}
        />
      )}
    </div>
  );
}

function booleanText(value: unknown): string {
  if (typeof value === 'boolean') return String(value);
  const text = toEditableText(value).toLowerCase();
  if (text === '1' || text === 't') return 'true';
  if (text === '0' || text === 'f') return 'false';
  return text;
}

/** Writes the value in the form the database returned (1/0 or true/false). */
function booleanValue(option: 'true' | 'false', original: unknown): string {
  if (typeof original === 'number' || original === '1' || original === '0') return option === 'true' ? '1' : '0';
  return option;
}
