import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type {
  TransactionState,
  DatabaseType,
  ExecuteQueryResponse,
  ExplainResponse,
  SavedQuery,
  TableFilter,
} from '@tiger-database-studio/contracts';

import { ApiError, errorMessage } from '../api/client';
import { connectionsApi } from '../api/connections';
import { queriesApi } from '../api/queries';
import type { EditorErrorRange } from '../components/SqlEditor';
import { locateError } from '../lib/errorLocation';
import {
  findParameters,
  substituteParameters,
  type ParameterValue,
  type QueryParameter,
} from '../lib/queryParameters';
import type { RunConfirmRequest } from '../components/RunConfirmDialog';
import { reviewStatements, type StatementReview } from '../lib/sqlSafety';
import { splitStatements } from '../lib/sqlStatements';
import { ScriptProgress, type StatementMarks } from '../lib/scriptRun';
import { ENVIRONMENTS, type EnvironmentInfo } from '../lib/environments';
import { readStorage, writeStorageText } from '../lib/storage';
import { errorOutput, panelAfterRun, type OutputMessage } from '../lib/serverOutput';
import { moveTabTo, pinnedFirst } from '../lib/tabOrder';
import { isExtraWindow, newWindowId, takeWindowTabs, workspaceKey } from '../lib/appWindow';
import {
  activate,
  afterClose,
  focusGroup as focusGroupIn,
  moveToGroup,
  parseGroupLayout,
  resolveGroups,
  unsplit as unsplitIn,
  type Group,
  type GroupLayout,
} from '../lib/editorGroups';
import type { AppSettings } from './useSettings';

export type ResultPanel = 'results' | 'messages' | 'output' | 'plan';

export interface QueryTab {
  kind: 'query';
  id: string;
  title: string;
  connectionId: string | null;
  /**
   * Default schema: when set, unqualified table names are resolved in this schema.
   * null: the connection's own default.
   */
  schema: string | null;
  sql: string;
  /** Saved query id, if opened from or saved as a saved query. */
  savedQueryId: string | null;
  /** Saved SQL; the tab counts as modified when `sql` differs. */
  savedSql: string | null;
  running: boolean;
  queryId: string | null;
  /** Last executed SQL (for Refresh). */
  lastRunSql: string | null;
  result: ExecuteQueryResponse | null;
  error: string | null;
  notice: string | null;
  /** Server output of the last run (notices, PRINT, DBMS_OUTPUT, warnings). */
  output: OutputMessage[];
  panel: ResultPanel;
  explaining: boolean;
  plan: ExplainResponse | null;
  planError: string | null;
  /** Position of the last error in the editor (if reported by the database). */
  errorRange: EditorErrorRange | null;
  /** Statement states of the last run (editor gutter). */
  statementMarks: StatementMarks | null;
  /** Progress of a script running statement by statement. */
  progress: { done: number; total: number; failed: number } | null;
  /** Manual commit: queries run in a dedicated session and are not persisted until committed. */
  manualCommit: boolean;
  /** Service-side session id of manual mode (created on the first run). */
  txSessionId: string | null;
  /** Last known state of the session. */
  tx: TransactionState | null;
  /** Commit / rollback in progress. */
  txBusy: boolean;
  /** Script file on disk the tab was opened from or saved to (desktop app). */
  filePath: string | null;
  /** The file started with a UTF-8 BOM; it is kept when saving. */
  fileBom: boolean;
  /** Pinned tabs stay at the left and are skipped by "Close Others / All". */
  pinned?: boolean;
}

/** Fields every non-query tab may carry. */
interface TabExtras {
  pinned?: boolean;
}

/** Whether the tab may have uncommitted changes. */
export function hasPendingTransaction(tab: WorkspaceTab): boolean {
  return tab.kind === 'query' && tab.manualCommit && Boolean(tab.tx?.open && tab.tx.pending);
}

export interface TableTab {
  kind: 'table';
  id: string;
  connectionId: string;
  schema: string;
  table: string;
  tableType: 'table' | 'view';
  view: 'structure' | 'data' | 'ddl';
  /** Initial filter of tabs opened through a foreign key. */
  filters?: TableFilter[];
  pinned?: boolean;
}

export interface ErTab extends TabExtras {
  kind: 'er';
  id: string;
  connectionId: string;
  schema: string;
}

export interface SchemaRef {
  connectionId: string;
  schema: string;
}

/** Schema comparison (source → target). */
export interface CompareTab extends TabExtras {
  kind: 'compare';
  id: string;
  /** Target connection: the tab takes this connection's environment color. */
  connectionId: string | null;
  source: SchemaRef | null;
  target: SchemaRef | null;
}

/** Activity Monitor: sessions and locks in the connection's database. */
export interface ActivityTab extends TabExtras {
  kind: 'activity';
  id: string;
  connectionId: string;
}

export type WorkspaceTab = QueryTab | TableTab | ErTab | CompareTab | ActivityTab;

/** This window's tabs (the main window and each extra window have their own). */
const STORAGE_KEY = workspaceKey();

type PersistedTab =
  | Pick<
      QueryTab,
      'kind' | 'id' | 'title' | 'connectionId' | 'sql' | 'savedQueryId' | 'savedSql'
    > & {
      schema?: string | null;
      manualCommit?: boolean;
      txSessionId?: string | null;
      filePath?: string | null;
      fileBom?: boolean;
      pinned?: boolean;
    }
  | Pick<
      TableTab,
      'kind' | 'id' | 'connectionId' | 'schema' | 'table' | 'tableType' | 'view' | 'filters' | 'pinned'
    >
  | ErTab
  | CompareTab
  | ActivityTab;

