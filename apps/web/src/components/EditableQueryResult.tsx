import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Loader2, Save } from '../icons';
import type {
  CompletionMetadata,
  ConnectionProfile,
  DatabaseColumn,
  RowChange,
} from '@tiger-database-studio/contracts';

import { connectionsApi } from '../api/connections';
import { errorMessage } from '../api/client';
import { useForeignKeyNavigation, type OpenRelated } from '../hooks/useForeignKeyNavigation';
import { useAppSettings } from '../hooks/useSettings';
import { useRowEditing } from '../hooks/useRowEditing';
import { buildColumnInfo } from '../lib/columnInfo';
import { databases } from '../lib/databases';
import { connectionSafety } from '../lib/environments';
import { PATH_SEPARATOR, valueAt } from '../lib/documentTree';
import { mongoEditableFind } from '../lib/mongo';
import { mapEditableResult, parseSelectList, parseTableName, type EditCheck } from '../lib/resultEditing';
import CellEditor from './CellEditor';
import DocumentTree from './DocumentTree';
import Modal, { primaryButtonClass, secondaryButtonClass } from './Modal';
import ResultGrid, { type RowPanelControls } from './ResultGrid';
import RowEditorPanel, { type RowField } from './RowEditorPanel';

type Row = Record<string, unknown>;

interface EditableQueryResultProps {
  columns: string[];
  rows: Row[];
  /** SQL that produced the result (the table and SELECT list are derived from it). */
  sql: string | null;
  /** Output of guessTableName; null for joins and subqueries. */
  tableName: string | null;
  connection: ConnectionProfile | undefined;
  /** Schema selected in the tab (for unqualified table names). */
  schema: string | null;
  completion: CompletionMetadata | null;
  /** Why editing is currently disabled, if it is (query running, open transaction…). */
  blockedReason: string | null;
  searchTarget: HTMLElement | null;
  /** Receives the saved rows to write back into the result. */
  onRowsChange: (rows: Row[]) => void;
  /** Opens records linked by a foreign key in a filtered table tab. */
  onOpenRelated?: OpenRelated;
  /** MongoDB: show the documents as a tree (edited in place like the grid). */
  treeView?: boolean;
  /** BSON types the JSON values hide (QueryResult.valueTypes), for the tree. */
  valueTypes?: Array<Record<string, string>> | null;
  /** Column types reported with the result (QueryResult.columnTypes). */
  columnTypes?: ReadonlyArray<string | null> | null;
}

/**
 * Rows with the pending changes applied. A nested field changed in the tree is
 * stored under its path key (`address␟city`); it is written into a copy of its
 * top-level field instead of staying as an extra column.
 */
function applyNestedEdits(rows: Row[], edits: Record<number, Record<string, unknown>>): Row[] {
  return rows.map((row, index) => {
    const changed = Object.keys(edits[index] ?? {}).filter((key) => key.includes(PATH_SEPARATOR));
    if (changed.length === 0) return row;
    const next: Row = structuredClone(Object.fromEntries(Object.entries(row).filter(([key]) => !key.includes(PATH_SEPARATOR))));
    for (const key of changed) {
      const path = key.split(PATH_SEPARATOR);
      const parent = valueAt(next, path.slice(0, -1));
      if (parent && typeof parent === 'object') (parent as Row)[path[path.length - 1]] = edits[index][key];
    }
    return next;
  });
}

/** Saved rows are re-read from the database up to this count. */
const MAX_REFRESH_ROWS = 20;

// Row array → version: pending changes reset when a new result arrives.
const versions = new WeakMap<object, string>();
let nextVersion = 0;
const versionOf = (rows: Row[]) => {
  let version = versions.get(rows);
  if (!version) {
    version = `r${++nextVersion}`;
    versions.set(rows, version);
  }
  return version;
};

interface Target {
  schema: string;
  table: string;
}

