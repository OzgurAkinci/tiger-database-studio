
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type Ref,
} from 'react';
import { basicSetup } from 'codemirror';
import {
  Decoration,
  EditorView,
  gutter,
  GutterMarker,
  keymap,
  ViewPlugin,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view';
import {
  ChangeSet,
  Compartment,
  EditorSelection,
  EditorState,
  Prec,
  RangeSet,
  RangeSetBuilder,
  StateEffect,
  StateField,
} from '@codemirror/state';
import { defaultHighlightStyle, HighlightStyle, indentUnit, syntaxHighlighting, syntaxTree } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { indentLess, indentMore, toggleComment } from '@codemirror/commands';
import {
  MariaSQL,
  MSSQL,
  MySQL,
  PLSQL,
  PostgreSQL,
  SQLite,
  StandardSQL,
  sql,
} from '@codemirror/lang-sql';
import { javascript, javascriptLanguage } from '@codemirror/lang-javascript';
import {
  autocompletion,
  snippet,
  snippetCompletion,
  type CompletionSource,
} from '@codemirror/autocomplete';
import { oneDark, oneDarkTheme } from '@codemirror/theme-one-dark';
import type { CompletionMetadata, DatabaseType } from '@tiger-database-studio/contracts';

import { useAppSettings } from '../hooks/useSettings';
import { mongoCompletionSource } from '../lib/sql-completion/mongoSource';
import type { MenuEntry } from '../lib/menu';
import type { EditorSettings, FormatSettings } from '../lib/settings';
import { codeMirrorKey, shortcutFor, type ShortcutOverrides } from '../lib/shortcuts';
import { findSnippet, snippetPreview, type Snippet } from '../lib/snippets';
import { findParameters } from '../lib/queryParameters';
import { findWidget } from '../lib/editorSearch';
import {
  connectionMetadata,
  sqlCompletionSource,
  type SqlCompletionEnv,
} from '../lib/sql-completion';
import { aliasTarget, tableReferenceAt, type TableReference } from '../lib/tableReference';
import { formatSql } from '../lib/sqlFormat';
import { hasFiles, pickSqlFile, readSqlFile } from '../lib/sqlFile';
import type { StatementMarks, StatementStatus } from '../lib/scriptRun';
import { statementAt } from '../lib/sqlStatements';
import { isDarkTheme, useTheme, type ResolvedTheme } from '../lib/theme';
import ContextMenu from './ContextMenu';

export interface CursorPosition {
  line: number;
  column: number;
  /** Number of selected characters (0 without a selection). */
  selected?: number;
}

/** Editor operations used from outside (e.g. the Run button). */
export interface SqlEditorHandle {
  /**
   * What Run and Explain act on: the selection, else the statement at the
   * cursor, with its start position in the editor; null when the whole editor runs.
   */
  runTarget: () => RunTarget | null;
  focus: () => void;
  /** Moves the cursor to a position and scrolls it into view (e.g. an error position). */
  reveal: (from: number, to?: number) => void;
}

/** Error range underlined in the editor. */
export interface EditorErrorRange {
  from: number;
  to: number;
  message?: string;
}

const setErrorRange = StateEffect.define<EditorErrorRange | null>();

const errorMark = Decoration.mark({ class: 'cm-sql-error' });

/** Error range: its position follows text changes; it is removed when edited. */
const errorField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setErrorRange)) {
        const range = effect.value;
        const length = transaction.state.doc.length;
        if (!range || length === 0) return Decoration.none;
        const from = Math.min(range.from, length - 1);
        const to = Math.min(Math.max(range.to, from + 1), length);
        return Decoration.set([
          errorMark.range(from, to),
          Decoration.line({ class: 'cm-sql-error-line' }).range(transaction.state.doc.lineAt(from).from),
        ], true);
      }
    }
    if (!transaction.docChanged || value.size === 0) return value;

    let touched = false;
    value.between(0, transaction.startState.doc.length, (from, to, decoration) => {
      if (decoration.spec.class !== 'cm-sql-error') return;
      transaction.changes.iterChangedRanges((changeFrom, changeTo) => {
        if (changeFrom <= to && changeTo >= from) touched = true;
      });
    });
    return touched ? Decoration.none : value.map(transaction.changes);
  },
  provide: (field) => EditorView.decorations.from(field),
});

// ---------------------------------------------------------------------------
// Statement states (✓ / ✗ in the gutter while a script runs statement by statement)
// ---------------------------------------------------------------------------

const STATUS_RANK: Record<StatementStatus, number> = { ok: 0, rolledBack: 1, running: 2, error: 3 };
const STATUS_GLYPH: Record<StatementStatus, string> = { ok: '✓', rolledBack: '↺', running: '▸', error: '✕' };

class StatementMarker extends GutterMarker {
  readonly status: StatementStatus;
  readonly detail: string;
  /** When lines are inserted before a statement, its marker moves down with it. */
  override startSide = 1;

  constructor(status: StatementStatus, detail: string) {
    super();
    this.status = status;
    this.detail = detail;
  }

  eq(other: GutterMarker): boolean {
    return other instanceof StatementMarker && other.status === this.status && other.detail === this.detail;
  }

  toDOM(): Node {
    const element = document.createElement('span');
    element.className = `cm-stmt-mark cm-stmt-${this.status}`;
    element.textContent = STATUS_GLYPH[this.status];
    if (this.detail) element.title = this.detail;
    return element;
  }
}

const setStatementMarks = StateEffect.define<StatementMarks | null>();

interface StatementMarksState {
  epoch: string | null;
  /**
   * Changes made since the text the markers belong to: markers arriving while
   * a run is in progress are mapped through them. null: the text did not match.
   */
  since: ChangeSet | null;
  /** Ranges from line start to statement end; one marker per line. */
  set: RangeSet<StatementMarker>;
}

/**
 * Does the change modify the statement's text? Inserting lines right before a
 * statement (Enter) does not; the marker only moves.
 */
