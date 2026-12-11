import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type {
  ConnectionProfile,
  DatabaseForeignKey,
  DatabaseIndex,
  SchemaSnapshotResponse,
  SchemaSnapshotTable,
} from '@tiger-database-studio/contracts';

import { errorMessage } from '../api/client';
import { connectionsApi } from '../api/connections';
import type { CompareTab, SchemaRef, TableTab } from '../hooks/useWorkspaceTabs';
import { connectionSafety } from '../lib/environments';
import { diffSchemas, syncScript, type SnapshotColumn, type TableDiff } from '../lib/schemaDiff';
import { ArrowLeftRight, FileCode2, Loader2, Table2 } from '../icons';

interface SchemaCompareViewProps {
  tab: CompareTab;
  connections: ConnectionProfile[];
  onChange: (patch: Partial<CompareTab>) => void;
  /** Opens the sync script in a new query tab on the target connection. */
  onOpenScript: (connectionId: string, sql: string) => void;
  onOpenTable: (
    connectionId: string,
    schema: string,
    table: string,
    type: 'table' | 'view',
    view?: TableTab['view'],
  ) => void;
}

type Selection =
  | { kind: 'changed'; name: string }
  | { kind: 'source'; name: string }
  | { kind: 'target'; name: string }
  | { kind: 'identical'; name: string };

const refKey = (ref: SchemaRef | null) => (ref ? `${ref.connectionId}|${ref.schema}` : '');