/** Resolves the table's schema: as written in the SQL, from the tab, the default, or the only match. */
function resolveTarget(
  tableName: string | null,
  schema: string | null,
  completion: CompletionMetadata | null,
): Target | null {
  const parsed = tableName ? parseTableName(tableName) : null;
  if (!parsed) return null;
  if (parsed.schema) return { schema: parsed.schema, table: parsed.table };

  const schemas = completion?.schemas ?? {};
  const has = (name: string | null | undefined) =>
    name && schemas[name] && Object.keys(schemas[name]).some((table) => table.toLowerCase() === parsed.table.toLowerCase());
  for (const candidate of [schema, completion?.defaultSchema]) {
    if (has(candidate)) return { schema: candidate!, table: parsed.table };
  }
  const matches = Object.keys(schemas).filter((name) => has(name));
  if (matches.length === 1) return { schema: matches[0], table: parsed.table };
  const fallback = schema ?? completion?.defaultSchema;
  return fallback ? { schema: fallback, table: parsed.table } : null;
}

/** Uses the table's actual name (e.g. `Users` in the query, `users` in the table). */
function canonicalTable(target: Target, completion: CompletionMetadata | null): Target {
  const tables = Object.keys(completion?.schemas?.[target.schema] ?? {});
  const exact = tables.find((name) => name === target.table);
  if (exact) return target;
  const loose = tables.filter((name) => name.toLowerCase() === target.table.toLowerCase());
  return loose.length === 1 ? { ...target, table: loose[0] } : target;
}

/**
 * Query result grid. When the result comes from a single table and includes its
 * primary key, cells can be edited in place or in the row panel on the right.
 * Changes are saved in a single transaction without showing SQL.
 */