function editsRange(changes: ChangeSet, from: number, to: number): boolean {
  let hit = false;
  changes.iterChanges((changeFrom, changeTo, _fromB, _toB, inserted) => {
    if (hit) return;
    if (changeFrom === changeTo) {
      hit =
        (changeFrom > from && changeFrom < to) ||
        (changeFrom === from && inserted.sliceString(inserted.length - 1) !== '\n');
    } else {
      hit = changeFrom < to && changeTo > from;
    }
  });
  return hit;
}

function buildStatementMarks(state: EditorState, marks: StatementMarks, since: ChangeSet): RangeSet<StatementMarker> {
  const builder = new RangeSetBuilder<StatementMarker>();
  const doc = state.doc;
  let line = -1;
  let lineTo = -1;
  let status: StatementStatus | null = null;
  let details: string[] = [];

  const flush = () => {
    if (status !== null) builder.add(line, Math.max(line, lineTo), new StatementMarker(status, details.join('\n')));
    status = null;
    details = [];
  };

  for (const item of marks.items) {
    if (editsRange(since, item.from, item.to)) continue; // the statement was edited
    const from = Math.min(since.mapPos(item.from, 1), doc.length);
    const to = Math.min(since.mapPos(item.to, -1), doc.length);
    const start = doc.lineAt(from).from;
    if (start !== line) {
      flush();
      line = start;
      lineTo = to;
    }
    lineTo = Math.max(lineTo, to);
    if (status === null || STATUS_RANK[item.status] > STATUS_RANK[status]) status = item.status;
    if (item.detail && details.length < 5) details.push(item.detail);
  }
  flush();
  return builder.finish();
}

const statementMarksField = StateField.define<StatementMarksState>({
  create: () => ({ epoch: null, since: null, set: RangeSet.empty }),
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (!effect.is(setStatementMarks)) continue;
      const marks = effect.value;
      const state = transaction.state;
      if (!marks) return { epoch: null, since: null, set: RangeSet.empty };

      let since = value.epoch === marks.epoch ? value.since : null;
      if (value.epoch !== marks.epoch) {
        // New run (or the editor was reopened): valid if the text matches.
        since = state.doc.toString() === marks.sql ? ChangeSet.empty(state.doc.length) : null;
      }
      return {
        epoch: marks.epoch,
        since,
        set: since ? buildStatementMarks(state, marks, since) : RangeSet.empty,
      };
    }

    if (!transaction.docChanged) return value;

    const since = value.since?.compose(transaction.changes) ?? null;
    if (value.set.size === 0) return { ...value, since };

    // Markers of edited statements are removed; others move with the text.
    const changes = transaction.changes;
    let first = -1;
    let last = -1;
    changes.iterChangedRanges((from, to) => {
      if (first < 0) first = from;
      last = to;
    });
    const set = value.set
      .update({
        filter: (from, to) => !editsRange(changes, from, to),
        filterFrom: first,
        filterTo: last,
      })
      .map(changes);
    return { ...value, since, set };
  },
});

const statementGutter = [
  statementMarksField,
  gutter({
    class: 'cm-stmt-gutter',
    markers: (view) => view.state.field(statementMarksField).set,
    initialSpacer: () => new StatementMarker('ok', ''),
    domEventHandlers: {
      // Clicking a marker selects the statement.
      mousedown: (view, line) => {
        const found: number[] = [];
        view.state.field(statementMarksField).set.between(line.from, line.from, (from, to) => {
          if (from === line.from) found.push(from, to);
        });
        if (found.length === 0) return false;
        const [from, to] = found;
        view.dispatch({ selection: EditorSelection.range(from, to), scrollIntoView: true });
        view.focus();
        return true;
      },
    },
  }),
];

interface SqlEditorProps {
  value: string;
  onChange: (value: string) => void;
  /** Connection type; determines syntax highlighting and keywords. */
  databaseType?: DatabaseType | null;
  /** Connection summary: default schema and schema → table hints. */
  completion?: CompletionMetadata | null;
  /** Connection from which autocompletion requests schemas, tables and columns. */
  connectionId?: string | null;
  /**
   * Schemas searched for unqualified table names (e.g. the tab's default
   * schema); the connection's default is tried next.
   */
  defaultSchemas?: Array<string | null | undefined>;
  /**
   * Cmd/Ctrl+Enter: runs the selected text, or the statement at the cursor
   * without a selection; null: the whole editor (Run Script).
   * offset: start of the text in the editor (for marking the error position).
   */
  onRun?: (selectedSql: string | null, offset?: number) => void;
  /** Cmd/Ctrl+Shift+Enter: query plan (EXPLAIN). */
  onExplain?: (selectedSql: string | null) => void;
  /** Cmd/Ctrl+S. */
  onSave?: () => void;
  /**
   * Opens a Ctrl/Cmd+clicked table name. A returned error/warning text is shown
   * as a notice in the editor.
   */
  onOpenTable?: (reference: TableReference) => Promise<string | null>;
  onCursorChange?: (position: CursorPosition) => void;
  autoFocus?: boolean;
  editorRef?: Ref<SqlEditorHandle>;
  /** Error position of the last run (range in the editor text). */
  errorRange?: EditorErrorRange | null;
  /** States of a script running statement by statement (gutter). */
  statementMarks?: StatementMarks | null;
  /**
   * An SQL file was loaded into the editor (drop or "Insert SQL File…").
   * `replaced`: the editor was empty and the file became its whole content (the tab name may change).
   */
  onFileLoaded?: (name: string, replaced: boolean) => void;
}

/**
 * Loads a file into the editor after detecting its encoding: it becomes the
 * whole content if the editor is empty, otherwise it is inserted at `at` (drop
 * position or selection).
 */
