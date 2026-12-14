import {
  Activity,
  ArrowLeftRight,
  ArrowUpDown,
  ChevronDown,
  ChevronRight,
  Database,
  ExternalLink,
  FilePlus2,
  Folder,
  FolderOpen,
  FolderTree,
  Key,
  Loader2,
  Lock,
  Network,
  Pencil,
  Plus,
  SquareFunction,
  RefreshCw,
  Search,
  Table2,
  Trash2,
  X,
  Zap,
} from '../icons';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type {
  ConnectionCollection,
  ConnectionProfile,
  DatabaseRoutine,
  DatabaseSchemaObject,
  DatabaseTable,
  DatabaseType,
} from '@tiger-database-studio/contracts';

import type { ConnectionTestStatus } from '../hooks/useConnections';
import { schemaKey, type ExplorerState } from '../hooks/useExplorer';
import { connectionsApi } from '../api/connections';
import type { TableTab } from '../hooks/useWorkspaceTabs';
import { databases, isMongo, qualifiedName } from '../lib/databases';
import { mongoFindCommand } from '../lib/mongo';
import { supportsActivity } from '../lib/activity';
import { connectionSafety } from '../lib/environments';
import { CONNECTION_DRAG_TYPE } from '../lib/dragTypes';
import type { MenuEntry } from '../lib/menu';
import { nameMatcher } from '../lib/treeFilter';
import { rebuildIndexSql, supportsIndexDdl, supportsSequenceDdl } from '../lib/objectDdl';
import ContextMenu from './ContextMenu';
import type { ObjectDdlRequest } from './ObjectDdlDialog';

export interface ActiveTableRef {
  connectionId: string;
  schema: string;
  table: string;
}

/** Item to scroll to and flash in the tree (Quick Open → Reveal in Explorer). */
export interface ExplorerReveal {
  connectionId: string;
  schema?: string;
  folder?: SchemaFolder;
  name?: string;
  /** Changes on every request, so the same item can be revealed again. */
  nonce: number;
}

const revealKey = (connectionId: string, schema?: string, folder?: string, name?: string) =>
  [connectionId, schema ?? '', folder ?? '', name ?? ''].join('\u0000');

export interface DatabaseExplorerProps {
  connections: ConnectionProfile[];
  explorer: ExplorerState;
  testStatuses: Record<string, ConnectionTestStatus>;
  /** Connections with an open pool in the local service. */
  openConnections: ReadonlySet<string>;
  activeConnectionId: string | null;
  activeTable: ActiveTableRef | null;
  onNewQuery: (connectionId: string) => void;
  onEdit: (connection: ConnectionProfile) => void;
  /** Copies the connection (with its saved secrets) and opens the copy for editing. */
  onClone?: (connection: ConnectionProfile) => void;
  /** Opens the password change dialog (every database with users, i.e. not SQLite). */
  onChangePassword?: (connection: ConnectionProfile) => void;
  onDelete: (connection: ConnectionProfile) => void;
  onTest: (connectionId: string) => void;
  onDisconnect: (connection: ConnectionProfile) => void;
  onReconnect: (connection: ConnectionProfile) => void;
  onRefresh: (connectionId: string) => void;
  onOpenTable: (
    connectionId: string,
    schema: string,
    table: string,
    type: 'table' | 'view',
    view?: TableTab['view'],
  ) => void;
  onOpenErDiagram: (connectionId: string, schema: string) => void;
  /** Opens a comparison tab with the schema as the source. */
  onCompareSchema?: (connectionId: string, schema: string) => void;
  /** Opens the Activity Monitor tab. */
  onOpenActivity?: (connectionId: string) => void;
  /** Opens a query tab with the given command, on the schema (MongoDB: Open in Editor). */
  onOpenQuery?: (connectionId: string, schema: string, sql: string) => void;
  onCreateTable: (connectionId: string, schema: string) => void;
  onOpenRoutine: (connectionId: string, schema: string, routine: DatabaseRoutine) => void;
  /** Opens the definition of a sequence, trigger or synonym. */
  onOpenObject?: (connectionId: string, schema: string, object: DatabaseSchemaObject) => void;
  /** Create / drop / rebuild / restart dialogs for indexes and sequences. */
  onObjectAction?: (request: ObjectDdlRequest) => void;
  /** For "Move to Collection" in the context menu. */
  collections?: ConnectionCollection[];
  onMoveConnection?: (connectionId: string, collectionId: string | null) => void;
  /** Creates a new collection and moves the connection into it. */
  onNewCollectionFor?: (connectionId: string) => void;
  reveal?: ExplorerReveal | null;
  /** Opens the export dialog with these connections selected. */
  onExportConnections?: (connectionIds: string[]) => void;
}

