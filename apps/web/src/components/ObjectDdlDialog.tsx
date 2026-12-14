import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type {
  ConnectionProfile,
  DatabaseColumn,
  DatabaseIndex,
  DatabaseSchemaObject,
} from '@tiger-database-studio/contracts';

import { connectionsApi } from '../api/connections';
import { errorMessage } from '../api/client';
import { AlertTriangle, ArrowDown, ArrowUp, ArrowUpDown, Key, Loader2, Lock, Trash2, X } from '../icons';
import { connectionSafety } from '../lib/environments';
import {
  createIndexSql,
  createSequenceSql,
  dropIndexSql,
  dropSequenceSql,
  findDuplicateIndex,
  indexNamesPerTable,
  normalizeObjectName,
  rebuildIndexSql,
  restartSequenceSql,
  sequenceDataTypes,
  suggestIndexName,
  validateObjectName,
  validateSequence,
  type IndexColumn,
} from '../lib/objectDdl';
import Modal, { inputClass, labelClass, primaryButtonClass, secondaryButtonClass } from './Modal';

/** Index / sequence operation started from the explorer. */
export type ObjectDdlRequest =
  | { kind: 'create-index'; connectionId: string; schema: string; table?: string | null }
  | { kind: 'create-sequence'; connectionId: string; schema: string }
  | {
      kind: 'drop-index' | 'rebuild-index' | 'drop-sequence' | 'restart-sequence';
      connectionId: string;
      schema: string;
      object: DatabaseSchemaObject;
    };

interface ObjectDdlDialogProps {
  request: ObjectDdlRequest;
  connection: ConnectionProfile;
  /** Tables of the schema (for the index table picker). */
  tables: string[];
  /** Indexes and sequences already in the schema (name checks); null while unknown. */
  existingObjects: DatabaseSchemaObject[] | null;
  onClose: () => void;
  /** Opens the SQL in a query tab without running it. */
  onOpenInEditor: (sql: string) => void;
  /** Called after the statement ran successfully (refreshes the explorer). */
  onDone: () => void;
}

interface Plan {
  sql: string | null;
  /** Blocking problems (Execute and Open in editor are disabled). */
  errors: string[];
  /** Things the user should know before running it. */
  warnings: string[];
}

const TITLES: Record<ObjectDdlRequest['kind'], string> = {
  'create-index': 'Create index',
  'drop-index': 'Drop index',
  'rebuild-index': 'Rebuild index',
  'create-sequence': 'Create sequence',
  'drop-sequence': 'Drop sequence',
  'restart-sequence': 'Restart sequence',
};

const smallInput =
  'h-8 w-full rounded border border-(--c-343a46) bg-(--c-171b24) px-2 text-xs text-(--c-d5d8df) outline-none focus:border-blue-500';

const dangerButtonClass =
  'rounded-md bg-red-600 px-4 py-2 text-sm font-medium text-[white] transition hover:bg-red-500 disabled:opacity-50';

/**
 * Creates, drops or maintains an index or sequence. The statement is shown
 * before anything runs and can be opened in the editor instead. Running it is
 * disabled on read-only connections, a production connection needs an explicit
 * acknowledgement and a drop needs the object name typed in.
 */