async function loadFileInto(
  view: EditorView,
  file: File,
  at: { from: number; to: number } | null,
  setNotice: (message: string) => void,
  onLoaded?: (name: string, replaced: boolean) => void,
): Promise<void> {
  let loaded;
  try {
    loaded = await readSqlFile(file);
  } catch (error) {
    setNotice(error instanceof Error ? error.message : 'The file could not be opened.');
    return;
  }

  const doc = view.state.doc;
  const replaced = doc.length === 0 || (doc.length < 10_000 && !doc.toString().trim());
  const range = at ?? view.state.selection.main;
  const from = replaced ? 0 : Math.min(range.from, doc.length);
  const to = replaced ? doc.length : Math.min(Math.max(range.to, from), doc.length);

  view.dispatch({
    changes: { from, to, insert: loaded.text },
    selection: EditorSelection.cursor(replaced ? 0 : from + loaded.text.length),
    scrollIntoView: true,
    userEvent: 'input.drop',
  });
  view.focus();

  if (!loaded.encoding.startsWith('UTF-8')) setNotice(`${loaded.name} was read as ${loaded.encoding}.`);
  onLoaded?.(loaded.name, replaced);
}

const dialects: Record<Exclude<DatabaseType, 'mongodb'>, typeof StandardSQL> = {
  postgresql: PostgreSQL,
  mysql: MySQL,
  mariadb: MariaSQL,
  sqlite: SQLite,
  mssql: MSSQL,
  clickhouse: StandardSQL,
  oracle: PLSQL,
  // There is no dedicated CodeMirror dialect for Db2.
  db2i: StandardSQL,
  db2: StandardSQL,
};

/**
 * Syntax and keyword completion come from lang-sql; schema, table and column
 * suggestions come from our context-aware source (lib/sql-completion).
 */
function languageExtension(
  databaseType: DatabaseType | null | undefined,
  objects: CompletionSource,
  snippets: CompletionSource,
  mongo: CompletionSource,
) {
  // MongoDB: mongosh commands are JavaScript; SQL completion does not apply.
  if (databaseType === 'mongodb') {
    return [javascript(), javascriptLanguage.data.of({ autocomplete: mongo })];
  }
  const dialect = databaseType ? dialects[databaseType] : StandardSQL;
  return [
    sql({ dialect }),
    dialect.language.data.of({ autocomplete: objects }),
    dialect.language.data.of({ autocomplete: snippets }),
  ];
}

/** Highlighting for read-only code (DDL, definitions): mongosh for MongoDB, otherwise SQL. */
function readOnlyLanguage(databaseType: DatabaseType | null | undefined) {
  if (databaseType === 'mongodb') return javascript();
  return sql({ dialect: databaseType ? dialects[databaseType] : StandardSQL });
}

/** Snippets in the suggestion list (once the start of a trigger is typed). */
function snippetSource(getSnippets: () => Snippet[]): CompletionSource {
  return (context) => {
    const word = context.matchBefore(/[A-Za-z_]\w*/);
    if (!word || (word.from === word.to && !context.explicit)) return null;
    const prefix = word.text.toLowerCase();
    const options = getSnippets()
      .filter((item) => item.trigger.toLowerCase().startsWith(prefix))
      .map((item) =>
        snippetCompletion(item.body, {
          label: item.trigger,
          detail: item.description || snippetPreview(item.body).split('\n')[0],
          info: snippetPreview(item.body),
          type: 'text',
          boost: -1,
        }),
      );
    return options.length ? { from: word.from, options, validFor: /^\w*$/ } : null;
  };
}

/**
 * Indents the selected lines; with only cursors, inserts spaces up to the next
 * indent stop (or the indent unit when it is a tab).
 */
function indentLineOrSelection(view: EditorView): boolean {
  const { state } = view;
  if (state.readOnly) return false;
  if (state.selection.ranges.some((range) => !range.empty)) return indentMore(view);

  const unit = state.facet(indentUnit);
  view.dispatch({
    ...state.changeByRange((range) => {
      const column = range.from - state.doc.lineAt(range.from).from;
      const insert = unit === '\t' ? unit : ' '.repeat(unit.length - (column % unit.length));
      return {
        changes: { from: range.from, insert },
        range: EditorSelection.cursor(range.from + insert.length),
      };
    }),
    scrollIntoView: true,
    userEvent: 'input.indent',
  });
  return true;
}

/** Tab: expands the word before the cursor if it is a snippet trigger. */
function expandSnippet(view: EditorView, snippets: Snippet[]): boolean {
  const selection = view.state.selection.main;
  if (!selection.empty || view.state.selection.ranges.length > 1) return false;
  const line = view.state.doc.lineAt(selection.head);
  const before = line.text.slice(0, selection.head - line.from);
  const word = /[A-Za-z_]\w*$/.exec(before)?.[0];
  if (!word) return false;
  // The cursor must be at the end of the word, not inside it.
  const after = line.text.slice(selection.head - line.from, selection.head - line.from + 1);
  if (/\w/.test(after)) return false;
  const match = findSnippet(snippets, word);
  if (!match) return false;
  snippet(match.body)(view, null, selection.head - word.length, selection.head);
  return true;
}

