import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type {
  TransactionState,
  DatabaseType,
  ExecuteQueryResponse,
  ExplainResponse,
  SavedQuery,
  TableFilter,
} from '@tukaka/contracts';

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
import { readStorage, writeStorage } from '../lib/storage';
import type { AppSettings } from './useSettings';

export type ResultPanel = 'results' | 'messages' | 'plan';

export interface QueryTab {
  kind: 'query';
  id: string;
  title: string;
  connectionId: string | null;
  /**
   * Varsayılan şema: seçiliyse nitelenmemiş tablo adları bu şemada aranır.
   * null: bağlantının kendi varsayılanı.
   */
  schema: string | null;
  sql: string;
  /** Kayıtlı sorgudan açıldıysa ya da kaydedildiyse kimliği. */
  savedQueryId: string | null;
  /** Kaydedilmiş SQL; `sql` farklıysa sekme "değişmiş" sayılır. */
  savedSql: string | null;
  running: boolean;
  queryId: string | null;
  /** Son çalıştırılan SQL (Refresh için). */
  lastRunSql: string | null;
  result: ExecuteQueryResponse | null;
  error: string | null;
  notice: string | null;
  panel: ResultPanel;
  explaining: boolean;
  plan: ExplainResponse | null;
  planError: string | null;
  /** Son hatanın editördeki konumu (veritabanı bildirdiyse). */
  errorRange: EditorErrorRange | null;
  /** Son çalıştırmada ifadelerin durumu (editör kenar çubuğu). */
  statementMarks: StatementMarks | null;
  /** İfade ifade çalışan betiğin ilerlemesi. */
  progress: { done: number; total: number; failed: number } | null;
  /** Manual commit: sorgular ayrılmış oturumda çalışır, commit edilene kadar kalıcı olmaz. */
  manualCommit: boolean;
  /** Manual modun servis tarafındaki oturum kimliği (ilk çalıştırmada oluşur). */
  txSessionId: string | null;
  /** Oturumun son bilinen durumu. */
  tx: TransactionState | null;
  /** Commit / rollback sürüyor. */
  txBusy: boolean;
}

/** Sekmede commit edilmemiş değişiklik olabilir mi? */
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
  /** Yabancı anahtarla açılan sekmelerin başlangıç filtresi. */
  filters?: TableFilter[];
}

export interface ErTab {
  kind: 'er';
  id: string;
  connectionId: string;
  schema: string;
}

export interface SchemaRef {
  connectionId: string;
  schema: string;
}

/** Şema karşılaştırması (kaynak → hedef). */
export interface CompareTab {
  kind: 'compare';
  id: string;
  /** Hedef bağlantı: sekme bu bağlantının ortam rengini alır. */
  connectionId: string | null;
  source: SchemaRef | null;
  target: SchemaRef | null;
}

/** Activity Monitor: bağlantının veritabanındaki oturumlar ve kilitler. */
export interface ActivityTab {
  kind: 'activity';
  id: string;
  connectionId: string;
}

export type WorkspaceTab = QueryTab | TableTab | ErTab | CompareTab | ActivityTab;

const STORAGE_KEY = 'tukaka.workspace';

type PersistedTab =
  | Pick<
      QueryTab,
      'kind' | 'id' | 'title' | 'connectionId' | 'sql' | 'savedQueryId' | 'savedSql'
    > & { schema?: string | null; manualCommit?: boolean; txSessionId?: string | null }
  | Pick<
      TableTab,
      'kind' | 'id' | 'connectionId' | 'schema' | 'table' | 'tableType' | 'view' | 'filters'
    >
  | ErTab
  | CompareTab
  | ActivityTab;

interface PersistedWorkspace {
  tabs: PersistedTab[];
  activeTabId: string | null;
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
    ...init,
  };
}

function restore(): { tabs: WorkspaceTab[]; activeTabId: string | null } {
  const stored = readStorage<PersistedWorkspace | null>(STORAGE_KEY, null);

  const tabs: WorkspaceTab[] = (stored?.tabs ?? []).flatMap(
    (tab): WorkspaceTab[] => {
      if (tab?.kind === 'query') {
        return [
          createQueryTab({
            ...tab,
            manualCommit: tab.manualCommit === true,
            txSessionId: typeof tab.txSessionId === 'string' ? tab.txSessionId : null,
          }),
        ];
      }

      if (tab?.kind === 'table' || tab?.kind === 'er' || tab?.kind === 'compare' || tab?.kind === 'activity') {
        return [{ ...tab }];
      }

      return [];
    },
  );

  if (tabs.length === 0) {
    const first = createQueryTab({
      title: 'query-1.sql',
      sql: 'SELECT 1;',
    });

    return { tabs: [first], activeTabId: first.id };
  }

  const activeTabId = tabs.some((tab) => tab.id === stored?.activeTabId)
    ? (stored?.activeTabId ?? null)
    : tabs[0].id;

  return { tabs, activeTabId };
}

