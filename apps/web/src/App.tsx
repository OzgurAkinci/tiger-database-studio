import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Circle,
  Columns2,
  Cpu,
  FolderPlus,
  Info,
  History,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  Settings,
  X,
  Zap,
} from './icons';
import type {
  ConnectionCollection,
  ConnectionProfile,
  DatabaseType,
  JdbcDatabaseType,
  DatabaseRoutine,
  DatabaseSchemaObject,
  SavedQuery,
} from '@tiger-database-studio/contracts';

import { errorMessage, setPasswordPrompt } from './api/client';
import { connectionsApi } from './api/connections';
import { queriesApi } from './api/queries';
import AppMenuBar from './components/AppMenuBar';
import ChangePasswordDialog from './components/ChangePasswordDialog';
import PasswordPromptDialog from './components/PasswordPromptDialog';
import { UpdateIndicator, UpdatePanel } from './components/UpdateIndicator';
import { useAppUpdates } from './hooks/useAppUpdates';
import CollectionDialog from './components/CollectionDialog';
import ConnectionTree from './components/ConnectionTree';
import Modal, { secondaryButtonClass } from './components/Modal';
import ConnectionDialog, {
  type ConnectionConfig,
} from './components/ConnectionDialog';
import ColumnDesigner from './components/ColumnDesigner';
import ObjectDdlDialog, { type ObjectDdlRequest } from './components/ObjectDdlDialog';
import { ExportConnectionsDialog, ImportConnectionsDialog } from './components/ConnectionTransferDialog';
import DriversDialog from './components/DriversDialog';
import ErDiagramView from './components/ErDiagramView';
import QueriesPanel, { type QueriesPanelTab } from './components/QueriesPanel';
import QueryTabView from './components/QueryTabView';
import SchemaCompareView from './components/SchemaCompareView';
import SaveQueryDialog from './components/SaveQueryDialog';
import SettingsDialog from './components/SettingsDialog';
import MemoryIndicator from './components/MemoryIndicator';
import ActivityMonitorView from './components/ActivityMonitorView';
import { supportsActivity } from './lib/activity';
import TableTabView from './components/TableTabView';
import ParametersDialog from './components/ParametersDialog';
import RunConfirmDialog, { type RunConfirmRequest } from './components/RunConfirmDialog';
import ResizeHandle from './components/ResizeHandle';
import TabsBar, { TAB_DRAG_TYPE } from './components/TabsBar';
import { isExtraWindow, openAppWindow, startHeartbeat, watchExtraWindows } from './lib/appWindow';
import type { Group } from './lib/editorGroups';
import { setCursorPosition, useCursorPosition } from './lib/cursorPosition';
import { stableComponent } from './lib/latestCallbacks';
import TransactionPromptDialog, {
  type TransactionChoice,
} from './components/TransactionPromptDialog';
import { useCompletion } from './hooks/useCompletion';
import { useConnections } from './hooks/useConnections';
import { useDrivers } from './hooks/useDrivers';
import { schemaKey, useExplorer } from './hooks/useExplorer';
import { useOpenConnections } from './hooks/useOpenConnections';
import { SettingsContext, useApplyAppearance, useSettings } from './hooks/useSettings';
import { databases, isMongo, qualifiedName, quoteIdentifier, selectFirstRows } from './lib/databases';
import { mongoFindCommand } from './lib/mongo';
import QuickOpen, { type QuickOpenAction } from './components/QuickOpen';
import type { ExplorerReveal, SchemaFolder } from './components/DatabaseExplorer';
import {
  buildQuickOpenIndex,
  readRecentKeys,
  rememberRecentKey,
  type QuickOpenCommand,
  type QuickOpenItem,
} from './lib/quickOpen';
import { shortcutFromEvent } from './lib/shortcuts';
import { DEFAULT_LAYOUT, setLayout, useLayoutSizes } from './lib/layout';
import { shortcutFor, type CommandId } from './lib/shortcuts';
import {
  decodeSqlBytes,
  directoryOf,
  hasFiles,
  lastScriptDirectory,
  rememberScriptDirectory,
  pickSqlFile,
  readSqlFile,
  saveSqlFile,
  sqlFileName,
  type SqlFile,
} from './lib/sqlFile';
import { tabsToClose } from './lib/tabOrder';
import type { ParameterValue, QueryParameter } from './lib/queryParameters';
import { connectionSafety } from './lib/environments';
import { connectionMonogram, matchesConnection } from './lib/connectionDisplay';
import { formatShortcut, useMenuShortcuts, type MenuDefinition, type MenuEntry } from './lib/menu';
import { resolveTableReference, type TableReference } from './lib/tableReference';
import { ThemeContext, useResolvedTheme } from './lib/theme';
import {
  hasPendingTransaction,
  isDirty,
  useWorkspaceTabs,
  type QueryTab,
  type WorkspaceTab,
} from './hooks/useWorkspaceTabs';

type ConnectionDialogState =
  | { mode: 'create'; collectionId?: string | null }
  | { mode: 'edit'; connection: ConnectionProfile }
  | null;

type CollectionDialogState =
  /** moveConnectionId: once created, this connection is moved into the new collection. */
  | { mode: 'create'; moveConnectionId?: string }
  | { mode: 'edit'; collection: ConnectionCollection }
  | null;

const desktop = window.desktopAPI;
const isMac = desktop?.platform === 'darwin';
/** On the Windows/Linux desktop, menus are drawn in the title bar (macOS uses the system menu). */
const showMenuBar = Boolean(desktop?.windowCommand) && !isMac;

const windowCommand = (command: DesktopWindowCommand) =>
  void desktop?.windowCommand?.(command);

// The window re-renders often (every keystroke changes the workspace). Tabs,
// including hidden ones, and the connection tree re-render only when their own
// data changes.
const QueryTabPane = stableComponent(QueryTabView);
const SchemaComparePane = stableComponent(SchemaCompareView);
const ActivityMonitorPane = stableComponent(ActivityMonitorView);
const ErDiagramPane = stableComponent(ErDiagramView);
const TableTabPane = stableComponent(TableTabView);
const ConnectionTreePane = stableComponent(ConnectionTree);

/** Editor cursor in the status bar (updates without re-rendering the window). */
function CursorStatus() {
  const cursor = useCursorPosition();
  return (
    <span>
      Ln {cursor.line}, Col {cursor.column}
    </span>
  );
}