const editorThemeSpec = {
  '&': {
    height: '100%',
    backgroundColor: 'var(--c-111318)',
    color: 'var(--c-d5d8df)',
    fontSize: 'var(--app-editor-font-size, 13px)',
  },
  '.cm-scroller': {
    overflow: 'auto',
    fontFamily: 'var(--app-font-editor, monospace)',
    lineHeight: 'var(--app-editor-line-height, 1.8)',
    fontVariantLigatures: 'var(--app-editor-ligatures, none)',
  },
  // The suggestion list and tooltips use the editor font too.
  '.cm-tooltip.cm-tooltip-autocomplete > ul': {
    fontFamily: 'var(--app-font-editor, monospace)',
  },
  '.cm-sql-error': {
    textDecoration: 'underline wavy #ef4444',
    textDecorationSkipInk: 'none',
    textUnderlineOffset: '3px',
    backgroundColor: 'rgba(239, 68, 68, 0.12)',
  },
  '.cm-sql-error-line': {
    backgroundColor: 'rgba(239, 68, 68, 0.06)',
  },
  '.cm-stmt-gutter .cm-gutterElement': {
    width: '14px',
    padding: '0 2px',
    textAlign: 'center',
    cursor: 'pointer',
  },
  '.cm-stmt-mark': { fontSize: '11px', fontWeight: '700', lineHeight: 'inherit' },
  '.cm-stmt-ok': { color: '#22c55e' },
  '.cm-stmt-error': { color: '#ef4444' },
  '.cm-stmt-rolledBack': { color: '#f59e0b' },
  '.cm-stmt-running': { color: '#38bdf8', animation: 'cm-stmt-pulse 1s ease-in-out infinite' },
  '@keyframes cm-stmt-pulse': { '0%, 100%': { opacity: '1' }, '50%': { opacity: '0.25' } },
  '.cm-gutters': {
    backgroundColor: 'var(--c-111318)',
    color: 'var(--c-626b7a)',
    border: 'none',
    borderRight: '1px solid var(--c-252a33)',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'var(--c-202530)',
  },
  '.cm-activeLine': {
    backgroundColor: 'var(--c-active-line)',
  },
  '.cm-cursor': {
    borderLeftColor: 'var(--c-60a5fa)',
  },
  '.cm-selectionBackground, ::selection': {
    backgroundColor: 'var(--c-264f78) !important',
  },
  '.cm-tooltip': {
    backgroundColor: 'var(--c-202530)',
    border: '1px solid var(--c-343a46)',
    // An open suggestion list must not stay above dialogs (z-50).
    zIndex: '40',
  },
  '.cm-tooltip-autocomplete ul li[aria-selected]': {
    backgroundColor: 'var(--c-334155)',
  },
  '.cm-table-link': {
    textDecoration: 'underline',
    textUnderlineOffset: '2px',
    color: 'var(--c-60a5fa)',
    cursor: 'pointer',
  },
};

/** Ctrl (Windows/Linux) or Cmd (macOS). */
const isLinkModifier = (event: MouseEvent | KeyboardEvent) => event.ctrlKey || event.metaKey;

/** Table names are not looked up in strings, comments or keywords. */
const NOT_A_NAME = /String|Comment|Keyword|Number|Bool|Null|Operator|Punctuation|Bracket/;

function referenceAt(state: EditorState, pos: number): TableReference | null {
  const line = state.doc.lineAt(pos);
  const reference = tableReferenceAt(line.text, pos - line.from, line.from);
  if (!reference) return null;

  // Syntax node at the name's first character: a name unless it is a keyword, string, comment…
  const node = syntaxTree(state).resolveInner(reference.from, 1);
  if (NOT_A_NAME.test(node.name)) return null;

  // `u` in `u.name` or `FROM users u`: the alias's table.
  const alias = reference.schema ? null : aliasTarget(state.doc.toString(), reference.name);
  return { ...reference, alias };
}

const tableLinkMark = Decoration.mark({ class: 'cm-table-link' });

/**
 * Shows the table name under the mouse as a link while Ctrl/Cmd is held.
 */
const paramMark = Decoration.mark({ class: 'cm-sql-param' });

/** Parameters are not highlighted in texts larger than this (the whole text is scanned on every keystroke). */
const MAX_PARAM_SCAN = 200_000;

function parameterDecorations(state: EditorState, databaseType: DatabaseType | null): DecorationSet {
  const text = state.doc.toString();
  if (text.length > MAX_PARAM_SCAN || !/[:?]/.test(text)) return Decoration.none;
  const ranges = findParameters(text, databaseType)
    .flatMap((parameter) => parameter.ranges)
    .sort((a, b) => a.from - b.from)
    .map((range) => paramMark.range(range.from, range.to));
  return Decoration.set(ranges);
}

/**
 * Highlights `:name` and `?` parameters using the same rules as the values
 * prompted on execution (strings, comments and `::` are skipped).
 */
function parameterHighlighter(databaseType: DatabaseType | null, enabled: boolean) {
  if (!enabled) return [];
  return ViewPlugin.fromClass(
      class {
        decorations: DecorationSet;
        constructor(view: EditorView) {
          this.decorations = parameterDecorations(view.state, databaseType);
        }
        update(update: ViewUpdate) {
          if (update.docChanged) this.decorations = parameterDecorations(update.state, databaseType);
        }
      },
      { decorations: (plugin) => plugin.decorations },
    );
}

const tableLinkHover = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet = Decoration.none;
    mouse: { x: number; y: number } | null = null;
    modifier = false;
    readonly view: EditorView;

    constructor(view: EditorView) {
      this.view = view;
    }

    update(update: ViewUpdate) {
      if (update.docChanged) this.decorations = this.decorations.map(update.changes);
    }

    refresh() {
      let next: DecorationSet = Decoration.none;

      if (this.modifier && this.mouse) {
        const pos = this.view.posAtCoords(this.mouse);
        const reference = pos === null ? null : referenceAt(this.view.state, pos);
        if (reference) next = Decoration.set([tableLinkMark.range(reference.from, reference.to)]);
      }

      if (next.size === 0 && this.decorations.size === 0) return;
      this.decorations = next;
      // Plugin decorations are read on the next update.
      this.view.dispatch({});
    }

    track(event: MouseEvent | KeyboardEvent) {
      const modifier = isLinkModifier(event);
      if (modifier === this.modifier && !(event instanceof MouseEvent)) return;
      this.modifier = modifier;
      this.refresh();
    }
  },
  {
    decorations: (plugin) => plugin.decorations,
    eventHandlers: {
      mousemove(event) {
        this.mouse = { x: event.clientX, y: event.clientY };
        this.track(event);
      },
      mouseleave() {
        this.mouse = null;
        this.refresh();
      },
      keydown(event) {
        this.track(event);
      },
      keyup(event) {
        this.track(event);
      },
    },
  },
);

const selectedText = (view: EditorView) => {
  const selection = view.state.selection.main;
  return selection.empty ? null : view.state.sliceDoc(selection.from, selection.to);
};

export interface RunTarget {
  text: string;
  /** Start of the text in the editor (for marking statements and errors). */
  from: number;
}