/**
 * localStorage'a yazılan SQL'in üst sınırı. Dosyadan açılmış dev betikler
 * kotayı aşıp tüm çalışma alanının kaydını bozmasın; bunlar oturumlar
 * arasında saklanmaz.
 */
const MAX_PERSISTED_SQL = 1_000_000;
const persistableSql = (sql: string) => (sql.length > MAX_PERSISTED_SQL ? '' : sql);

function persist(tabs: WorkspaceTab[], activeTabId: string | null) {
  const data: PersistedWorkspace = {
    activeTabId,
    tabs: tabs.map((tab): PersistedTab =>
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
            // Yeniden yüklemede açık oturuma yeniden bağlanmak için.
            manualCommit: tab.manualCommit,
            txSessionId: tab.txSessionId,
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
          },
    ),
  };

  writeStorage(STORAGE_KEY, data);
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

export function isDirty(tab: QueryTab): boolean {
  return tab.savedQueryId !== null && tab.sql !== tab.savedSql;
}

/**
 * Çalışma alanındaki sorgu ve tablo sekmelerini yönetir.
 */
interface WorkspaceOptions {
  /** Bağlantının veritabanı tipi (riskli ifade denetiminde dizge kuralları için). */
  databaseTypeOf?: (connectionId: string) => DatabaseType | null;
  /** Bağlantının ortam etiketi; production'da riskli ifade onayı her zaman sorulur. */
  environmentOf?: (connectionId: string) => EnvironmentInfo | null;
  /** Bağlantı manual transaction destekliyor mu (ClickHouse desteklemez)? */
  supportsTransactions?: (connectionId: string) => boolean;
  /**
   * Sorgudaki parametrelerin değerlerini sorar; vazgeçilirse null.
   */
  promptParameters?: (
    parameters: QueryParameter[],
    databaseType: DatabaseType | null,
  ) => Promise<Record<string, ParameterValue> | null>;
  /**
   * Riskli ifade / veri değişikliği onayı (etkilenecek satır sayısıyla);
   * true: çalıştır.
   */
  confirmRun?: (request: RunConfirmRequest) => Promise<boolean>;
}

/** Onay penceresi verilmediyse basit tarayıcı onayı. */
function confirmWithBrowser(statements: StatementReview[], environment: EnvironmentInfo | null): boolean {
  const list = statements
    .slice(0, 5)
    .map((item) => `• ${item.reason ?? item.kind.toUpperCase()}: ${item.preview}`)
    .join('\n');
  const more = statements.length > 5 ? `\n… and ${statements.length - 5} more` : '';
  const where = environment ? ` on a ${environment.label.toUpperCase()} connection` : '';
  return window.confirm(`This query changes or deletes data${where}:\n\n${list}${more}\n\nRun it anyway?`);
}