interface PersistedWorkspace {
  tabs: PersistedTab[];
  activeTabId: string | null;
  /** Split editor groups. */
  groups?: GroupLayout;
}

const newId = () => crypto.randomUUID();

function createQueryTab(
  init: Partial<QueryTab> & { title: string },
): QueryTab {
  return {
    kind: 'query',
    id: newId(),
    connectionId: null,
    schema: null,
    sql: '',
    savedQueryId: null,
    savedSql: null,
    running: false,
    queryId: null,
    lastRunSql: null,
    result: null,
    error: null,
    notice: null,
    output: [],
    panel: 'results',
    explaining: false,
    plan: null,
    planError: null,
    errorRange: null,
    statementMarks: null,
    progress: null,
    manualCommit: false,
    txSessionId: null,
    tx: null,
    txBusy: false,
    filePath: null,
    fileBom: false,
    ...init,
  };
}

/** Tabs from their stored form (unknown entries are dropped). */
function reviveTabs(stored: PersistedTab[] | undefined): WorkspaceTab[] {
  return (Array.isArray(stored) ? stored : []).flatMap(
    (tab): WorkspaceTab[] => {
      if (tab?.kind === 'query') {
        return [
          createQueryTab({
            ...tab,
            manualCommit: tab.manualCommit === true,
            txSessionId: typeof tab.txSessionId === 'string' ? tab.txSessionId : null,
            filePath: typeof tab.filePath === 'string' ? tab.filePath : null,
            fileBom: tab.fileBom === true,
            pinned: tab.pinned === true,
          }),
        ];
      }

      if (tab?.kind === 'table' || tab?.kind === 'er' || tab?.kind === 'compare' || tab?.kind === 'activity') {
        return [{ ...tab }];
      }

      return [];
    },
  );
}

function restore(): { tabs: WorkspaceTab[]; groups: GroupLayout } {
  const stored = readStorage<PersistedWorkspace | null>(STORAGE_KEY, null);
  const tabs = reviveTabs(stored?.tabs);

  if (tabs.length === 0) {
    const first = createQueryTab({
      title: 'query-1.sql',
      // An extra window starts empty (its tabs come from the main window).
      sql: isExtraWindow ? '' : 'SELECT 1;',
    });

    return { tabs: [first], groups: { side: [], active: [first.id, null], focused: 0 } };
  }

  const groups = stored?.groups
    ? parseGroupLayout(stored.groups)
    : { side: [], active: [stored?.activeTabId ?? null, null] as GroupLayout['active'], focused: 0 as const };
  return { tabs, groups };
}

/**
 * Size limit for SQL written to localStorage. Large scripts opened from files
 * must not exceed the quota and break saving the whole workspace; they are
 * not kept across sessions.
 */
const MAX_PERSISTED_SQL = 1_000_000;
const persistableSql = (sql: string) => (sql.length > MAX_PERSISTED_SQL ? '' : sql);

/**
 * The workspace changes on every keystroke: it is written at most this often,
 * and on close.
 */
const PERSIST_DELAY_MS = 600;
/** Last JSON written; result-only changes (running, results) write nothing. */
let lastPersisted: string | null = null;

function serializeTab(tab: WorkspaceTab): PersistedTab {
  return (
      tab.kind === 'er' || tab.kind === 'compare' || tab.kind === 'activity'
        ? { ...tab }
        : tab.kind === 'query'
        ? {
            kind: 'query',
            id: tab.id,
            title: tab.title,
            connectionId: tab.connectionId,
            schema: tab.schema,
            sql: persistableSql(tab.sql),
            savedQueryId: tab.savedQueryId,
            savedSql: tab.savedSql,
            // To reattach to the open session after a reload.
            manualCommit: tab.manualCommit,
            txSessionId: tab.txSessionId,
            ...(tab.filePath ? { filePath: tab.filePath, fileBom: tab.fileBom } : {}),
            ...(tab.pinned ? { pinned: true } : {}),
          }
        : {
            kind: 'table',
            id: tab.id,
            connectionId: tab.connectionId,
            schema: tab.schema,
            table: tab.table,
            tableType: tab.tableType,
            view: tab.view,
            ...(tab.filters?.length ? { filters: tab.filters } : {}),
            ...(tab.pinned ? { pinned: true } : {}),
          }
  );
}

function persist(tabs: WorkspaceTab[], groups: GroupLayout) {
  const ids = new Set(tabs.map((tab) => tab.id));
  const data: PersistedWorkspace = {
    activeTabId: resolveGroups(tabs, groups).activeTabId,
    tabs: tabs.map(serializeTab),
    groups: { ...groups, side: groups.side.filter((id) => ids.has(id)) },
  };

  const json = JSON.stringify(data);
  if (json === lastPersisted) return;
  lastPersisted = json;
  writeStorageText(STORAGE_KEY, json);
}

/** The tabs with one moved to `toIndex` among its group's tabs (pinned tabs stay first). */
function reorderInGroup(tabs: WorkspaceTab[], layout: GroupLayout, id: string, toIndex: number): WorkspaceTab[] {
  const view = resolveGroups(tabs, layout);
  const others = view.tabsOf(view.groupOf(id)).filter((tab) => tab.id !== id);
  const without = tabs.filter((tab) => tab.id !== id);
  const anchor = others[toIndex];
  const globalIndex = anchor
    ? without.indexOf(anchor)
    : others.length
      ? without.indexOf(others[others.length - 1]) + 1
      : without.length;
  return moveTabTo(tabs, id, globalIndex);
}

function nextQueryTitle(tabs: WorkspaceTab[]): string {
  const used = new Set(
    tabs.filter((tab) => tab.kind === 'query').map((tab) => tab.title),
  );

  for (let index = 1; ; index++) {
    const title = `query-${index}.sql`;
    if (!used.has(title)) return title;
  }
}