const OBJECT_ICONS = { index: Key, sequence: ArrowUpDown, trigger: Zap, synonym: ExternalLink };
/** Explorer folder of each schema object type. */
const OBJECT_FOLDERS: Record<DatabaseSchemaObject['type'], SchemaFolder> = {
  index: 'indexes',
  sequence: 'sequences',
  trigger: 'triggers',
  synonym: 'synonyms',
};
const OBJECT_COLORS = {
  index: 'text-teal-400',
  sequence: 'text-amber-400',
  trigger: 'text-orange-400',
  synonym: 'text-cyan-400',
};

export type SchemaFolder =
  | 'tables'
  | 'views'
  | 'indexes'
  | 'functions'
  | 'procedures'
  | 'sequences'
  | 'triggers'
  | 'synonyms';

/** Folders under a schema for each database, in display order. */
const SCHEMA_FOLDERS: Partial<Record<DatabaseType, SchemaFolder[]>> = {
  postgresql: ['tables', 'views', 'indexes', 'functions', 'procedures', 'sequences', 'triggers'],
  mysql: ['tables', 'views', 'indexes', 'functions', 'procedures', 'triggers'],
  mariadb: ['tables', 'views', 'indexes', 'functions', 'procedures', 'triggers'],
  mssql: ['tables', 'views', 'indexes', 'functions', 'procedures', 'sequences', 'triggers', 'synonyms'],
  oracle: ['tables', 'views', 'indexes', 'functions', 'procedures', 'sequences', 'triggers', 'synonyms'],
  db2i: ['tables', 'views', 'indexes', 'functions', 'procedures', 'sequences', 'triggers', 'synonyms'],
  db2: ['tables', 'views', 'indexes', 'functions', 'procedures', 'sequences', 'triggers', 'synonyms'],
  sqlite: ['tables', 'views', 'indexes', 'triggers'],
  clickhouse: ['tables', 'views'],
};
const schemaFolders = (type: DatabaseType) => SCHEMA_FOLDERS[type] ?? ['tables', 'views'];

const FOLDER_LABELS: Record<SchemaFolder, string> = {
  tables: 'Tables',
  views: 'Views',
  indexes: 'Indexes',
  functions: 'Functions',
  procedures: 'Procedures',
  sequences: 'Sequences',
  triggers: 'Triggers',
  synonyms: 'Synonyms',
};
/** Db2 (IBM i and LUW) calls synonyms aliases. */
const folderLabel = (folder: SchemaFolder, type: DatabaseType) =>
  folder === 'synonyms' && (type === 'db2i' || type === 'db2') ? 'Aliases' : FOLDER_LABELS[folder];

const iconButton =
  'p-1.5 rounded text-gray-600 opacity-0 group-hover:opacity-100 focus:opacity-100 transition';