/**
 * Text that Run / Explain act on: the selection (several statements in it run
 * as a script), else the statement at the cursor. null: the whole editor.
 */
function runTarget(view: EditorView, type: DatabaseType | null | undefined): RunTarget | null {
  const selection = view.state.selection.main;
  if (!selection.empty) return { text: view.state.sliceDoc(selection.from, selection.to), from: selection.from };
  const range = statementAt(view.state.doc.toString(), selection.head, type);
  return range ? { text: view.state.sliceDoc(range.from, range.to), from: range.from } : null;
}

/**
 * Formats the selected SQL (or the whole editor without a selection). Applied
 * as a single undoable change. Throws if it cannot be parsed.
 */
function formatInEditor(
  view: EditorView,
  databaseType: DatabaseType | null | undefined,
  options: FormatSettings,
) {
  const { state } = view;
  const selection = state.selection.main;
  const from = selection.empty ? 0 : selection.from;
  const to = selection.empty ? state.doc.length : selection.to;
  const text = state.sliceDoc(from, to);

  if (!text.trim()) return;

  // Leading/trailing whitespace of the selection is kept; only the content is formatted.
  const leading = text.match(/^\s*/)?.[0] ?? '';
  const trailing = text.match(/\s*$/)?.[0] ?? '';
  const formatted =
    leading + formatSql(text.trim(), databaseType, options, view.state.tabSize) + trailing;

  if (formatted === text) return;

  view.dispatch({
    changes: { from, to, insert: formatted },
    selection: selection.empty
      ? EditorSelection.cursor(Math.min(selection.head, formatted.length))
      : EditorSelection.range(from, from + formatted.length),
    userEvent: 'input.format',
    scrollIntoView: true,
  });
}

/** Changes the case of the selected text. */
function transformSelection(view: EditorView, transform: (text: string) => string) {
  view.dispatch(
    view.state.changeByRange((range) => {
      if (range.empty) return { range };
      const insert = transform(view.state.sliceDoc(range.from, range.to));
      return {
        changes: { from: range.from, to: range.to, insert },
        range: EditorSelection.range(range.from, range.from + insert.length),
      };
    }),
    { userEvent: 'input' },
  );
}

/** The user's editor settings (Settings → Editor). */
function optionsExtension(options: EditorSettings) {
  return [
    EditorState.tabSize.of(options.tabSize),
    indentUnit.of(' '.repeat(options.tabSize)),
    options.wordWrap ? EditorView.lineWrapping : [],
    options.autocompleteOnTyping ? [] : autocompletion({ activateOnTyping: false }),
    EditorView.theme({
      ...(!options.lineNumbers && { '.cm-lineNumbers': { display: 'none' } }),
      ...(!options.highlightActiveLine && {
        '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'transparent' },
      }),
    }),
  ];
}

/**
 * Light syntax colors: CodeMirror's defaults plus the names they leave black
 * (properties, called functions, object keys), so mongosh commands such as
 * `db.users.find({ age: { $gt: 30 } })` are colored like SQL is.
 */
const lightHighlightStyle = HighlightStyle.define([
  ...defaultHighlightStyle.specs,
  { tag: tags.propertyName, color: '#0b5394' },
  { tag: [tags.function(tags.propertyName), tags.function(tags.variableName)], color: '#795e26' },
  { tag: tags.definition(tags.propertyName), color: '#0451a5' },
  { tag: tags.variableName, color: '#1d4ed8' },
  { tag: [tags.null, tags.self], color: '#708' },
]);

/** Dimmed theme: muted syntax colors for long sessions on a mid-gray background. */
const dimmedHighlightStyle = HighlightStyle.define([
  { tag: [tags.keyword, tags.operatorKeyword, tags.modifier, tags.controlKeyword], color: '#c09ad8' },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: '#a8c590' },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: '#d8a874' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: '#7d8594', fontStyle: 'italic' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.standard(tags.name)], color: '#7fb6d9' },
  { tag: [tags.typeName, tags.className, tags.namespace], color: '#d6c07e' },
  { tag: [tags.propertyName, tags.definition(tags.propertyName)], color: '#91bdd3' },
  { tag: [tags.variableName, tags.name, tags.labelName], color: '#c6cbd3' },
  { tag: [tags.operator, tags.punctuation, tags.separator, tags.bracket], color: '#a3abb8' },
  { tag: [tags.special(tags.variableName), tags.self], color: '#e09a8a' },
  { tag: tags.invalid, color: '#e06c75' },
]);

/** Tiger theme: warm syntax colors around the orange accent. */
const tigerHighlightStyle = HighlightStyle.define([
  { tag: [tags.keyword, tags.operatorKeyword, tags.modifier, tags.controlKeyword], color: '#fb9a52' },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: '#b9cf8c' },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: '#f2c46d' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: '#857b70', fontStyle: 'italic' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.standard(tags.name)], color: '#8cc4d6' },
  { tag: [tags.typeName, tags.className, tags.namespace], color: '#e8c58a' },
  { tag: [tags.propertyName, tags.definition(tags.propertyName)], color: '#dcb995' },
  { tag: [tags.variableName, tags.name, tags.labelName], color: '#ddd6ce' },
  { tag: [tags.operator, tags.punctuation, tags.separator, tags.bracket], color: '#b4aaa0' },
  { tag: [tags.special(tags.variableName), tags.self], color: '#f08a78' },
  { tag: tags.invalid, color: '#f07178' },
]);

/**
 * Syntax colors: oneDark in the dark theme, muted colors in Dimmed, warm colors in Tiger and CodeMirror
 * defaults (extended) in the light theme.
 */
function themeExtension(theme: ResolvedTheme) {
  const dark = isDarkTheme(theme);
  const base = EditorView.theme(
    {
      ...editorThemeSpec,
      // Make parameters (:id, ?) stand out from syntax colors.
      '.cm-sql-param': { color: dark ? '#e879f9' : '#a21caf', fontWeight: '600' },
    },
    { dark },
  );
  // Earlier extensions win: the app's colors (base) go before oneDark's chrome so the
  // editor takes the theme's own background, gutter and active line.
  if (theme === 'dimmed') return [base, oneDarkTheme, syntaxHighlighting(dimmedHighlightStyle)];
  if (theme === 'tiger') return [base, oneDarkTheme, syntaxHighlighting(tigerHighlightStyle)];
  return dark ? [oneDark, base] : [base, syntaxHighlighting(lightHighlightStyle)];
}