/** Saved query or script file with edits not yet saved (new scratch tabs are never "dirty"). */
export function isDirty(tab: QueryTab): boolean {
  return (tab.savedQueryId !== null || tab.filePath !== null) && tab.sql !== tab.savedSql;
}

const samePath = (a: string, b: string) =>
  /^[a-z]:[\\/]/i.test(a) ? a.toLowerCase() === b.toLowerCase() : a === b;

/**
 * Manages the query and table tabs of the workspace.
 */
interface WorkspaceOptions {
  /** Database type of the connection (for string rules in the risky statement check). */
  databaseTypeOf?: (connectionId: string) => DatabaseType | null;
  /** Environment label of the connection; on production, risky statements are always confirmed. */
  environmentOf?: (connectionId: string) => EnvironmentInfo | null;
  /** Whether the connection supports manual transactions (ClickHouse does not). */
  supportsTransactions?: (connectionId: string) => boolean;
  /**
   * Asks for the values of the query's parameters; null if cancelled.
   */
  promptParameters?: (
    parameters: QueryParameter[],
    databaseType: DatabaseType | null,
  ) => Promise<Record<string, ParameterValue> | null>;
  /**
   * Confirmation for risky statements / data changes (with the affected row
   * count); true: run.
   */
  confirmRun?: (request: RunConfirmRequest) => Promise<boolean>;
}

/** Simple browser confirm when no confirmation dialog is provided. */
function confirmWithBrowser(statements: StatementReview[], environment: EnvironmentInfo | null): boolean {
  const list = statements
    .slice(0, 5)
    .map((item) => `• ${item.reason ?? item.kind.toUpperCase()}: ${item.preview}`)
    .join('\n');
  const more = statements.length > 5 ? `\n… and ${statements.length - 5} more` : '';
  const where = environment ? ` on a ${environment.label.toUpperCase()} connection` : '';
  return window.confirm(`This query changes or deletes data${where}:\n\n${list}${more}\n\nRun it anyway?`);
}

/** First cell of the count query result. */
function firstNumber(rows: Array<Record<string, unknown>>): number {
  const value = rows[0] ? Object.values(rows[0])[0] : undefined;
  const count = Number(value);
  if (value === null || value === undefined || !Number.isFinite(count)) {
    throw new Error('Unexpected count result');
  }
  return count;
}

