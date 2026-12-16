import { useCallback, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Eraser,
  GitBranch,
  Loader2,
  Lock,
  MessageSquareText,
  Play,
  RefreshCw,
  Save,
  ScrollText,
  Square,
  Table2,
  Terminal,
  Undo2,
} from '../icons';
import type {
  CompletionMetadata,
  ConnectionProfile,
  DatabaseSchema,
  TableFilter,
} from '@tiger-database-studio/contracts';

import { isDirty, type QueryTab } from '../hooks/useWorkspaceTabs';
import { databases, isMongo } from '../lib/databases';
import { connectionSafety } from '../lib/environments';
import { lineAndColumn } from '../lib/errorLocation';
import { DEFAULT_LAYOUT, setLayout, useLayoutSizes } from '../lib/layout';
import { guessTableName } from '../lib/resultFormats';
import { formatShortcut } from '../lib/menu';
import { shortcutFor } from '../lib/shortcuts';
import { useAppSettings } from '../hooks/useSettings';
import type { TableReference } from '../lib/tableReference';
import DocumentTree from './DocumentTree';
import DocumentViewToggle from './DocumentViewToggle';
import { useDocumentView } from '../hooks/useDocumentView';
import EditableQueryResult from './EditableQueryResult';
import ExplainPlanView from './ExplainPlanView';
import ExportAllDialog from './ExportAllDialog';
import ExportMenu from './ExportMenu';
import ResizeHandle from './ResizeHandle';
import ResultGrid from './ResultGrid';
import ServerOutputPanel from './ServerOutputPanel';
import SqlEditor, { type CursorPosition, type SqlEditorHandle } from './SqlEditor';
import { stableComponent } from '../lib/latestCallbacks';
import { buildColumnInfo } from '../lib/columnInfo';

interface QueryTabViewProps {
  tab: QueryTab;
  connections: ConnectionProfile[];
  completion: CompletionMetadata | null;
  /** Schemas of the selected connection (undefined until loaded). */
  schemas: DatabaseSchema[] | undefined;
  schemasLoading: boolean;
  onLoadSchemas: () => void;
  onChange: (patch: Partial<QueryTab>) => void;
  /** Without sql the whole editor runs; offset: where sql starts in the editor. */
  onRun: (sql?: string, offset?: number) => void;
  onExplain: (sql?: string) => void;
  onCancel: () => void;
  onSave: () => void;
  onCursorChange: (position: CursorPosition) => void;
  /** Opens a Ctrl/Cmd+clicked table name in a table tab. */
  onOpenTable: (reference: TableReference) => Promise<string | null>;
  /** Opens records linked by a foreign key (from a result row) in a filtered table tab. */
  onOpenRelated: (schema: string, table: string, filters: TableFilter[]) => void;
  /** Connection selection (App asks first if a transaction is open). */
  onConnectionChange: (connectionId: string | null) => void;
  /** Switches between auto-commit and manual commit. */
  onManualCommitChange: (manual: boolean) => void;
  onCommit: () => void;
  onRollback: () => void;
}

/** Maximum statement results listed individually in the Messages tab (large scripts). */
const MAX_LISTED_SETS = 1000;

// The results do not depend on the editor text: typing re-renders the tab but
// not the result grid.
const ResultGridPane = stableComponent(ResultGrid);
const EditableResultPane = stableComponent(EditableQueryResult);