/** Context menu; built in the event from the selection at the time it opens. */
function buildMenuItems(
  view: EditorView,
  handlers: Pick<SqlEditorProps, 'onRun' | 'onExplain'>,
  runFormat: (view: EditorView) => boolean,
  setNotice: (message: string) => void,
  overrides: ShortcutOverrides,
  insertFile: () => void,
  databaseType: DatabaseType | null | undefined,
): MenuEntry[] {
  const selected = selectedText(view);
  const target = runTarget(view, databaseType);
  const hasSelection = selected !== null;
  const desktop = window.desktopAPI;

  const copy = async (cut: boolean) => {
    if (!selected) return;
    await navigator.clipboard.writeText(selected);
    if (cut) view.dispatch(view.state.replaceSelection(''), { userEvent: 'delete.cut' });
  };

  const paste = async () => {
    if (desktop?.windowCommand) {
      await desktop.windowCommand('paste');
      return;
    }
    try {
      const text = await navigator.clipboard.readText();
      view.dispatch(view.state.replaceSelection(text), { userEvent: 'input.paste' });
    } catch {
      setNotice('Clipboard access was blocked. Use Ctrl+V to paste.');
    }
  };

  const after = (action: () => unknown) => () => {
    void action();
    view.focus();
  };

  return [
    {
      label: hasSelection ? 'Run Selection' : 'Run Statement',
      shortcut: shortcutFor('runQuery', overrides) || undefined,
      disabled: !handlers.onRun,
      onSelect: () => handlers.onRun?.(target?.text ?? null, target?.from ?? 0),
    },
    {
      label: 'Run Script',
      shortcut: shortcutFor('runScript', overrides) || undefined,
      disabled: !handlers.onRun || !view.state.doc.length,
      onSelect: () => handlers.onRun?.(null, 0),
    },
    {
      label: hasSelection ? 'Explain Selection' : 'Explain Query',
      shortcut: shortcutFor('explainQuery', overrides) || undefined,
      disabled: !handlers.onExplain,
      onSelect: () => handlers.onExplain?.(target?.text ?? null),
    },
    { separator: true },
    {
      label: hasSelection ? 'Format Selection' : 'Format Document',
      shortcut: shortcutFor('formatSql', overrides) || undefined,
      disabled: !view.state.doc.length,
      onSelect: after(() => runFormat(view)),
    },
    {
      label: 'Toggle Line Comment',
      shortcut: 'Ctrl+/',
      onSelect: after(() => toggleComment(view)),
    },
    {
      label: 'Indent',
      shortcut: shortcutFor('indentMore', overrides) || undefined,
      onSelect: after(() => indentMore(view)),
    },
    {
      label: 'Outdent',
      shortcut: shortcutFor('indentLess', overrides) || undefined,
      onSelect: after(() => indentLess(view)),
    },
    {
      label: 'UPPERCASE',
      disabled: !hasSelection,
      onSelect: after(() => transformSelection(view, (text) => text.toUpperCase())),
    },
    {
      label: 'lowercase',
      disabled: !hasSelection,
      onSelect: after(() => transformSelection(view, (text) => text.toLowerCase())),
    },
    { separator: true },
    { label: 'Cut', shortcut: 'Ctrl+X', disabled: !hasSelection, onSelect: after(() => copy(true)) },
    { label: 'Copy', shortcut: 'Ctrl+C', disabled: !hasSelection, onSelect: after(() => copy(false)) },
    { label: 'Paste', shortcut: 'Ctrl+V', onSelect: after(paste) },
    // The file picker must open within the user gesture; focus is restored afterwards.
    { label: 'Insert SQL File…', onSelect: insertFile },
    { separator: true },
    {
      label: 'Select All',
      shortcut: 'Ctrl+A',
      onSelect: after(() =>
        view.dispatch({ selection: EditorSelection.range(0, view.state.doc.length) }),
      ),
    },
  ];
}