/** Sayım sorgusunun sonucundaki ilk hücre. */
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

  /** Ayara göre bağlantının yeni sekmelerdeki varsayılan modu. */
  const defaultManualCommit = useCallback((connectionId: string | null | undefined) => {
    if (!connectionId || supportsTransactions.current?.(connectionId) === false) return false;
    const mode = transactionMode.current;
    if (mode === 'manual') return true;
    return mode === 'production' && environmentOf.current?.(connectionId) === ENVIRONMENTS.production;
  }, []);

  const [initial] = useState(restore);
  const [tabs, setTabs] = useState<WorkspaceTab[]>(initial.tabs);
  const [activeTabId, setActiveTabId] = useState<string | null>(
    initial.activeTabId,
  );

  // Asenkron işlemlerde güncel sekmeye erişmek için.
  const tabsRef = useRef(tabs);
  useEffect(() => {
    tabsRef.current = tabs;
  }, [tabs]);

  useEffect(() => {
    persist(tabs, activeTabId);
  }, [tabs, activeTabId]);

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
    [defaultManualCommit],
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
    [openQueryTab],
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
      // Filtreli açılışta (FK gezinmesi) aynı filtreyle açık sekme yeniden
      // kullanılır; yoksa yeni sekme açılır ki kullanıcının asıl sekmesi bozulmasın.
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
        // Görünüm istendiyse (ör. sağ tık → Show DDL) açık sekmede ona geçilir.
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
    [],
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
  }, []);

  /** Bağlantının Activity Monitor sekmesi (varsa ona geçilir). */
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
  }, []);

  /** Yeni şema karşılaştırma sekmesi; kaynak verilirse önceden seçilir. */
  const openCompareTab = useCallback((source: SchemaRef | null = null) => {
    const tab: CompareTab = { kind: 'compare', id: newId(), connectionId: null, source, target: null };
    setTabs((previous) => [...previous, tab]);
    setActiveTabId(tab.id);
  }, []);

  const closeTab = useCallback((id: string) => {
    const current = tabsRef.current;
    const index = current.findIndex((tab) => tab.id === id);

    if (index === -1) return;

    const closing = current[index];

    if (closing.kind === 'query' && closing.running && closing.queryId) {
      void queriesApi.cancel(closing.queryId).catch(() => undefined);
    }

    // Açık transaction oturumu kapatılır (commit edilmemişse geri alınır).
    if (closing.kind === 'query' && closing.connectionId && closing.txSessionId) {
      void connectionsApi
        .endTransaction(closing.connectionId, closing.txSessionId)
        .catch(() => undefined);
    }

    let remaining = current.filter((tab) => tab.id !== id);

    // Her zaman en az bir sorgu sekmesi açık kalsın.
    if (remaining.length === 0) {
      remaining = [createQueryTab({ title: 'query-1.sql' })];
    }

    setTabs(remaining);
    setActiveTabId((active) =>
      active === id
        ? (remaining[Math.min(index, remaining.length - 1)]?.id ?? null)
        : active,
    );
  }, []);

  const queryTab = (tabId: string) =>
    tabsRef.current.find((item): item is QueryTab => item.id === tabId && item.kind === 'query');

  /** Parametre penceresi açıkken aynı sekmede ikinci çalıştırma başlamasın. */
  const preparing = useRef(new Set<string>());

  /**
   * Parametreleri sorar ve değerleri yerleştirir. Vazgeçilirse null;
   * geçersiz değerde hata fırlatır. toOriginal: gönderilen SQL'deki konumu
   * kullanıcının yazdığı SQL'e çevirir.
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
   * sqlOverride: çalışacak metin (ör. seçim); offset: bu metnin editördeki
   * başlangıcı. Metin editörden geliyorsa hata konumu editörde işaretlenir.
   */
  const runQuery = useCallback(
    async (tabId: string, sqlOverride?: string, offset?: number) => {
      const tab = tabsRef.current.find(
        (item): item is QueryTab => item.id === tabId && item.kind === 'query',
      );

      if (!tab || tab.running || preparing.current.has(tabId)) return;

      const raw = sqlOverride ?? tab.sql;
      const written = raw.trim();
      // Hata konumu yalnızca editördeki metne karşılık geliyorsa işaretlenir.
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
      // Riskli ifadeler (production'da her zaman) ve ayara göre tüm
      // UPDATE/DELETE'ler, etkilenecek satır sayısıyla onaya sunulur.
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
      // Manual commit: oturum kimliği ilk çalıştırmada oluşur.
      const sessionId = tab.manualCommit ? (tab.txSessionId ?? newId()) : null;

      // İfadeler: birden fazlaysa betik ifade ifade çalışır ve her biri
      // editörün kenar çubuğunda işaretlenir.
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

        // Olaylar sık gelir: editör ve panel en fazla ~8 kez/sn güncellenir.
        let timer: ReturnType<typeof setTimeout> | null = null;
        const flush = () => {
          timer = null;
          updateQueryTab(tabId, {
            statementMarks: marksFor(true),
            progress: { done: progress.executed, total: progress.total, failed: progress.failed },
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
          panel: !errorText && result && result.columns.length > 0 ? 'results' : 'messages',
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

        updateQueryTab(tabId, {
          result,
          error: null,
          panel: result.columns.length > 0 ? 'results' : 'messages',
          statementMarks: singleMark(
            'ok',
            result.columns.length > 0
              ? `${result.rowCount.toLocaleString()} row(s)${result.truncated ? '+' : ''} returned · ${result.durationMs} ms`
              : `${result.rowCount.toLocaleString()} row(s) affected · ${result.durationMs} ms`,
          ),
          ...(result.transaction && { tx: result.transaction }),
        });
      } catch (error) {
        // Veritabanı hata konumunu bildirdiyse editörde işaretlenir.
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
          errorRange,
          statementMarks: singleMark('error', errorMessage(error, 'Query execution failed.').slice(0, 500)),
          panel: 'messages',
        });

        // Hata transaction'ı etkilemiş olabilir (geri alındı, bağlantı koptu).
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

  /** Sorgunun tahmini planını getirir (sorgu çalıştırılmaz). */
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

        // Betik, sürücü iptal desteklemese de sonraki ifadeden önce durur.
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

  /** Manual transaction'ı commit eder ya da geri alır; oturum açık kalır. */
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
   * Sekmenin modunu değiştirir. Auto-commit'e geçerken oturum kapatılır
   * (bekleyen değişiklik varsa çağıran önce commit/rollback sormalıdır).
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
   * Sekmenin bağlantısını değiştirir; açık oturum kapatılır (bekleyen
   * değişiklik varsa çağıran önce sormalıdır).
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

  /** Manual sekmelerin oturum durumunu servisten yeniler (ör. bağlantı düzenlendi). */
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

  /** Silinen bağlantının tablo sekmelerini kapatır, sorgu sekmelerini ayırır. */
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
  }, []);

  // Aktif sekme kapandıysa ilk sekmeyi seç.
  const resolvedActiveId =
    tabs.find((tab) => tab.id === activeTabId)?.id ?? tabs[0]?.id ?? null;

  return {
    tabs,
    activeTabId: resolvedActiveId,
    setActiveTabId,
    updateTab,
    updateQueryTab,
    openQueryTab,
    openSavedQuery,
    openTableTab,
    openErTab,
    openCompareTab,
    openActivityTab,
    closeTab,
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
