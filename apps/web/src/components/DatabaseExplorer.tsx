import {
  Activity,
  ArrowLeftRight,
  ArrowUpDown,
  ChevronRight,
  Ellipsis,
  ExternalLink,
  FilePlus2,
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
import { connectionMonogram, connectionSubtitle } from '../lib/connectionDisplay';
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

/** Button of the hover toolbars (connection and schema rows). */
const toolButton =
  'flex size-6 items-center justify-center rounded text-(--c-858d9b) transition hover:bg-white/10 hover:text-(--c-e5e7eb) disabled:opacity-50';
/** Hover toolbar: floats over the end of the row, so names are not shortened while it is hidden. */
const hoverToolbar =
  'pointer-events-none absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-0.5 rounded-md border border-(--c-343a46) bg-(--c-1f232c) p-0.5 opacity-0 shadow-lg transition-opacity focus-within:pointer-events-auto focus-within:opacity-100';
/** One row of an object list. */
const itemRow =
  'group/item relative flex h-[26px] w-full items-center gap-2 rounded-md px-2 text-left text-[11.5px] transition-colors';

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
  // Object category shown under each schema (Tables by default).
  const [folderChoice, setFolderChoice] = useState<Record<string, SchemaFolder>>({});
  const chooseFolder = (key: string, folder: SchemaFolder) =>
    setFolderChoice((previous) => ({ ...previous, [key]: folder }));

  // Reveal: open the folder, clear a filter that would hide the item, then
  // scroll to it once the tree has loaded it (connection and schema are expanded by the caller).
  const ownsReveal = reveal !== null && connections.some((connection) => connection.id === reveal.connectionId);
  const [revealApplied, setRevealApplied] = useState<number | null>(null);
  if (ownsReveal && revealApplied !== reveal.nonce) {
    // Adjusted while rendering (not in an effect), so the tree renders opened in one pass.
    setRevealApplied(reveal.nonce);
    if (reveal.schema && reveal.folder) {
      const key = schemaKey(reveal.connectionId, reveal.schema);
      if ((folderChoice[key] ?? 'tables') !== reveal.folder) {
        setFolderChoice({ ...folderChoice, [key]: reveal.folder });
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

  const folderMenu = (
    connection: ConnectionProfile,
    schema: string,
    folder: SchemaFolder,
  ): MenuEntry[] => {
    const createItems = folderActions(connection, schema, folder);
    return [
      ...createItems,
      ...(createItems.length ? [{ separator: true } satisfies MenuEntry] : []),
      {
        label: 'Refresh',
        onSelect: () =>
          folder === 'tables' || folder === 'views'
            ? void explorer.loadTables(connection.id, schema, true)
            : folder === 'functions' || folder === 'procedures'
              ? void explorer.loadRoutines(connection.id, schema, true)
              : void explorer.loadObjects(connection.id, schema, true),
      },
    ];
  };

  const openMenuAt = (element: HTMLElement, items: MenuEntry[]) => {
    const rect = element.getBoundingClientRect();
    setMenu({ x: rect.left, y: rect.bottom + 4, items });
  };

  return (
    <>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={closeMenu} />}

      {connections.map((connection) => {
        const expanded = explorer.expandedConnections.has(connection.id);
        const connected = openConnections.has(connection.id);
        const status = testStatuses[connection.id];
        const schemas = explorer.schemas[connection.id];
        const schemasLoading = explorer.loading[connection.id];
        const schemasError = explorer.errors[connection.id];
        const safety = connectionSafety(connection);
        const filterText = filters[connection.id] ?? '';
        const match = nameMatcher(filterText);
        const active = activeConnectionId === connection.id;
        const typeColor = databases[connection.type]?.color ?? 'text-gray-400';

        return (
          <div key={connection.id} className="mb-0.5">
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
              className={`group relative rounded-lg transition-colors ${
                active ? 'bg-(--c-252a34)' : 'hover:bg-(--c-1f232c)'
              }`}
            >
              {safety.info && (
                <span
                  aria-hidden
                  className="absolute left-0 top-2 bottom-2 w-[3px] rounded-full"
                  style={{ background: safety.info.color }}
                />
              )}

              <button
                type="button"
                data-reveal={revealKey(connection.id)}
                aria-expanded={expanded}
                onClick={() => explorer.toggleConnection(connection.id)}
                onDoubleClick={() => onNewQuery(connection.id)}
                title={`${connection.name}\n${databases[connection.type]?.label ?? connection.type} · ${
                  connected ? 'connected' : 'not connected'
                }\nDouble-click for a new query`}
                className="flex w-full min-w-0 items-center gap-2 py-1.5 pl-2 pr-2 text-left"
              >
                <ChevronRight
                  size={12}
                  className={`shrink-0 text-(--c-626b7a) transition-transform ${expanded ? 'rotate-90' : ''}`}
                />

                <span
                  className={`relative flex size-7 shrink-0 items-center justify-center rounded-md text-[10px] font-bold tracking-tight ${typeColor}`}
                  style={{ background: 'color-mix(in srgb, currentColor 14%, transparent)' }}
                >
                  {connectionMonogram(connection.type)}
                  <span
                    aria-hidden
                    className={`absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2 ring-(--c-171a21) ${
                      connected ? 'bg-emerald-400' : 'bg-(--c-4b5563)'
                    }`}
                  />
                </span>

                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className={`truncate text-[12.5px] ${active ? 'text-white' : 'text-(--c-d5d8df)'}`}>
                      {connection.name}
                    </span>
                    {safety.info && (
                      <span
                        className="shrink-0 rounded px-1 text-[8.5px] font-bold leading-[14px] tracking-wide"
                        style={{ color: safety.info.color, background: `${safety.info.color}22` }}
                        title={`${safety.info.label} environment`}
                      >
                        {safety.info.short}
                      </span>
                    )}
                    {safety.readOnly && (
                      <span title="Read-only connection" className="shrink-0 text-(--c-858d9b)">
                        <Lock size={10} />
                      </span>
                    )}
                    {status?.loading && <Loader2 size={11} className="shrink-0 animate-spin text-blue-400" />}
                  </span>

                  {status?.message && !status.loading ? (
                    <span
                      className={`block truncate text-[10.5px] ${status.success ? 'text-emerald-400' : 'text-red-400'}`}
                      title={status.message}
                    >
                      {status.message}
                    </span>
                  ) : (
                    <span className="block truncate font-mono text-[10px] text-(--c-737d8d)">
                      {connectionSubtitle(connection)}
                    </span>
                  )}
                </span>
              </button>

              <div className={`${hoverToolbar} group-hover:pointer-events-auto group-hover:opacity-100`}>
                <button type="button" title="New query" onClick={() => onNewQuery(connection.id)} className={toolButton}>
                  <FilePlus2 size={13} />
                </button>
                <button
                  type="button"
                  title={status?.loading ? 'Testing connection…' : 'Test connection'}
                  disabled={status?.loading}
                  onClick={() => onTest(connection.id)}
                  className={toolButton}
                >
                  {status?.loading ? <Loader2 size={13} className="animate-spin" /> : <Activity size={13} />}
                </button>
                <button type="button" title="Edit connection" onClick={() => onEdit(connection)} className={toolButton}>
                  <Pencil size={12} />
                </button>
                <button
                  type="button"
                  title="More actions"
                  aria-haspopup="menu"
                  onClick={(event) => openMenuAt(event.currentTarget, connectionMenu(connection))}
                  className={toolButton}
                >
                  <Ellipsis size={14} />
                </button>
              </div>
            </div>

            {/* Database objects */}
            {expanded && (
              <div className="mb-1.5 ml-[21px] border-l border-(--c-2b303b) pl-1.5 pt-0.5">
                {(schemas?.length ?? 0) > 0 && (
                  <div className="mb-1 flex items-center gap-1">
                    <div className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md border border-transparent bg-(--c-1c2029) px-2 focus-within:border-blue-500/70">
                      <Search size={11} className="shrink-0 text-(--c-626b7a)" />
                      <input
                        value={filterText}
                        onChange={(event) => setFilter(connection.id, event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Escape') setFilter(connection.id, '');
                        }}
                        placeholder={`Filter ${connection.name}…`}
                        title="Filters schema names and the objects of opened schemas. * and % match any text, ? and _ one character."
                        spellCheck={false}
                        className="min-w-0 flex-1 bg-transparent text-[11px] text-gray-200 outline-none placeholder:text-(--c-626b7a)"
                      />
                      {filterText && (
                        <button
                          type="button"
                          title="Clear filter (Esc)"
                          onClick={() => setFilter(connection.id, '')}
                          className="shrink-0 rounded p-0.5 text-(--c-858d9b) hover:text-gray-200"
                        >
                          <X size={11} />
                        </button>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => onRefresh(connection.id)}
                      title="Refresh database objects"
                      className={toolButton}
                    >
                      <RefreshCw size={12} className={schemasLoading ? 'animate-spin' : ''} />
                    </button>
                  </div>
                )}

                {schemasLoading && !schemas && (
                  <div className="flex items-center gap-2 px-2 py-1.5 text-[11px] text-(--c-858d9b)">
                    <Loader2 size={12} className="animate-spin" />
                    Loading schemas…
                  </div>
                )}

                {schemasError && (
                  <div className="mx-1 my-1 rounded-md bg-red-500/10 px-2 py-1.5">
                    <p className="break-words text-[10.5px] text-red-400">{schemasError}</p>
                    <button
                      type="button"
                      onClick={() => void explorer.loadSchemas(connection.id, true)}
                      className="mt-1 text-[10.5px] text-blue-400 hover:text-blue-300"
                    >
                      Try again
                    </button>
                  </div>
                )}

                {!schemasLoading && !schemasError && schemas?.length === 0 && (
                  <p className="px-2 py-1.5 text-[10.5px] text-(--c-626b7a)">No schemas found</p>
                )}

                {schemas?.map((schema) => {
                  const key = schemaKey(connection.id, schema.name);
                  const schemaExpanded = explorer.expandedSchemas.has(key);
                  const tables = explorer.tables[key];
                  const routines = explorer.routines[key];
                  const objects = explorer.objects[key];
                  const supportsRoutines = databases[connection.type]?.supports.routines ?? false;
                  const sql = !isMongo(connection.type);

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
                      <div className="group/schema relative rounded-md hover:bg-white/[0.04]">
                        <button
                          type="button"
                          data-reveal={revealKey(connection.id, schema.name)}
                          aria-expanded={schemaExpanded}
                          onClick={() => explorer.toggleSchema(connection.id, schema.name, supportsRoutines)}
                          className="flex h-7 w-full min-w-0 items-center gap-1.5 px-1.5 text-left text-(--c-9ca3af) hover:text-gray-200"
                        >
                          <ChevronRight
                            size={11}
                            className={`shrink-0 text-(--c-626b7a) transition-transform ${schemaExpanded ? 'rotate-90' : ''}`}
                          />
                          <FolderTree size={13} className="shrink-0 text-amber-400" />
                          <span className="truncate text-[11.5px] font-medium">{schema.name}</span>
                          {narrowed ? (
                            <span
                              className="ml-auto shrink-0 rounded-full bg-blue-500/20 px-1.5 text-[9.5px] text-blue-300"
                              title="Matching objects"
                            >
                              {objectMatches}
                            </span>
                          ) : (
                            tables && (
                              <span className="ml-auto shrink-0 text-[10px] tabular-nums text-(--c-626b7a)">
                                {tables.length}
                              </span>
                            )
                          )}
                        </button>
                        {/* Table design, ER diagrams and schema comparison are SQL tools. */}
                        {sql && (
                          <div className={`${hoverToolbar} group-hover/schema:pointer-events-auto group-hover/schema:opacity-100`}>
                            <button
                              type="button"
                              title="New table…"
                              onClick={() => onCreateTable(connection.id, schema.name)}
                              className={toolButton}
                            >
                              <Plus size={12} />
                            </button>
                            <button
                              type="button"
                              title="ER diagram"
                              onClick={() => onOpenErDiagram(connection.id, schema.name)}
                              className={toolButton}
                            >
                              <Network size={12} />
                            </button>
                            {onCompareSchema && (
                              <button
                                type="button"
                                title="Compare with another schema…"
                                onClick={() => onCompareSchema(connection.id, schema.name)}
                                className={toolButton}
                              >
                                <ArrowLeftRight size={12} />
                              </button>
                            )}
                          </div>
                        )}
                      </div>

                      {schemaExpanded && (
                        <div className="mb-1 ml-[11px] border-l border-(--c-2b303b) pl-1.5">
                          {explorer.loading[key] && !tables && (
                            <div className="flex items-center gap-2 px-2 py-1.5 text-[10.5px] text-(--c-858d9b)">
                              <Loader2 size={11} className="animate-spin" />
                              Loading objects…
                            </div>
                          )}

                          {explorer.errors[key] && (
                            <div className="mx-1 my-1 rounded-md bg-red-500/10 px-2 py-1.5">
                              <p className="break-words text-[10.5px] text-red-400">{explorer.errors[key]}</p>
                              <button
                                type="button"
                                onClick={() => void explorer.loadTables(connection.id, schema.name, true)}
                                className="mt-1 text-[10.5px] text-blue-400 hover:text-blue-300"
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
                                    onClick={() => onOpenTable(connection.id, schema.name, table.name, table.type)}
                                    onContextMenu={(event) => {
                                      event.preventDefault();
                                      setMenu({
                                        x: event.clientX,
                                        y: event.clientY,
                                        items: tableMenu(connection, schema.name, table),
                                      });
                                    }}
                                    title={`${table.type}: ${table.name}`}
                                    className={`${itemRow} ${
                                      isActive
                                        ? 'bg-blue-500/15 text-white'
                                        : 'text-(--c-9ca3af) hover:bg-white/[0.05] hover:text-gray-100'
                                    }`}
                                  >
                                    {isActive && (
                                      <span aria-hidden className="absolute left-0 top-1 bottom-1 w-[2px] rounded-full bg-blue-400" />
                                    )}
                                    <Table2
                                      size={12}
                                      className={`shrink-0 ${table.type === 'view' ? 'text-purple-400' : 'text-sky-400'}`}
                                    />
                                    <span className="truncate">{table.name}</span>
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
                                  className={`${itemRow} text-(--c-9ca3af) hover:bg-white/[0.05] hover:text-gray-100`}
                                >
                                  <SquareFunction
                                    size={12}
                                    className={`shrink-0 ${routine.type === 'procedure' ? 'text-pink-400' : 'text-emerald-400'}`}
                                  />
                                  <span className="truncate">{routine.name}</span>
                                  {routine.arguments !== null && (
                                    <span className="ml-auto truncate pl-2 font-mono text-[10px] text-(--c-626b7a)">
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
                                    className={`${itemRow} text-(--c-9ca3af) hover:bg-white/[0.05] hover:text-gray-100`}
                                  >
                                    <Icon size={12} className={`shrink-0 ${OBJECT_COLORS[object.type]}`} />
                                    <span className="truncate">{object.name}</span>
                                    {object.table && (
                                      <span className="ml-auto truncate pl-2 text-[10px] text-(--c-626b7a)">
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

                              // Every category the database supports gets a chip (even when empty); while
                              // filtering, only categories with matches, listed one after another.
                              const visible = schemaFolders(connection.type).filter(
                                (folder) => !narrowed || (contents[folder].items?.length ?? 0) > 0,
                              );
                              const chosen = visible.includes(folderChoice[key] ?? 'tables')
                                ? (folderChoice[key] ?? 'tables')
                                : visible[0];

                              const renderList = (folder: SchemaFolder) => {
                                const { items, error } = contents[folder];
                                if (error) return <p className="px-2 py-1 text-[10.5px] text-red-400 break-words">{error}</p>;
                                if (items === null) return <p className="px-2 py-1 text-[10.5px] text-(--c-626b7a)">Loading…</p>;
                                if (items.length === 0) {
                                  return (
                                    <p className="px-2 py-1 text-[10.5px] text-(--c-626b7a)">
                                      No {folderLabel(folder, connection.type).toLowerCase()}
                                    </p>
                                  );
                                }
                                return items;
                              };

                              // "+ New …" row under the list of a category that can be created here.
                              const createRow = (folder: SchemaFolder) => {
                                const action =
                                  folder === 'tables' && sql
                                    ? { label: 'New Table…', onSelect: () => onCreateTable(connection.id, schema.name) }
                                    : folderActions(connection, schema.name, folder)[0];
                                if (!action) return null;
                                return (
                                  <button
                                    type="button"
                                    onClick={action.onSelect}
                                    className={`${itemRow} text-(--c-626b7a) hover:bg-white/[0.05] hover:text-emerald-400`}
                                  >
                                    <Plus size={12} className="shrink-0" />
                                    <span className="truncate">{action.label.replace('Create', 'New')}</span>
                                  </button>
                                );
                              };

                              return (
                                <>
                                  <div role="tablist" aria-label={`${schema.name} objects`} className="flex flex-wrap gap-1 px-0.5 py-1">
                                    {visible.map((folder) => {
                                      const { items, error } = contents[folder];
                                      const selected = !narrowed && folder === chosen;
                                      const count = error ? '!' : (items?.length ?? '…');
                                      const empty = !error && items?.length === 0;
                                      return (
                                        <button
                                          key={folder}
                                          type="button"
                                          role="tab"
                                          aria-selected={selected}
                                          onClick={() => {
                                            if (narrowed) setFilter(connection.id, '');
                                            chooseFolder(key, folder);
                                          }}
                                          onContextMenu={(event) => {
                                            event.preventDefault();
                                            setMenu({
                                              x: event.clientX,
                                              y: event.clientY,
                                              items: folderMenu(connection, schema.name, folder),
                                            });
                                          }}
                                          className={`flex h-[22px] items-center gap-1 rounded-full border px-2 text-[10.5px] transition-colors ${
                                            selected
                                              ? 'border-blue-500/40 bg-blue-500/15 text-blue-300'
                                              : `border-(--c-2b303b) text-(--c-9ca3af) hover:border-(--c-343a46) hover:text-gray-200 ${
                                                  empty ? 'opacity-55' : ''
                                                }`
                                          }`}
                                        >
                                          {folderLabel(folder, connection.type)}
                                          <span
                                            className={`tabular-nums text-[9.5px] ${
                                              error ? 'text-red-400' : selected ? 'text-blue-300/80' : 'text-(--c-626b7a)'
                                            }`}
                                          >
                                            {count}
                                          </span>
                                        </button>
                                      );
                                    })}
                                  </div>

                                  {narrowed
                                    ? visible.map((folder) => (
                                        <div key={folder} className="mb-1">
                                          <div className="px-2 pt-1 pb-0.5 text-[9px] font-semibold uppercase tracking-wider text-(--c-626b7a)">
                                            {folderLabel(folder, connection.type)}
                                          </div>
                                          {renderList(folder)}
                                        </div>
                                      ))
                                    : chosen && (
                                        <div role="tabpanel">
                                          {renderList(chosen)}
                                          {createRow(chosen)}
                                        </div>
                                      )}
                                </>
                              );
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