export default function QueryTabView({
  tab,
  connections,
  completion,
  schemas,
  schemasLoading,
  onLoadSchemas,
  onChange,
  onRun,
  onExplain,
  onCancel,
  onSave,
  onCursorChange,
  onOpenTable,
  onOpenRelated,
  onConnectionChange,
  onManualCommitChange,
  onCommit,
  onRollback,
}: QueryTabViewProps) {
  const connection = connections.find((item) => item.id === tab.connectionId);
  const { shortcuts } = useAppSettings();
  const result = tab.result;
  const safety = connectionSafety(connection);

  // When a script has several statements, each read result gets its own tab.
  const resultSets = result?.resultSets ?? null;
  const runningText = tab.progress
    ? `Running statement ${Math.min(tab.progress.done + 1, tab.progress.total).toLocaleString()} of ${tab.progress.total.toLocaleString()}…${
        tab.progress.failed ? ` (${tab.progress.failed.toLocaleString()} failed)` : ''
      }`
    : 'Running query…';
  const readSets = useMemo(
    () => (resultSets ?? []).flatMap((set, index) => (set.columns.length > 0 ? [index] : [])),
    [resultSets],
  );
  // The selection applies to the same result only; a new run returns to the last read result.
  const [pickedSet, setPickedSet] = useState<{ result: typeof result; index: number } | null>(null);
  const activeSet =
    pickedSet && pickedSet.result === result && readSets.includes(pickedSet.index)
      ? pickedSet.index
      : (readSets.at(-1) ?? null);
  /** Result shown in the grid, exports and the status bar. */
  const shown = resultSets && activeSet !== null ? resultSets[activeSet] : result;
  const shownColumnInfo = useMemo(
    () => (shown ? buildColumnInfo(shown.columns, shown.columnTypes) : undefined),
    [shown],
  );
  // MongoDB documents can also be shown as a tree.
  const [documentView, setDocumentView] = useDocumentView();
  const documentTree = isMongo(connection?.type) && documentView === 'tree';

  // Autocompletion looks up unqualified names in the selected schema first.
  const defaultSchemas = useMemo(() => [tab.schema], [tab.schema]);

  // Show the saved selection even before the list loads.
  const schemaOptions = useMemo(() => {
    const names = (schemas ?? []).map((schema) => schema.name);
    return tab.schema && !names.includes(tab.schema) ? [tab.schema, ...names] : names;
  }, [schemas, tab.schema]);

  const handleSqlChange = useCallback(
    (sql: string) => onChange({ sql }),
    [onChange],
  );

  const handleEditorRun = useCallback(
    (selected: string | null, offset?: number) => onRun(selected ?? undefined, offset),
    [onRun],
  );

  // The buttons act like the shortcuts: the selection, else the statement at the cursor.
  const editorRef = useRef<SqlEditorHandle>(null);
  // Splitter between the editor and the results (ratio shared by all tabs).
  const { resultsRatio } = useLayoutSizes();
  const splitRef = useRef<HTMLDivElement>(null);
  const resizeResults = (clientY: number) => {
    const box = splitRef.current?.getBoundingClientRect();
    if (box && box.height > 0) setLayout({ resultsRatio: (box.bottom - clientY) / box.height });
  };
  const [hasSelection, setHasSelection] = useState(false);
  const [searchSlot, setSearchSlot] = useState<HTMLDivElement | null>(null);
  const [exportAll, setExportAll] = useState<string | null>(null);
  const handleCursorChange = useCallback(
    (position: CursorPosition) => {
      setHasSelection(Boolean(position.selected));
      onCursorChange(position);
    },
    [onCursorChange],
  );
  // A file loaded into an empty editor names the tab (except for saved queries).
  const savedQueryId = tab.savedQueryId;
  const handleFileLoaded = useCallback(
    (name: string, replaced: boolean) => {
      if (replaced && !savedQueryId) onChange({ title: name });
    },
    [onChange, savedQueryId],
  );
  const runFromButton = () => {
    const target = editorRef.current?.runTarget();
    onRun(target?.text, target?.from ?? 0);
  };
  const runScriptFromButton = () => onRun(undefined);
  const explainFromButton = () => onExplain(editorRef.current?.runTarget()?.text);

  const handleEditorExplain = useCallback(
    (selected: string | null) => onExplain(selected ?? undefined),
    [onExplain],
  );

  // A statement-by-statement script stops between statements even if the driver cannot cancel.
  const canCancel = (connection ? databases[connection.type].supports.cancel : true) || Boolean(tab.progress);
  const canExplain = connection ? databases[connection.type].supports.explain : true;
  // Exporting all rows re-runs the query page by page in SQL; not available for MongoDB yet.
  const canExportAll = !isMongo(connection?.type);
  // Source table of the result for INSERT copies / exports (simple queries only).
  const resultTable = useMemo(
    // In a multi-statement script the source table is unknown.
    () => (resultSets || !canExportAll ? null : guessTableName(tab.lastRunSql)),
    [resultSets, canExportAll, tab.lastRunSql],
  );
  const canTransact = connection ? databases[connection.type].supports.transactions : true;

  const tx = tab.manualCommit ? tab.tx : null;
  const pending = Boolean(tx?.open && tx.pending);
  const pendingSince = tx?.pendingSince ? new Date(tx.pendingSince).toLocaleTimeString() : null;
  const txLocked = tab.running || tab.txBusy;

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Environment stripe: the current environment is always visible. */}
      {safety.info && (
        <div className="h-[3px] shrink-0" style={{ background: safety.info.color }} aria-hidden />
      )}

      {/* Connection toolbar */}
      <div className="h-12 shrink-0 flex items-center justify-between px-4 border-b border-(--c-292d36) bg-(--c-14171d)">
        <div className="flex min-w-0 items-center gap-2 overflow-hidden">
          <select
            value={tab.connectionId ?? ''}
            onChange={(event) => onConnectionChange(event.target.value || null)}
            aria-label="Connection"
            className="min-w-24 px-3 py-1.5 rounded border border-(--c-303541) bg-(--c-1c2029) text-xs text-gray-200 outline-none"
          >
            <option value="">Select connection</option>
            {connections.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name} ({item.type})
              </option>
            ))}
          </select>

          {connection && (
            <select
              value={tab.schema ?? ''}
              onFocus={() => {
                if (!schemas) onLoadSchemas();
              }}
              onMouseDown={() => {
                if (!schemas) onLoadSchemas();
              }}
              onChange={(event) => onChange({ schema: event.target.value || null })}
              aria-label="Default schema"
              title="Default schema: unqualified table names in this tab resolve to this schema"
              className="min-w-20 max-w-48 px-3 py-1.5 rounded border border-(--c-303541) bg-(--c-1c2029) text-xs text-gray-200 outline-none"
            >
              <option value="">
                {schemasLoading ? 'Loading schemas…' : 'Default schema'}
              </option>
              {schemaOptions.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          )}

          {safety.info && (
            <span
              className="shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-semibold tracking-wide"
              style={{ color: safety.info.color, background: `${safety.info.color}26` }}
              title={`${safety.info.label} environment`}
            >
              {safety.info.label.toUpperCase()}
            </span>
          )}

          {safety.readOnly && (
            <span
              className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-(--c-303541) px-1.5 py-0.5 text-[10px] text-(--c-9ca3af)"
              title="Read-only connection: only queries that read data can run"
            >
              <Lock size={10} />
              Read-only
            </span>
          )}

          {connection && (
            <div
              role="group"
              aria-label="Transaction mode"
              className="flex shrink-0 overflow-hidden rounded border border-(--c-303541) text-[11px]"
              title={
                canTransact
                  ? 'Auto-commit: every statement is saved immediately. Manual: changes stay in an open transaction until you commit or roll back (rolled back automatically after 60 minutes idle).'
                  : 'This database does not support transactions'
              }
            >
              {([false, true] as const).map((manual) => (
                <button
                  key={String(manual)}
                  type="button"
                  aria-pressed={tab.manualCommit === manual}
                  disabled={txLocked || (manual && !canTransact)}
                  onClick={() => onManualCommitChange(manual)}
                  className={`whitespace-nowrap px-2 py-1 disabled:opacity-50 ${
                    tab.manualCommit === manual
                      ? 'bg-(--c-292e39) text-gray-100'
                      : 'text-gray-500 hover:text-gray-300'
                  }`}
                >
                  {manual ? 'Manual' : 'Auto'}
                </button>
              ))}
            </div>
          )}

          {connection && tab.manualCommit && (
            <>
              <button
                type="button"
                onClick={onCommit}
                disabled={txLocked || !tx?.open}
                title="Commit the open transaction"
                className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded bg-emerald-600 px-2 py-1 text-[11px] font-medium text-[white] hover:bg-emerald-500 disabled:opacity-40"
              >
                {tab.txBusy ? <Loader2 size={11} className="animate-spin" /> : <Check size={11} />}
                Commit
              </button>
              <button
                type="button"
                onClick={onRollback}
                disabled={txLocked || !tx?.open}
                title="Roll back the open transaction"
                className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded border border-(--c-303541) px-2 py-1 text-[11px] text-gray-300 hover:bg-(--c-292e39) disabled:opacity-40"
              >
                <Undo2 size={11} />
                Rollback
              </button>
              {pending && (
                <span
                  className="shrink-0 whitespace-nowrap rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-400"
                  title={`Uncommitted changes${pendingSince ? ` since ${pendingSince}` : ''}. Other sessions do not see them, and locks may be held until you commit or roll back.`}
                >
                  {tx!.writeCount} pending
                </span>
              )}
            </>
          )}

          {tab.connectionId && !connection && (
            <span className="text-[11px] text-amber-400">
              Connection no longer exists
            </span>
          )}
        </div>

        <div className="ml-2 flex shrink-0 items-center gap-2">
          <span className="hidden xl:inline whitespace-nowrap text-[10px] text-gray-600 mr-1">
            {formatShortcut(shortcutFor('runQuery', shortcuts))} runs the statement at the cursor or the selection ·{' '}
            {formatShortcut(shortcutFor('runScript', shortcuts))} runs the script
          </span>

          {tab.running ? (
            <button
              type="button"
              onClick={onCancel}
              disabled={!canCancel}
              title={canCancel ? 'Cancel query' : 'Queries on this database cannot be cancelled'}
              className="flex items-center gap-2 px-3 py-1.5 rounded bg-red-600 hover:bg-red-500 disabled:opacity-50 text-[white] text-xs font-medium"
            >
              <Square size={11} fill="currentColor" />
              Cancel
            </button>
          ) : (
            <button
              type="button"
              onClick={runFromButton}
              title={`Run the selected SQL, or the statement at the cursor when nothing is selected (${formatShortcut(shortcutFor('runQuery', shortcuts))})`}
              className="flex items-center gap-2 whitespace-nowrap px-3 py-1.5 rounded bg-blue-600 hover:bg-blue-500 text-[white] text-xs font-medium"
            >
              <Play size={13} fill="currentColor" />
              {hasSelection ? 'Run Selection' : 'Run'}
            </button>
          )}

          {!tab.running && (
            <button
              type="button"
              onClick={runScriptFromButton}
              title={`Run the whole editor as a script (${formatShortcut(shortcutFor('runScript', shortcuts))})`}
              className="flex items-center gap-1.5 whitespace-nowrap px-2.5 py-1.5 rounded border border-(--c-303541) text-xs text-gray-300 hover:bg-(--c-292e39)"
            >
              <ScrollText size={13} />
              Run Script
            </button>
          )}

          <button
            type="button"
            onClick={explainFromButton}
            disabled={tab.explaining || !canExplain}
            title={
              canExplain
                ? 'Explain query plan (⌘/Ctrl + Shift + Enter)'
                : 'Query plans are not available for this database'
            }
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded border border-(--c-303541) text-xs text-gray-300 hover:bg-(--c-292e39) disabled:opacity-50"
          >
            {tab.explaining ? (
              <Loader2 size={13} className="animate-spin" />
            ) : (
              <GitBranch size={13} />
            )}
            Explain
          </button>

          <button
            type="button"
            onClick={() => onChange({ sql: '' })}
            className="p-2 rounded hover:bg-(--c-292e39) text-gray-400"
            title="Clear editor"
          >
            <Eraser size={15} />
          </button>

          <button
            type="button"
            onClick={onSave}
            className="relative p-2 rounded hover:bg-(--c-292e39) text-gray-400"
            title={tab.savedQueryId ? 'Save (⌘/Ctrl + S)' : 'Save as… (⌘/Ctrl + S)'}
          >
            <Save size={15} />
            {isDirty(tab) && (
              <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-amber-400" />
            )}
          </button>
        </div>
      </div>

      <div ref={splitRef} className="flex min-h-0 flex-1 flex-col">
      {/* SQL editor */}
      <section className="flex-1 min-h-[60px] min-w-0 flex bg-(--c-111318)">
        <SqlEditor
          value={tab.sql}
          onChange={handleSqlChange}
          databaseType={connection?.type ?? null}
          completion={completion}
          connectionId={connection ? connection.id : null}
          defaultSchemas={defaultSchemas}
          onRun={handleEditorRun}
          onExplain={handleEditorExplain}
          onSave={onSave}
          onOpenTable={onOpenTable}
          onCursorChange={handleCursorChange}
          editorRef={editorRef}
          errorRange={tab.errorRange}
          statementMarks={tab.statementMarks}
          onFileLoaded={handleFileLoaded}
        />
      </section>

      <ResizeHandle
        orientation="horizontal"
        label="Resize results"
        onResize={resizeResults}
        onStep={(delta) => {
          const height = splitRef.current?.getBoundingClientRect().height ?? 0;
          if (height > 0) setLayout({ resultsRatio: resultsRatio - delta / height });
        }}
        onReset={() => setLayout({ resultsRatio: DEFAULT_LAYOUT.resultsRatio })}
      />

      {/* Results */}
      <section
        style={{ height: `${resultsRatio * 100}%` }}
        className="min-h-[96px] flex flex-col border-t border-(--c-303541) bg-(--c-151820)"
      >
        <div className="h-11 shrink-0 flex items-center justify-between gap-4 px-4 border-b border-(--c-292d36)">
          <div className="flex shrink-0 items-center h-full gap-5">
            {(
              [
                ['results', 'Results', Table2],
                ['messages', 'Messages', Terminal],
                ['output', 'Output', MessageSquareText],
                ['plan', 'Plan', GitBranch],
              ] as const
            ).map(([panel, label, Icon]) => (
              <button
                key={panel}
                type="button"
                onClick={() => onChange({ panel })}
                className={`h-full flex items-center gap-2 text-xs border-b-2 ${
                  tab.panel === panel
                    ? 'border-blue-500 text-white'
                    : 'border-transparent text-gray-500'
                }`}
              >
                <Icon size={14} />
                {label}
                {panel === 'messages' && tab.error && (
                  <span className="h-1.5 w-1.5 rounded-full bg-red-500" />
                )}
                {panel === 'output' && tab.output.length > 0 && (
                  <span
                    className={`rounded-full px-1.5 text-[10px] leading-4 ${
                      tab.output.some((message) => message.level === 'warning')
                        ? 'bg-amber-500/20 text-amber-300'
                        : 'bg-(--c-292e39) text-gray-300'
                    }`}
                  >
                    {tab.output.length > 999 ? '999+' : tab.output.length}
                  </span>
                )}
              </button>
            ))}
          </div>

          <div className="flex min-w-0 items-center gap-3 text-gray-500">
            {/* The result search bar is rendered here (ResultGrid searchTarget). */}
            <div ref={setSearchSlot} className={`flex min-w-0 items-center ${documentTree ? 'hidden' : ''}`} />
            {isMongo(connection?.type) && tab.panel === 'results' && (
              <DocumentViewToggle view={documentView} onChange={setDocumentView} />
            )}
            <button
              type="button"
              title="Run last query again"
              disabled={!tab.lastRunSql || tab.running}
              onClick={() => onRun(tab.lastRunSql ?? undefined)}
              className="hover:text-white disabled:opacity-40 disabled:hover:text-inherit"
            >
              <RefreshCw size={14} />
            </button>

            <ExportMenu
              fileBaseName={tab.title.replace(/\.sql$/, '') || 'result'}
              columns={shown?.columns ?? []}
              rows={shown?.rows ?? []}
              disabled={!shown || shown.columns.length === 0}
              tableName={resultTable}
              databaseType={connection?.type ?? null}
              {...(!resultSets &&
                canExportAll &&
                tab.lastRunSql &&
                tab.connectionId &&
                shown &&
                shown.columns.length > 0 && {
                  onExportAll: () => setExportAll(tab.lastRunSql),
                })}
            />
          </div>
        </div>

        {tab.panel === 'output' ? (
          <ServerOutputPanel
            messages={tab.output}
            running={tab.running}
            script={tab.output.some((message) => message.statement !== undefined)}
            onClear={() => onChange({ output: [] })}
          />
        ) : tab.panel === 'plan' ? (
          <div className="relative flex-1 min-h-0">
            {tab.explaining ? (
              <div className="flex h-full items-center justify-center gap-2 text-xs text-gray-400">
                <Loader2 size={14} className="animate-spin" />
                Loading query plan…
              </div>
            ) : tab.planError ? (
              <div className="p-4 text-xs text-red-400 whitespace-pre-wrap">
                <div className="mb-2 font-semibold">Could not explain query</div>
                {tab.planError}
              </div>
            ) : tab.plan ? (
              <ExplainPlanView plan={tab.plan} />
            ) : (
              <div className="flex h-full items-center justify-center text-xs text-gray-600">
                Click Explain to see how the database would run this query.
              </div>
            )}
          </div>
        ) : tab.panel === 'results' ? (
          <div className="relative flex-1 overflow-auto">
            {tab.running && (
              <div className="absolute inset-0 z-20 flex items-center justify-center bg-(--c-151820)/70 text-xs text-gray-400">
                <Loader2 size={16} className="mr-2 animate-spin" />
                {runningText}
              </div>
            )}

            {shown && shown.columns.length > 0 ? (
              <div className="flex h-full min-h-0 flex-col">
                {readSets.length > 1 && (
                  <div
                    role="tablist"
                    aria-label="Result sets"
                    className="flex h-7 shrink-0 items-center gap-1 overflow-x-auto border-b border-(--c-292d36) bg-(--c-14171d) px-2"
                  >
                    {readSets.map((index, position) => (
                      <button
                        key={index}
                        type="button"
                        role="tab"
                        aria-selected={index === activeSet}
                        onClick={() => setPickedSet({ result, index })}
                        title={`Statement ${index + 1} of ${resultSets!.length}`}
                        className={`flex h-5 shrink-0 items-center gap-1.5 rounded px-2 text-[11px] ${
                          index === activeSet
                            ? 'bg-(--c-252b36) text-white'
                            : 'text-gray-500 hover:text-gray-200'
                        }`}
                      >
                        Result {position + 1}
                        <span className="tabular-nums text-gray-500">
                          {resultSets![index].rowCount.toLocaleString()}
                          {resultSets![index].truncated && '+'}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
                {/* A single result is shown as a tree by the editable pane below (edited in place). */}
                {documentTree && resultSets && (
                  <div className="min-h-0 flex-1">
                    <DocumentTree
                      key={activeSet ?? 'single'}
                      rows={shown.rows}
                      valueTypes={shown.valueTypes ?? null}
                    />
                  </div>
                )}
                {/* Kept mounted in tree view so pending edits survive the switch. */}
                <div className={`min-h-0 flex-1 ${documentTree && resultSets ? 'hidden' : ''}`}>
                  {resultSets ? (
                    <ResultGridPane
                      key={activeSet ?? 'single'}
                      columns={shown.columns}
                      rows={shown.rows}
                      searchable
                      searchTarget={searchSlot}
                      tableName={resultTable}
                      databaseType={connection?.type ?? null}
                      columnInfo={shownColumnInfo}
                    />
                  ) : (
                    // A single-table result can be edited in place (without writing SQL).
                    <EditableResultPane
                      columns={shown.columns}
                      rows={shown.rows}
                      sql={tab.lastRunSql}
                      tableName={resultTable}
                      connection={connection}
                      schema={tab.schema}
                      completion={completion?.connectionId === tab.connectionId ? completion : null}
                      blockedReason={
                        tab.running
                          ? 'a query is running'
                          : pending
                            ? 'commit or roll back the open transaction first'
                            : null
                      }
                      searchTarget={searchSlot}
                      onRowsChange={(rows) => result && onChange({ result: { ...result, rows } })}
                      onOpenRelated={onOpenRelated}
                      treeView={documentTree}
                      valueTypes={shown.valueTypes ?? null}
                      columnTypes={shown.columnTypes ?? null}
                    />
                  )}
                </div>
              </div>
            ) : result && !tab.error ? (
              <div className="p-6 text-center">
                <CheckCircle2
                  size={24}
                  className={`mx-auto mb-2 ${result.success ? 'text-emerald-500' : 'text-amber-400'}`}
                />
                <p className="text-sm text-gray-300">
                  {result.success ? 'Query executed successfully.' : 'Stopped before the end of the script.'}
                </p>
                <p className="mt-1 text-xs text-gray-500">
                  {result.rowCount} row(s) affected.
                </p>
              </div>
            ) : tab.error ? (
              <div className="flex h-full items-center justify-center gap-2 text-xs text-red-400">
                <AlertTriangle size={14} />
                Query failed — see Messages.
              </div>
            ) : (
              <div className="flex h-full items-center justify-center text-xs text-gray-600">
                Run a query to see results.
              </div>
            )}
          </div>
        ) : (
          <div className="flex-1 overflow-auto p-4 text-xs">
            {tab.notice && (
              <div className="mb-3 text-amber-400">{tab.notice}</div>
            )}
            {!tab.running && tab.output.length > 0 && (
              <button
                type="button"
                onClick={() => onChange({ panel: 'output' })}
                className="mb-3 block text-sky-400 hover:underline"
              >
                The server sent {tab.output.length.toLocaleString()} message{tab.output.length === 1 ? '' : 's'} — see Output
              </button>
            )}

            {tab.running ? (
              <div className="flex items-center gap-2 text-gray-400">
                <Loader2 size={13} className="animate-spin" />
                {runningText}
              </div>
            ) : tab.error || result ? (
              <>
                {tab.error && (
                <div className="text-red-400 whitespace-pre-wrap">
                  <div className="mb-2 font-semibold">Query execution failed</div>
                  {tab.error}
                  {tab.errorRange && (
                    <button
                      type="button"
                      onClick={() => editorRef.current?.reveal(tab.errorRange!.from, tab.errorRange!.to)}
                      className="mt-3 block rounded border border-red-500/30 px-2 py-1 text-[11px] text-red-300 hover:bg-red-500/10"
                    >
                      {(() => {
                        const { line, column } = lineAndColumn(tab.sql, tab.errorRange.from);
                        return `Show in editor · line ${line}, column ${column}`;
                      })()}
                    </button>
                  )}
                </div>
                )}
                {result && (
                <div
                  className={
                    tab.error ? 'mt-4 text-gray-300' : result.success ? 'text-emerald-400' : 'text-amber-400'
                  }
                >
                  <div className="mb-2 font-semibold">
                    {tab.error ? 'Executed statements' : result.success ? 'Query executed successfully' : 'Stopped'}
                  </div>
                  <div className="text-gray-400">Rows: {result.rowCount}</div>
                  <div className="text-gray-400">
                    Duration: {result.durationMs} ms
                  </div>
                  {resultSets ? (
                    <>
                      {resultSets.length > MAX_LISTED_SETS && (
                        <div className="text-gray-400">
                          Statements: {resultSets.length.toLocaleString()} ·{' '}
                          {resultSets
                            .reduce((sum, set) => sum + (set.columns.length > 0 ? 0 : set.rowCount), 0)
                            .toLocaleString()}{' '}
                          row(s) affected in total
                        </div>
                      )}
                      <ol className="mt-2 space-y-0.5 text-gray-400">
                        {resultSets.slice(0, MAX_LISTED_SETS).map((set, index) => (
                          <li key={index} className={set.error ? 'text-red-400' : undefined}>
                            {connection?.type === 'mssql' ? 'Result' : 'Statement'} {index + 1}:{' '}
                            {set.error
                              ? `failed — ${set.error.split('\n')[0]}`
                              : set.columns.length > 0
                                ? `${set.rowCount.toLocaleString()} row(s) returned${set.truncated ? ' (truncated)' : ''}`
                                : `${set.rowCount.toLocaleString()} row(s) affected`}
                          </li>
                        ))}
                        {resultSets.length > MAX_LISTED_SETS && (
                          <li className="text-gray-500">
                            … {(resultSets.length - MAX_LISTED_SETS).toLocaleString()} more not listed
                          </li>
                        )}
                      </ol>
                    </>
                  ) : (
                    result.statementCount !== null &&
                    result.statementCount > 1 && (
                      <div className="text-gray-400">
                        Statements: {result.statementCount} (showing result of
                        the last one)
                      </div>
                    )
                  )}
                  {result.truncated && (
                    <div className="mt-2 text-amber-400">
                      Result truncated to the first {result.rowCount} rows. Change
                      the limit in Settings.
                    </div>
                  )}
                </div>
                )}
              </>
            ) : (
              <span className="text-gray-500">No query has been run yet.</span>
            )}
          </div>
        )}

        <div className="h-8 shrink-0 px-4 flex items-center justify-between border-t border-(--c-292d36) text-[10px] text-gray-500">
          <div className="flex items-center gap-4">
            <span className="flex items-center gap-1.5">
              {tab.running ? (
                <Loader2 size={12} className="animate-spin text-blue-400" />
              ) : tab.error ? (
                <AlertTriangle size={12} className="text-red-400" />
              ) : (
                <CheckCircle2 size={12} className="text-emerald-500" />
              )}
              {tab.running
                ? tab.progress
                  ? `Running ${tab.progress.done.toLocaleString()} / ${tab.progress.total.toLocaleString()}`
                  : 'Running'
                : tab.error
                  ? 'Error'
                  : 'Ready'}
            </span>
            <span>{shown ? `${shown.rowCount} rows` : '0 rows'}</span>
            {shown?.truncated && (
              <span className="text-amber-400">
                Limited to first {shown.rowCount} rows
                {!resultSets && canExportAll && tab.lastRunSql && tab.connectionId && (
                  <>
                    {' · '}
                    <button
                      type="button"
                      onClick={() => setExportAll(tab.lastRunSql)}
                      className="underline decoration-dotted hover:text-amber-300"
                    >
                      export all rows
                    </button>
                  </>
                )}
              </span>
            )}
            {result && <span>{result.durationMs} ms</span>}
          </div>
          <span className="flex items-center gap-2">
            {safety.info && (
              <span className="font-semibold" style={{ color: safety.info.color }}>
                {safety.info.label}
              </span>
            )}
            {safety.readOnly && <span>read-only</span>}
            {connection && tab.manualCommit && (
              <span
                className={pending ? 'font-semibold text-amber-400' : undefined}
                title="Manual commit: changes are kept in a transaction until you commit. Idle transactions are rolled back after 60 minutes."
              >
                {pending
                  ? `Transaction open · ${tx!.writeCount} uncommitted${pendingSince ? ` since ${pendingSince}` : ''}`
                  : 'Manual commit'}
              </span>
            )}
            <span>{connection ? connection.type : 'SQL'}</span>
          </span>
        </div>
      </section>
      </div>
      {exportAll && tab.connectionId && (
        <ExportAllDialog
          connectionId={tab.connectionId}
          source={{ sql: exportAll, schema: tab.schema }}
          fileBaseName={tab.title.replace(/\.sql$/, '') || 'result'}
          tableName={resultTable}
          databaseType={connection?.type ?? null}
          onClose={() => setExportAll(null)}
        />
      )}
    </div>
  );
}