export default function DatabaseExplorer({
  connections,
  explorer,
  testStatuses,
  openConnections,
  activeConnectionId,
  activeTable,
  onNewQuery,
  onEdit,
  onClone,
  onChangePassword,
  onDelete,
  onTest,
  onDisconnect,
  onReconnect,
  onRefresh,
  onOpenTable,
  onOpenErDiagram,
  onCompareSchema,
  onOpenActivity,
  onOpenQuery,
  onCreateTable,
  onOpenRoutine,
  onOpenObject,
  onObjectAction,
  collections = [],
  onMoveConnection,
  onNewCollectionFor,
  reveal = null,
  onExportConnections,
}: DatabaseExplorerProps) {
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuEntry[] } | null>(
    null,
  );
  const closeMenu = useCallback(() => setMenu(null), []);
  // Object filter text per connection.
  const [filters, setFilters] = useState<Record<string, string>>({});
  const setFilter = (connectionId: string, value: string) =>
    setFilters((previous) => ({ ...previous, [connectionId]: value }));
  // Folders whose open state differs from the default (only Tables starts open).
  const [toggledFolders, setToggledFolders] = useState<Set<string>>(() => new Set());
  const toggleFolder = (folderKey: string) =>
    setToggledFolders((previous) => {
      const next = new Set(previous);
      if (!next.delete(folderKey)) next.add(folderKey);
      return next;
    });

  // Reveal: open the folder, clear a filter that would hide the item, then
  // scroll to it once the tree has loaded it (connection and schema are expanded by the caller).
  const ownsReveal = reveal !== null && connections.some((connection) => connection.id === reveal.connectionId);
  const [revealApplied, setRevealApplied] = useState<number | null>(null);
  if (ownsReveal && revealApplied !== reveal.nonce) {
    // Adjusted while rendering (not in an effect), so the tree renders opened in one pass.
    setRevealApplied(reveal.nonce);
    if (reveal.schema && reveal.folder) {
      const folderKey = `${schemaKey(reveal.connectionId, reveal.schema)}::${reveal.folder}`;
      const shouldToggle = reveal.folder !== 'tables';
      if (toggledFolders.has(folderKey) !== shouldToggle) {
        const next = new Set(toggledFolders);
        if (shouldToggle) next.add(folderKey);
        else next.delete(folderKey);
        setToggledFolders(next);
      }
    }
    if (filters[reveal.connectionId]) setFilters({ ...filters, [reveal.connectionId]: '' });
  }

  const handledReveal = useRef<number | null>(null);
  useEffect(() => {
    if (!reveal || !ownsReveal || handledReveal.current === reveal.nonce) return;
    handledReveal.current = reveal.nonce;

    const target = revealKey(reveal.connectionId, reveal.schema, reveal.folder, reveal.name);
    const started = performance.now();
    let frame = 0;
    const find = () => {
      const element = document.querySelector<HTMLElement>(`[data-reveal="${CSS.escape(target)}"]`);
      if (element) {
        element.scrollIntoView({ block: 'center', behavior: 'smooth' });
        element.classList.remove('tree-reveal');
        void element.offsetWidth;
        element.classList.add('tree-reveal');
        return;
      }
      // Tables and objects may still be loading.
      if (performance.now() - started < 4000) frame = requestAnimationFrame(find);
    };
    frame = requestAnimationFrame(find);
    return () => cancelAnimationFrame(frame);
  }, [reveal, ownsReveal]);

  const connectionMenu = (connection: ConnectionProfile): MenuEntry[] => {
    const expanded = explorer.expandedConnections.has(connection.id);
    const testing = testStatuses[connection.id]?.loading ?? false;
    const current = connection.collection_id ?? null;

    const moveItems: MenuEntry[] = [
      {
        label: 'No collection',
        checked: current === null,
        onSelect: () => {
          if (current !== null) onMoveConnection?.(connection.id, null);
        },
      },
      ...collections.map<MenuEntry>((collection) => ({
        label: collection.name,
        checked: current === collection.id,
        onSelect: () => {
          if (current !== collection.id) onMoveConnection?.(connection.id, collection.id);
        },
      })),
      ...(onNewCollectionFor
        ? ([
            { separator: true },
            { label: 'New Collection…', onSelect: () => onNewCollectionFor(connection.id) },
          ] as MenuEntry[])
        : []),
    ];

    return [
      { label: 'New Query', onSelect: () => onNewQuery(connection.id) },
      ...(onOpenActivity && supportsActivity(connection.type)
        ? [{ label: 'Activity Monitor', onSelect: () => onOpenActivity(connection.id) }]
        : []),
      {
        label: expanded ? 'Collapse' : 'Show Database Objects',
        onSelect: () => explorer.toggleConnection(connection.id),
      },
      {
        label: 'Refresh Database Objects',
        disabled: !expanded,
        onSelect: () => onRefresh(connection.id),
      },
      { separator: true },
      {
        label: testing ? 'Testing Connection…' : 'Test Connection',
        disabled: testing,
        onSelect: () => onTest(connection.id),
      },
      {
        label: 'Reconnect',
        disabled: testing,
        onSelect: () => onReconnect(connection),
      },
      {
        label: 'Disconnect',
        disabled: testing || !openConnections.has(connection.id),
        onSelect: () => onDisconnect(connection),
      },
      { separator: true },
      { label: 'Edit Connection…', onSelect: () => onEdit(connection) },
      ...(onClone ? [{ label: 'Clone Connection…', onSelect: () => onClone(connection) }] : []),
      ...(onChangePassword && connection.type !== 'sqlite' && connection.type !== 'mongodb'
        ? [{ label: 'Change Password…', onSelect: () => onChangePassword(connection) }]
        : []),
      ...(onMoveConnection
        ? ([
            {
              label: 'Move to Collection',
              submenu: moveItems,
              onSelect: () => {},
            },
          ] as MenuEntry[])
        : []),
      {
        label: 'Copy Name',
        onSelect: () => void navigator.clipboard?.writeText(connection.name),
      },
      ...(onExportConnections
        ? [{ label: 'Export Connection…', onSelect: () => onExportConnections([connection.id]) }]
        : []),
      { separator: true },
      { label: 'Delete Connection…', onSelect: () => onDelete(connection) },
    ];
  };

  /** Create entries for the Indexes / Sequences folders. */
  const folderActions = (
    connection: ConnectionProfile,
    schema: string,
    folder: SchemaFolder,
  ): Array<{ label: string; onSelect: () => void }> => {
    if (!onObjectAction) return [];
    if (folder === 'indexes' && supportsIndexDdl(connection.type)) {
      return [{ label: 'Create Index…', onSelect: () => onObjectAction({ kind: 'create-index', connectionId: connection.id, schema }) }];
    }
    if (folder === 'sequences' && supportsSequenceDdl(connection.type)) {
      return [{ label: 'Create Sequence…', onSelect: () => onObjectAction({ kind: 'create-sequence', connectionId: connection.id, schema }) }];
    }
    return [];
  };

  /** Maintenance entries for an index or sequence. */
  const objectActions = (connection: ConnectionProfile, schema: string, object: DatabaseSchemaObject): MenuEntry[] => {
    if (!onObjectAction) return [];
    const base = { connectionId: connection.id, schema, object };
    if (object.type === 'index' && supportsIndexDdl(connection.type)) {
      const canRebuild = rebuildIndexSql(connection.type, { schema, name: object.name, table: object.table }) !== null;
      return [
        { separator: true },
        {
          label: 'Create Index…',
          onSelect: () => onObjectAction({ kind: 'create-index', connectionId: connection.id, schema, table: object.table }),
        },
        ...(canRebuild ? [{ label: 'Rebuild Index…', onSelect: () => onObjectAction({ ...base, kind: 'rebuild-index' }) }] : []),
        { label: 'Drop Index…', onSelect: () => onObjectAction({ ...base, kind: 'drop-index' }) },
      ];
    }
    if (object.type === 'sequence' && supportsSequenceDdl(connection.type)) {
      return [
        { separator: true },
        {
          label: 'Create Sequence…',
          onSelect: () => onObjectAction({ kind: 'create-sequence', connectionId: connection.id, schema }),
        },
        { label: 'Restart Sequence…', onSelect: () => onObjectAction({ ...base, kind: 'restart-sequence' }) },
        { label: 'Drop Sequence…', onSelect: () => onObjectAction({ ...base, kind: 'drop-sequence' }) },
      ];
    }
    return [];
  };

  const tableMenu = (
    connection: ConnectionProfile,
    schema: string,
    table: DatabaseTable,
  ): MenuEntry[] => {
    const open = (view: TableTab['view']) =>
      onOpenTable(connection.id, schema, table.name, table.type, view);
    const copyDdl = async () => {
      try {
        const details = await connectionsApi.getTableDetails(connection.id, schema, table.name);
        if (details.ddl) {
          await navigator.clipboard.writeText(details.ddl);
          return;
        }
      } catch {
        // The error is shown in the DDL tab.
      }
      open('ddl');
    };

    return [
      { label: 'Open Data', onSelect: () => open('data') },
      ...(onOpenQuery && isMongo(connection.type)
        ? [{ label: 'Open in Editor', onSelect: () => onOpenQuery(connection.id, schema, mongoFindCommand(table.name)) }]
        : []),
      { label: 'Show Structure', onSelect: () => open('structure') },
      { label: 'Show DDL', onSelect: () => open('ddl') },
      ...(onObjectAction && table.type === 'table' && supportsIndexDdl(connection.type)
        ? ([
            { separator: true },
            {
              label: 'Create Index…',
              onSelect: () =>
                onObjectAction({ kind: 'create-index', connectionId: connection.id, schema, table: table.name }),
            },
          ] satisfies MenuEntry[])
        : []),
      { separator: true },
      { label: 'Copy DDL', onSelect: () => void copyDdl() },
      {
        label: 'Copy Name',
        onSelect: () =>
          void navigator.clipboard?.writeText(qualifiedName(connection.type, schema, table.name)),
      },
    ];
  };

  return (
    <>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={closeMenu} />}

      {connections.map((connection) => {
        const expanded = explorer.expandedConnections.has(connection.id);
        const status = testStatuses[connection.id];
        const schemas = explorer.schemas[connection.id];
        const schemasLoading = explorer.loading[connection.id];
        const schemasError = explorer.errors[connection.id];
        const safety = connectionSafety(connection);
        const filterText = filters[connection.id] ?? '';
        const match = nameMatcher(filterText);

        return (
          <div key={connection.id} className="mb-1">
            {/* Connection row */}
            <div
              draggable
              onDragStart={(event) => {
                // For moving between collections (see ConnectionTree).
                event.dataTransfer.setData(CONNECTION_DRAG_TYPE, connection.id);
                event.dataTransfer.effectAllowed = 'move';
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                event.stopPropagation();
                setMenu({ x: event.clientX, y: event.clientY, items: connectionMenu(connection) });
              }}
              className={`group flex items-center rounded-md ${
                activeConnectionId === connection.id
                  ? 'bg-(--c-252a34)'
                  : 'hover:bg-(--c-252a34)'
              }`}
            >
              <button
                type="button"
                onClick={() => explorer.toggleConnection(connection.id)}
                title={expanded ? 'Collapse' : 'Expand database objects'}
                className="p-1.5 ml-1 rounded text-gray-500 hover:text-gray-200"
              >
                {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              </button>

              <button
                type="button"
                data-reveal={revealKey(connection.id)}
                onClick={() => explorer.toggleConnection(connection.id)}
                onDoubleClick={() => onNewQuery(connection.id)}
                className="flex-1 min-w-0 flex items-center gap-2 px-1 py-2 text-left"
              >
                <span
                  className="relative shrink-0"
                  title={openConnections.has(connection.id) ? 'Connected' : 'Not connected'}
                >
                  <Database size={15} className={databases[connection.type]?.color ?? 'text-gray-400'} />
                  {openConnections.has(connection.id) && (
                    <span className="absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full bg-emerald-400 ring-2 ring-(--c-171a21)" />
                  )}
                </span>

                <div className="flex-1 min-w-0">
                  <span className="flex items-center gap-1.5 text-xs text-gray-300">
                    <span className="truncate">{connection.name}</span>
                    {safety.info && (
                      <span
                        className="shrink-0 rounded px-1 text-[9px] font-semibold leading-4 tracking-wide"
                        style={{ color: safety.info.color, background: `${safety.info.color}26` }}
                        title={`${safety.info.label} environment`}
                      >
                        {safety.info.short}
                      </span>
                    )}
                    {safety.readOnly && (
                      <span title="Read-only connection" className="shrink-0 text-(--c-858d9b)">
                        <Lock size={11} />
                      </span>
                    )}
                  </span>

                  {status?.message && (
                    <span
                      className={`block mt-1 text-[10px] truncate ${
                        status.success ? 'text-emerald-400' : 'text-red-400'
                      }`}
                      title={status.message}
                    >
                      {status.message}
                    </span>
                  )}
                </div>
              </button>

              <button
                type="button"
                onClick={() => onNewQuery(connection.id)}
                title="New query"
                className={`${iconButton} hover:text-emerald-400`}
              >
                <FilePlus2 size={13} />
              </button>

              <button
                type="button"
                onClick={() => onEdit(connection)}
                title="Edit connection"
                className={`${iconButton} hover:text-blue-400`}
              >
                <Pencil size={13} />
              </button>

              <button
                type="button"
                onClick={() => onDelete(connection)}
                title="Delete connection"
                className={`${iconButton} hover:text-red-400`}
              >
                <Trash2 size={13} />
              </button>

              <button
                type="button"
                onClick={() => onTest(connection.id)}
                disabled={status?.loading}
                title={status?.loading ? 'Testing connection...' : 'Test connection'}
                className="p-1.5 mr-1 rounded-md text-gray-400 hover:text-blue-400 hover:bg-white/5 disabled:opacity-50"
              >
                {status?.loading ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <Activity size={14} />
                )}
              </button>
            </div>

            {/* Database objects */}
            {expanded && (
              <div className="ml-4 pl-2 border-l border-(--c-303541)">
                <div className="flex items-center justify-between px-2 py-1.5">
                  <span className="text-[9px] font-semibold tracking-wider text-gray-500">
                    DATABASE OBJECTS
                  </span>
                  <button
                    type="button"
                    onClick={() => onRefresh(connection.id)}
                    title="Refresh database objects"
                    className="p-1 rounded text-gray-500 hover:text-gray-200 hover:bg-white/5"
                  >
                    <RefreshCw
                      size={12}
                      className={schemasLoading ? 'animate-spin' : ''}
                    />
                  </button>
                </div>

                {schemas && schemas.length > 0 && (
                  <div className="mx-1 mb-1 flex items-center gap-1.5 rounded border border-(--c-303541) bg-(--c-1c2029) px-2 focus-within:border-blue-500">
                    <Search size={11} className="shrink-0 text-gray-500" />
                    <input
                      value={filterText}
                      onChange={(event) => setFilter(connection.id, event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Escape') setFilter(connection.id, '');
                      }}
                      placeholder="Filter schemas and objects…"
                      title="Filters schema names and the objects of opened schemas. * and % match any text, ? and _ one character."
                      spellCheck={false}
                      className="h-6 min-w-0 flex-1 bg-transparent text-[11px] text-gray-200 outline-none placeholder:text-gray-600"
                    />
                    {filterText && (
                      <button
                        type="button"
                        title="Clear filter (Esc)"
                        onClick={() => setFilter(connection.id, '')}
                        className="shrink-0 rounded p-0.5 text-gray-500 hover:text-gray-200"
                      >
                        <X size={11} />
                      </button>
                    )}
                  </div>
                )}

                {schemasLoading && !schemas && (
                  <div className="flex items-center gap-2 px-2 py-2 text-[11px] text-gray-500">
                    <Loader2 size={12} className="animate-spin" />
                    Loading schemas...
                  </div>
                )}

                {schemasError && (
                  <div className="px-2 py-2">
                    <p className="text-[10px] text-red-400 break-words">
                      {schemasError}
                    </p>
                    <button
                      type="button"
                      onClick={() => void explorer.loadSchemas(connection.id, true)}
                      className="mt-1 text-[10px] text-blue-400 hover:text-blue-300"
                    >
                      Try again
                    </button>
                  </div>
                )}

                {!schemasLoading && !schemasError && schemas?.length === 0 && (
                  <p className="px-2 py-2 text-[10px] text-gray-600">
                    No schemas found
                  </p>
                )}

                {schemas?.map((schema) => {
                  const key = schemaKey(connection.id, schema.name);
                  const schemaExpanded = explorer.expandedSchemas.has(key);
                  const tables = explorer.tables[key];
                  const routines = explorer.routines[key];
                  const objects = explorer.objects[key];
                  const supportsRoutines = databases[connection.type]?.supports.routines ?? false;

                  // With a filter: the schema stays if its name or a loaded object matches. Objects are
                  // narrowed down only when some match, so a schema found by name still shows its contents.
                  const objectMatches = match
                    ? [tables, routines, objects].reduce(
                        (count, list) => count + (list?.filter((item) => match(item.name)).length ?? 0),
                        0,
                      )
                    : 0;
                  if (match && !match(schema.name) && objectMatches === 0) return null;
                  const narrowed = match !== null && objectMatches > 0;
                  const keep = <T extends { name: string }>(list: T[]) =>
                    narrowed ? list.filter((item) => match(item.name)) : list;

                  return (
                    <div key={key}>
                      <div className="group/schema flex items-center rounded hover:bg-white/5">
                      <button
                        type="button"
                        data-reveal={revealKey(connection.id, schema.name)}
                        onClick={() =>
                          explorer.toggleSchema(connection.id, schema.name, supportsRoutines)
                        }
                        className="flex-1 min-w-0 flex items-center gap-2 px-2 py-1.5 text-left text-gray-400 hover:text-gray-200"
                      >
                        {schemaExpanded ? (
                          <ChevronDown size={12} />
                        ) : (
                          <ChevronRight size={12} />
                        )}
                        <FolderTree size={13} className="text-amber-400" />
                        <span className="text-[11px] truncate">{schema.name}</span>
                        {narrowed ? (
                          <span
                            className="ml-auto rounded bg-blue-500/20 px-1 text-[9px] text-blue-300 group-hover/schema:hidden"
                            title="Matching objects"
                          >
                            {objectMatches}
                          </span>
                        ) : (
                          tables && (
                            <span className="ml-auto text-[9px] text-gray-600 group-hover/schema:hidden">
                              {tables.length}
                            </span>
                          )
                        )}
                      </button>
                      {/* Table design, ER diagrams and schema comparison are SQL tools. */}
                      {!isMongo(connection.type) && (
                        <>
                      <button
                        type="button"
                        title="New table…"
                        onClick={() => onCreateTable(connection.id, schema.name)}
                        className="p-1 text-gray-500 opacity-0 transition hover:text-emerald-400 focus:opacity-100 group-hover/schema:opacity-100"
                      >
                        <Plus size={12} />
                      </button>
                      <button
                        type="button"
                        title="ER diagram"
                        onClick={() => onOpenErDiagram(connection.id, schema.name)}
                        className="p-1 mr-1 text-gray-500 opacity-0 transition hover:text-blue-400 focus:opacity-100 group-hover/schema:opacity-100"
                      >
                        <Network size={12} />
                      </button>
                        </>
                      )}
                      {onCompareSchema && !isMongo(connection.type) && (
                        <button
                          type="button"
                          title="Compare with another schema…"
                          onClick={() => onCompareSchema(connection.id, schema.name)}
                          className="p-1 mr-1 text-gray-500 opacity-0 transition hover:text-amber-400 focus:opacity-100 group-hover/schema:opacity-100"
                        >
                          <ArrowLeftRight size={12} />
                        </button>
                      )}
                      </div>

                      {schemaExpanded && (
                        <div className="ml-4 pl-2 border-l border-(--c-303541)">
                          {explorer.loading[key] && !tables && (
                            <div className="flex items-center gap-2 px-2 py-2 text-[10px] text-gray-500">
                              <Loader2 size={11} className="animate-spin" />
                              Loading tables...
                            </div>
                          )}

                          {explorer.errors[key] && (
                            <div className="px-2 py-2">
                              <p className="text-[10px] text-red-400 break-words">
                                {explorer.errors[key]}
                              </p>
                              <button
                                type="button"
                                onClick={() =>
                                  void explorer.loadTables(connection.id, schema.name, true)
                                }
                                className="mt-1 text-[10px] text-blue-400 hover:text-blue-300"
                              >
                                Try again
                              </button>
                            </div>
                          )}

                          {tables &&
                            (() => {
                              const renderTable = (table: DatabaseTable) => {
                                const isActive =
                                  activeTable?.connectionId === connection.id &&
                                  activeTable.schema === schema.name &&
                                  activeTable.table === table.name;

                                return (
                                  <button
                                    type="button"
                                    key={`${key}:${table.name}`}
                                    data-reveal={revealKey(connection.id, schema.name, table.type === 'view' ? 'views' : 'tables', table.name)}
                                    onClick={() =>
                                      onOpenTable(connection.id, schema.name, table.name, table.type)
                                    }
                                    onContextMenu={(event) => {
                                      event.preventDefault();
                                      setMenu({
                                        x: event.clientX,
                                        y: event.clientY,
                                        items: tableMenu(connection, schema.name, table),
                                      });
                                    }}
                                    title={`${table.type}: ${table.name}`}
                                    className={`w-full flex items-center gap-2 px-2 py-1.5 rounded text-left ${
                                      isActive
                                        ? 'bg-(--c-252a34) text-white'
                                        : 'text-gray-500 hover:text-gray-200 hover:bg-white/5'
                                    }`}
                                  >
                                    <Table2
                                      size={12}
                                      className={
                                        table.type === 'view' ? 'text-purple-400' : 'text-sky-400'
                                      }
                                    />
                                    <span className="text-[11px] truncate">{table.name}</span>
                                  </button>
                                );
                              };

                              const renderRoutine = (routine: DatabaseRoutine) => (
                                <button
                                  type="button"
                                  key={`${key}:routine:${routine.id}`}
                                  data-reveal={revealKey(connection.id, schema.name, routine.type === 'procedure' ? 'procedures' : 'functions', routine.name)}
                                  onClick={() => onOpenRoutine(connection.id, schema.name, routine)}
                                  title={`${routine.type}: ${routine.name}(${routine.arguments ?? ''})${
                                    routine.returnType ? ` → ${routine.returnType}` : ''
                                  }`}
                                  className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-left text-gray-500 hover:text-gray-200 hover:bg-white/5"
                                >
                                  <SquareFunction
                                    size={12}
                                    className={routine.type === 'procedure' ? 'text-pink-400' : 'text-emerald-400'}
                                  />
                                  <span className="text-[11px] truncate">{routine.name}</span>
                                  {routine.arguments !== null && (
                                    <span className="truncate text-[10px] text-gray-600">
                                      ({routine.arguments})
                                    </span>
                                  )}
                                </button>
                              );

                              const renderObject = (object: DatabaseSchemaObject) => {
                                const Icon = OBJECT_ICONS[object.type];
                                return (
                                  <button
                                    type="button"
                                    key={`${key}:${object.type}:${object.table ?? ''}:${object.name}`}
                                    data-reveal={revealKey(connection.id, schema.name, OBJECT_FOLDERS[object.type], object.name)}
                                    onClick={() => onOpenObject?.(connection.id, schema.name, object)}
                                    onContextMenu={(event) => {
                                      event.preventDefault();
                                      setMenu({
                                        x: event.clientX,
                                        y: event.clientY,
                                        items: [
                                          {
                                            label: 'Show Definition',
                                            onSelect: () => onOpenObject?.(connection.id, schema.name, object),
                                          },
                                          ...objectActions(connection, schema.name, object),
                                          { separator: true },
                                          {
                                            label: 'Copy Name',
                                            onSelect: () =>
                                              void navigator.clipboard?.writeText(
                                                qualifiedName(connection.type, schema.name, object.name),
                                              ),
                                          },
                                        ],
                                      });
                                    }}
                                    title={`${object.type}: ${object.name}${object.table ? ` (${object.table})` : ''}`}
                                    className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-left text-gray-500 hover:text-gray-200 hover:bg-white/5"
                                  >
                                    <Icon size={12} className={OBJECT_COLORS[object.type]} />
                                    <span className="text-[11px] truncate">{object.name}</span>
                                    {object.table && (
                                      <span className="truncate text-[10px] text-gray-600">
                                        {object.type === 'trigger' ? `on ${object.table}` : `→ ${object.table}`}
                                      </span>
                                    )}
                                  </button>
                                );
                              };

                              const ofType = (type: DatabaseSchemaObject['type']) =>
                                objects ? keep(objects.filter((object) => object.type === type)).map(renderObject) : null;
                              const ofRoutine = (type: DatabaseRoutine['type']) =>
                                routines ? keep(routines.filter((routine) => routine.type === type)).map(renderRoutine) : null;
                              const routineError = explorer.errors[`${key}::routines`];
                              const objectError = explorer.errors[`${key}::objects`];
                              const contents: Record<SchemaFolder, { items: ReactNode[] | null; error?: string }> = {
                                tables: { items: keep(tables.filter((table) => table.type === 'table')).map(renderTable) },
                                views: { items: keep(tables.filter((table) => table.type === 'view')).map(renderTable) },
                                indexes: { items: ofType('index'), error: objectError },
                                functions: { items: ofRoutine('function'), error: routineError },
                                procedures: { items: ofRoutine('procedure'), error: routineError },
                                sequences: { items: ofType('sequence'), error: objectError },
                                triggers: { items: ofType('trigger'), error: objectError },
                                synonyms: { items: ofType('synonym'), error: objectError },
                              };

                              // Like other database tools, every folder the database supports is shown, even when empty.
                              // While filtering, only folders with matches are shown, and they are open.
                              const visible = schemaFolders(connection.type).filter(
                                (folder) => !narrowed || (contents[folder].items?.length ?? 0) > 0,
                              );
                              return visible.map((folder) => {
                                const { items, error } = contents[folder];
                                const folderKey = `${key}::${folder}`;
                                const open = narrowed || (folder === 'tables') !== toggledFolders.has(folderKey);
                                const createItems = folderActions(connection, schema.name, folder);
                                return (
                                  <div key={folderKey} className="group/folder relative">
                                    {createItems.length > 0 && (
                                      <button
                                        type="button"
                                        title={createItems[0].label.replace('…', '')}
                                        onClick={createItems[0].onSelect}
                                        className="absolute right-6 top-0.5 z-10 p-1 text-gray-500 opacity-0 transition hover:text-emerald-400 focus:opacity-100 group-hover/folder:opacity-100"
                                      >
                                        <Plus size={11} />
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() => toggleFolder(folderKey)}
                                      onContextMenu={(event) => {
                                        event.preventDefault();
                                        setMenu({
                                          x: event.clientX,
                                          y: event.clientY,
                                          items: [
                                            ...createItems,
                                            ...(createItems.length ? [{ separator: true } satisfies MenuEntry] : []),
                                            {
                                              label: 'Refresh',
                                              onSelect: () =>
                                                folder === 'tables' || folder === 'views'
                                                  ? void explorer.loadTables(connection.id, schema.name, true)
                                                  : folder === 'functions' || folder === 'procedures'
                                                    ? void explorer.loadRoutines(connection.id, schema.name, true)
                                                    : void explorer.loadObjects(connection.id, schema.name, true),
                                            },
                                          ],
                                        });
                                      }}
                                      className="w-full flex items-center gap-1.5 px-2 py-1 rounded text-left text-gray-500 hover:text-gray-200 hover:bg-white/5"
                                    >
                                      {open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                                      {open ? (
                                        <FolderOpen size={12} className="text-gray-500" />
                                      ) : (
                                        <Folder size={12} className="text-gray-500" />
                                      )}
                                      <span className="text-[11px]">{folderLabel(folder, connection.type)}</span>
                                      <span className="ml-auto text-[9px] text-gray-600">
                                        {error ? '!' : (items?.length ?? '…')}
                                      </span>
                                    </button>
                                    {open && (
                                      <div className="ml-3 pl-1 border-l border-(--c-303541)">
                                        {error ? (
                                          <p className="px-2 py-1 text-[10px] text-red-400 break-words">{error}</p>
                                        ) : items === null ? (
                                          <p className="px-2 py-1 text-[10px] text-gray-600">Loading…</p>
                                        ) : items.length === 0 ? (
                                          <p className="px-2 py-1 text-[10px] text-gray-600">Empty</p>
                                        ) : (
                                          items
                                        )}
                                      </div>
                                    )}
                                  </div>
                                );
                              });
                            })()}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}