export default function ObjectDdlDialog({
  request,
  connection,
  tables,
  existingObjects,
  onClose,
  onOpenInEditor,
  onDone,
}: ObjectDdlDialogProps) {
  const type = connection.type;
  const safety = connectionSafety(connection);
  const destructive = request.kind === 'drop-index' || request.kind === 'drop-sequence';
  const target = 'object' in request ? request.object : null;

  const [plan, setPlan] = useState<Plan>({ sql: null, errors: [], warnings: [] });
  const [confirmName, setConfirmName] = useState('');
  const [productionAck, setProductionAck] = useState(false);
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);

  const production = safety.environment === 'production';
  const nameConfirmed = !destructive || (target !== null && confirmName === target.name);
  const canRun =
    Boolean(plan.sql) &&
    plan.errors.length === 0 &&
    !safety.readOnly &&
    nameConfirmed &&
    (!production || productionAck) &&
    !running;

  const execute = async () => {
    if (!canRun || !plan.sql) return;
    setRunning(true);
    setRunError(null);
    try {
      await connectionsApi.executeQuery(connection.id, { sql: plan.sql });
      onDone();
      onClose();
    } catch (error) {
      setRunError(errorMessage(error, 'The statement failed.'));
    } finally {
      setRunning(false);
    }
  };

  // Memoized: the forms recompute their plan when these change.
  const existingIndexes = useMemo(
    () => existingObjects?.filter((object) => object.type === 'index') ?? [],
    [existingObjects],
  );
  const existingSequences = useMemo(
    () => existingObjects?.filter((object) => object.type === 'sequence') ?? [],
    [existingObjects],
  );

  let form: ReactNode;
  switch (request.kind) {
    case 'create-index':
      form = (
        <CreateIndexForm
          connectionId={connection.id}
          type={type}
          schema={request.schema}
          tables={tables}
          initialTable={request.table ?? null}
          existingIndexes={existingIndexes}
          onPlan={setPlan}
        />
      );
      break;
    case 'create-sequence':
      form = (
        <CreateSequenceForm type={type} schema={request.schema} existing={existingSequences} onPlan={setPlan} />
      );
      break;
    case 'restart-sequence':
      form = <RestartSequenceForm type={type} schema={request.schema} name={request.object.name} onPlan={setPlan} />;
      break;
    case 'drop-index':
    case 'rebuild-index':
      form = (
        <IndexActionForm
          connectionId={connection.id}
          type={type}
          schema={request.schema}
          index={request.object}
          action={request.kind === 'drop-index' ? 'drop' : 'rebuild'}
          onPlan={setPlan}
        />
      );
      break;
    case 'drop-sequence':
      form = <DropSequenceForm type={type} schema={request.schema} name={request.object.name} onPlan={setPlan} />;
      break;
  }

  return (
    <Modal
      title={TITLES[request.kind]}
      subtitle={`${connection.name} · ${request.schema}${target ? ` · ${target.name}` : ''}`}
      icon={destructive ? <Trash2 size={18} /> : request.kind.endsWith('index') ? <Key size={18} /> : <ArrowUpDown size={18} />}
      onClose={running ? () => undefined : onClose}
      widthClass="max-w-[720px]"
      footer={
        <>
          <button type="button" onClick={onClose} disabled={running} className={secondaryButtonClass}>
            Cancel
          </button>
          <button
            type="button"
            disabled={!plan.sql || plan.errors.length > 0 || running}
            onClick={() => plan.sql && onOpenInEditor(plan.sql)}
            title="Open the statement in a new query tab without running it"
            className={secondaryButtonClass}
          >
            Open in editor
          </button>
          <button
            type="button"
            disabled={!canRun}
            onClick={() => void execute()}
            className={`flex items-center gap-2 ${destructive ? dangerButtonClass : primaryButtonClass}`}
          >
            {running && <Loader2 size={14} className="animate-spin" />}
            {destructive ? 'Drop' : 'Execute'}
          </button>
        </>
      }
    >
      <div className="space-y-4 p-5">
        {form}

        <div>
          <div className={labelClass}>{type === 'mongodb' ? 'Command to run' : 'SQL to run'}</div>
          <pre className="max-h-48 overflow-auto rounded-md border border-(--c-343a46) bg-(--c-14171d) p-3 font-mono text-[12px] whitespace-pre-wrap text-(--c-d5d8df)">
            {plan.sql ?? '—'}
          </pre>
        </div>

        {plan.errors.length > 0 && (
          <ul className="space-y-1 text-xs text-red-400">
            {plan.errors.map((error) => (
              <li key={error} className="flex items-start gap-1.5">
                <X size={12} className="mt-0.5 shrink-0" />
                {error}
              </li>
            ))}
          </ul>
        )}

        {plan.warnings.length > 0 && (
          <ul className="space-y-1 rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
            {plan.warnings.map((warning) => (
              <li key={warning} className="flex items-start gap-1.5">
                <AlertTriangle size={12} className="mt-0.5 shrink-0 text-amber-400" />
                {warning}
              </li>
            ))}
          </ul>
        )}

        {safety.readOnly && (
          <p className="flex items-center gap-2 rounded-md border border-(--c-343a46) bg-(--c-171b24) p-3 text-xs text-gray-400">
            <Lock size={13} className="shrink-0" />
            This connection is read-only, so the statement cannot be run here. You can still open it in the editor.
          </p>
        )}

        {!safety.readOnly && destructive && target && (
          <div>
            <label className={labelClass} htmlFor="confirm-object-name">
              Type <span className="font-mono text-(--c-e5e7eb)">{target.name}</span> to confirm. This cannot be undone.
            </label>
            <input
              id="confirm-object-name"
              autoFocus
              autoComplete="off"
              spellCheck={false}
              value={confirmName}
              onChange={(event) => setConfirmName(event.target.value)}
              className={inputClass}
            />
          </div>
        )}

        {!safety.readOnly && production && (
          <label className="flex items-start gap-2 rounded-md border border-red-500/40 bg-red-500/10 p-3 text-xs text-red-200">
            <input
              type="checkbox"
              checked={productionAck}
              onChange={(event) => setProductionAck(event.target.checked)}
              className="mt-0.5"
            />
            This connection is marked as Production. I understand the statement changes the production database.
          </label>
        )}

        {runError && (
          <p className="rounded-md border border-red-500/40 bg-red-500/10 p-3 text-xs break-words text-red-300">{runError}</p>
        )}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Create index
// ---------------------------------------------------------------------------

function CreateIndexForm({
  connectionId,
  type,
  schema,
  tables,
  initialTable,
  existingIndexes,
  onPlan,
}: {
  connectionId: string;
  type: ConnectionProfile['type'];
  schema: string;
  tables: string[];
  initialTable: string | null;
  existingIndexes: DatabaseSchemaObject[];
  onPlan: (plan: Plan) => void;
}) {
  const [table, setTable] = useState(initialTable ?? '');
  const [loaded, setLoaded] = useState<{
    table: string;
    columns: DatabaseColumn[];
    indexes: DatabaseIndex[];
    error: string | null;
  } | null>(null);
  const [selected, setSelected] = useState<IndexColumn[]>([]);
  const [unique, setUnique] = useState(false);
  const [name, setName] = useState('');
  const [nameEdited, setNameEdited] = useState(false);
  const [concurrently, setConcurrently] = useState(false);

  // Columns and current indexes of the chosen table.
  useEffect(() => {
    if (!table) return;
    let cancelled = false;
    Promise.all([
      connectionsApi.getColumns(connectionId, schema, table),
      connectionsApi.getTableDetails(connectionId, schema, table).catch(() => null),
    ]).then(
      ([columns, details]) => {
        if (!cancelled) setLoaded({ table, columns: columns.columns, indexes: details?.indexes ?? [], error: null });
      },
      (error: unknown) => {
        if (!cancelled) setLoaded({ table, columns: [], indexes: [], error: errorMessage(error, 'Columns could not be loaded.') });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [connectionId, schema, table]);

  const current = loaded?.table === table ? loaded : null;
  const finalName = normalizeObjectName(type, nameEdited ? name : suggestIndexName(type, table, selected.map((c) => c.name), unique));
  const shownName = nameEdited ? name : finalName;

  const plan = useMemo<Plan>(() => {
    const errors: string[] = [];
    const warnings: string[] = [];
    if (!table) errors.push(type === 'mongodb' ? 'Choose a collection.' : 'Choose a table.');
    else if (current?.error) errors.push(current.error);
    if (table && selected.length === 0) errors.push(type === 'mongodb' ? 'Choose at least one field.' : 'Choose at least one column.');
    const nameError = validateObjectName(type, finalName);
    if (nameError) errors.push(nameError);

    const sameName = (other: string) =>
      type === 'mysql' || type === 'mariadb' || type === 'mssql' || type === 'sqlite'
        ? other.toLowerCase() === finalName.toLowerCase()
        : other === finalName;
    const clash = indexNamesPerTable(type)
      ? current?.indexes.find((index) => sameName(index.name))
      : existingIndexes.find((index) => sameName(index.name));
    if (finalName && clash) errors.push(`An index named ${finalName} already exists.`);

    if (current && selected.length > 0) {
      const duplicate = findDuplicateIndex(current.indexes, selected.map((column) => column.name));
      if (duplicate) {
        warnings.push(`Index ${duplicate.name} already covers the same columns in the same order; another one only slows down writes.`);
      }
    }
    const mongo = type === 'mongodb';
    if (unique) {
      warnings.push(
        mongo
          ? 'A unique index fails to build if documents already share values in these fields (a missing field counts as null).'
          : 'A unique index fails to build if the table already has duplicate values in these columns.',
      );
    }
    if (mongo) warnings.push('Building an index on a large collection can take a while and adds load on the server.');
    if (type === 'postgresql' && !concurrently) {
      warnings.push('Without CONCURRENTLY, writes to the table are blocked while the index is built.');
    }
    if (type === 'mssql' || type === 'mysql' || type === 'mariadb' || type === 'oracle') {
      warnings.push('Building an index on a large table can take a while and adds load on the server.');
    }

    const sql =
      table && selected.length > 0 && !nameError
        ? createIndexSql(type, { schema, table, name: finalName, columns: selected, unique, concurrently })
        : null;
    return { sql, errors, warnings };
  }, [table, current, selected, type, finalName, existingIndexes, unique, concurrently, schema]);

  // MongoDB words: collections and fields.
  const tableWord = type === 'mongodb' ? 'Collection' : 'Table';
  const columnWord = type === 'mongodb' ? 'Fields' : 'Columns';

  useEffect(() => onPlan(plan), [plan, onPlan]);

  const move = (index: number, delta: number) =>
    setSelected((list) => {
      const next = [...list];
      const [item] = next.splice(index, 1);
      next.splice(index + delta, 0, item);
      return next;
    });

  const available = current?.columns.filter((column) => !selected.some((item) => item.name === column.name)) ?? [];

  return (
    <>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className={labelClass} htmlFor="index-table">
            {tableWord}
          </label>
          <select
            id="index-table"
            value={table}
            onChange={(event) => {
              setTable(event.target.value);
              setSelected([]);
            }}
            className={inputClass}
          >
            <option value="">Choose a {tableWord.toLowerCase()}…</option>
            {tables.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className={labelClass} htmlFor="index-name">
            Index name
          </label>
          <input
            id="index-name"
            value={shownName}
            spellCheck={false}
            onChange={(event) => {
              setNameEdited(true);
              setName(event.target.value);
            }}
            className={inputClass}
          />
        </div>
      </div>

      {table && (
        <div className="grid grid-cols-2 gap-3">
          <div>
            <div className={labelClass}>{columnWord} (click to add)</div>
            <div className="h-44 overflow-auto rounded-md border border-(--c-343a46) bg-(--c-171b24) p-1">
              {!current ? (
                <p className="flex items-center gap-2 p-2 text-xs text-gray-500">
                  <Loader2 size={12} className="animate-spin" /> Loading {columnWord.toLowerCase()}…
                </p>
              ) : available.length === 0 ? (
                <p className="p-2 text-xs text-gray-600">No more {columnWord.toLowerCase()}.</p>
              ) : (
                available.map((column) => (
                  <button
                    key={column.name}
                    type="button"
                    onClick={() => setSelected((list) => [...list, { name: column.name, descending: false }])}
                    className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-xs text-gray-300 hover:bg-white/5"
                  >
                    {column.isPrimaryKey && <Key size={10} className="shrink-0 text-amber-400" />}
                    <span className="truncate">{column.name}</span>
                    <span className="ml-auto shrink-0 font-mono text-[10px] text-gray-600">{column.dataType}</span>
                  </button>
                ))
              )}
            </div>
          </div>
          <div>
            <div className={labelClass}>Index {columnWord.toLowerCase()} (in order)</div>
            <div className="h-44 overflow-auto rounded-md border border-(--c-343a46) bg-(--c-171b24) p-1">
              {selected.length === 0 ? (
                <p className="p-2 text-xs text-gray-600">None yet.</p>
              ) : (
                selected.map((column, index) => (
                  <div key={column.name} className="flex items-center gap-1 rounded px-2 py-1 text-xs text-gray-300 hover:bg-white/5">
                    <span className="w-4 shrink-0 text-right text-gray-600 tabular-nums">{index + 1}</span>
                    <span className="min-w-0 flex-1 truncate">{column.name}</span>
                    <button
                      type="button"
                      title="Toggle ascending / descending"
                      onClick={() =>
                        setSelected((list) =>
                          list.map((item, i) => (i === index ? { ...item, descending: !item.descending } : item)),
                        )
                      }
                      className="rounded px-1 text-[10px] font-semibold text-blue-300 hover:bg-blue-500/15"
                    >
                      {column.descending ? 'DESC' : 'ASC'}
                    </button>
                    <button
                      type="button"
                      title="Move up"
                      disabled={index === 0}
                      onClick={() => move(index, -1)}
                      className="rounded p-0.5 text-gray-500 hover:text-white disabled:opacity-30"
                    >
                      <ArrowUp size={11} />
                    </button>
                    <button
                      type="button"
                      title="Move down"
                      disabled={index === selected.length - 1}
                      onClick={() => move(index, 1)}
                      className="rounded p-0.5 text-gray-500 hover:text-white disabled:opacity-30"
                    >
                      <ArrowDown size={11} />
                    </button>
                    <button
                      type="button"
                      title="Remove"
                      onClick={() => setSelected((list) => list.filter((_, i) => i !== index))}
                      className="rounded p-0.5 text-gray-500 hover:text-red-400"
                    >
                      <X size={11} />
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      <div className="flex flex-wrap gap-4 text-xs text-gray-300">
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={unique} onChange={(event) => setUnique(event.target.checked)} />
          Unique
        </label>
        {type === 'postgresql' && (
          <label className="flex items-center gap-2" title="Builds the index without blocking writes (slower; cannot run in a transaction)">
            <input type="checkbox" checked={concurrently} onChange={(event) => setConcurrently(event.target.checked)} />
            Concurrently (no write lock)
          </label>
        )}
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// Drop / rebuild index
// ---------------------------------------------------------------------------

function IndexActionForm({
  connectionId,
  type,
  schema,
  index,
  action,
  onPlan,
}: {
  connectionId: string;
  type: ConnectionProfile['type'];
  schema: string;
  index: DatabaseSchemaObject;
  action: 'drop' | 'rebuild';
  onPlan: (plan: Plan) => void;
}) {
  // The table's index list tells whether the index backs the primary key.
  const [details, setDetails] = useState<{ index: DatabaseIndex | null; error: string | null } | null>(
    index.table ? null : { index: null, error: null },
  );
  const [concurrently, setConcurrently] = useState(false);

  useEffect(() => {
    if (!index.table) return;
    let cancelled = false;
    connectionsApi.getTableDetails(connectionId, schema, index.table).then(
      (response) => {
        if (!cancelled) setDetails({ index: response.indexes.find((item) => item.name === index.name) ?? null, error: null });
      },
      (error: unknown) => {
        if (!cancelled) setDetails({ index: null, error: errorMessage(error, 'Index details could not be loaded.') });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [connectionId, schema, index.table, index.name]);

  const plan = useMemo<Plan>(() => {
    if (!details) return { sql: null, errors: [], warnings: [] };
    const errors: string[] = [];
    const warnings: string[] = [];
    const ref = { schema, name: index.name, table: index.table };
    let sql: string | null = null;

    if (action === 'drop') {
      if (details.index?.primary) {
        errors.push(
          type === 'mongodb'
            ? 'The _id index cannot be dropped.'
            : 'This index backs the primary key. Drop the constraint with ALTER TABLE … DROP CONSTRAINT instead.',
        );
      } else if (indexNamesPerTable(type) && !index.table) {
        errors.push('The table of this index is not known.');
      } else {
        sql = dropIndexSql(type, ref, { concurrently });
      }
      if (details.index?.unique && !details.index.primary && type !== 'mongodb') {
        warnings.push('This is a unique index. If it backs a UNIQUE constraint the database refuses to drop it; drop the constraint instead.');
      }
      warnings.push('Queries that use this index may become slower.');
    } else {
      sql = rebuildIndexSql(type, ref);
      if (!sql) errors.push('This database has no rebuild statement for a single index.');
      if (type === 'postgresql') warnings.push('REINDEX blocks writes to the table while it runs.');
      if (type === 'mssql') warnings.push('An offline rebuild locks the table while it runs.');
      if (type === 'oracle') warnings.push('An offline rebuild blocks DML on the table while it runs.');
    }
    if (details.error) warnings.push(`Could not check the index: ${details.error}`);
    return { sql, errors, warnings };
  }, [details, action, type, schema, index.name, index.table, concurrently]);

  useEffect(() => onPlan(plan), [plan, onPlan]);

  return (
    <div className="space-y-3">
      <div className="rounded-md border border-(--c-343a46) bg-(--c-171b24) p-3 text-xs">
        <div className="flex items-center gap-2 text-gray-300">
          <Key size={12} className="text-teal-400" />
          <span className="font-mono">{index.name}</span>
          {index.table && <span className="text-gray-500">on {index.table}</span>}
          {details?.index?.primary && <Badge>PRIMARY KEY</Badge>}
          {details?.index?.unique && !details.index.primary && <Badge>UNIQUE</Badge>}
        </div>
        {!details ? (
          <p className="mt-2 flex items-center gap-2 text-gray-500">
            <Loader2 size={12} className="animate-spin" /> Checking the index…
          </p>
        ) : (
          details.index && (
            <p className="mt-2 text-gray-500">
              Columns: <span className="font-mono text-gray-300">{details.index.columns.join(', ')}</span>
            </p>
          )
        )}
      </div>
      {action === 'drop' && type === 'postgresql' && (
        <label className="flex items-center gap-2 text-xs text-gray-300">
          <input type="checkbox" checked={concurrently} onChange={(event) => setConcurrently(event.target.checked)} />
          Concurrently (does not block queries on the table)
        </label>
      )}
    </div>
  );
}

function Badge({ children }: { children: ReactNode }) {
  return <span className="rounded bg-(--c-292e39) px-1.5 py-0.5 text-[9px] font-semibold text-gray-300">{children}</span>;
}

// ---------------------------------------------------------------------------
// Sequences
// ---------------------------------------------------------------------------

function CreateSequenceForm({
  type,
  schema,
  existing,
  onPlan,
}: {
  type: ConnectionProfile['type'];
  schema: string;
  existing: DatabaseSchemaObject[];
  onPlan: (plan: Plan) => void;
}) {
  const [name, setName] = useState('');
  const [dataType, setDataType] = useState('');
  const [start, setStart] = useState('1');
  const [increment, setIncrement] = useState('1');
  const [minValue, setMinValue] = useState('');
  const [maxValue, setMaxValue] = useState('');
  const [cache, setCache] = useState('');
  const [cycle, setCycle] = useState(false);
  const dataTypes = sequenceDataTypes[type] ?? [];
  const finalName = normalizeObjectName(type, name);

  const plan = useMemo<Plan>(() => {
    const options = { schema, name: finalName, dataType, start, increment, minValue, maxValue, cache, cycle };
    const errors = [...validateSequence(options)];
    const nameError = validateObjectName(type, finalName);
    if (nameError) errors.unshift(nameError);
    if (finalName && existing.some((item) => item.name === finalName)) {
      errors.push(`A sequence named ${finalName} already exists.`);
    }
    const warnings = cycle ? ['With CYCLE the sequence starts over after the last value, so values repeat.'] : [];
    return { sql: errors.length ? null : createSequenceSql(type, options), errors, warnings };
  }, [schema, finalName, dataType, start, increment, minValue, maxValue, cache, cycle, type, existing]);

  useEffect(() => onPlan(plan), [plan, onPlan]);

  const field = (label: string, value: string, set: (value: string) => void, placeholder = 'default') => (
    <div>
      <label className={labelClass}>{label}</label>
      <input
        value={value}
        inputMode="numeric"
        placeholder={placeholder}
        onChange={(event) => set(event.target.value)}
        className={smallInput}
      />
    </div>
  );

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-[2fr_1fr] gap-3">
        <div>
          <label className={labelClass} htmlFor="sequence-name">
            Sequence name
          </label>
          <input
            id="sequence-name"
            autoFocus
            spellCheck={false}
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="order_seq"
            className={inputClass}
          />
        </div>
        {dataTypes.length > 0 && (
          <div>
            <label className={labelClass} htmlFor="sequence-type">
              Data type
            </label>
            <select id="sequence-type" value={dataType} onChange={(event) => setDataType(event.target.value)} className={inputClass}>
              <option value="">Default</option>
              {dataTypes.map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>
      <div className="grid grid-cols-5 gap-3">
        {field('Start', start, setStart)}
        {field('Increment', increment, setIncrement)}
        {field('Minimum', minValue, setMinValue)}
        {field('Maximum', maxValue, setMaxValue)}
        {field('Cache', cache, setCache)}
      </div>
      <label className="flex items-center gap-2 text-xs text-gray-300">
        <input type="checkbox" checked={cycle} onChange={(event) => setCycle(event.target.checked)} />
        Cycle (start over after the last value)
      </label>
      {finalName && finalName !== name.trim() && (
        <p className="text-[11px] text-gray-500">
          Created as <span className="font-mono text-gray-300">{finalName}</span>, the way the database stores unquoted names.
        </p>
      )}
    </div>
  );
}

function RestartSequenceForm({
  type,
  schema,
  name,
  onPlan,
}: {
  type: ConnectionProfile['type'];
  schema: string;
  name: string;
  onPlan: (plan: Plan) => void;
}) {
  const [value, setValue] = useState('1');

  const plan = useMemo<Plan>(() => {
    const errors = /^[+-]?\d+$/.test(value.trim()) ? [] : ['Enter a whole number.'];
    const warnings = [
      'Values that were already used can be generated again, which may cause duplicate key errors.',
      ...(type === 'oracle' ? ['RESTART needs Oracle 18c or later.'] : []),
    ];
    return { sql: errors.length ? null : restartSequenceSql(type, schema, name, value), errors, warnings };
  }, [value, type, schema, name]);

  useEffect(() => onPlan(plan), [plan, onPlan]);

  return (
    <div>
      <label className={labelClass} htmlFor="restart-value">
        Next value
      </label>
      <input
        id="restart-value"
        autoFocus
        inputMode="numeric"
        value={value}
        onChange={(event) => setValue(event.target.value)}
        className={inputClass}
      />
    </div>
  );
}

function DropSequenceForm({
  type,
  schema,
  name,
  onPlan,
}: {
  type: ConnectionProfile['type'];
  schema: string;
  name: string;
  onPlan: (plan: Plan) => void;
}) {
  useEffect(
    () =>
      onPlan({
        sql: dropSequenceSql(type, schema, name),
        errors: [],
        warnings: [
          'Column defaults, triggers or code that use this sequence will fail. ' +
            (type === 'postgresql'
              ? 'PostgreSQL refuses to drop a sequence that a column still depends on.'
              : 'Check its users before dropping it.'),
        ],
      }),
    [type, schema, name, onPlan],
  );

  return (
    <p className="flex items-center gap-2 text-xs text-gray-300">
      <ArrowUpDown size={12} className="text-amber-400" />
      Sequence <span className="font-mono">{schema}.{name}</span> will be dropped.
    </p>
  );
}