export default function SqlEditor({
  value,
  onChange,
  databaseType,
  completion,
  connectionId,
  defaultSchemas,
  onRun,
  onExplain,
  onSave,
  onOpenTable,
  onCursorChange,
  autoFocus,
  editorRef,
  errorRange,
  statementMarks,
  onFileLoaded,
}: SqlEditorProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const languageCompartment = useRef(new Compartment());
  const themeCompartment = useRef(new Compartment());
  const optionsCompartment = useRef(new Compartment());
  const paramsCompartment = useRef(new Compartment());
  const theme = useTheme();
  const {
    editor: editorOptions,
    fonts,
    format: formatOptions,
    snippets,
    queryParameters,
    shortcuts: shortcutOverrides,
  } = useAppSettings();
  const keysCompartment = useRef(new Compartment());
  const snippetsRef = useRef(snippets);
  const shortcutOverridesRef = useRef(shortcutOverrides);
  const snippetCompletionSource = useRef<CompletionSource | null>(null);
  useLayoutEffect(() => {
    snippetsRef.current = snippets;
    shortcutOverridesRef.current = shortcutOverrides;
  }, [snippets, shortcutOverrides]);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuEntry[] } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const databaseTypeRef = useRef(databaseType);
  const formatOptionsRef = useRef(formatOptions);

  useLayoutEffect(() => {
    databaseTypeRef.current = databaseType;
    formatOptionsRef.current = formatOptions;
  }, [databaseType, formatOptions]);

  // The completion source is created once and reads the current context from this ref.
  const completionEnv = useRef<SqlCompletionEnv>({
    databaseType: null,
    metadata: null,
    defaultSchemas: [],
  });

  useLayoutEffect(() => {
    completionEnv.current = {
      databaseType: databaseType ?? null,
      metadata: connectionId ? connectionMetadata(connectionId) : null,
      defaultSchemas: [...(defaultSchemas ?? []), completion?.defaultSchema],
      knownTables: completion?.schemas ?? null,
    };
  }, [databaseType, connectionId, defaultSchemas, completion]);

  // Created together with the editor (see the effect below).
  const objectCompletion = useRef<CompletionSource | null>(null);
  const mongoCompletion = useRef<CompletionSource | null>(null);

  // Short notices such as formatting errors disappear after a few seconds.
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const runFormat = useCallback((view: EditorView) => {
    try {
      formatInEditor(view, databaseTypeRef.current, formatOptionsRef.current);
    } catch (error) {
      setNotice(
        `Could not format ${databaseTypeRef.current === 'mongodb' ? 'the commands' : 'SQL'}: ${error instanceof Error ? error.message.split('\n')[0] : 'parse error'}`,
      );
    }
    return true;
  }, []);

  /** Text last reported through onChange: echoing it back needs no comparison. */
  const emittedValue = useRef<string | null>(null);

  // Keep the latest callbacks (the ref is updated after commit, not during render).
  const handlers = useRef({ onChange, onRun, onExplain, onSave, onOpenTable, onCursorChange, onFileLoaded });

  useLayoutEffect(() => {
    handlers.current = { onChange, onRun, onExplain, onSave, onOpenTable, onCursorChange, onFileLoaded };
  }, [onChange, onRun, onExplain, onSave, onOpenTable, onCursorChange, onFileLoaded]);

  /** Editor keymap with the shortcuts from settings. */
  const buildKeymap = useCallback(
    (overrides: ShortcutOverrides) => {
      const bindings: Array<[string, (view: EditorView) => boolean]> = [
        [
          shortcutFor('explainQuery', overrides),
          (view) => {
            handlers.current.onExplain?.(runTarget(view, databaseTypeRef.current)?.text ?? null);
            return true;
          },
        ],
        [
          shortcutFor('runQuery', overrides),
          (view) => {
            const target = runTarget(view, databaseTypeRef.current);
            handlers.current.onRun?.(target?.text ?? null, target?.from ?? 0);
            return true;
          },
        ],
        [
          shortcutFor('runScript', overrides),
          () => {
            handlers.current.onRun?.(null, 0);
            return true;
          },
        ],
        [shortcutFor('formatSql', overrides), (view) => runFormat(view)],
        [
          shortcutFor('saveQuery', overrides),
          () => {
            handlers.current.onSave?.();
            return true;
          },
        ],
      ];

      const toKeymap = (entries: Array<[string, (view: EditorView) => boolean]>) =>
        keymap.of(
          entries.flatMap(([shortcut, run]) => {
            const key = codeMirrorKey(shortcut);
            return key ? [{ key, run, preventDefault: true }] : [];
          }),
        );

      // Low precedence: snippet expansion and snippet field navigation keep Tab first.
      const indentBindings: Array<[string, (view: EditorView) => boolean]> = [
        [shortcutFor('indentMore', overrides), indentLineOrSelection],
        [shortcutFor('indentLess', overrides), indentLess],
      ];

      return [Prec.highest(toKeymap(bindings)), Prec.low(toKeymap(indentBindings))];
    },
    [runFormat],
  );

  // Rebuild the keymap when the shortcuts change.
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: keysCompartment.current.reconfigure(buildKeymap(shortcutOverrides)),
    });
  }, [buildKeymap, shortcutOverrides]);

  // Create the editor instance only once.
  useEffect(() => {
    if (!containerRef.current) return;

    const shortcuts = keysCompartment.current.of(buildKeymap(shortcutOverridesRef.current));

    // Ctrl/Cmd+click: open the table name (prevents CodeMirror from adding a cursor).
    const tableLinks = Prec.highest(
      EditorView.domEventHandlers({
        mousedown: (event, view) => {
          if (event.button !== 0 || !isLinkModifier(event) || !handlers.current.onOpenTable) {
            return false;
          }

          const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
          const reference = pos === null ? null : referenceAt(view.state, pos);
          if (!reference) return false;

          event.preventDefault();
          void handlers.current.onOpenTable(reference).then((message) => {
            if (message) setNotice(message);
          });
          return true;
        },
      }),
    );

    objectCompletion.current = sqlCompletionSource(() => completionEnv.current);
    snippetCompletionSource.current = snippetSource(() => snippetsRef.current);
    mongoCompletion.current = mongoCompletionSource(() => completionEnv.current);

    const view = new EditorView({
      doc: value,
      parent: containerRef.current,
      extensions: [
        shortcuts,
        errorField,
        // Snippet: trigger + Tab (also works when the suggestion list is closed).
        Prec.high(
          keymap.of([{ key: 'Tab', run: (view) => expandSnippet(view, snippetsRef.current) }]),
        ),
        tableLinks,
        tableLinkHover,
        basicSetup,
        findWidget(),
        statementGutter,
        languageCompartment.current.of(
          languageExtension(databaseType, objectCompletion.current, snippetCompletionSource.current, mongoCompletion.current),
        ),
        themeCompartment.current.of(themeExtension(theme)),
        optionsCompartment.current.of(optionsExtension(editorOptions)),
        paramsCompartment.current.of(parameterHighlighter(databaseType ?? null, queryParameters)),
        EditorView.domEventHandlers({
          contextmenu: (event, view) => {
            event.preventDefault();

            // Right-clicking outside the selection moves the cursor there (inside, the selection is kept).
            const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
            const insideSelection =
              pos !== null &&
              view.state.selection.ranges.some(
                (range) => !range.empty && pos >= range.from && pos <= range.to,
              );

            if (pos !== null && !insideSelection) {
              view.dispatch({ selection: EditorSelection.cursor(pos) });
            }

            view.focus();
            const insertFile = () => {
              const at = view.state.selection.main;
              void pickSqlFile().then((file) => {
                if (file) void loadFileInto(view, file, at, setNotice, handlers.current.onFileLoaded);
                else view.focus();
              });
            };
            setMenu({
              x: event.clientX,
              y: event.clientY,
              items: buildMenuItems(
                view,
                handlers.current,
                runFormat,
                setNotice,
                shortcutOverridesRef.current,
                insertFile,
                databaseTypeRef.current,
              ),
            });
            return true;
          },
          // Dropped file: inserted at the drop position after detecting its encoding
          // (CodeMirror's own drop handling assumes UTF-8). The window-level drop
          // (open in a new tab) is skipped via preventDefault.
          drop: (event, view) => {
            if (!hasFiles(event)) return false;
            const file = event.dataTransfer?.files[0];
            if (!file) return false;
            event.preventDefault();
            const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
            const at = pos === null ? null : { from: pos, to: pos };
            void loadFileInto(view, file, at, setNotice, handlers.current.onFileLoaded);
            return true;
          },
        }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            const text = update.state.doc.toString();
            emittedValue.current = text;
            handlers.current.onChange(text);
          }

          if (update.docChanged || update.selectionSet) {
            const head = update.state.selection.main.head;
            const line = update.state.doc.lineAt(head);

            const main = update.state.selection.main;
            handlers.current.onCursorChange?.({
              line: line.number,
              column: head - line.from + 1,
              selected: main.to - main.from,
            });
          }
        }),
      ],
    });

    viewRef.current = view;

    if (autoFocus) {
      view.focus();
    }

    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // The editor's lifecycle is tied to the component's lifecycle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Parameter highlighting depends on the connection type (no ? in PostgreSQL) and settings.
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: paramsCompartment.current.reconfigure(
        parameterHighlighter(databaseType ?? null, queryParameters),
      ),
    });
  }, [databaseType, queryParameters]);

  // Error position of the last run.
  useEffect(() => {
    viewRef.current?.dispatch({ effects: setErrorRange.of(errorRange ?? null) });
  }, [errorRange]);

  // Statement states.
  useEffect(() => {
    viewRef.current?.dispatch({ effects: setStatementMarks.of(statementMarks ?? null) });
  }, [statementMarks]);

  // Update the language when the connection type changes.
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: languageCompartment.current.reconfigure(
        languageExtension(databaseType, objectCompletion.current!, snippetCompletionSource.current!, mongoCompletion.current!),
      ),
    });
  }, [databaseType]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: themeCompartment.current.reconfigure(themeExtension(theme)),
    });
  }, [theme]);

  // Reconfigure when editor settings or fonts change (lines are remeasured).
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: optionsCompartment.current.reconfigure(optionsExtension(editorOptions)),
    });
  }, [editorOptions, fonts.editor]);

  // Remeasure line heights when added fonts finish loading.
  useEffect(() => {
    const remeasure = () => viewRef.current?.requestMeasure();
    document.fonts.addEventListener('loadingdone', remeasure);
    return () => document.fonts.removeEventListener('loadingdone', remeasure);
  }, []);

  // Apply changes coming from React to the editor.
  useEffect(() => {
    const view = viewRef.current;

    if (!view) return;
    // The editor's own change coming back through React (every keystroke):
    // skip copying the whole document again to compare it.
    if (value === emittedValue.current) return;

    const currentValue = view.state.doc.toString();

    if (currentValue !== value) {
      view.dispatch({
        changes: {
          from: 0,
          to: currentValue.length,
          insert: value,
        },
      });
    }
  }, [value]);

  useImperativeHandle(
    editorRef,
    () => ({
      runTarget: () => {
        const view = viewRef.current;
        return view ? runTarget(view, databaseTypeRef.current) : null;
      },
      focus: () => viewRef.current?.focus(),
      reveal: (from, to) => {
        const view = viewRef.current;
        if (!view) return;
        const length = view.state.doc.length;
        const anchor = Math.min(from, length);
        view.dispatch({
          selection: EditorSelection.cursor(anchor),
          effects: EditorView.scrollIntoView(
            EditorSelection.range(anchor, Math.min(to ?? anchor, length)),
            { y: 'center' },
          ),
        });
        view.focus();
      },
    }),
    [],
  );

  const closeMenu = useCallback(() => setMenu(null), []);

  return (
    <div className="relative h-full min-h-0 w-full">
      <div
        ref={containerRef}
        className="sql-editor-container h-full min-h-0 w-full overflow-hidden"
      />

      {menu && (
        <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={closeMenu} />
      )}

      {notice && (
        <div
          role="status"
          className="absolute bottom-3 right-3 z-10 max-w-[70%] rounded-md border border-red-500/30 bg-(--c-1a1e27) px-3 py-2 text-[11.5px] text-red-400 shadow-lg"
        >
          {notice}
        </div>
      )}
    </div>
  );
}