export function useWorkspaceTabs(settings: AppSettings, options: WorkspaceOptions = {}) {
  const databaseTypeOf = useRef(options.databaseTypeOf);
  const environmentOf = useRef(options.environmentOf);
  const supportsTransactions = useRef(options.supportsTransactions);
  const promptParameters = useRef(options.promptParameters);
  const confirmRun = useRef(options.confirmRun);
  const transactionMode = useRef(settings.transactionMode);
  useLayoutEffect(() => {
    databaseTypeOf.current = options.databaseTypeOf;
    environmentOf.current = options.environmentOf;
    supportsTransactions.current = options.supportsTransactions;
    promptParameters.current = options.promptParameters;
    confirmRun.current = options.confirmRun;
    transactionMode.current = settings.transactionMode;
  });

  /** Default mode for new tabs of the connection, based on settings. */
  const defaultManualCommit = useCallback((connectionId: string | null | undefined) => {
    if (!connectionId || supportsTransactions.current?.(connectionId) === false) return false;
    const mode = transactionMode.current;
    if (mode === 'manual') return true;
    return mode === 'production' && environmentOf.current?.(connectionId) === ENVIRONMENTS.production;
  }, []);

  const [initial] = useState(restore);
  const [tabs, setTabs] = useState<WorkspaceTab[]>(initial.tabs);
  const [groups, setGroups] = useState<GroupLayout>(initial.groups);


  // Gives async operations access to the current tab.
  const tabsRef = useRef(tabs);
  useEffect(() => {
    tabsRef.current = tabs;
  }, [tabs]);

  /**
   * Makes a tab active (in its group, which gets the focus); a tab just added
   * joins the focused group. Accepts an updater of the focused group's active id.
   */
  const setActiveTabId = useCallback((next: string | null | ((active: string | null) => string | null)) => {
    setGroups((previous) => {
      const current = tabsRef.current;
      const id = typeof next === 'function' ? next(resolveGroups(current, previous).activeTabId) : next;
      return activate(previous, current, id);
    });
  }, []);

  const groupsRef = useRef(groups);
  useEffect(() => {
    groupsRef.current = groups;
    const timer = window.setTimeout(() => persist(tabs, groups), PERSIST_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [tabs, groups]);

  // Write pending changes when the window closes or reloads.
  useEffect(() => {
    const flush = () => persist(tabsRef.current, groupsRef.current);
    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', flush);
    return () => {
      flush();
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('beforeunload', flush);
    };
  }, []);

  const updateTab = useCallback(
    <T extends WorkspaceTab>(id: string, patch: Partial<T>) => {
      setTabs((previous) =>
        previous.map((tab) =>
          tab.id === id ? ({ ...tab, ...patch } as WorkspaceTab) : tab,
        ),
      );
    },
    [],
  );

  const updateQueryTab = useCallback(
    (id: string, patch: Partial<QueryTab>) => updateTab<QueryTab>(id, patch),
    [updateTab],
  );

  const openQueryTab = useCallback(
    (init: Partial<Omit<QueryTab, 'kind' | 'id'>> = {}) => {
      const tab = createQueryTab({
        title: init.title ?? nextQueryTitle(tabsRef.current),
        manualCommit: defaultManualCommit(init.connectionId),
        ...init,
      });

      setTabs((previous) => [...previous, tab]);
      setActiveTabId(tab.id);

      return tab.id;
    },
    [defaultManualCommit, setActiveTabId],
  );

  const openSavedQuery = useCallback(
    (saved: SavedQuery) => {
      const existing = tabsRef.current.find(
        (tab) => tab.kind === 'query' && tab.savedQueryId === saved.id,
      );

      if (existing) {
        setActiveTabId(existing.id);
        return;
      }

      openQueryTab({
        title: saved.name,
        sql: saved.sql,
        connectionId: saved.connectionId,
        savedQueryId: saved.id,
        savedSql: saved.sql,
      });
    },
    [openQueryTab, setActiveTabId],
  );

  const openTableTab = useCallback(
    (
      connectionId: string,
      schema: string,
      table: string,
      tableType: 'table' | 'view',
      view?: TableTab['view'],
      filters?: TableFilter[],
    ) => {

      // For filtered opens (FK navigation), a tab already open with the same filter
      // is reused; otherwise a new tab opens so the user's original tab is untouched.
      const filterKey = JSON.stringify(filters?.length ? filters : []);
      const existing = tabsRef.current.find(
        (tab) =>
          tab.kind === 'table' &&
          tab.connectionId === connectionId &&
          tab.schema === schema &&
          tab.table === table &&
          JSON.stringify(tab.filters?.length ? tab.filters : []) === filterKey,
      );

      if (existing) {
        // If a view was requested (e.g. right-click → Show DDL), switch to it in the open tab.
        if (view && existing.kind === 'table' && existing.view !== view) {
          setTabs((previous) =>
            previous.map((tab) => (tab.id === existing.id && tab.kind === 'table' ? { ...tab, view } : tab)),
          );
        }
        setActiveTabId(existing.id);
        return;
      }

      const tab: TableTab = {
        kind: 'table',
        id: newId(),
        connectionId,
        schema,
        table,
        tableType,
        view: view ?? 'data',
        ...(filters?.length ? { filters } : {}),
      };

      setTabs((previous) => [...previous, tab]);
      setActiveTabId(tab.id);
    },
    [setActiveTabId],
  );

  const openErTab = useCallback((connectionId: string, schema: string) => {
    const existing = tabsRef.current.find(
      (tab) =>
        tab.kind === 'er' && tab.connectionId === connectionId && tab.schema === schema,
    );

    if (existing) {
      setActiveTabId(existing.id);
      return;
    }

    const tab: ErTab = { kind: 'er', id: newId(), connectionId, schema };

    setTabs((previous) => [...previous, tab]);
    setActiveTabId(tab.id);
  }, [setActiveTabId]);

  /** The connection's Activity Monitor tab (switches to it if already open). */
  const openActivityTab = useCallback((connectionId: string) => {
    const existing = tabsRef.current.find(
      (tab) => tab.kind === 'activity' && tab.connectionId === connectionId,
    );
    if (existing) {
      setActiveTabId(existing.id);
      return;
    }
    const tab: ActivityTab = { kind: 'activity', id: newId(), connectionId };
    setTabs((previous) => [...previous, tab]);
    setActiveTabId(tab.id);
  }, [setActiveTabId]);

  /** New schema comparison tab; the source is preselected when given. */
  const openCompareTab = useCallback((source: SchemaRef | null = null) => {
    const tab: CompareTab = { kind: 'compare', id: newId(), connectionId: null, source, target: null };
    setTabs((previous) => [...previous, tab]);
    setActiveTabId(tab.id);
  }, [setActiveTabId]);

  const closeTab = useCallback((id: string) => {
    const current = tabsRef.current;
    const index = current.findIndex((tab) => tab.id === id);

    if (index === -1) return;

    const closing = current[index];

    if (closing.kind === 'query' && closing.running && closing.queryId) {
      void queriesApi.cancel(closing.queryId).catch(() => undefined);
    }

    // The open transaction session is closed (rolled back if uncommitted).
    if (closing.kind === 'query' && closing.connectionId && closing.txSessionId) {
      void connectionsApi
        .endTransaction(closing.connectionId, closing.txSessionId)
        .catch(() => undefined);
    }

    let remaining = current.filter((tab) => tab.id !== id);

    // Always keep at least one query tab open.
    if (remaining.length === 0) {
      remaining = [createQueryTab({ title: 'query-1.sql' })];
    }

    setTabs(remaining);
    setGroups((previous) => afterClose(previous, current, id));
  }, []);

  const queryTab = (tabId: string) =>
    tabsRef.current.find((item): item is QueryTab => item.id === tabId && item.kind === 'query');

  /** Prevents a second run in the same tab while the parameters dialog is open. */
  const preparing = useRef(new Set<string>());

  /**
   * Asks for parameters and substitutes the values. null if cancelled; throws
   * on invalid values. toOriginal: maps a position in the submitted SQL back to
   * the SQL the user wrote.
   */
  const prepareSql = useCallback(
    async (connectionId: string, sql: string) => {
      const identity = { sql, toOriginal: (offset: number) => offset };
      if (!settings.queryParameters || !promptParameters.current) return identity;

      const type = databaseTypeOf.current?.(connectionId) ?? null;
      const parameters = findParameters(sql, type);
      if (parameters.length === 0) return identity;

      const values = await promptParameters.current(parameters, type);
      if (!values) return null;

      const substituted = substituteParameters(sql, parameters, values, type);
      return { sql: substituted.sql, toOriginal: substituted.originalOffset };
    },
    [settings.queryParameters],
  );

  /**
   * sqlOverride: the text to run (e.g. the selection); offset: where it starts
   * in the editor. If the text comes from the editor, the error position is marked there.
   */
  const runQuery = useCallback(
    async (tabId: string, sqlOverride?: string, offset?: number) => {
      const tab = tabsRef.current.find(
        (item): item is QueryTab => item.id === tabId && item.kind === 'query',
      );

      if (!tab || tab.running || preparing.current.has(tabId)) return;

      const raw = sqlOverride ?? tab.sql;
      const written = raw.trim();
      // The error position is marked only if it maps to the editor text.
      const fromEditor = sqlOverride === undefined || offset !== undefined;
      const editorStart = (offset ?? 0) + (raw.length - raw.trimStart().length);
      const editorText = tab.sql;

      if (!tab.connectionId) {
        updateQueryTab(tabId, {
          error: 'Please select a database connection.',
          result: null,
          notice: null,
          panel: 'messages',
        });
        return;
      }

      if (!written) {
        updateQueryTab(tabId, {
          error: 'SQL query cannot be empty.',
          result: null,
          notice: null,
          errorRange: null,
          panel: 'messages',
        });
        return;
      }

      let prepared: Awaited<ReturnType<typeof prepareSql>>;
      preparing.current.add(tabId);
      try {
        prepared = await prepareSql(tab.connectionId, written);
      } catch (error) {
        updateQueryTab(tabId, {
          error: errorMessage(error, 'Invalid parameter value.'),
          result: null,
          notice: null,
          errorRange: null,
          panel: 'messages',
        });
        return;
      } finally {
        preparing.current.delete(tabId);
      }

      if (!prepared) {
        updateQueryTab(tabId, { notice: 'Query was not run.', error: null, panel: 'messages' });
        return;
      }
      const sql = prepared.sql;

      const environment = environmentOf.current?.(tab.connectionId) ?? null;
      const production = environment === ENVIRONMENTS.production;
      // Risky statements (always on production) and, depending on settings, all
      // UPDATE/DELETE statements are confirmed with the affected row count.
      const checkRisky = settings.confirmDangerousQueries || production;
      const checkWrites =
        settings.confirmDataChanges === 'always' ||
        (settings.confirmDataChanges === 'production' && production);
      const flagged =
        checkRisky || checkWrites
          ? reviewStatements(sql, databaseTypeOf.current?.(tab.connectionId) ?? null).filter(
              (item) => (checkRisky && item.reason) || (checkWrites && item.kind !== 'other'),
            )
          : [];

      if (flagged.length > 0) {
        const connectionId = tab.connectionId;
        const countRows = async (countSql: string) => {
          const counted = await connectionsApi.executeQuery(connectionId, {
            sql: countSql,
            queryId: newId(),
            ...(tab.schema ? { schema: tab.schema } : {}),
            maxRows: 1,
            timeoutMs: Math.min(settings.timeoutSeconds, 15) * 1000,
            skipHistory: true,
          });
          return firstNumber(counted.rows);
        };

        preparing.current.add(tabId);
        let confirmed: boolean;
        try {
          confirmed = confirmRun.current
            ? await confirmRun.current({ statements: flagged, environment, countRows })
            : confirmWithBrowser(flagged, environment);
        } finally {
          preparing.current.delete(tabId);
        }

        if (!confirmed) {
          updateQueryTab(tabId, {
            error: null,
            result: null,
            notice: 'Query was not run.',
            panel: 'messages',
          });
          return;
        }
      }

      const queryId = newId();
      // Manual commit: the session id is created on the first run.
      const sessionId = tab.manualCommit ? (tab.txSessionId ?? newId()) : null;

      // Statements: if there are several, the script runs statement by statement
      // and each one is marked in the editor gutter.
      const ranges = splitStatements(sql, databaseTypeOf.current?.(tab.connectionId) ?? null);
      const canMark = fromEditor && queryTab(tabId)?.sql === editorText;
      const toEditor = canMark ? (offset: number) => editorStart + prepared.toOriginal(offset) : null;
      const singleMark = (status: 'running' | 'ok' | 'error', detail?: string): StatementMarks | null =>
        toEditor && ranges.length === 1
          ? {
              epoch: queryId,
              sql: editorText,
              items: [{ from: toEditor(ranges[0].from), to: toEditor(ranges[0].to), status, detail }],
            }
          : null;

      updateQueryTab(tabId, {
        running: true,
        queryId,
        lastRunSql: sql,
        error: null,
        notice: null,
        output: [],
        errorRange: null,
        statementMarks: ranges.length > 1 ? { epoch: queryId, sql: editorText, items: [] } : singleMark('running'),
        progress: ranges.length > 1 ? { done: 0, total: ranges.length, failed: 0 } : null,
        ...(sessionId && { txSessionId: sessionId }),
      });

      if (ranges.length > 1) {
        const connectionId = tab.connectionId;
        const progress = new ScriptProgress(sql, ranges, toEditor);
        const marksFor = (running: boolean): StatementMarks | null =>
          toEditor ? { epoch: queryId, sql: editorText, items: progress.marks(running) } : null;

        // Events arrive often: the editor and panel update at most ~8 times per second.
        let timer: ReturnType<typeof setTimeout> | null = null;
        let shownOutput = 0;
        const flush = () => {
          timer = null;
          const output = progress.output.length !== shownOutput ? [...progress.output] : null;
          shownOutput = progress.output.length;
          updateQueryTab(tabId, {
            statementMarks: marksFor(true),
            progress: { done: progress.executed, total: progress.total, failed: progress.failed },
            ...(output && { output }),
          });
        };

        let failure: unknown = null;
        try {
          await connectionsApi.executeScript(
            connectionId,
            {
              sql,
              statements: ranges.flatMap((range) => [range.from, range.to]),
              onError: settings.scriptOnError,
              queryId,
              ...(tab.schema ? { schema: tab.schema } : {}),
              ...(sessionId ? { sessionId } : {}),
              maxRows: settings.maxRows,
              timeoutMs: settings.timeoutSeconds * 1000,
            },
            (event) => {
              progress.apply(event);
              timer ??= setTimeout(flush, 120);
            },
          );
        } catch (error) {
          failure = error;
        } finally {
          if (timer) clearTimeout(timer);
        }

        const result = progress.result(connectionId);
        const errorText =
          progress.errorText() ??
          (failure ? errorMessage(failure, 'Script execution failed.') : null) ??
          (progress.done ? null : 'The connection to the local service was lost.');
        const range = progress.errorRange();
        const current = queryTab(tabId);
        const transaction = progress.done?.transaction;

        updateQueryTab(tabId, {
          running: false,
          queryId: null,
          result,
          error: errorText,
          notice: progress.summaryNotice(),
          errorRange: range && current?.sql === editorText ? range : null,
          statementMarks: marksFor(false),
          progress: null,
          output: [...progress.output],
          panel: panelAfterRun({
            hasRows: Boolean(result && result.columns.length > 0),
            failed: Boolean(errorText),
            output: progress.output.length,
          }),
          ...(transaction && { tx: transaction }),
        });

        if (sessionId && (errorText || !transaction)) {
          void connectionsApi
            .transactionState(connectionId, sessionId)
            .then((tx) => updateQueryTab(tabId, { tx }))
            .catch(() => undefined);
        }
        return;
      }

      try {
        const result = await connectionsApi.executeQuery(tab.connectionId, {
          sql,
          queryId,
          ...(tab.schema ? { schema: tab.schema } : {}),
          ...(sessionId ? { sessionId } : {}),
          maxRows: settings.maxRows,
          timeoutMs: settings.timeoutSeconds * 1000,
        });

        const output = result.messages ?? [];
        updateQueryTab(tabId, {
          result,
          error: null,
          output,
          panel: panelAfterRun({ hasRows: result.columns.length > 0, failed: false, output: output.length }),
          statementMarks: singleMark(
            'ok',
            result.columns.length > 0
              ? `${result.rowCount.toLocaleString()} row(s)${result.truncated ? '+' : ''} returned · ${result.durationMs} ms`
              : `${result.rowCount.toLocaleString()} row(s) affected · ${result.durationMs} ms`,
          ),
          ...(result.transaction && { tx: result.transaction }),
        });
      } catch (error) {
        // If the database reported the error position, it is marked in the editor.
        const position = error instanceof ApiError ? error.details.errorPosition : undefined;
        const located = position && typeof position === 'object' ? locateError(sql, position) : null;
        const current = queryTab(tabId);
        let errorRange: EditorErrorRange | null = null;
        if (located && fromEditor && current?.sql === editorText) {
          const from = prepared.toOriginal(located.from);
          const to = Math.max(from + 1, prepared.toOriginal(located.to));
          errorRange = { from: editorStart + from, to: editorStart + to };
        }

        updateQueryTab(tabId, {
          result: null,
          error: errorMessage(error, 'Query execution failed.'),
          output: error instanceof ApiError ? errorOutput(error.details) : [],
          errorRange,
          statementMarks: singleMark('error', errorMessage(error, 'Query execution failed.').slice(0, 500)),
          panel: 'messages',
        });

        // The error may have affected the transaction (rolled back, connection lost).
        if (sessionId) {
          void connectionsApi
            .transactionState(tab.connectionId, sessionId)
            .then((tx) => updateQueryTab(tabId, { tx }))
            .catch(() => undefined);
        }
      } finally {
        updateQueryTab(tabId, { running: false, queryId: null });
      }
    },
    [
      prepareSql,
      settings.confirmDangerousQueries,
      settings.confirmDataChanges,
      settings.scriptOnError,
      settings.maxRows,
      settings.timeoutSeconds,
      updateQueryTab,
    ],
  );

  /** Fetches the query's estimated plan (the query is not executed). */
  const explainQuery = useCallback(
    async (tabId: string, sqlOverride?: string) => {
      const tab = tabsRef.current.find(
        (item): item is QueryTab => item.id === tabId && item.kind === 'query',
      );

      if (!tab || tab.explaining) return;

      const sql = (sqlOverride ?? tab.sql).trim();

      if (!tab.connectionId || !sql) {
        updateQueryTab(tabId, {
          panel: 'plan',
          plan: null,
          planError: !tab.connectionId
            ? 'Please select a database connection.'
            : 'SQL query cannot be empty.',
        });
        return;
      }

      let prepared: Awaited<ReturnType<typeof prepareSql>>;
      try {
        prepared = await prepareSql(tab.connectionId, sql);
      } catch (error) {
        updateQueryTab(tabId, {
          panel: 'plan',
          plan: null,
          planError: errorMessage(error, 'Invalid parameter value.'),
        });
        return;
      }
      if (!prepared) return;

      updateQueryTab(tabId, { explaining: true, panel: 'plan', planError: null });

      try {
        const plan = await connectionsApi.explain(tab.connectionId, prepared.sql, tab.schema);
        updateQueryTab(tabId, { plan, planError: null });
      } catch (error) {
        updateQueryTab(tabId, {
          plan: null,
          planError: errorMessage(error, 'Query plan could not be loaded.'),
        });
      } finally {
        updateQueryTab(tabId, { explaining: false });
      }
    },
    [prepareSql, updateQueryTab],
  );

  const cancelQuery = useCallback(
    async (tabId: string) => {
      const tab = tabsRef.current.find((item) => item.id === tabId);

      if (tab?.kind !== 'query' || !tab.queryId) return;

      try {
        const response = await queriesApi.cancel(tab.queryId);

        // The script stops before the next statement even if the driver cannot cancel.
        if (!response.cancelled && !tab.progress) {
          updateQueryTab(tabId, { notice: response.message });
        }
      } catch (error) {
        updateQueryTab(tabId, {
          notice: errorMessage(error, 'Query could not be cancelled.'),
        });
      }
    },
    [updateQueryTab],
  );

  /** Commits or rolls back the manual transaction; the session stays open. */
  const finishTransaction = useCallback(
    async (tabId: string, action: 'commit' | 'rollback'): Promise<boolean> => {
      const tab = queryTab(tabId);
      if (!tab?.connectionId || !tab.txSessionId || tab.txBusy || tab.running) return false;

      updateQueryTab(tabId, { txBusy: true, error: null, notice: null });
      try {
        const tx =
          action === 'commit'
            ? await connectionsApi.commitTransaction(tab.connectionId, tab.txSessionId)
            : await connectionsApi.rollbackTransaction(tab.connectionId, tab.txSessionId);
        updateQueryTab(tabId, {
          tx,
          notice: action === 'commit' ? 'Transaction committed.' : 'Transaction rolled back.',
          panel: 'messages',
        });
        return true;
      } catch (error) {
        updateQueryTab(tabId, {
          error: errorMessage(
            error,
            action === 'commit' ? 'Commit failed.' : 'Rollback failed.',
          ),
          panel: 'messages',
        });
        return false;
      } finally {
        updateQueryTab(tabId, { txBusy: false });
      }
    },
    [updateQueryTab],
  );

  /**
   * Changes the tab's mode. Switching to auto-commit closes the session (with
   * pending changes, the caller must ask to commit/roll back first).
   */
  const setManualCommit = useCallback(
    (tabId: string, manual: boolean) => {
      const tab = queryTab(tabId);
      if (!tab || tab.manualCommit === manual) return;

      if (!manual && tab.connectionId && tab.txSessionId) {
        void connectionsApi.endTransaction(tab.connectionId, tab.txSessionId).catch(() => undefined);
      }
      updateQueryTab(tabId, { manualCommit: manual, txSessionId: null, tx: null });
    },
    [updateQueryTab],
  );

  /**
   * Changes the tab's connection and closes the open session (with pending
   * changes, the caller must ask first).
   */
  const changeConnection = useCallback(
    (tabId: string, connectionId: string | null) => {
      const tab = queryTab(tabId);
      if (!tab || tab.connectionId === connectionId) return;

      if (tab.connectionId && tab.txSessionId) {
        void connectionsApi.endTransaction(tab.connectionId, tab.txSessionId).catch(() => undefined);
      }
      updateQueryTab(tabId, {
        connectionId,
        schema: null,
        txSessionId: null,
        tx: null,
        manualCommit:
          connectionId && supportsTransactions.current?.(connectionId) === false
            ? false
            : tab.manualCommit || defaultManualCommit(connectionId),
      });
    },
    [defaultManualCommit, updateQueryTab],
  );

  /** Refreshes the session state of manual tabs from the service (e.g. after a connection edit). */
  const refreshTransactions = useCallback(
    (connectionId?: string) => {
      for (const tab of tabsRef.current) {
        if (tab.kind !== 'query' || !tab.connectionId || !tab.txSessionId) continue;
        if (connectionId && tab.connectionId !== connectionId) continue;
        const tabId = tab.id;
        void connectionsApi
          .transactionState(tab.connectionId, tab.txSessionId)
          .then((tx) => updateQueryTab(tabId, { tx }))
          .catch(() => undefined);
      }
    },
    [updateQueryTab],
  );

  /** Closes the table tabs of a deleted connection and detaches its query tabs. */
  const handleConnectionRemoved = useCallback((connectionId: string) => {
    setTabs((previous) => {
      const remaining = previous
        .filter(
          (tab) =>
            !(tab.kind !== 'query' && tab.connectionId === connectionId) &&
            !(tab.kind === 'compare' && tab.source?.connectionId === connectionId),
        )
        .map((tab) =>
          tab.kind === 'query' && tab.connectionId === connectionId
            ? { ...tab, connectionId: null, schema: null, txSessionId: null, tx: null }
            : tab,
        );

      return remaining.length > 0
        ? remaining
        : [createQueryTab({ title: 'query-1.sql' })];
    });

    setActiveTabId((active) =>
      tabsRef.current.some(
        (tab) =>
          tab.id === active &&
          tab.kind !== 'query' &&
          tab.connectionId === connectionId,
      )
        ? null
        : active,
    );
  }, [setActiveTabId]);

  /** Moves a tab (drag and drop in the tab bar). */
  const moveTab = useCallback((id: string, toIndex: number) => {
    setTabs((previous) => moveTabTo(previous, id, toIndex));
  }, []);

  /** Renames a query tab (other tabs are named after the object they show). */
  const renameTab = useCallback((id: string, title: string) => {
    const name = title.trim();
    if (!name) return;
    setTabs((previous) =>
      previous.map((tab) => (tab.id === id && tab.kind === 'query' ? { ...tab, title: name } : tab)),
    );
  }, []);

  const setTabPinned = useCallback((id: string, pinned: boolean) => {
    setTabs((previous) =>
      pinnedFirst(previous.map((tab) => (tab.id === id ? { ...tab, pinned: pinned || undefined } : tab))),
    );
  }, []);

  /** Copy of a query tab (SQL, connection, schema) next to it, as a new unsaved tab. */
  const duplicateTab = useCallback(
    (id: string) => {
      const source = tabsRef.current.find((tab) => tab.id === id);
      if (source?.kind !== 'query') return;
      const base = source.title.replace(/\.sql$/i, '');
      const copy = createQueryTab({
        title: `${base} (copy).sql`,
        sql: source.sql,
        connectionId: source.connectionId,
        schema: source.schema,
        manualCommit: defaultManualCommit(source.connectionId),
      });
      setTabs((previous) => {
        const index = previous.findIndex((tab) => tab.id === id);
        const next = [...previous];
        next.splice(index + 1, 0, copy);
        return pinnedFirst(next);
      });
      setActiveTabId(copy.id);
    },
    [defaultManualCommit, setActiveTabId],
  );

  /** Opens a script file, or switches to the tab that already has it. */
  const openFileTab = useCallback(
    (file: { filePath: string; name: string; text: string; bom: boolean; connectionId?: string | null }) => {
      const existing = tabsRef.current.find(
        (tab) => tab.kind === 'query' && tab.filePath !== null && samePath(tab.filePath, file.filePath),
      );
      if (existing) {
        setActiveTabId(existing.id);
        return existing.id;
      }
      return openQueryTab({
        title: file.name,
        sql: file.text,
        savedSql: file.text,
        filePath: file.filePath,
        fileBom: file.bom,
        ...(file.connectionId !== undefined && { connectionId: file.connectionId }),
      });
    },
    [openQueryTab, setActiveTabId],
  );

  /** Moves a tab within its group: `toIndex` is its position in the group after the move. */
  const moveTabInGroup = useCallback((id: string, toIndex: number) => {
    setTabs((previous) => reorderInGroup(previous, groupsRef.current, id, toIndex));
  }, []);

  /** Moves a tab to the left or right group (creating the split), optionally at a position there. */
  const moveTabToGroup = useCallback((id: string, group: Group, toIndex?: number) => {
    // A tab opened in the same event is not in tabsRef yet: it counts as the last tab on the left.
    const current = tabsRef.current.some((tab) => tab.id === id)
      ? tabsRef.current
      : [...tabsRef.current, { id } as WorkspaceTab];
    const layout = moveToGroup(groupsRef.current, current, id, group);
    groupsRef.current = layout;
    setGroups(layout);
    if (toIndex !== undefined) setTabs((previous) => reorderInGroup(previous, layout, id, toIndex));
  }, []);

  const focusGroup = useCallback((group: Group) => {
    setGroups((previous) => focusGroupIn(previous, tabsRef.current, group));
  }, []);

  const unsplit = useCallback(() => {
    setGroups((previous) => unsplitIn(previous, tabsRef.current));
  }, []);

  /**
   * Moves a tab to a new window (written under the window's storage key, then
   * removed here without ending its transaction session: the window reattaches
   * to it). Returns the window id, or why the tab cannot move now.
   */
  const detachTab = useCallback((id: string): { windowId: string } | { error: string } => {
    const current = tabsRef.current;
    const tab = current.find((item) => item.id === id);
    if (!tab) return { error: 'The tab is no longer open.' };
    if (tab.kind === 'query' && (tab.running || tab.explaining || tab.txBusy)) {
      return { error: 'Wait for the query to finish before moving the tab to another window.' };
    }
    if (tab.kind === 'query' && persistableSql(tab.sql) !== tab.sql) {
      return { error: 'This script is too large to move to another window. Save it to a file and open it there.' };
    }
    const windowId = newWindowId();
    writeStorageText(
      workspaceKey(windowId),
      JSON.stringify({
        tabs: [serializeTab(tab)],
        activeTabId: tab.id,
      } satisfies PersistedWorkspace),
    );
    const remaining = current.filter((item) => item.id !== id);
    setTabs(remaining.length > 0 ? remaining : [createQueryTab({ title: 'query-1.sql' })]);
    setGroups((previous) => afterClose(previous, current, id));
    return { windowId };
  }, []);

  /** Takes back the tabs of a closed window (they open in the focused group). Returns how many. */
  const adoptWindowTabs = useCallback(
    (windowId: string): number => {
      const stored = takeWindowTabs<PersistedWorkspace>(windowId);
      const known = new Set(tabsRef.current.map((tab) => tab.id));
      // Empty new query tabs (a window's starting tab) are not worth bringing back.
      const adopted = reviveTabs(stored?.tabs).filter(
        (tab) =>
          !known.has(tab.id) &&
          !(tab.kind === 'query' && !tab.sql.trim() && !tab.filePath && !tab.savedQueryId && !tab.txSessionId),
      );
      if (adopted.length === 0) return 0;
      setTabs((previous) => [...previous, ...adopted]);
      const focus = adopted.find((tab) => tab.id === stored?.activeTabId) ?? adopted[0];
      // All of them join the focused group; the window's active tab is shown.
      for (const tab of adopted) setActiveTabId(tab.id);
      setActiveTabId(focus.id);
      return adopted.length;
    },
    [setActiveTabId],
  );

  const view = resolveGroups(tabs, groups);

  return {
    tabs,
    activeTabId: view.activeTabId,
    setActiveTabId,
    /** Split editor state: groups, their tabs and active tabs, the focused group. */
    groups: view,
    focusGroup,
    moveTabToGroup,
    moveTabInGroup,
    unsplit,
    detachTab,
    adoptWindowTabs,
    updateTab,
    updateQueryTab,
    openQueryTab,
    openSavedQuery,
    openTableTab,
    openErTab,
    openCompareTab,
    openActivityTab,
    closeTab,
    moveTab,
    renameTab,
    setTabPinned,
    duplicateTab,
    openFileTab,
    runQuery,
    explainQuery,
    cancelQuery,
    finishTransaction,
    setManualCommit,
    changeConnection,
    refreshTransactions,
    handleConnectionRemoved,
  };
}

export type WorkspaceState = ReturnType<typeof useWorkspaceTabs>;