/** Connection + schema picker; schemas load once a connection is selected. */
function SchemaPicker({
  label,
  value,
  connections,
  onChange,
}: {
  label: string;
  value: SchemaRef | null;
  connections: ConnectionProfile[];
  onChange: (value: SchemaRef | null) => void;
}) {
  const [schemas, setSchemas] = useState<{ connectionId: string; names: string[]; error: string | null } | null>(
    null,
  );
  const connectionId = value?.connectionId ?? '';

  useEffect(() => {
    if (!connectionId) return;
    let cancelled = false;
    connectionsApi.getSchemas(connectionId).then(
      (response) => {
        if (!cancelled) setSchemas({ connectionId, names: response.schemas.map((schema) => schema.name), error: null });
      },
      (error: unknown) => {
        if (!cancelled)
          setSchemas({ connectionId, names: [], error: errorMessage(error, 'Schemas could not be loaded.') });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [connectionId]);

  const current = schemas?.connectionId === connectionId ? schemas : null;
  const names = current?.names ?? (value?.schema ? [value.schema] : []);
  const safety = connectionSafety(connections.find((item) => item.id === connectionId));

  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <span className="flex items-center gap-2 text-[10px] font-semibold tracking-wider text-gray-500">
        {label}
        {safety.info && (
          <span
            className="rounded px-1 text-[9px] leading-4"
            style={{ color: safety.info.color, background: `${safety.info.color}26` }}
          >
            {safety.info.short}
          </span>
        )}
      </span>
      <div className="flex gap-2">
        <select
          aria-label={`${label} connection`}
          value={connectionId}
          onChange={(event) =>
            onChange(event.target.value ? { connectionId: event.target.value, schema: '' } : null)
          }
          className="h-8 min-w-0 flex-1 rounded-md border border-(--c-303541) bg-(--c-1c2029) px-2 text-xs text-gray-200 outline-none"
        >
          <option value="">Select connection…</option>
          {connections.map((connection) => (
            <option key={connection.id} value={connection.id}>
              {connection.name} ({connection.type})
            </option>
          ))}
        </select>
        <select
          aria-label={`${label} schema`}
          value={value?.schema ?? ''}
          disabled={!connectionId}
          onChange={(event) => onChange({ connectionId, schema: event.target.value })}
          className="h-8 w-44 rounded-md border border-(--c-303541) bg-(--c-1c2029) px-2 text-xs text-gray-200 outline-none disabled:opacity-50"
        >
          <option value="">{connectionId && !current ? 'Loading…' : 'Select schema…'}</option>
          {names.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </div>
      {current?.error && <span className="text-[11px] text-red-400">{current.error}</span>}
    </div>
  );
}

const columnText = (column: SnapshotColumn) =>
  `${column.dataType}${column.nullable ? '' : ' NOT NULL'}${column.isPrimaryKey ? ' · PK' : ''}`;
const indexText = (index: DatabaseIndex) =>
  `${index.unique ? 'UNIQUE ' : ''}${index.name} (${index.columns.join(', ')})`;
const foreignKeyText = (fk: DatabaseForeignKey) =>
  `${fk.name}: (${fk.columns.join(', ')}) → ${fk.referencedTable} (${fk.referencedColumns.join(', ')})`;

const STATUS_CLASS = {
  added: 'text-emerald-400',
  removed: 'text-red-400',
  changed: 'text-amber-400',
} as const;

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mb-5">
      <h3 className="mb-2 text-[10px] font-semibold tracking-wider text-gray-500">{title}</h3>
      {children}
    </section>
  );
}

function ChangeList({
  added,
  removed,
}: {
  added: string[];
  removed: string[];
}) {
  if (added.length === 0 && removed.length === 0) return <p className="text-xs text-gray-600">No differences.</p>;
  return (
    <ul className="space-y-1 font-mono text-xs">
      {added.map((item) => (
        <li key={`+${item}`} className={STATUS_CLASS.added}>
          + {item} <span className="font-sans text-[10px] text-gray-500">missing in target</span>
        </li>
      ))}
      {removed.map((item) => (
        <li key={`-${item}`} className={STATUS_CLASS.removed}>
          − {item} <span className="font-sans text-[10px] text-gray-500">only in target</span>
        </li>
      ))}
    </ul>
  );
}

function TableDiffDetails({ diff }: { diff: TableDiff }) {
  const rows = [
    ...diff.addedColumns.map((column) => ({
      name: column.name,
      source: columnText(column),
      target: '—',
      status: 'added' as const,
    })),
    ...diff.changedColumns.map((change) => ({
      name: change.name,
      source: columnText(change.source),
      target: columnText(change.target),
      status: 'changed' as const,
    })),
    ...diff.removedColumns.map((column) => ({
      name: column.name,
      source: '—',
      target: columnText(column),
      status: 'removed' as const,
    })),
  ];

  return (
    <>
      <Section title="COLUMNS">
        {rows.length === 0 ? (
          <p className="text-xs text-gray-600">No differences.</p>
        ) : (
          <table className="w-full table-fixed text-xs">
            <thead>
              <tr className="text-left text-[10px] text-gray-500">
                <th className="w-1/4 pb-1 font-medium">Column</th>
                <th className="pb-1 font-medium">Source</th>
                <th className="pb-1 font-medium">Target</th>
              </tr>
            </thead>
            <tbody className="font-mono">
              {rows.map((row) => (
                <tr key={`${row.status}:${row.name}`} className="border-t border-(--c-292d36)">
                  <td className={`truncate py-1.5 pr-2 ${STATUS_CLASS[row.status]}`}>{row.name}</td>
                  <td className="truncate py-1.5 pr-2 text-gray-300">{row.source}</td>
                  <td className="truncate py-1.5 text-gray-300">{row.target}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>
      <Section title="INDEXES">
        {diff.addedIndexes === null ? (
          <p className="text-xs text-gray-600">Indexes were not compared (too many tables or not available).</p>
        ) : (
          <ChangeList added={diff.addedIndexes.map(indexText)} removed={(diff.removedIndexes ?? []).map(indexText)} />
        )}
      </Section>
      <Section title="FOREIGN KEYS">
        <ChangeList
          added={diff.addedForeignKeys.map(foreignKeyText)}
          removed={diff.removedForeignKeys.map(foreignKeyText)}
        />
      </Section>
    </>
  );
}

function ColumnList({ table }: { table: SchemaSnapshotTable }) {
  return (
    <ul className="space-y-1 font-mono text-xs text-gray-300">
      {table.columns.map((column) => (
        <li key={column.name}>
          {column.name} <span className="text-gray-500">{columnText(column)}</span>
        </li>
      ))}
    </ul>
  );
}

export default function SchemaCompareView({
  tab,
  connections,
  onChange,
  onOpenScript,
  onOpenTable,
}: SchemaCompareViewProps) {
  const [snapshots, setSnapshots] = useState<{
    key: string;
    source: SchemaSnapshotResponse;
    target: SchemaSnapshotResponse;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ignoreTypes, setIgnoreTypes] = useState<boolean | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);

  const ready = Boolean(tab.source?.schema && tab.target?.schema);
  const currentKey = `${refKey(tab.source)}>${refKey(tab.target)}`;
  const stale = snapshots !== null && snapshots.key !== currentKey;

  const compare = async () => {
    if (!tab.source || !tab.target) return;
    setLoading(true);
    setError(null);
    try {
      const [source, target] = await Promise.all([
        connectionsApi.getSchemaSnapshot(tab.source.connectionId, tab.source.schema),
        connectionsApi.getSchemaSnapshot(tab.target.connectionId, tab.target.schema),
      ]);
      setSnapshots({ key: currentKey, source, target });
      setSelection(null);
    } catch (compareError) {
      setError(errorMessage(compareError, 'Schemas could not be compared.'));
    } finally {
      setLoading(false);
    }
  };

  // Type names already differ between database types, so they are ignored by default.
  const differentTypes = snapshots ? snapshots.source.databaseType !== snapshots.target.databaseType : false;
  const typesIgnored = ignoreTypes ?? differentTypes;

  const diff = useMemo(
    () => (snapshots ? diffSchemas(snapshots.source, snapshots.target, { ignoreTypes: typesIgnored }) : null),
    [snapshots, typesIgnored],
  );

  const openScript = () => {
    if (!diff || !snapshots) return;
    onOpenScript(
      snapshots.target.connectionId,
      syncScript(diff, {
        type: snapshots.target.databaseType,
        schema: snapshots.target.schema,
        sourceType: snapshots.source.databaseType,
      }),
    );
  };

  const swap = () => onChange({ source: tab.target, target: tab.source, connectionId: tab.source?.connectionId ?? null });

  const groups: Array<{ title: string; kind: Selection['kind']; names: string[]; className: string }> = diff
    ? [
        { title: 'Different', kind: 'changed', names: diff.changed.map((item) => item.name), className: STATUS_CLASS.changed },
        { title: 'Missing in target', kind: 'source', names: diff.onlyInSource.map((item) => item.name), className: STATUS_CLASS.added },
        { title: 'Only in target', kind: 'target', names: diff.onlyInTarget.map((item) => item.name), className: STATUS_CLASS.removed },
        { title: 'Identical', kind: 'identical', names: diff.identical, className: 'text-gray-500' },
      ]
    : [];

  const selected = (() => {
    if (!diff || !snapshots || !selection) return null;
    switch (selection.kind) {
      case 'changed': {
        const item = diff.changed.find((entry) => entry.name === selection.name);
        return item && { title: item.name, body: <TableDiffDetails diff={item} />, type: item.type };
      }
      case 'source': {
        const item = diff.onlyInSource.find((entry) => entry.name === selection.name);
        return item && { title: item.name, body: <ColumnList table={item} />, type: item.type };
      }
      case 'target': {
        const item = diff.onlyInTarget.find((entry) => entry.name === selection.name);
        return item && { title: item.name, body: <ColumnList table={item} />, type: item.type };
      }
      default: {
        const item = snapshots.source.tables.find((entry) => entry.name === selection.name);
        return item && { title: item.name, body: <p className="text-xs text-gray-500">The structure is the same on both sides.</p>, type: item.type };
      }
    }
  })();

  const targetName = (name: string) =>
    diff?.changed.find((item) => item.name === name)?.targetName ?? name;

  return (
    <div className="flex h-full min-h-0 flex-col bg-(--c-111318)">
      <div className="flex shrink-0 items-end gap-3 border-b border-(--c-292d36) bg-(--c-14171d) px-4 py-3">
        <SchemaPicker
          label="SOURCE"
          value={tab.source}
          connections={connections}
          onChange={(source) => onChange({ source })}
        />
        <button
          type="button"
          onClick={swap}
          title="Swap source and target"
          className="mb-1 rounded p-1.5 text-gray-500 hover:bg-white/5 hover:text-white"
        >
          <ArrowLeftRight size={14} />
        </button>
        <SchemaPicker
          label="TARGET"
          value={tab.target}
          connections={connections}
          onChange={(target) => onChange({ target, connectionId: target?.connectionId ?? null })}
        />
        <button
          type="button"
          disabled={!ready || loading}
          onClick={() => void compare()}
          className="flex h-8 items-center gap-2 rounded-md bg-blue-600 px-4 text-xs font-medium text-[white] hover:bg-blue-500 disabled:opacity-50"
        >
          {loading && <Loader2 size={13} className="animate-spin" />}
          {snapshots ? 'Compare again' : 'Compare'}
        </button>
      </div>

      {error && <div className="border-b border-(--c-292d36) px-4 py-2 text-xs text-red-400">{error}</div>}

      {!diff ? (
        <div className="flex flex-1 items-center justify-center p-6 text-center text-xs text-gray-500">
          {loading
            ? 'Reading both schemas…'
            : 'Pick a source and a target schema, then Compare. The sync script makes the target look like the source.'}
        </div>
      ) : (
        <>
          <div className="flex shrink-0 flex-wrap items-center gap-4 border-b border-(--c-292d36) px-4 py-2 text-xs">
            <span className={STATUS_CLASS.changed}>{diff.changed.length} different</span>
            <span className={STATUS_CLASS.added}>{diff.onlyInSource.length} missing in target</span>
            <span className={STATUS_CLASS.removed}>{diff.onlyInTarget.length} only in target</span>
            <span className="text-gray-500">{diff.identical.length} identical</span>
            {stale && <span className="text-amber-400">Selection changed — compare again.</span>}
            {(snapshots!.source.truncated || snapshots!.target.truncated) && (
              <span className="text-amber-400">Very large schema: only the first 2,000 tables were compared.</span>
            )}
            <label className="ml-auto flex items-center gap-1.5 text-gray-400">
              <input
                type="checkbox"
                checked={typesIgnored}
                onChange={(event) => setIgnoreTypes(event.target.checked)}
              />
              Ignore column types
            </label>
            <button
              type="button"
              onClick={openScript}
              className="flex items-center gap-1.5 rounded-md border border-(--c-303541) px-3 py-1 text-gray-200 hover:bg-white/5"
              title="Open SQL that makes the target match the source in a new query tab (it is not run)"
            >
              <FileCode2 size={13} />
              Sync script
            </button>
          </div>

          <div className="flex min-h-0 flex-1">
            <div className="w-72 shrink-0 overflow-y-auto border-r border-(--c-292d36) py-2">
              {groups.map((group) =>
                group.names.length === 0 ? null : (
                  <div key={group.kind} className="mb-2">
                    <div className="px-4 pb-1 pt-2 text-[10px] font-semibold tracking-wider text-gray-500">
                      {group.title.toUpperCase()} ({group.names.length})
                    </div>
                    {group.names.map((name) => {
                      const active = selection?.kind === group.kind && selection.name === name;
                      return (
                        <button
                          key={name}
                          type="button"
                          onClick={() => setSelection({ kind: group.kind, name })}
                          className={`flex w-full items-center gap-2 px-4 py-1 text-left text-xs ${
                            active ? 'bg-(--c-252a34) text-white' : 'hover:bg-white/5'
                          }`}
                        >
                          <Table2 size={12} className={group.className} />
                          <span className={`truncate ${active ? '' : 'text-gray-300'}`}>{name}</span>
                        </button>
                      );
                    })}
                  </div>
                ),
              )}
            </div>

            <div className="min-w-0 flex-1 overflow-y-auto p-5">
              {selected ? (
                <>
                  <div className="mb-4 flex items-center gap-3">
                    <h2 className="text-sm font-semibold text-gray-100">{selected.title}</h2>
                    {selection?.kind !== 'target' && (
                      <button
                        type="button"
                        onClick={() =>
                          onOpenTable(snapshots!.source.connectionId, snapshots!.source.schema, selected.title, selected.type, 'ddl')
                        }
                        className="text-[11px] text-blue-400 hover:text-blue-300"
                      >
                        Source DDL
                      </button>
                    )}
                    {selection?.kind !== 'source' && (
                      <button
                        type="button"
                        onClick={() =>
                          onOpenTable(
                            snapshots!.target.connectionId,
                            snapshots!.target.schema,
                            targetName(selected.title),
                            selected.type,
                            'ddl',
                          )
                        }
                        className="text-[11px] text-blue-400 hover:text-blue-300"
                      >
                        Target DDL
                      </button>
                    )}
                  </div>
                  {selected.body}
                </>
              ) : (
                <p className="text-xs text-gray-500">Select a table to see its differences.</p>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