interface SqlViewerProps {
  value: string;
  databaseType?: DatabaseType | null;
}

/**
 * Read-only SQL viewer (e.g. DDL): same colors as the editor, line numbers,
 * folding and Ctrl+F search.
 */
export function SqlViewer({ value, databaseType }: SqlViewerProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const themeCompartment = useRef(new Compartment());
  const languageCompartment = useRef(new Compartment());
  const theme = useTheme();
  const initial = useRef({ value, databaseType, theme });

  useEffect(() => {
    const { value: doc, databaseType: type, theme: initialTheme } = initial.current;
    const view = new EditorView({
      parent: hostRef.current!,
      state: EditorState.create({
        doc,
        extensions: [
          basicSetup,
          findWidget(),
          EditorState.readOnly.of(true),
          languageCompartment.current.of(readOnlyLanguage(type)),
          themeCompartment.current.of(themeExtension(initialTheme)),
        ],
      }),
    });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || view.state.doc.toString() === value) return;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } });
  }, [value]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: [
        themeCompartment.current.reconfigure(themeExtension(theme)),
        languageCompartment.current.reconfigure(readOnlyLanguage(databaseType)),
      ],
    });
  }, [theme, databaseType]);

  return <div ref={hostRef} className="h-full min-h-0 overflow-hidden" />;
}