function App() {
  const { settings, updateSettings } = useSettings();
  const theme = useResolvedTheme(settings.theme);
  useApplyAppearance(settings);
  const connections = useConnections();
  const jdbcDrivers = useDrivers();
  const explorer = useExplorer();
  const openConnections = useOpenConnections();
  /** Disconnected connections whose Activity Monitor must not poll (and reconnect). */
  const [pausedMonitors, setPausedMonitors] = useState<ReadonlySet<string>>(() => new Set());
  const setMonitorPaused = useCallback((connectionId: string, paused: boolean) => {
    setPausedMonitors((previous) => {
      if (previous.has(connectionId) === paused) return previous;
      const next = new Set(previous);
      if (paused) next.add(connectionId);
      else next.delete(connectionId);
      return next;
    });
  }, []);
  // Parameterized query: values are requested in a dialog.
  const [parameterPrompt, setParameterPrompt] = useState<{
    parameters: QueryParameter[];
    databaseType: DatabaseType | null;
    resolve: (values: Record<string, ParameterValue> | null) => void;
  } | null>(null);

  // Confirmation for risky statements / data changes (with the affected row count).
  const [runConfirm, setRunConfirm] = useState<
    (RunConfirmRequest & { resolve: (confirmed: boolean) => void }) | null
  >(null);

  const workspace = useWorkspaceTabs(settings, {
    promptParameters: (parameters, databaseType) =>
      new Promise((resolve) => setParameterPrompt({ parameters, databaseType, resolve })),
    confirmRun: (request) => new Promise((resolve) => setRunConfirm({ ...request, resolve })),
    databaseTypeOf: (id) => connections.connections.find((item) => item.id === id)?.type ?? null,
    environmentOf: (id) =>
      connectionSafety(connections.connections.find((item) => item.id === id)).info,
    supportsTransactions: (id) => {
      const type = connections.connections.find((item) => item.id === id)?.type;
      return type ? databases[type].supports.transactions : true;
    },
  });

  // ---------------------------------------------------------------------------
  // Manual transaction: prompt for uncommitted changes
  // ---------------------------------------------------------------------------

  const [txPrompt, setTxPrompt] = useState<{ tabId: string; action: string } | null>(null);
  const txPromptResolve = useRef<((proceed: boolean) => void) | null>(null);

  /**
   * If the tab has pending changes, asks to commit, roll back or cancel.
   * true: the operation may continue (changes were committed or rolled back).
   */
  const settlePendingTransaction = (tabId: string, action: string): Promise<boolean> => {
    const tab = workspace.tabs.find((item) => item.id === tabId);
    if (!tab || !hasPendingTransaction(tab)) return Promise.resolve(true);

    txPromptResolve.current?.(false);
    setTxPrompt({ tabId, action });
    return new Promise((resolve) => {
      txPromptResolve.current = resolve;
    });
  };

  const handleTxChoice = async (choice: TransactionChoice) => {
    if (!txPrompt) return;
    const resolve = txPromptResolve.current;
    const proceed =
      choice !== 'cancel' && (await workspace.finishTransaction(txPrompt.tabId, choice));
    txPromptResolve.current = null;
    setTxPrompt(null);
    resolve?.(proceed);
  };

  const anyPendingTransaction = workspace.tabs.some(hasPendingTransaction);

  // Warn when the window/page closes with uncommitted changes.
  // (In Electron the main process shows the prompt via will-prevent-unload.)
  // Extra windows do not ask: their tabs (and open transactions) move back to the main window.
  useEffect(() => {
    if (!anyPendingTransaction || isExtraWindow) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [anyPendingTransaction]);

  // Editing a connection makes the service roll back open sessions: refresh the state.
  const { refreshTransactions } = workspace;
  useEffect(() => {
    refreshTransactions();
  }, [connections.connections, refreshTransactions]);

  /** Shortcut from settings ('' = disabled → not shown in the menu). */
  const key = (id: CommandId) => shortcutFor(id, settings.shortcuts) || undefined;

  const [sidebarOpen, setSidebarOpen] = useState(true);
  /** Quick Open palette (Ctrl+P), with the text it opens with (">" = commands). */
  // `scope`: Find in Database (the palette searches one connection's objects).
  const [quickOpen, setQuickOpen] = useState<{ query: string; scope?: string } | null>(null);
  const [quickOpenRecent, setQuickOpenRecent] = useState<string[]>(readRecentKeys);
  const [quickOpenSaved, setQuickOpenSaved] = useState<SavedQuery[]>([]);
  const [explorerReveal, setExplorerReveal] = useState<ExplorerReveal | null>(null);
  /** Connection list export (with the connections preselected) or import. */
  const [connectionTransfer, setConnectionTransfer] = useState<
    { mode: 'export'; ids: string[] } | { mode: 'import' } | null
  >(null);
  const layout = useLayoutSizes();
  const editorAreaRef = useRef<HTMLDivElement>(null);
  /** Split editor drop zone under a dragged tab (left or right group). */
  const [splitDrop, setSplitDrop] = useState<Group | null>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  const [search, setSearch] = useState('');
  /** Explorer scope: every connection, or only those with an open pool. */
  const [connectionScope, setConnectionScope] = useState<'all' | 'open'>('all');
  const [connectionDialog, setConnectionDialog] =
    useState<ConnectionDialogState>(null);
  const [queriesPanel, setQueriesPanel] = useState<QueriesPanelTab | null>(
    null,
  );
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** Drivers section; with initialDbType, opens the new driver form for that type. */
  const [driversDialog, setDriversDialog] = useState<{ initialDbType?: JdbcDatabaseType } | null>(
    null,
  );
  const [collectionDialog, setCollectionDialog] =
    useState<CollectionDialogState>(null);
  const [aboutOpen, setAboutOpen] = useState(false);
  const appUpdates = useAppUpdates();
  const [saveDialogTabId, setSaveDialogTabId] = useState<string | null>(null);
  const [passwordConnection, setPasswordConnection] = useState<ConnectionProfile | null>(null);

  /** Connections waiting for a password missing from the OS credential store. */
  const [passwordPrompts, setPasswordPrompts] = useState<
    Array<{ connectionId: string; connectionName: string; resolve: (password: string | null) => void }>
  >([]);

  useEffect(() => {
    setPasswordPrompt(
      (request) =>
        new Promise((resolve) => setPasswordPrompts((queue) => [...queue, { ...request, resolve }])),
    );
    return () => setPasswordPrompt(null);
  }, []);

  const answerPasswordPrompt = (password: string | null) => {
    const [current] = passwordPrompts;
    if (!current) return;
    setPasswordPrompts((queue) => queue.slice(1));
    current.resolve(password);
  };
  const [objectDdl, setObjectDdl] = useState<ObjectDdlRequest | null>(null);
  const [tableDesigner, setTableDesigner] = useState<{
    connectionId: string;
    schema: string;
  } | null>(null);

  /** Split editor groups (one group when there is no split). */
  const { groups } = workspace;
  /** Tabs on screen: the active tab of each group. */
  const visibleTabIds = new Set([groups.activeOf(0), ...(groups.split ? [groups.activeOf(1)] : [])]);
  const activeTab = workspace.tabs.find(
    (tab) => tab.id === workspace.activeTabId,
  );
  const activeConnectionId = activeTab?.connectionId ?? null;
  const activeTableKey =
    activeTab?.kind === 'table'
      ? JSON.stringify([activeTab.connectionId, activeTab.schema, activeTab.table])
      : null;
  /** Table of the active tab, highlighted in the tree (stable while it does not change). */
  const activeTable = useMemo(() => {
    if (!activeTableKey) return null;
    const [connectionId, schema, table] = JSON.parse(activeTableKey) as [string, string, string];
    return { connectionId, schema, table };
  }, [activeTableKey]);
  const activeConnection = connections.connections.find(
    (item) => item.id === activeConnectionId,
  );

  // Window control colors follow the theme.
  useEffect(() => {
    desktop?.setTheme?.(theme);
  }, [theme]);

  // Quick Open indexes every database connected in this session (open pool or expanded in the explorer).
  const indexedConnectionIds = useMemo(
    () =>
      quickOpen
        ? [
            ...new Set([
              ...openConnections.open,
              ...explorer.expandedConnections,
              ...(quickOpen.scope ? [quickOpen.scope] : []),
            ]),
          ].filter((id) =>
            connections.connections.some((connection) => connection.id === id),
          )
        : [],
    [quickOpen, openConnections.open, explorer.expandedConnections, connections.connections],
  );
  const { completion, completionPending, invalidateCompletion } = useCompletion([
    ...(activeTab?.kind === 'query' ? [activeTab.connectionId] : []),
    ...indexedConnectionIds,
  ]);

  // ---------------------------------------------------------------------------
  // Connections
  // ---------------------------------------------------------------------------

  const handleConnectionSave = async (config: ConnectionConfig) => {
    try {
      if (connectionDialog?.mode === 'edit') {
        await connections.updateConnection(connectionDialog.connection.id, config);
        invalidateCompletion(connectionDialog.connection.id);
      } else {
        const created = await connections.createConnection(config);

        // Attach the new connection to the active query tab if it has none.
        if (activeTab?.kind === 'query' && !activeTab.connectionId) {
          workspace.changeConnection(activeTab.id, created.id);
        }
      }

      setConnectionDialog(null);
    } catch (error) {
      connections.setError(errorMessage(error, 'The connection could not be saved.'));
    }
  };

  /** Clones the connection, then opens the copy in the connection dialog. */
  const handleConnectionClone = async (connection: ConnectionProfile) => {
    try {
      const copy = await connections.cloneConnection(connection.id);
      setConnectionDialog({ mode: 'edit', connection: copy });
    } catch (error) {
      connections.setError(errorMessage(error, 'The connection could not be cloned.'));
    }
  };

  const handleConnectionDelete = async (connection: ConnectionProfile) => {
    if (
      !window.confirm(
        `Delete the connection "${connection.name}"?`,
      )
    ) {
      return;
    }

    try {
      await connections.removeConnection(connection.id);
      workspace.handleConnectionRemoved(connection.id);
    } catch (error) {
      connections.setError(errorMessage(error, 'The connection could not be deleted.'));
    }
  };

  // ---------------------------------------------------------------------------
  // Collections
  // ---------------------------------------------------------------------------

  const handleCollectionSave = async (value: { name: string; color: string | null }) => {
    if (collectionDialog?.mode === 'edit') {
      await connections.updateCollection(collectionDialog.collection.id, value);
    } else {
      const created = await connections.createCollection(value);

      if (collectionDialog?.moveConnectionId) {
        await handleMoveConnection(collectionDialog.moveConnectionId, created.id);
      }
    }

    setCollectionDialog(null);
  };

  const handleCollectionDelete = async (collection: ConnectionCollection) => {
    const count = connections.connections.filter(
      (item) => item.collection_id === collection.id,
    ).length;

    if (
      !window.confirm(
        count > 0
          ? `Delete the "${collection.name}" collection? Its ${count} connection(s) will be kept and moved to Ungrouped.`
          : `Delete the "${collection.name}" collection?`,
      )
    ) {
      return;
    }

    try {
      await connections.removeCollection(collection.id);
    } catch (error) {
      connections.setError(errorMessage(error, 'The collection could not be deleted.'));
    }
  };

  const handleMoveConnection = async (connectionId: string, collectionId: string | null) => {
    try {
      await connections.moveConnection(connectionId, collectionId);
    } catch (error) {
      connections.setError(errorMessage(error, 'The connection could not be moved.'));
    }
  };

  /**
   * Asks before ending work in progress on the connection: running queries
   * are cancelled and uncommitted manual transactions are rolled back.
   */
  const confirmConnectionClose = (connection: ConnectionProfile, action: string) => {
    const tabs = workspace.tabs.filter(
      (tab) => tab.kind === 'query' && tab.connectionId === connection.id,
    );
    const running = tabs.filter((tab) => tab.kind === 'query' && tab.running).length;
    const pending = tabs.filter((tab) => tab.kind === 'query' && tab.tx?.pending).length;
    if (running === 0 && pending === 0) return true;

    const details = [
      running > 0 ? `${running} running query tab(s) will be cancelled.` : '',
      pending > 0 ? `${pending} tab(s) with uncommitted changes will be rolled back.` : '',
    ].filter(Boolean);

    return window.confirm(`${action} "${connection.name}"?\n\n${details.join('\n')}`);
  };

  /**
   * Syncs client state after the connection was closed. Cached metadata is
   * kept: reloading it would open the connection again.
   */
  const afterConnectionClosed = (connectionId: string) => {
    workspace.refreshTransactions(connectionId);
    void openConnections.refresh();
  };

  const handleDisconnect = async (connection: ConnectionProfile) => {
    if (!confirmConnectionClose(connection, 'Disconnect')) return;

    // Stop polling before the pools close so nothing reopens the connection.
    setMonitorPaused(connection.id, true);
    try {
      await connectionsApi.disconnect(connection.id);
      explorer.collapseConnection(connection.id);
      connections.clearTestStatus(connection.id);
    } catch (error) {
      connections.setError(errorMessage(error, 'The connection could not be closed.'));
    } finally {
      afterConnectionClosed(connection.id);
    }
  };

  const handleReconnect = async (connection: ConnectionProfile) => {
    if (!confirmConnectionClose(connection, 'Reconnect')) return;

    await connections.testConnection(connection.id, true);
    setMonitorPaused(connection.id, false);
    afterConnectionClosed(connection.id);
    invalidateCompletion(connection.id);
    if (explorer.expandedConnections.has(connection.id)) {
      void explorer.refreshConnection(connection.id);
    }
  };

  const handleExplorerRefresh = (connectionId: string) => {
    void explorer.refreshConnection(connectionId);
    invalidateCompletion(connectionId);
  };

  // ---------------------------------------------------------------------------
  // Queries
  // ---------------------------------------------------------------------------

  const newQueryTab = useCallback(
    (connectionId?: string | null, sql = '') =>
      workspace.openQueryTab({
        connectionId: connectionId ?? activeConnectionId,
        sql,
      }),
    [workspace, activeConnectionId],
  );

  // ---------------------------------------------------------------------------
  // SQL files
  // ---------------------------------------------------------------------------

  /**
   * Loads a file into the editor: into the active query tab if it is empty,
   * otherwise into a new tab named after the file.
   */
  const openSqlFile = async (file?: File | null) => {
    // Desktop: the file is remembered, so Save writes back to it.
    const files = window.desktopAPI?.files;
    if (files) {
      const filePath = file ? files.pathFor(file) : null;
      if (!file || filePath) {
        try {
          const opened = filePath
            ? await files.read(filePath)
            : await files.open({ directory: lastScriptDirectory() });
          if (opened) openDesktopFile(opened);
        } catch (error) {
          window.alert(errorMessage(error, 'The file could not be opened.'));
        }
        return;
      }
    }

    const picked = file ?? (await pickSqlFile());
    if (!picked) return;

    let loaded: SqlFile;
    try {
      loaded = await readSqlFile(picked);
    } catch (error) {
      window.alert(error instanceof Error ? error.message : 'The file could not be opened.');
      return;
    }

    const notice = loaded.encoding.startsWith('UTF-8')
      ? null
      : `${loaded.name} was read as ${loaded.encoding}.`;
    const current = activeTab?.kind === 'query' ? activeTab : null;
    if (current && !current.sql.trim() && !current.savedQueryId && !current.running) {
      workspace.updateQueryTab(current.id, { sql: loaded.text, title: loaded.name, notice });
    } else {
      const id = workspace.openQueryTab({
        connectionId: current?.connectionId ?? activeConnectionId,
        schema: current?.connectionId ? current.schema : null,
        sql: loaded.text,
        title: loaded.name,
      });
      if (notice) workspace.updateQueryTab(id, { notice });
    }
  };

  /** Opens a script read from disk: into the active tab if it is an empty scratch tab, else a new tab. */
  const openDesktopFile = (opened: DesktopSqlFile) => {
    const decoded = decodeSqlBytes(opened.bytes);
    rememberScriptDirectory(opened.filePath);
    const notice = decoded.encoding.startsWith('UTF-8')
      ? null
      : `${opened.name} was read as ${decoded.encoding}; saving writes it as UTF-8.`;
    const current = activeTab?.kind === 'query' ? activeTab : null;
    const alreadyOpen = workspace.tabs.some(
      (tab) => tab.kind === 'query' && tab.filePath?.toLowerCase() === opened.filePath.toLowerCase(),
    );
    const file = {
      filePath: opened.filePath,
      name: opened.name,
      text: decoded.text,
      bom: decoded.encoding === 'UTF-8 (BOM)',
    };
    if (!alreadyOpen && current && !current.sql.trim() && !current.savedQueryId && !current.filePath && !current.running) {
      workspace.updateQueryTab(current.id, {
        sql: file.text,
        savedSql: file.text,
        title: file.name,
        filePath: file.filePath,
        fileBom: file.bom,
        notice,
      });
      return;
    }
    const id = workspace.openFileTab({ ...file, connectionId: current?.connectionId ?? activeConnectionId });
    if (notice && !alreadyOpen) workspace.updateQueryTab(id, { notice });
  };

  /**
   * Save as a script file. Desktop: the system dialog (opening in the tab's or
   * the last used folder), and the tab is linked to the file. Browser: download.
   */
  const saveTabAs = async (tab: QueryTab) => {
    const files = window.desktopAPI?.files;
    if (!files) {
      void saveSqlFile(sqlFileName(tab.title), tab.sql);
      return;
    }
    try {
      const saved = await files.saveAs({
        suggestedName: tab.filePath ? (tab.filePath.split(/[\\/]/).pop() ?? tab.title) : sqlFileName(tab.title),
        text: tab.sql,
        directory: tab.filePath ? directoryOf(tab.filePath) : lastScriptDirectory(),
        bom: tab.fileBom,
      });
      if (!saved) return;
      rememberScriptDirectory(saved.filePath);
      workspace.updateQueryTab(tab.id, {
        filePath: saved.filePath,
        title: saved.name,
        savedSql: tab.sql,
        savedQueryId: null,
        notice: null,
      });
    } catch (error) {
      window.alert(errorMessage(error, 'The file could not be saved.'));
    }
  };

  /**
   * Save (Ctrl+S): back to the tab's file or saved query; a new tab is saved
   * as a file on the desktop and as a saved query in the browser.
   */
  const saveTab = async (tab: QueryTab) => {
    const files = window.desktopAPI?.files;
    if (tab.filePath && files) {
      try {
        await files.save({ filePath: tab.filePath, text: tab.sql, bom: tab.fileBom });
        workspace.updateQueryTab(tab.id, { savedSql: tab.sql, notice: null });
      } catch (error) {
        window.alert(errorMessage(error, 'The file could not be saved.'));
        await saveTabAs(tab);
      }
      return;
    }
    if (tab.savedQueryId || !files) {
      await saveQuery(tab);
      return;
    }
    await saveTabAs(tab);
  };

  /** Renames a tab; a script file is renamed on disk and a saved query in the library. */
  const renameTab = async (id: string, title: string) => {
    const tab = workspace.tabs.find((item) => item.id === id);
    const name = title.trim();
    if (tab?.kind !== 'query' || !name) return;
    if (tab.filePath && window.desktopAPI?.files) {
      try {
        const renamed = await window.desktopAPI.files.rename({ filePath: tab.filePath, name });
        workspace.updateQueryTab(id, { filePath: renamed.filePath, title: renamed.name });
      } catch (error) {
        window.alert(errorMessage(error, 'The file could not be renamed.'));
      }
      return;
    }
    if (tab.savedQueryId) {
      try {
        await queriesApi.updateSavedQuery(tab.savedQueryId, { name });
      } catch (error) {
        window.alert(errorMessage(error, 'The saved query could not be renamed.'));
        return;
      }
    }
    workspace.renameTab(id, name);
  };

  /** Closes several tabs one by one (each may ask about unsaved changes). */
  const closeTabs = async (ids: string[]) => {
    for (const id of ids) await closeTab(id);
  };

  const tabMenu = (tab: WorkspaceTab): MenuEntry[] => {
    const files = window.desktopAPI?.files;
    // "Close Others / to the Right / All" act within the tab's group.
    const groupTabs = groups.tabsOf(groups.groupOf(tab.id));
    const query = tab.kind === 'query' ? tab : null;
    const filePath = query?.filePath ?? null;
    return [
      ...(query
        ? ([
            { label: 'Save', shortcut: key('saveQuery'), onSelect: () => void saveTab(query) },
            { label: files ? 'Save As…' : 'Save to File…', shortcut: key('saveFileAs'), onSelect: () => void saveTabAs(query) },
            { label: 'Save to Saved Queries…', onSelect: () => setSaveDialogTabId(query.id) },
            { label: 'Duplicate Tab', onSelect: () => workspace.duplicateTab(query.id) },
          ] satisfies MenuEntry[])
        : []),
      ...(filePath && files
        ? ([
            { label: 'Copy File Path', onSelect: () => void navigator.clipboard?.writeText(filePath) },
            { label: 'Show in Folder', onSelect: () => void files.reveal(filePath) },
          ] satisfies MenuEntry[])
        : []),
      { label: tab.pinned ? 'Unpin Tab' : 'Pin Tab', onSelect: () => workspace.setTabPinned(tab.id, !tab.pinned) },
      { separator: true },
      {
        label: !groups.split ? 'Split Right' : groups.groupOf(tab.id) === 0 ? 'Move to Right Group' : 'Move to Left Group',
        shortcut: tab.id === workspace.activeTabId ? key('splitEditor') : undefined,
        onSelect: () => splitTab(tab.id),
      },
      { label: 'Move to New Window', onSelect: () => void moveTabToNewWindow(tab.id) },
      ...(groups.split ? [{ label: 'Join Groups', onSelect: workspace.unsplit } satisfies MenuEntry] : []),
      { separator: true },
      { label: 'Close', shortcut: key('closeTab'), onSelect: () => void closeTab(tab.id) },
      {
        label: 'Close Others',
        disabled: tabsToClose(groupTabs, tab.id, 'others').length === 0,
        onSelect: () => void closeTabs(tabsToClose(groupTabs, tab.id, 'others')),
      },
      {
        label: 'Close to the Right',
        disabled: tabsToClose(groupTabs, tab.id, 'right').length === 0,
        onSelect: () => void closeTabs(tabsToClose(groupTabs, tab.id, 'right')),
      },
      {
        label: 'Close All',
        disabled: tabsToClose(groupTabs, null, 'all').length === 0,
        onSelect: () => void closeTabs(tabsToClose(groupTabs, null, 'all')),
      },
    ];
  };

  // ---------------------------------------------------------------------------
  // Split editor and extra windows
  // ---------------------------------------------------------------------------

  /**
   * Moves the tab to the other group (moving the last tab of a group joins the
   * groups). Without a split and with a single tab there is nothing to move:
   * a new query tab on the same connection opens on the right.
   */
  const splitTab = (id: string) => {
    const tab = workspace.tabs.find((item) => item.id === id);
    if (!tab) return;
    const from = groups.groupOf(id);
    if (groups.split || groups.tabsOf(from).length > 1) {
      workspace.moveTabToGroup(id, from === 0 ? 1 : 0);
      return;
    }
    const created = workspace.openQueryTab({
      connectionId: tab.connectionId,
      ...(tab.kind === 'query' ? { schema: tab.schema } : {}),
    });
    workspace.moveTabToGroup(created, from === 0 ? 1 : 0);
  };

  const moveTabToNewWindow = async (id: string, position?: { x: number; y: number }) => {
    const result = workspace.detachTab(id);
    if ('error' in result) {
      window.alert(result.error);
      return;
    }
    if (!(await openAppWindow(result.windowId, position))) {
      // The window could not open (pop-up blocked): the tab comes back.
      workspace.adoptWindowTabs(result.windowId);
      window.alert('The new window could not be opened. Allow pop-ups for this page and try again.');
    }
  };

  // The main window takes back the tabs of extra windows that close; extra windows report they are open.
  const { adoptWindowTabs } = workspace;
  useEffect(() => {
    if (isExtraWindow) return startHeartbeat();
    return watchExtraWindows((windowId) => {
      if (adoptWindowTabs(windowId) > 0) refreshTransactions();
    });
  }, [adoptWindowTabs, refreshTransactions]);

  // Files dropped on the window (outside the editor) open in a new tab.
  const openSqlFileRef = useRef(openSqlFile);
  useEffect(() => {
    openSqlFileRef.current = openSqlFile;
  });
  useEffect(() => {
    const onDragOver = (event: DragEvent) => {
      if (hasFiles(event)) event.preventDefault();
    };
    const onDrop = (event: DragEvent) => {
      if (!hasFiles(event) || event.defaultPrevented) return;
      event.preventDefault();
      const file = event.dataTransfer?.files[0];
      if (file) void openSqlFileRef.current(file);
    };
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('drop', onDrop);
    };
  }, []);

  /**
   * Opens a table name Ctrl/Cmd+clicked in the query editor in a table tab, as
   * if clicked in the explorer. Returns a message for the editor if not found.
   */
  const openTableFromEditor = async (
    tab: QueryTab,
    reference: TableReference,
  ): Promise<string | null> => {
    const connectionId = tab.connectionId;
    if (!connectionId) return 'Select a connection to open tables.';

    const label = reference.schema ? `${reference.schema}.${reference.name}` : reference.name;

    try {
      const resolved = await resolveTableReference(reference, {
        loadSchemas: async () =>
          (await connectionsApi.getSchemas(connectionId)).schemas.map((schema) => schema.name),
        loadTables: async (schema) =>
          (await connectionsApi.getTables(connectionId, schema)).tables,
        defaultSchemas: [tab.schema, completion[connectionId]?.defaultSchema],
        knownTables: completion[connectionId]?.schemas,
      });

      if (!resolved) return `Table "${label}" was not found.`;

      workspace.openTableTab(connectionId, resolved.schema, resolved.table, resolved.type);
      return null;
    } catch (error) {
      return errorMessage(error, `Table "${label}" could not be opened.`);
    }
  };

  const saveQuery = async (tab: QueryTab) => {
    if (!tab.savedQueryId) {
      setSaveDialogTabId(tab.id);
      return;
    }

    try {
      const saved = await queriesApi.updateSavedQuery(tab.savedQueryId, {
        sql: tab.sql,
        connectionId: tab.connectionId,
      });

      workspace.updateQueryTab(tab.id, { savedSql: saved.sql });
    } catch {
      // The saved query may have been deleted; ask to save it as new.
      workspace.updateQueryTab(tab.id, { savedQueryId: null, savedSql: null });
      setSaveDialogTabId(tab.id);
    }
  };

  const saveQueryAs = async (name: string) => {
    const tab = workspace.tabs.find(
      (item): item is QueryTab =>
        item.id === saveDialogTabId && item.kind === 'query',
    );

    if (!tab) return;

    const saved = await queriesApi.createSavedQuery({
      name,
      sql: tab.sql,
      connectionId: tab.connectionId,
    });

    workspace.updateQueryTab(tab.id, {
      title: saved.name,
      savedQueryId: saved.id,
      savedSql: saved.sql,
      // The tab now follows the saved query, not a script file.
      filePath: null,
    });

    setSaveDialogTabId(null);
  };

  const closeTab = async (id: string) => {
    const tab = workspace.tabs.find((item) => item.id === id);

    if (!(await settlePendingTransaction(id, 'closing the tab'))) return;

    if (
      tab?.kind === 'query' &&
      isDirty(tab) &&
      !window.confirm(`"${tab.title}" has unsaved changes. Close anyway?`)
    ) {
      return;
    }

    workspace.closeTab(id);
  };

  const openSaved = (saved: SavedQuery) => {
    workspace.openSavedQuery(saved);
    setQueriesPanel(null);
  };

  const openSql = (sql: string, connectionId: string | null) => {
    workspace.openQueryTab({ sql, connectionId });
    setQueriesPanel(null);
  };

  /** Opens a function/procedure definition in a new query tab. */
  const openRoutine = async (
    connectionId: string,
    schema: string,
    routine: DatabaseRoutine,
  ) => {
    try {
      const { definition } = await connectionsApi.getRoutineDefinition(
        connectionId,
        schema,
        routine,
      );
      workspace.openQueryTab({ title: `${routine.name}.sql`, sql: definition, connectionId });
    } catch (error) {
      connections.setError(errorMessage(error, 'Routine definition could not be loaded.'));
    }
  };

  /** Opens a sequence/trigger/synonym definition in a new query tab. */
  const openObject = async (connectionId: string, schema: string, object: DatabaseSchemaObject) => {
    try {
      const { definition } = await connectionsApi.getObjectDefinition(connectionId, schema, object);
      workspace.openQueryTab({ title: `${object.name}.sql`, sql: definition, connectionId });
    } catch (error) {
      connections.setError(errorMessage(error, `The ${object.type} definition could not be loaded.`));
    }
  };

  const needle = search.trim().toLowerCase();
  // A search matching a collection name shows all of its connections.
  const filteredConnections = useMemo(() => {
    const matchingCollections = new Set(
      connections.collections
        .filter((item) => needle && item.name.toLowerCase().includes(needle))
        .map((item) => item.id),
    );
    return connections.connections.filter(
      (item) =>
        matchesConnection(item, needle, matchingCollections) &&
        (connectionScope === 'all' || openConnections.open.has(item.id)),
    );
  }, [connections.collections, connections.connections, needle, connectionScope, openConnections.open]);
  const openConnectionCount = connections.connections.filter((item) => openConnections.open.has(item.id)).length;

  const activeTabTitle =
    activeTab?.kind === 'query'
      ? activeTab.title
      : activeTab?.kind === 'er'
        ? `ER · ${activeTab.schema}`
        : activeTab?.kind === 'compare'
          ? 'Compare Schemas'
          : activeTab?.kind === 'activity'
            ? 'Activity Monitor'
            : activeTab?.table;

  // ---------------------------------------------------------------------------
  // Menu (File / Edit / View / Window / Help)
  // ---------------------------------------------------------------------------

  const menus: MenuDefinition[] = [
      {
        label: 'File',
        items: [
          { label: 'New Query', shortcut: key('newQuery'), global: true, onSelect: () => newQueryTab() },
          {
            label: 'New Connection…',
            shortcut: key('newConnection'),
            global: true,
            onSelect: () => setConnectionDialog({ mode: 'create' }),
          },
          {
            label: 'New Collection…',
            shortcut: key('newCollection'),
            global: true,
            onSelect: () => setCollectionDialog({ mode: 'create' }),
          },
          {
            label: 'Drivers…',
            onSelect: () => setDriversDialog({}),
          },
          { separator: true },
          { label: 'Import Connections…', onSelect: () => setConnectionTransfer({ mode: 'import' }) },
          {
            label: 'Export Connections…',
            disabled: connections.connections.length === 0,
            onSelect: () => setConnectionTransfer({ mode: 'export', ids: [] }),
          },
          { separator: true },
          {
            label: 'Open SQL File…',
            shortcut: key('openFile'),
            global: true,
            onSelect: () => void openSqlFile(),
          },
          { separator: true },
          {
            label: 'Save',
            shortcut: key('saveQuery'),
            disabled: activeTab?.kind !== 'query',
            onSelect: () => {
              if (activeTab?.kind === 'query') void saveTab(activeTab);
            },
          },
          {
            label: window.desktopAPI?.files ? 'Save As…' : 'Save SQL to File…',
            shortcut: key('saveFileAs'),
            global: true,
            disabled: activeTab?.kind !== 'query',
            onSelect: () => {
              if (activeTab?.kind === 'query') void saveTabAs(activeTab);
            },
          },
          {
            label: 'Save to Saved Queries…',
            disabled: activeTab?.kind !== 'query',
            onSelect: () => {
              if (activeTab?.kind === 'query') setSaveDialogTabId(activeTab.id);
            },
          },
          { separator: true },
          {
            label: 'Close Tab',
            shortcut: key('closeTab'),
            global: true,
            disabled: !activeTab,
            onSelect: () => {
              if (activeTab) void closeTab(activeTab.id);
            },
          },
          {
            label: 'Close All Tabs',
            disabled: tabsToClose(workspace.tabs, null, 'all').length === 0,
            onSelect: () => void closeTabs(tabsToClose(workspace.tabs, null, 'all')),
          },
          { separator: true },
          {
            label: 'Settings…',
            shortcut: key('settings'),
            global: true,
            onSelect: () => setSettingsOpen(true),
          },
          { separator: true },
          { label: 'Exit', shortcut: 'Alt+F4', onSelect: () => windowCommand('quit') },
        ],
      },
      {
        label: 'Edit',
        items: [
          { label: 'Undo', shortcut: 'Ctrl+Z', onSelect: () => windowCommand('undo') },
          { label: 'Redo', shortcut: 'Ctrl+Y', onSelect: () => windowCommand('redo') },
          { separator: true },
          { label: 'Cut', shortcut: 'Ctrl+X', onSelect: () => windowCommand('cut') },
          { label: 'Copy', shortcut: 'Ctrl+C', onSelect: () => windowCommand('copy') },
          { label: 'Paste', shortcut: 'Ctrl+V', onSelect: () => windowCommand('paste') },
          { separator: true },
          { label: 'Select All', shortcut: 'Ctrl+A', onSelect: () => windowCommand('selectAll') },
        ],
      },
      {
        label: 'View',
        items: [
          {
            label: 'Sidebar',
            shortcut: key('toggleSidebar'),
            global: true,
            checked: sidebarOpen,
            onSelect: () => setSidebarOpen((open) => !open),
          },
          {
            label: 'Query History & Saved',
            shortcut: key('queryHistory'),
            global: true,
            onSelect: () => setQueriesPanel('history'),
          },
          { separator: true },
          // Opened by the app-wide key handler below (also in the browser), so not `global` here.
          { label: 'Quick Open…', shortcut: key('quickOpen'), onSelect: () => setQuickOpen({ query: '' }) },
          { label: 'Command Palette…', shortcut: key('commandPalette'), onSelect: () => setQuickOpen({ query: '>' }) },
          { separator: true },
          {
            // Handled by the app-wide key handler (like Quick Open).
            label: 'Split Editor',
            shortcut: key('splitEditor'),
            disabled: !activeTab,
            onSelect: () => {
              if (activeTab) splitTab(activeTab.id);
            },
          },
          { label: 'Join Editor Groups', disabled: !groups.split, onSelect: workspace.unsplit },
          {
            label: 'Move Tab to New Window',
            disabled: !activeTab,
            onSelect: () => {
              if (activeTab) void moveTabToNewWindow(activeTab.id);
            },
          },
          { separator: true },
          { label: 'Compare Schemas', onSelect: () => workspace.openCompareTab() },
          {
            label: 'Activity Monitor',
            disabled: !activeConnectionId || !supportsActivity(activeConnection?.type),
            onSelect: () => {
              if (activeConnectionId) workspace.openActivityTab(activeConnectionId);
            },
          },
          { separator: true },
          { label: 'Zoom In', shortcut: 'Ctrl+=', global: true, onSelect: () => windowCommand('zoomIn') },
          { label: 'Zoom Out', shortcut: 'Ctrl+-', global: true, onSelect: () => windowCommand('zoomOut') },
          { label: 'Actual Size', shortcut: 'Ctrl+0', global: true, onSelect: () => windowCommand('resetZoom') },
          { separator: true },
          {
            label: 'Full Screen',
            shortcut: 'F11',
            global: true,
            onSelect: () => windowCommand('toggleFullScreen'),
          },
          { separator: true },
          { label: 'Reload', shortcut: 'Ctrl+R', global: true, onSelect: () => windowCommand('reload') },
          {
            label: 'Developer Tools',
            shortcut: 'Ctrl+Shift+I',
            global: true,
            onSelect: () => windowCommand('toggleDevTools'),
          },
        ],
      },
      {
        label: 'Window',
        items: [
          { label: 'Minimize', onSelect: () => windowCommand('minimize') },
          { label: 'Maximize / Restore', onSelect: () => windowCommand('toggleMaximize') },
          { separator: true },
          { label: 'Close Window', onSelect: () => windowCommand('close') },
        ],
      },
      {
        label: 'Help',
        items: [
          ...(appUpdates.state && appUpdates.state.mode !== 'disabled'
            ? [
                {
                  label: 'Check for Updates…',
                  onSelect: () => {
                    setAboutOpen(true);
                    void appUpdates.check();
                  },
                },
              ]
            : []),
          { label: 'About Tiger Database Studio', onSelect: () => setAboutOpen(true) },
        ],
      },
  ];

  useMenuShortcuts(menus, Boolean(desktop));

  // ---------------------------------------------------------------------------
  // Quick Open (Ctrl+P) and command palette (Ctrl+Shift+P)
  // ---------------------------------------------------------------------------

  const quickOpenKeys = useRef({ open: key('quickOpen'), commands: key('commandPalette'), split: key('splitEditor') });
  const splitActiveTab = useRef(() => undefined as void);
  useEffect(() => {
    quickOpenKeys.current = { open: key('quickOpen'), commands: key('commandPalette'), split: key('splitEditor') };
    splitActiveTab.current = () => {
      if (activeTab) splitTab(activeTab.id);
    };
  });
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat) return;
      const pressed = shortcutFromEvent(event, window.desktopAPI?.platform === 'darwin');
      if (!pressed) return;
      const { open, commands, split } = quickOpenKeys.current;
      if (split && pressed === split) {
        event.preventDefault();
        event.stopPropagation();
        splitActiveTab.current();
        return;
      }
      if (pressed !== open && pressed !== commands) return;
      // Captured before the editor, so Ctrl+P never prints and works everywhere.
      event.preventDefault();
      event.stopPropagation();
      const query = pressed === commands ? '>' : '';
      setQuickOpen((current) => (current && current.query === query ? null : { query }));
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);

  // Table lists tell tables from views (the column list does not); loaded for small databases only.
  const { loadTables } = explorer;
  const typeRequests = useRef(new Set<string>());
  useEffect(() => {
    if (!quickOpen) return;
    for (const connectionId of indexedConnectionIds) {
      const schemas = Object.keys(completion[connectionId]?.schemas ?? {});
      if (schemas.length > 20) continue;
      for (const schema of schemas) {
        const key = schemaKey(connectionId, schema);
        // Each schema once per session (loadTables itself skips loaded ones; this skips in-flight ones).
        if (typeRequests.current.has(key)) continue;
        typeRequests.current.add(key);
        void loadTables(connectionId, schema);
      }
    }
  }, [quickOpen, indexedConnectionIds, completion, loadTables]);

  // Saved queries are searched too; they are read when the palette opens.
  useEffect(() => {
    if (!quickOpen) return;
    let cancelled = false;
    queriesApi
      .savedQueries()
      .then((saved) => {
        if (!cancelled) setQuickOpenSaved(saved);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [quickOpen]);

  const quickOpenItems = useMemo(() => {
    if (!quickOpen) return [];
    const commands: QuickOpenCommand[] = menus
      .filter((menu) => menu.label !== 'Edit')
      .flatMap((menu) =>
        menu.items.flatMap((item): QuickOpenCommand[] =>
          'separator' in item || item.submenu?.length
            ? []
            : [
                {
                  // "View: Toggle Sidebar", like other command palettes.
                  label: `${menu.label}: ${item.checked !== undefined ? 'Toggle ' : ''}${item.label.replace(/…$/, '')}`,
                  group: menu.label,
                  shortcut: item.shortcut,
                  disabled: item.disabled,
                  run: item.onSelect,
                },
              ],
        ),
      );
    const indexed = new Set(indexedConnectionIds);
    return buildQuickOpenIndex({
      connections: connections.connections.map((connection) => ({ id: connection.id, name: connection.name })),
      completion: Object.fromEntries(Object.entries(completion).filter(([id]) => indexed.has(id))),
      schemas: explorer.schemas,
      tables: explorer.tables,
      routines: explorer.routines,
      objects: explorer.objects,
      tabs: workspace.tabs.map((tab) => ({
        id: tab.id,
        label:
          tab.kind === 'query'
            ? tab.title
            : tab.kind === 'table'
              ? `${tab.schema}.${tab.table}`
              : tab.kind === 'er'
                ? `ER · ${tab.schema}`
                : tab.kind === 'activity'
                  ? 'Activity Monitor'
                  : 'Compare Schemas',
        kind: tab.kind,
        connectionId: tab.connectionId,
        detail: tab.kind === 'query' ? (tab.filePath ?? undefined) : undefined,
      })),
      saved: quickOpenSaved,
      commands,
    });
    // `menus` is rebuilt on every render; commands only need to be current when the palette opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quickOpen, indexedConnectionIds, completion, connections.connections, explorer.schemas, explorer.tables, explorer.routines, explorer.objects, workspace.tabs, quickOpenSaved]);

  const connectionById = (id: string | null) =>
    id ? connections.connections.find((connection) => connection.id === id) : undefined;

  /** Real type of a table found through the column list (table or view). */
  const resolveTableType = async (connectionId: string, schema: string, table: string): Promise<'table' | 'view'> => {
    const known = explorer.tables[schemaKey(connectionId, schema)]?.find((item) => item.name === table);
    if (known) return known.type;
    try {
      const { tables } = await connectionsApi.getTables(connectionId, schema);
      return tables.find((item) => item.name === table)?.type ?? 'table';
    } catch {
      return 'table';
    }
  };

  const quickOpenTable = (item: QuickOpenItem) =>
    item.kind === 'column' || (item.kind === 'object' && item.object?.table) ? (item.kind === 'column' ? item.parents[0] : item.object!.table!) : item.name;

  const revealInExplorer = async (item: QuickOpenItem) => {
    const connectionId = item.connectionId;
    if (!connectionId) return;
    const connection = connectionById(connectionId);
    const schema = item.kind === 'connection' ? undefined : item.kind === 'schema' ? item.name : item.parents.at(-1);
    let folder: SchemaFolder | undefined;
    let name: string | undefined;
    if (item.kind === 'table' || item.kind === 'view' || item.kind === 'column') {
      name = quickOpenTable(item);
      folder = (item.typeUnknown || item.kind === 'column' ? await resolveTableType(connectionId, schema!, name) : item.kind) === 'view' ? 'views' : 'tables';
    } else if (item.kind === 'routine') {
      folder = item.subtype === 'procedure' ? 'procedures' : 'functions';
      name = item.name;
    } else if (item.kind === 'object' && item.object) {
      folder = ({ index: 'indexes', sequence: 'sequences', trigger: 'triggers', synonym: 'synonyms' } as const)[item.object.type];
      name = item.name;
    }
    setSidebarOpen(true);
    // The connection list filter would hide it.
    if (connection && search && !connection.name.toLowerCase().includes(search.trim().toLowerCase())) setSearch('');
    const supportsRoutines = item.kind === 'routine' || Boolean(explorer.routines[schemaKey(connectionId, schema ?? '')]);
    explorer.expandTo(connectionId, schema, supportsRoutines);
    setExplorerReveal({ connectionId, schema, folder, name, nonce: Date.now() });
  };

  const runQuickOpenAction = async (item: QuickOpenItem, action: QuickOpenAction) => {
    setQuickOpen(null);
    setQuickOpenRecent(rememberRecentKey(item.key));
    const connectionId = item.connectionId;
    const type = connectionById(connectionId)?.type;
    const schema = item.parents.at(-1) ?? '';

    if (action === 'reveal') return revealInExplorer(item);
    if (action === 'copy') {
      const text =
        item.kind === 'column' || item.kind === 'schema' || item.kind === 'connection'
          ? item.name
          : qualifiedName(type, schema, item.name);
      void navigator.clipboard?.writeText(text);
      return;
    }

    switch (item.kind) {
      case 'tab':
        workspace.setActiveTabId(item.key.slice('tab:'.length));
        return;
      case 'command':
        item.run?.();
        return;
      case 'saved':
        if (item.saved) openSaved(item.saved);
        return;
      case 'connection':
        if (connectionId) newQueryTab(connectionId);
        return;
      case 'schema':
        if (!connectionId) return;
        if (action === 'er') workspace.openErTab(connectionId, item.name);
        else if (action === 'query') workspace.openQueryTab({ connectionId, schema: item.name, sql: '' });
        else void revealInExplorer(item);
        return;
      case 'routine':
        if (connectionId && item.routine) void openRoutine(connectionId, schema, item.routine);
        return;
      case 'object':
        if (!connectionId || !item.object) return;
        if (action === 'structure' && item.object.table) {
          const tableType = await resolveTableType(connectionId, schema, item.object.table);
          workspace.openTableTab(connectionId, schema, item.object.table, tableType, 'structure');
        } else void openObject(connectionId, schema, item.object);
        return;
      case 'table':
      case 'view':
      case 'column': {
        if (!connectionId) return;
        const table = quickOpenTable(item);
        if (action === 'query') {
          const sql = isMongo(type)
            ? mongoFindCommand(table)
            : item.kind === 'column'
              ? selectFirstRows(type, schema, table).replace('*', quoteIdentifier(type, item.name))
              : selectFirstRows(type, schema, table);
          workspace.openQueryTab({ connectionId, schema, sql });
          return;
        }
        const tableType = item.kind === 'view' ? 'view' : item.typeUnknown || item.kind === 'column'
          ? await resolveTableType(connectionId, schema, table)
          : 'table';
        workspace.openTableTab(connectionId, schema, table, tableType, action === 'structure' ? 'structure' : undefined);
        return;
      }
    }
  };

  const saveDialogTab = workspace.tabs.find(
    (item): item is QueryTab =>
      item.id === saveDialogTabId && item.kind === 'query',
  );

  return (
    <SettingsContext.Provider value={settings}>
    <ThemeContext.Provider value={theme}>
    <div className="h-screen flex flex-col bg-(--c-111318) text-(--c-d5d8df) overflow-hidden">
      {/* Title bar: on desktop the window is dragged from this area. */}
      <header
        className={`h-10 shrink-0 flex items-center gap-1 border-b border-(--c-292d36) bg-(--c-171a21) ${
          desktop ? 'app-drag' : ''
        } ${isMac ? 'pl-[78px]' : 'pl-2.5'}`}
      >
        <img
          src="/favicon.svg"
          alt=""
          aria-hidden
          className="w-5 h-5 mr-1 select-none"
          draggable={false}
        />

        {showMenuBar ? (
          <AppMenuBar menus={menus} />
        ) : (
          <span className="px-1 text-[12.5px] font-semibold tracking-wide text-white">
            Tiger Database Studio
          </span>
        )}

        <div className="h-4 w-px bg-(--c-343946) mx-1.5" />

        <button
          type="button"
          onClick={() => setSidebarOpen((open) => !open)}
          className="p-1.5 rounded-md hover:bg-(--c-292e39) text-gray-400"
          title={`Toggle sidebar (${formatShortcut('Ctrl+B')})`}
        >
          {sidebarOpen ? <PanelLeftClose size={16} /> : <PanelLeftOpen size={16} />}
        </button>

        {/* Centered: Quick Open search box (the window title is shown in its tooltip). */}
        <div className="flex-1 min-w-0 flex items-center justify-center gap-2 px-4">
          <button
            type="button"
            onClick={() => setQuickOpen({ query: '' })}
            title={showMenuBar ? `${activeTab ? `${activeTabTitle} — ` : ''}Tiger Database Studio` : 'Quick Open'}
            className="flex h-7 w-full max-w-[420px] min-w-[180px] items-center gap-2 rounded-md border border-(--c-343946) bg-(--c-111318)/60 px-2.5 text-xs text-gray-500 hover:border-(--c-4b5563) hover:text-gray-300"
          >
            <Search size={13} className="shrink-0" />
            <span className="flex-1 truncate text-left">
              {activeTab && showMenuBar ? activeTabTitle : 'Search tables, columns, queries…'}
            </span>
            {key('quickOpen') && (
              <kbd className="shrink-0 text-[10.5px] text-gray-500">{formatShortcut(key('quickOpen')!)}</kbd>
            )}
          </button>
          {import.meta.env.DEV && (
            <span className="shrink-0 text-[9.5px] px-1.5 py-0.5 rounded bg-(--c-292e39) text-gray-400">
              DEV
            </span>
          )}
        </div>

        <div className="flex items-center gap-1">
          <UpdateIndicator updates={appUpdates} />

          <div className="flex items-center gap-2 text-[11px] text-gray-400 px-2">
            <span className="w-2 h-2 rounded-full bg-emerald-500" />
            Workspace
          </div>

          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            title="Settings"
            className="p-1.5 rounded-md hover:bg-(--c-292e39) text-gray-400"
          >
            <Settings size={16} />
          </button>
        </div>

        {/* Space for the Windows/Linux window controls (titleBarOverlay). */}
        <div aria-hidden className={showMenuBar ? 'w-[146px] shrink-0' : 'w-2 shrink-0'} />
      </header>

      <div className="flex flex-1 min-h-0">
        {/* Sidebar */}
        {sidebarOpen && (
          <aside
            ref={sidebarRef}
            style={{ width: layout.sidebarWidth }}
            className="shrink-0 border-r border-(--c-292d36) bg-(--c-171a21) flex flex-col"
          >
            <div className="px-3 pt-3 pb-2 space-y-2">
              <div className="flex items-center justify-between pl-1">
                <span className="text-[11px] font-semibold uppercase tracking-widest text-(--c-858d9b)">
                  Explorer
                </span>
                <div className="flex items-center gap-0.5">
                  <button
                    type="button"
                    className="p-1.5 rounded-md hover:bg-(--c-292e39) text-gray-400"
                    title="New collection"
                    onClick={() => setCollectionDialog({ mode: 'create' })}
                  >
                    <FolderPlus size={15} />
                  </button>
                  <button
                    type="button"
                    className="flex items-center gap-1 rounded-md bg-blue-500/15 px-2 py-1 text-[11px] font-medium text-blue-300 hover:bg-blue-500/25"
                    title="Add connection"
                    onClick={() => setConnectionDialog({ mode: 'create' })}
                  >
                    <Plus size={13} />
                    New
                  </button>
                </div>
              </div>

              <div className="flex items-center gap-2 px-2.5 h-8 rounded-lg border border-(--c-2b303b) bg-(--c-111318) focus-within:border-blue-500/70">
                <Search size={13} className="shrink-0 text-gray-500" />
                <input
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') setSearch('');
                  }}
                  placeholder="Name, host, database…"
                  aria-label="Search connections"
                  className="w-full min-w-0 bg-transparent outline-none text-xs text-gray-200 placeholder:text-gray-600"
                />
                {search && (
                  <button
                    type="button"
                    title="Clear search (Esc)"
                    onClick={() => setSearch('')}
                    className="shrink-0 rounded p-0.5 text-gray-500 hover:text-gray-200"
                  >
                    <X size={12} />
                  </button>
                )}
              </div>

              <div role="radiogroup" aria-label="Show connections" className="flex items-center gap-1">
                {([
                  ['all', 'All', connections.connections.length],
                  ['open', 'Connected', openConnectionCount],
                ] as const).map(([scope, label, count]) => (
                  <button
                    key={scope}
                    type="button"
                    role="radio"
                    aria-checked={connectionScope === scope}
                    onClick={() => setConnectionScope(scope)}
                    className={`flex h-[22px] items-center gap-1.5 rounded-full border px-2.5 text-[10.5px] transition-colors ${
                      connectionScope === scope
                        ? 'border-blue-500/40 bg-blue-500/15 text-blue-300'
                        : 'border-(--c-2b303b) text-(--c-9ca3af) hover:text-gray-200'
                    }`}
                  >
                    {scope === 'open' && (
                      <span className={`size-1.5 rounded-full ${count > 0 ? 'bg-emerald-400' : 'bg-(--c-4b5563)'}`} />
                    )}
                    {label}
                    <span className="tabular-nums text-[9.5px] opacity-70">{count}</span>
                  </button>
                ))}
                {needle && (
                  <span className="ml-auto text-[10px] text-(--c-626b7a)">
                    {filteredConnections.length} found
                  </span>
                )}
              </div>
            </div>

            <div className="flex-1 overflow-y-auto px-2">
              {connections.error && (
                <p className="mx-1 mb-2 rounded bg-red-500/10 px-2 py-1.5 text-[11px] text-red-400">
                  {connections.error}
                </p>
              )}

              <ConnectionTreePane
                collections={connections.collections}
                connections={filteredConnections}
                searching={needle.length > 0 || connectionScope === 'open'}
                onAddConnection={(collectionId) =>
                  setConnectionDialog({ mode: 'create', collectionId })
                }
                onEditCollection={(collection) =>
                  setCollectionDialog({ mode: 'edit', collection })
                }
                onDeleteCollection={(collection) =>
                  void handleCollectionDelete(collection)
                }
                onMoveConnection={(connectionId, collectionId) =>
                  void handleMoveConnection(connectionId, collectionId)
                }
                onReorderCollections={(ids) => void connections.reorderCollections(ids)}
                onNewCollectionFor={(connectionId) =>
                  setCollectionDialog({ mode: 'create', moveConnectionId: connectionId })
                }
                explorer={explorer}
                testStatuses={connections.testStatuses}
                openConnections={openConnections.open}
                activeConnectionId={activeConnectionId}
                activeTable={activeTable}
                onNewQuery={(connectionId) => newQueryTab(connectionId)}
                onEdit={(connection) =>
                  setConnectionDialog({ mode: 'edit', connection })
                }
                onClone={(connection) => void handleConnectionClone(connection)}
                onChangePassword={setPasswordConnection}
                onDelete={(connection) => void handleConnectionDelete(connection)}
                onTest={(connectionId) => {
                  void connections
                    .testConnection(connectionId)
                    .then(() => openConnections.refresh());
                }}
                onDisconnect={(connection) => void handleDisconnect(connection)}
                onReconnect={(connection) => void handleReconnect(connection)}
                onRefresh={handleExplorerRefresh}
                onSchemaRefresh={invalidateCompletion}
                onFind={(connectionId) => {
                  // Schemas are listed even before the database is opened in the explorer.
                  void explorer.loadSchemas(connectionId);
                  setQuickOpen({ query: '', scope: connectionId });
                }}
                onOpenTable={workspace.openTableTab}
                onOpenErDiagram={workspace.openErTab}
                onCompareSchema={(connectionId, schema) => workspace.openCompareTab({ connectionId, schema })}
                onOpenActivity={workspace.openActivityTab}
                onOpenQuery={(connectionId, schema, sql) => workspace.openQueryTab({ connectionId, schema, sql })}
                onCreateTable={(connectionId, schema) =>
                  setTableDesigner({ connectionId, schema })
                }
                onOpenRoutine={(connectionId, schema, routine) =>
                  void openRoutine(connectionId, schema, routine)
                }
                onOpenObject={(connectionId, schema, object) =>
                  void openObject(connectionId, schema, object)
                }
                onObjectAction={setObjectDdl}
                reveal={explorerReveal}
                onExportConnections={(ids) => setConnectionTransfer({ mode: 'export', ids })}
                onExportCollection={(collectionId) =>
                  setConnectionTransfer({
                    mode: 'export',
                    ids: connections.connections
                      .filter((connection) => connection.collection_id === collectionId)
                      .map((connection) => connection.id),
                  })
                }
              />

              {connections.loading && (
                <p className="text-xs text-gray-500 text-center py-6">
                  Loading connections...
                </p>
              )}

              {!connections.loading && filteredConnections.length === 0 && (
                <p className="text-xs text-gray-500 text-center py-6">
                  {connectionScope === 'open' && !needle ? 'No open connections' : 'No connections found'}
                </p>
              )}
            </div>

            <div className="grid grid-cols-3 gap-1 border-t border-(--c-292d36) p-1.5">
              {([
                [History, 'History', 'Query history & saved queries', () => setQueriesPanel('history')],
                [Cpu, 'Drivers', 'JDBC drivers', () => setDriversDialog({})],
                [Settings, 'Settings', 'Settings', () => setSettingsOpen(true)],
              ] as const).map(([Icon, label, title, onClick]) => (
                <button
                  key={label}
                  type="button"
                  title={title}
                  onClick={onClick}
                  className="flex flex-col items-center gap-0.5 rounded-md py-1.5 text-gray-500 hover:bg-(--c-252a34) hover:text-gray-200"
                >
                  <Icon size={15} />
                  <span className="text-[10px]">{label}</span>
                </button>
              ))}
            </div>
          </aside>
        )}

        {sidebarOpen && (
          <ResizeHandle
            orientation="vertical"
            label="Resize Database Explorer"
            onResize={(x) => {
              const left = sidebarRef.current?.getBoundingClientRect().left ?? 0;
              setLayout({ sidebarWidth: x - left });
            }}
            onStep={(delta) => setLayout({ sidebarWidth: layout.sidebarWidth + delta })}
            onReset={() => setLayout({ sidebarWidth: DEFAULT_LAYOUT.sidebarWidth })}
          />
        )}

        {/* Main workspace: one or two tab groups side by side (split editor). */}
        <main className="flex-1 min-w-0 flex flex-col">
          <div className="flex shrink-0">
            {([0, 1] as const)
              .filter((group) => group === 0 || groups.split)
              .map((group) => (
                <div
                  key={group}
                  className={`min-w-0 ${group === 1 ? 'flex-1 border-l border-(--c-292d36)' : ''}`}
                  style={group === 0 && groups.split ? { width: `${layout.splitRatio * 100}%` } : group === 0 ? { width: '100%' } : undefined}
                  onPointerDownCapture={() => workspace.focusGroup(group)}
                >
                  <TabsBar
                    tabs={groups.tabsOf(group)}
                    activeTabId={groups.activeOf(group)}
                    focused={!groups.split || groups.focused === group}
                    onSelect={workspace.setActiveTabId}
                    onClose={(id) => void closeTab(id)}
                    onNewQuery={() => {
                      workspace.focusGroup(group);
                      newQueryTab();
                    }}
                    onMove={workspace.moveTabInGroup}
                    onReceive={(id, index) => workspace.moveTabToGroup(id, group, index)}
                    onDetach={(id, position) => void moveTabToNewWindow(id, position)}
                    onRename={(id, title) => void renameTab(id, title)}
                    onUnpin={(id) => workspace.setTabPinned(id, false)}
                    menuFor={tabMenu}
                    safetyOf={(id) => connectionSafety(connections.connections.find((item) => item.id === id))}
                    actions={
                      group === 1 ? (
                        <button
                          type="button"
                          onClick={workspace.unsplit}
                          title="Join editor groups"
                          className="mr-1 shrink-0 rounded p-1.5 text-gray-500 hover:bg-(--c-252a34) hover:text-white"
                        >
                          <X size={14} />
                        </button>
                      ) : !groups.split && activeTab ? (
                        <button
                          type="button"
                          onClick={() => splitTab(activeTab.id)}
                          title={`Split editor${key('splitEditor') ? ` (${key('splitEditor')})` : ''}`}
                          className="mr-1 shrink-0 rounded p-1.5 text-gray-500 hover:bg-(--c-252a34) hover:text-white"
                        >
                          <Columns2 size={15} />
                        </button>
                      ) : null
                    }
                  />
                </div>
              ))}
          </div>

          {/* Tabs stay mounted (editor history, viewer state): only their position changes with the split. */}
          <div
            ref={editorAreaRef}
            className="relative flex-1 min-h-0"
            onDragOver={(event) => {
              if (!event.dataTransfer.types.includes(TAB_DRAG_TYPE)) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = 'move';
              const rect = event.currentTarget.getBoundingClientRect();
              const ratio = (event.clientX - rect.left) / rect.width;
              const target: Group = groups.split ? (ratio < layout.splitRatio ? 0 : 1) : ratio > 0.5 ? 1 : 0;
              if (target !== splitDrop) setSplitDrop(target);
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setSplitDrop(null);
            }}
            onDrop={(event) => {
              const id = event.dataTransfer.getData(TAB_DRAG_TYPE);
              const target = splitDrop;
              setSplitDrop(null);
              if (!id || target === null) return;
              event.preventDefault();
              if (!groups.split && target === 0) return;
              if (groups.split && groups.groupOf(id) === target) {
                workspace.setActiveTabId(id);
                return;
              }
              // Dropped on the right half without a split: the tab opens to the side.
              if (!groups.split && groups.tabsOf(0).length === 1) splitTab(id);
              else workspace.moveTabToGroup(id, target);
            }}
          >
            {workspace.tabs.map((tab) => {
              const group = groups.groupOf(tab.id);
              const visible = visibleTabIds.has(tab.id);
              return (
                <div
                  key={tab.id}
                  className={visible ? 'absolute inset-y-0 overflow-hidden' : 'hidden'}
                  style={
                    visible
                      ? groups.split
                        ? group === 0
                          ? { left: 0, width: `${layout.splitRatio * 100}%` }
                          : { left: `${layout.splitRatio * 100}%`, right: 0, borderLeft: '1px solid var(--c-292d36)' }
                        : { left: 0, right: 0 }
                      : undefined
                  }
                  onPointerDownCapture={() => workspace.focusGroup(group)}
                  onFocusCapture={() => workspace.focusGroup(group)}
                >
                  {tab.kind === 'query' ? (
                    <QueryTabPane
                      tab={tab}
                      connections={connections.connections}
                      completion={
                        tab.connectionId ? (completion[tab.connectionId] ?? null) : null
                      }
                      schemas={
                        tab.connectionId ? explorer.schemas[tab.connectionId] : undefined
                      }
                      schemasLoading={
                        tab.connectionId ? Boolean(explorer.loading[tab.connectionId]) : false
                      }
                      onLoadSchemas={() => {
                        if (tab.connectionId) void explorer.loadSchemas(tab.connectionId);
                      }}
                      onChange={(patch) => workspace.updateQueryTab(tab.id, patch)}
                      onRun={(sql, offset) => void workspace.runQuery(tab.id, sql, offset)}
                      onExplain={(sql) => void workspace.explainQuery(tab.id, sql)}
                      onCancel={() => void workspace.cancelQuery(tab.id)}
                      onSave={() => void saveTab(tab)}
                      onCursorChange={(position) => {
                        if (tab.id === workspace.activeTabId) setCursorPosition(position);
                      }}
                      onOpenTable={(reference) => openTableFromEditor(tab, reference)}
                      onOpenRelated={(schema, table, filters) => {
                        if (tab.connectionId) {
                          workspace.openTableTab(tab.connectionId, schema, table, 'table', 'data', filters);
                        }
                      }}
                      onConnectionChange={(connectionId) => {
                        void settlePendingTransaction(tab.id, 'changing the connection').then(
                          (proceed) => {
                            if (proceed) workspace.changeConnection(tab.id, connectionId);
                          },
                        );
                      }}
                      onManualCommitChange={(manual) => {
                        void (manual
                          ? Promise.resolve(true)
                          : settlePendingTransaction(tab.id, 'switching to auto-commit')
                        ).then((proceed) => {
                          if (proceed) workspace.setManualCommit(tab.id, manual);
                        });
                      }}
                      onCommit={() => void workspace.finishTransaction(tab.id, 'commit')}
                      onRollback={() => void workspace.finishTransaction(tab.id, 'rollback')}
                    />
                  ) : tab.kind === 'compare' ? (
                    <SchemaComparePane
                      tab={tab}
                      connections={connections.connections}
                      onChange={(patch) => workspace.updateTab(tab.id, patch)}
                      onOpenScript={(connectionId, sql) => newQueryTab(connectionId, sql)}
                      onOpenTable={workspace.openTableTab}
                    />
                  ) : tab.kind === 'activity' ? (
                    <ActivityMonitorPane
                      connectionId={tab.connectionId}
                      connection={connections.connections.find((item) => item.id === tab.connectionId)}
                      active={visibleTabIds.has(tab.id)}
                      paused={pausedMonitors.has(tab.connectionId)}
                      onResume={() => setMonitorPaused(tab.connectionId, false)}
                      onOpenSql={(sql) => newQueryTab(tab.connectionId, sql)}
                    />
                  ) : tab.kind === 'er' ? (
                    <ErDiagramPane
                      connectionId={tab.connectionId}
                      schema={tab.schema}
                      connection={connections.connections.find(
                        (item) => item.id === tab.connectionId,
                      )}
                      onOpenTable={(table, type) =>
                        workspace.openTableTab(tab.connectionId, tab.schema, table, type)
                      }
                    />
                  ) : (
                    <TableTabPane
                      tab={tab}
                      connection={connections.connections.find(
                        (item) => item.id === tab.connectionId,
                      )}
                      defaultPageSize={settings.pageSize}
                      onViewChange={(view) => workspace.updateTab(tab.id, { view })}
                      onQueryTable={(sql) =>
                        workspace.openQueryTab({
                          connectionId: tab.connectionId,
                          sql,
                          // A MongoDB command names only the collection: its database is the tab's schema.
                          ...(connections.connections.find((item) => item.id === tab.connectionId)?.type ===
                            'mongodb' && { schema: tab.schema }),
                        })
                      }
                      onOpenRelated={(schema, table, filters) =>
                        workspace.openTableTab(tab.connectionId, schema, table, 'table', 'data', filters)
                      }
                    />
                  )}
                </div>
              );
            })}

            {groups.split && (
              <div className="absolute inset-y-0 z-10 flex" style={{ left: `${layout.splitRatio * 100}%` }}>
                <ResizeHandle
                  orientation="vertical"
                  label="Resize editor groups"
                  onResize={(x) => {
                    const rect = editorAreaRef.current?.getBoundingClientRect();
                    if (rect && rect.width > 0) setLayout({ splitRatio: (x - rect.left) / rect.width });
                  }}
                  onStep={(delta) => {
                    const width = editorAreaRef.current?.getBoundingClientRect().width ?? 1000;
                    setLayout({ splitRatio: layout.splitRatio + delta / width });
                  }}
                  onReset={() => setLayout({ splitRatio: DEFAULT_LAYOUT.splitRatio })}
                />
              </div>
            )}

            {splitDrop !== null && (
              <div
                className="pointer-events-none absolute inset-y-0 z-20 border-2 border-blue-500/60 bg-blue-500/10"
                style={
                  splitDrop === 0
                    ? { left: 0, width: groups.split ? `${layout.splitRatio * 100}%` : '50%' }
                    : { left: groups.split ? `${layout.splitRatio * 100}%` : '50%', right: 0 }
                }
              />
            )}
          </div>
        </main>
      </div>

      {/* Bottom status bar */}
      <footer className="h-7 shrink-0 flex items-center justify-between px-4 bg-(--c-171a21) border-t border-(--c-292d36) text-[10px] text-gray-500">
        <div className="flex items-center gap-4">
          <span className="flex items-center gap-1.5">
            <Circle size={8} className="text-emerald-500 fill-emerald-500" />
            Application Ready
          </span>
          <span>Tiger Database Studio v{__APP_VERSION__}</span>
          {activeConnection && (
            <span>
              {activeConnection.name} · {activeConnection.type}
            </span>
          )}
        </div>
        <div className="flex items-center gap-4">
          {settings.showMemoryUsage && <MemoryIndicator />}
          <span>Limit {settings.maxRows.toLocaleString()} rows</span>
          {import.meta.env.DEV && (
            <span className="flex items-center gap-1">
              <Zap size={11} />
              Development
            </span>
          )}
          {activeTab?.kind === 'query' && (
            <CursorStatus />
          )}
        </div>
      </footer>

      {connectionDialog && (
        <ConnectionDialog
          initialConfig={
            connectionDialog.mode === 'edit'
              ? connectionDialog.connection
              : undefined
          }
          collections={connections.collections}
          drivers={jdbcDrivers.drivers}
          onManageDrivers={(type) =>
            setDriversDialog({
              // If there is no driver for this type, open the new driver form directly.
              ...(!jdbcDrivers.drivers.some((driver) => driver.db_type === type) && {
                initialDbType: type,
              }),
            })
          }
          defaultCollectionId={
            connectionDialog.mode === 'create' ? (connectionDialog.collectionId ?? null) : null
          }
          onClose={() => setConnectionDialog(null)}
          onSave={(config) => void handleConnectionSave(config)}
        />
      )}

      {driversDialog && (
        <DriversDialog
          drivers={jdbcDrivers.drivers}
          initialDbType={driversDialog.initialDbType}
          onClose={() => setDriversDialog(null)}
          onChanged={async () => {
            await Promise.all([jdbcDrivers.reload(), connections.reloadConnections()]);
          }}
        />
      )}

      {collectionDialog && (
        <CollectionDialog
          mode={collectionDialog.mode}
          initialName={
            collectionDialog.mode === 'edit' ? collectionDialog.collection.name : ''
          }
          initialColor={
            collectionDialog.mode === 'edit' ? collectionDialog.collection.color : null
          }
          onClose={() => setCollectionDialog(null)}
          onSave={handleCollectionSave}
        />
      )}

      {aboutOpen && (
        <Modal
          title="Tiger Database Studio"
          subtitle={`Version ${__APP_VERSION__}`}
          icon={<Info size={18} />}
          onClose={() => setAboutOpen(false)}
          footer={
            <button
              type="button"
              onClick={() => setAboutOpen(false)}
              className={secondaryButtonClass}
            >
              Close
            </button>
          }
        >
          <div className="space-y-1.5 p-5 text-xs text-(--c-9ca3af)">
            <p>A desktop database studio for SQL databases.</p>
            {desktop && (
              <p className="text-(--c-737d8d)">
                Platform: {desktop.platform}
                {import.meta.env.DEV ? ' · development build' : ''}
              </p>
            )}
            <UpdatePanel updates={appUpdates} />
          </div>
        </Modal>
      )}

      {queriesPanel && (
        <QueriesPanel
          initialTab={queriesPanel}
          connections={connections.connections}
          activeConnectionId={activeConnectionId}
          onClose={() => setQueriesPanel(null)}
          onOpenSql={openSql}
          onOpenSaved={openSaved}
        />
      )}

      {settingsOpen && (
        <SettingsDialog
          settings={settings}
          onClose={() => setSettingsOpen(false)}
          onSave={(next) => {
            updateSettings(next);
            setSettingsOpen(false);
          }}
        />
      )}

      {passwordPrompts.length > 0 && (
        <PasswordPromptDialog
          key={passwordPrompts[0].connectionId}
          connectionName={passwordPrompts[0].connectionName}
          onSubmit={(password) => answerPasswordPrompt(password)}
          onCancel={() => answerPasswordPrompt(null)}
        />
      )}

      {passwordConnection && (
        <ChangePasswordDialog
          connection={passwordConnection}
          onClose={() => setPasswordConnection(null)}
        />
      )}

      {tableDesigner && (() => {
        const target = connections.connections.find(
          (item) => item.id === tableDesigner.connectionId,
        );

        return target ? (
          <ColumnDesigner
            mode="create-table"
            databaseType={target.type}
            schema={tableDesigner.schema}
            onClose={() => setTableDesigner(null)}
            onGenerate={(sql) => {
              setTableDesigner(null);
              workspace.openQueryTab({ sql, connectionId: target.id });
            }}
          />
        ) : null;
      })()}

      {connectionTransfer?.mode === 'export' && (
        <ExportConnectionsDialog
          connections={connections.connections}
          collections={connections.collections}
          drivers={jdbcDrivers.drivers}
          initialSelection={connectionTransfer.ids}
          onClose={() => setConnectionTransfer(null)}
        />
      )}

      {connectionTransfer?.mode === 'import' && (
        <ImportConnectionsDialog
          connections={connections.connections}
          collections={connections.collections}
          drivers={jdbcDrivers.drivers}
          createCollection={connections.createCollection}
          createConnection={connections.createConnection}
          onClose={() => setConnectionTransfer(null)}
        />
      )}

      {quickOpen && (
        <QuickOpen
          key={`${quickOpen.query}|${quickOpen.scope ?? ''}`}
          items={quickOpenItems}
          initialQuery={quickOpen.query}
          scope={(() => {
            const target = connectionById(quickOpen.scope ?? null);
            return target
              ? {
                  connectionId: target.id,
                  name: target.name,
                  monogram: connectionMonogram(target.type),
                  color: databases[target.type]?.color ?? 'text-gray-400',
                }
              : null;
          })()}
          recent={quickOpenRecent}
          activeConnectionId={activeConnectionId}
          columnsOf={(connectionId, schema, table) => completion[connectionId]?.schemas[schema]?.[table] ?? null}
          badgeOf={(connectionId) => {
            const info = connectionSafety(connectionById(connectionId)).info;
            return info ? { label: info.short, color: info.color } : null;
          }}
          isActionAvailable={(item, action) => {
            const mongo = isMongo(connectionById(item.connectionId)?.type);
            if (mongo && action === 'query') return item.kind === 'table' || item.kind === 'view';
            if (mongo && action === 'er') return false;
            return true;
          }}
          indexing={indexedConnectionIds.some((id) => completionPending.has(id))}
          notIndexed={connections.connections
            .filter((connection) => !indexedConnectionIds.includes(connection.id))
            .map((connection) => connection.name)}
          onAction={(item, action) => void runQuickOpenAction(item, action)}
          onClose={() => setQuickOpen(null)}
        />
      )}

      {objectDdl && (() => {
        const target = connections.connections.find((item) => item.id === objectDdl.connectionId);
        if (!target) return null;
        const key = schemaKey(objectDdl.connectionId, objectDdl.schema);
        const tables = (explorer.tables[key] ?? [])
          .filter((table) => table.type === 'table')
          .map((table) => table.name);
        return (
          <ObjectDdlDialog
            key={`${objectDdl.kind}:${key}`}
            request={objectDdl}
            connection={target}
            tables={tables}
            existingObjects={explorer.objects[key] ?? null}
            onClose={() => setObjectDdl(null)}
            onOpenInEditor={(sql) => {
              setObjectDdl(null);
              workspace.openQueryTab({ sql, connectionId: target.id, schema: objectDdl.schema });
            }}
            onDone={() => void explorer.loadObjects(objectDdl.connectionId, objectDdl.schema, true)}
          />
        );
      })()}

      {saveDialogTab && (
        <SaveQueryDialog
          initialName={saveDialogTab.title.replace(/\.sql$/, '')}
          onClose={() => setSaveDialogTabId(null)}
          onSave={saveQueryAs}
        />
      )}

      {runConfirm && (
        <RunConfirmDialog
          statements={runConfirm.statements}
          environment={runConfirm.environment}
          countRows={runConfirm.countRows}
          onConfirm={() => {
            runConfirm.resolve(true);
            setRunConfirm(null);
          }}
          onCancel={() => {
            runConfirm.resolve(false);
            setRunConfirm(null);
          }}
        />
      )}

      {parameterPrompt && (
        <ParametersDialog
          parameters={parameterPrompt.parameters}
          databaseType={parameterPrompt.databaseType}
          onSubmit={(values) => {
            parameterPrompt.resolve(values);
            setParameterPrompt(null);
          }}
          onCancel={() => {
            parameterPrompt.resolve(null);
            setParameterPrompt(null);
          }}
        />
      )}

      {txPrompt &&
        (() => {
          const tab = workspace.tabs.find(
            (item): item is QueryTab => item.id === txPrompt.tabId && item.kind === 'query',
          );
          return (
            <TransactionPromptDialog
              title={tab?.title ?? 'Query'}
              action={txPrompt.action}
              writeCount={tab?.tx?.writeCount ?? 0}
              pendingSince={tab?.tx?.pendingSince ?? null}
              busy={Boolean(tab?.txBusy)}
              onChoose={(choice) => void handleTxChoice(choice)}
            />
          );
        })()}
    </div>
    </ThemeContext.Provider>
    </SettingsContext.Provider>
  );
}

export default App;