export default function EditableQueryResult({
  columns,
  rows,
  sql,
  tableName,
  connection,
  schema,
  completion,
  blockedReason,
  searchTarget,
  onRowsChange,
  onOpenRelated,
  treeView = false,
  valueTypes = null,
  columnTypes = null,
}: EditableQueryResultProps) {
  const settings = useAppSettings();
  const safety = connectionSafety(connection);
  const connectionId = connection?.id ?? null;

  // MongoDB: a single find() on one collection, edited by _id like the Data Viewer.
  const mongo = connection?.type === 'mongodb';
  const mongoFind = useMemo(() => (mongo && sql ? mongoEditableFind(sql) : null), [mongo, sql]);
  const target = useMemo(() => {
    if (mongo) {
      const database = mongoFind?.database ?? schema ?? completion?.defaultSchema ?? null;
      return mongoFind && database ? { schema: database, table: mongoFind.collection } : null;
    }
    const resolved = resolveTarget(tableName, schema, completion);
    return resolved ? canonicalTable(resolved, completion) : null;
  }, [mongo, mongoFind, tableName, schema, completion]);
  const select = useMemo(
    () => (mongo ? (mongoFind?.select ?? null) : sql ? parseSelectList(sql) : null),
    [mongo, mongoFind, sql],
  );

  // Is editing disabled at the connection level? (Then there is no need to read columns.)
  const connectionReason = !connection
    ? null
    : safety.readOnly
      ? 'the connection is read-only'
      : !databases[connection.type].supports.rowEditing
        ? `${databases[connection.type].label} results cannot be edited here`
        : null;

  // Table columns (primary key, types; also the header tooltips when editing is off).
  const columnsKey = target && connectionId ? `${connectionId}|${target.schema}|${target.table}` : null;
  const [tableColumns, setTableColumns] = useState<{ key: string; columns: DatabaseColumn[] | null; error?: string } | null>(null);
  useEffect(() => {
    if (!columnsKey || !target || !connectionId) return;
    let cancelled = false;
    connectionsApi
      .getColumns(connectionId, target.schema, target.table)
      .then((response) => {
        if (!cancelled) setTableColumns({ key: columnsKey, columns: response.columns });
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setTableColumns({ key: columnsKey, columns: null, error: errorMessage(error, 'columns could not be read') });
        }
      });
    return () => {
      cancelled = true;
    };
    // target changes together with columnsKey.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [columnsKey]);
  const loaded = tableColumns && tableColumns.key === columnsKey ? tableColumns : null;

  const check: EditCheck | null = useMemo(() => {
    if (!target || !select) return null;
    if (!loaded) return null;
    if (!loaded.columns) return { ok: false, reason: loaded.error ?? 'columns could not be read' };
    if (loaded.columns.length === 0) return { ok: false, reason: `table ${target.schema}.${target.table} was not found` };
    const result = mapEditableResult(columns, loaded.columns, select);
    // The SQL wording ("SELECT list") does not fit MongoDB.
    if (mongo && !result.ok && !columns.includes('_id')) return { ok: false, reason: 'include _id in the projection' };
    return result;
  }, [target, select, loaded, columns, mongo]);

  const editable = check?.ok ? check.result : null;
  /** Reason shown when the panel opens read-only. */
  const readOnlyReason =
    connectionReason ??
    blockedReason ??
    (check && !check.ok ? check.reason : null) ??
    (mongo && !mongoFind ? 'only the result of a single find() on one collection can be edited' : null);
  const canEdit = Boolean(editable) && !readOnlyReason;

  const version = useMemo(() => versionOf(rows), [rows]);
  const editing = useRowEditing({
    version,
    rows,
    columns,
    primaryKey: editable?.keyColumns ?? [],
    canUpdate: canEdit,
    canInsert: false,
  });

  // Foreign key navigation: only columns selected as-is carry the table's values.
  const foreignKeys = useForeignKeyNavigation({
    connectionId,
    schema: target?.schema ?? null,
    table: select ? (target?.table ?? null) : null,
    rows: canEdit ? editing.displayRows : rows,
    onOpenRelated,
    isTableColumn: (column) => {
      if (!select) return false;
      const lower = column.toLowerCase();
      if (select.derived.some((name) => name.toLowerCase() === lower)) return false;
      return select.star || select.plain.some((name) => name.toLowerCase() === lower);
    },
  });

  // Header tooltips: reported types plus the table's metadata for columns selected as-is.
  const columnInfo = useMemo(
    () =>
      buildColumnInfo(
        columns,
        columnTypes,
        loaded?.columns && target && select
          ? {
              columns: loaded.columns,
              label: `${target.schema}.${target.table}`,
              isTableColumn: (column) => {
                const lower = column.toLowerCase();
                if (select.derived.some((name) => name.toLowerCase() === lower)) return false;
                return select.star || select.plain.some((name) => name.toLowerCase() === lower);
              },
            }
          : null,
      ),
    [columns, columnTypes, loaded, target, select],
  );

  const isWritable = (column: string) =>
    Boolean(editable?.writable.has(column)) && !editable!.keyColumns.includes(column);

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<{ version: string; message: string } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const error = saveError?.version === version ? saveError.message : null;

  const production = safety.environment === 'production';
  const mustConfirm =
    settings.confirmDataChanges === 'always' || (settings.confirmDataChanges === 'production' && production);

  /** Maps result column names to table column names. */
  const toTableNames = (values: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(values).map(([column, value]) => [editable!.columnInfo.get(column)?.name ?? column, value]),
    );

  const save = async () => {
    if (!editable || !target || !connectionId || saving) return;
    const changes: RowChange[] = editing.buildChanges().flatMap((change) =>
      change.type === 'update' ? [{ ...change, key: toTableNames(change.key), values: toTableNames(change.values) }] : [],
    );
    if (changes.length === 0) return;

    setSaving(true);
    setSaveError(null);
    setConfirming(false);
    const editedRows = editing.editedRows;
    const updated = applyNestedEdits(editing.displayRows.slice(0, rows.length), editing.pendingEdits);
    try {
      await connectionsApi.applyChanges(connectionId, target.schema, target.table, { changes });

      // Read the database's final values (triggers, type conversions).
      if (editedRows.length <= MAX_REFRESH_ROWS) {
        await Promise.all(
          editedRows.map(async (index) => {
            try {
              const response = await connectionsApi.getTableData(connectionId, target.schema, target.table, {
                limit: 2,
                includeTotal: false,
                filters: editable.keyColumns.map((column) => ({
                  column: editable.columnInfo.get(column)!.name,
                  operator: 'eq' as const,
                  value: String(rows[index][column]),
                })),
              });
              const fresh = response.rows.length === 1 ? response.rows[0] : null;
              if (!fresh) return;
              const merged = { ...updated[index] };
              for (const [column, info] of editable.writable) {
                if (info.name in fresh) merged[column] = fresh[info.name];
              }
              updated[index] = merged;
            } catch {
              // If it cannot be read, the entered values are shown.
            }
          }),
        );
      }
      onRowsChange(updated);
    } catch (applyError) {
      setSaveError({ version, message: errorMessage(applyError, 'Changes could not be saved.') });
    } finally {
      setSaving(false);
    }
  };

  const requestSave = () => {
    if (editing.pendingCount === 0) return;
    if (mustConfirm) setConfirming(true);
    else void save();
  };

  const tableLabel = target ? `${target.schema}.${target.table}` : '';
  const showPanel = Boolean(target && select && (editable || (check && !check.ok) || connectionReason));

  const fields = (): RowField[] =>
    columns.map((column) => {
      const info = editable?.columnInfo.get(column) ?? (check?.ok ? undefined : loaded?.columns?.find((item) => item.name === column));
      const isKey = Boolean(editable?.keyColumns.includes(column) ?? info?.isPrimaryKey);
      return {
        column,
        info,
        isKey,
        readOnly: isKey
          ? 'primary key: identifies the row'
          : !editable
            ? 'not editable'
            : editable.writable.has(column)
              ? null
              : info
                ? 'computed or renamed in the query'
                : `not a column of ${tableLabel}`,
      };
    });

  return (
    <div className="flex h-full min-h-0 flex-col">
      {canEdit && editing.pendingCount > 0 && (
        <div className="flex h-8 shrink-0 items-center gap-3 border-b border-amber-500/30 bg-amber-500/5 px-3 text-[11px]">
          <span className="text-amber-300">
            {editing.pendingCount} unsaved row{editing.pendingCount === 1 ? '' : 's'} in {tableLabel}
          </span>
          {error && (
            <span className="flex min-w-0 items-center gap-1 truncate text-red-400" title={error}>
              <AlertTriangle size={11} className="shrink-0" />
              {error}
            </span>
          )}
          <span className="flex-1" />
          <button
            type="button"
            onClick={editing.discard}
            disabled={saving}
            className="rounded px-2 py-0.5 text-gray-400 hover:bg-(--c-292e39) hover:text-white disabled:opacity-40"
          >
            Discard
          </button>
          <button
            type="button"
            onClick={requestSave}
            disabled={saving}
            className="flex items-center gap-1.5 rounded bg-blue-600 px-2.5 py-0.5 font-medium text-white hover:bg-blue-500 disabled:opacity-40"
          >
            {saving ? <Loader2 size={11} className="animate-spin" /> : <Save size={11} />}
            Save
          </button>
        </div>
      )}

      <div className="min-h-0 flex-1">
        {treeView ? (
          <DocumentTree
            rows={rows}
            valueTypes={valueTypes}
            readOnlyReason={canEdit ? null : readOnlyReason}
            {...(canEdit && {
              edits: editing.pendingEdits,
              // Only fields the result shows as stored (not _id, not renamed) are written.
              onEdit: (rowIndex: number, key: string, value: string | null) => {
                if (isWritable(key.split(PATH_SEPARATOR)[0])) editing.setCellValue(rowIndex, key, value);
              },
              onRevert: editing.clearCellValue,
            })}
          />
        ) : (
        <ResultGrid
          columns={columns}
          rows={canEdit ? editing.displayRows : rows}
          searchable
          searchTarget={searchTarget}
          tableName={tableName}
          databaseType={connection?.type ?? null}
          columnInfo={columnInfo}
          {...(editable && { primaryKey: editable.keyColumns })}
          {...foreignKeys}
          {...(canEdit && {
            isCellChanged: editing.isCellChanged,
            editingCell: editing.editingCell,
            onCellDoubleClick: (rowIndex: number, column: string) => {
              if (!isWritable(column)) return false;
              editing.startEdit(rowIndex, column);
            },
            renderEditor: (rowIndex: number, column: string) => (
              <CellEditor
                key={`${rowIndex}:${column}`}
                value={editing.displayRows[rowIndex]?.[column] ?? null}
                onCommit={editing.commitEdit}
                onCancel={editing.cancelEdit}
              />
            ),
          })}
          {...(showPanel && {
            rowPanelLabel: canEdit ? 'Edit row' : 'Row',
            rowPanel: (rowIndex: number, column: string, panel: RowPanelControls) => (
              <RowEditorPanel
                key={version}
                rowNumber={rowIndex + 1}
                tableLabel={tableLabel}
                fields={fields()}
                original={rows[rowIndex] ?? {}}
                current={(canEdit ? editing.displayRows : rows)[rowIndex] ?? {}}
                focusColumn={column}
                focusField={panel.focusField}
                onFieldFocused={panel.onFieldFocused}
                isChanged={(name) => canEdit && editing.isCellChanged(rowIndex, name)}
                onChange={(name, value) => {
                  if (isWritable(name)) editing.setCellValue(rowIndex, name, value);
                }}
                pendingCount={canEdit ? editing.pendingCount : 0}
                rowChanged={canEdit && editing.editedRows.includes(rowIndex)}
                onRevertRow={() => editing.revertRow(rowIndex)}
                onDiscard={editing.discard}
                onSave={requestSave}
                saving={saving}
                error={error}
                readOnlyReason={canEdit ? null : readOnlyReason}
                onClose={panel.close}
              />
            ),
          })}
        />
        )}
      </div>

      {confirming && (
        <Modal
          title="Save changes?"
          subtitle={`${editing.pendingCount} row${editing.pendingCount === 1 ? '' : 's'} in ${tableLabel}${
            production ? ' · production' : ''
          }`}
          icon={<Save size={16} />}
          onClose={() => setConfirming(false)}
          footer={
            <>
              <button type="button" onClick={() => setConfirming(false)} className={secondaryButtonClass}>
                Cancel
              </button>
              <button
                type="button"
                autoFocus
                onClick={() => void save()}
                className={
                  production
                    ? primaryButtonClass.replace('bg-blue-600', 'bg-red-600').replace('hover:bg-blue-500', 'hover:bg-red-500')
                    : primaryButtonClass
                }
              >
                Save changes
              </button>
            </>
          }
        >
          <div className="space-y-2 px-5 py-4 text-xs text-gray-300">
            {editing.editedRows.slice(0, 8).map((index) => (
              <div key={index} className="rounded border border-(--c-2b303b) px-2 py-1.5">
                <div className="mb-1 text-[10px] text-gray-500">
                  Row {index + 1} ·{' '}
                  {editable?.keyColumns.map((column) => `${column} = ${String(rows[index][column])}`).join(', ')}
                </div>
                {Object.keys(editing.pendingEdits[index] ?? {}).map((key) => {
                  const path = key.split(PATH_SEPARATOR);
                  return (
                    <div key={key} className="flex gap-2 font-mono text-[11px]">
                      <span className="text-gray-400">{path.join('.')}:</span>
                      <span className="truncate text-gray-500 line-through">{display(valueAt(rows[index], path))}</span>
                      <span className="truncate text-amber-300">{display(editing.pendingEdits[index][key])}</span>
                    </div>
                  );
                })}
              </div>
            ))}
            {editing.editedRows.length > 8 && (
              <div className="text-gray-500">…and {editing.editedRows.length - 8} more rows.</div>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}

function display(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}
