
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
import { indentUnit, syntaxTree } from '@codemirror/language';
import { toggleComment } from '@codemirror/commands';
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
import {
  autocompletion,
  snippet,
  snippetCompletion,
  type CompletionSource,
} from '@codemirror/autocomplete';
import { oneDark } from '@codemirror/theme-one-dark';
import type { CompletionMetadata, DatabaseType } from '@tukaka/contracts';

import { useAppSettings } from '../hooks/useSettings';
import type { MenuEntry } from '../lib/menu';
import type { EditorSettings, FormatSettings } from '../lib/settings';
import { codeMirrorKey, shortcutFor, type ShortcutOverrides } from '../lib/shortcuts';
import { findSnippet, snippetPreview, type Snippet } from '../lib/snippets';
import { findParameters } from '../lib/queryParameters';
import {
  connectionMetadata,
  sqlCompletionSource,
  type SqlCompletionEnv,
} from '../lib/sql-completion';
import { aliasTarget, tableReferenceAt, type TableReference } from '../lib/tableReference';
import { formatSql } from '../lib/sqlFormat';
import { hasFiles, pickSqlFile, readSqlFile } from '../lib/sqlFile';
import type { StatementMarks, StatementStatus } from '../lib/scriptRun';
import { useTheme, type ResolvedTheme } from '../lib/theme';
import ContextMenu from './ContextMenu';

export interface CursorPosition {
  line: number;
  column: number;
  /** Seçili karakter sayısı (seçim yoksa 0). */
  selected?: number;
}

/** Editörün dışarıdan (ör. Run düğmesi) kullanılan işlemleri. */
export interface SqlEditorHandle {
  /** Seçili metin ve editördeki başlangıç konumu; seçim yoksa null. */
  selection: () => { text: string; from: number } | null;
  focus: () => void;
  /** İmleci konuma taşıyıp görünür yapar (ör. hata konumu). */
  reveal: (from: number, to?: number) => void;
}

/** Editörde altı çizilen hata aralığı. */
export interface EditorErrorRange {
  from: number;
  to: number;
  message?: string;
}

const setErrorRange = StateEffect.define<EditorErrorRange | null>();

const errorMark = Decoration.mark({ class: 'cm-sql-error' });

/** Hata aralığı: metin değiştikçe konumu izlenir; içi düzenlenince kalkar. */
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
// İfade durumları (betik ifade ifade çalışırken kenar çubuğunda ✓ / ✗)
// ---------------------------------------------------------------------------

const STATUS_RANK: Record<StatementStatus, number> = { ok: 0, rolledBack: 1, running: 2, error: 3 };
const STATUS_GLYPH: Record<StatementStatus, string> = { ok: '✓', rolledBack: '↺', running: '▸', error: '✕' };

class StatementMarker extends GutterMarker {
  readonly status: StatementStatus;
  readonly detail: string;
  /** İfadenin önüne satır eklenince işaret de ifadeyle birlikte aşağı kayar. */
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
   * İşaretlerin ait olduğu metinden bu yana yapılan değişiklikler: çalışma
   * sürerken gelen işaretler bunlarla taşınır. null: metin eşleşmedi.
   */
  since: ChangeSet | null;
  /** Satır başından ifade sonuna aralıklar; satır başına tek işaret. */
  set: RangeSet<StatementMarker>;
}

/**
 * Değişiklik ifadenin metnini değiştiriyor mu? İfadenin hemen önüne satır
 * eklemek (Enter) ifadeyi değiştirmez; işaret yalnızca kayar.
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
    if (editsRange(since, item.from, item.to)) continue; // ifade düzenlendi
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
        // Yeni çalıştırma (ya da editör yeniden açıldı): metin aynıysa geçerli.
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

    // Düzenlenen ifadelerin işareti kalkar, diğerleri metinle birlikte kayar.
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
      // İşarete tıklamak ifadeyi seçer.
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
  /** Bağlantı tipi; sözdizimi vurgulama ve anahtar kelimeler buna göre seçilir. */
  databaseType?: DatabaseType | null;
  /** Bağlantı özeti: varsayılan şema ve şema → tablo ipuçları. */
  completion?: CompletionMetadata | null;
  /** Otomatik tamamlamanın şema/tablo/kolonları isteyeceği bağlantı. */
  connectionId?: string | null;
  /**
   * Nitelenmemiş tablo adlarının arandığı şemalar (ör. sekmenin varsayılan
   * şeması); bağlantının varsayılanı ardından denenir.
   */
  defaultSchemas?: Array<string | null | undefined>;
  /**
   * Cmd/Ctrl+Enter: seçili metin varsa onu, yoksa tüm editörü çalıştırır.
   * offset: seçimin editördeki başlangıcı (hata konumunu işaretlemek için).
   */
  onRun?: (selectedSql: string | null, offset?: number) => void;
  /** Cmd/Ctrl+Shift+Enter: sorgu planı (EXPLAIN). */
  onExplain?: (selectedSql: string | null) => void;
  /** Cmd/Ctrl+S. */
  onSave?: () => void;
  /**
   * Ctrl/Cmd+tıklanan tablo adını açar. Hata/uyarı metni dönerse editörde
   * bildirim olarak gösterilir.
   */
  onOpenTable?: (reference: TableReference) => Promise<string | null>;
  onCursorChange?: (position: CursorPosition) => void;
  autoFocus?: boolean;
  editorRef?: Ref<SqlEditorHandle>;
  /** Son çalıştırmanın hata konumu (editör metnindeki aralık). */
  errorRange?: EditorErrorRange | null;
  /** İfade ifade çalışan betiğin durumları (kenar çubuğu). */
  statementMarks?: StatementMarks | null;
  /**
   * Editöre bir SQL dosyası alındı (bırakma ya da "Insert SQL File…").
   * `replaced`: editör boştu, dosya tüm içerik oldu (sekme adı değişebilir).
   */
  onFileLoaded?: (name: string, replaced: boolean) => void;
}

/**
 * Dosyayı kodlamasını tespit ederek editöre alır: editör boşsa içeriğin
 * tamamı olur, değilse `at` aralığına (bırakılan yer ya da seçim) eklenir.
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

const dialects: Record<DatabaseType, typeof StandardSQL> = {
  postgresql: PostgreSQL,
  mysql: MySQL,
  mariadb: MariaSQL,
  sqlite: SQLite,
  mssql: MSSQL,
  clickhouse: StandardSQL,
  oracle: PLSQL,
  // Db2 for i için özel bir CodeMirror diyalekti yok.
  db2i: StandardSQL,
};

/**
 * Sözdizimi ve anahtar kelime tamamlaması lang-sql'den; şema, tablo ve kolon
 * önerileri bağlama duyarlı kendi kaynağımızdan (lib/sql-completion).
 */
function languageExtension(
  databaseType: DatabaseType | null | undefined,
  objects: CompletionSource,
  snippets: CompletionSource,
) {
  const dialect = databaseType ? dialects[databaseType] : StandardSQL;
  return [
    sql({ dialect }),
    dialect.language.data.of({ autocomplete: objects }),
    dialect.language.data.of({ autocomplete: snippets }),
  ];
}

/** Öneri listesinde snippet'ler (tetikleyicinin başı yazılınca). */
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

/** Tab: imlecin önündeki sözcük bir snippet tetikleyicisiyse genişletir. */
function expandSnippet(view: EditorView, snippets: Snippet[]): boolean {
  const selection = view.state.selection.main;
  if (!selection.empty || view.state.selection.ranges.length > 1) return false;
  const line = view.state.doc.lineAt(selection.head);
  const before = line.text.slice(0, selection.head - line.from);
  const word = /[A-Za-z_]\w*$/.exec(before)?.[0];
  if (!word) return false;
  // Sözcüğün içinde değil, sonunda olmalı.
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
  // Öneri listesi ve ipuçları da editör fontuyla.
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
    // Açık bir öneri listesi pencerelerin (z-50) üstünde kalmasın.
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

/** Ctrl (Windows/Linux) ya da Cmd (macOS). */
const isLinkModifier = (event: MouseEvent | KeyboardEvent) => event.ctrlKey || event.metaKey;

/** Dizge, yorum ve anahtar kelimelerde tablo adı aranmaz. */
const NOT_A_NAME = /String|Comment|Keyword|Number|Bool|Null|Operator|Punctuation|Bracket/;

function referenceAt(state: EditorState, pos: number): TableReference | null {
  const line = state.doc.lineAt(pos);
  const reference = tableReferenceAt(line.text, pos - line.from, line.from);
  if (!reference) return null;

  // Adın ilk karakterindeki sözdizimi düğümü: anahtar kelime, dizge, yorum… değilse ad.
  const node = syntaxTree(state).resolveInner(reference.from, 1);
  if (NOT_A_NAME.test(node.name)) return null;

  // `u.name` ya da `FROM users u` içindeki `u`: takma adın tablosu.
  const alias = reference.schema ? null : aliasTarget(state.doc.toString(), reference.name);
  return { ...reference, alias };
}

const tableLinkMark = Decoration.mark({ class: 'cm-table-link' });

/**
 * Ctrl/Cmd basılıyken fare altındaki tablo adını bağlantı gibi gösterir.
 */
const paramMark = Decoration.mark({ class: 'cm-sql-param' });

/** Bu boyuttan büyük metinlerde parametreler vurgulanmaz (her tuşta tüm metin taranır). */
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
 * `:ad` ve `?` parametrelerini renklendirir; çalıştırırken değeri sorulacak
 * olanlarla aynı kurallar (metin, yorum, `::` atlanır) kullanılır.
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
      // Eklenti süslemeleri bir sonraki güncellemede okunur.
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

/** Ana seçimin başlangıcı (seçim yoksa 0: tüm editör çalışır). */
const selectionStart = (view: EditorView) => {
  const selection = view.state.selection.main;
  return selection.empty ? 0 : selection.from;
};

/**
 * Seçili SQL'i (seçim yoksa tüm editörü) biçimlendirir. Geri alınabilir tek
 * bir değişiklik olarak uygulanır. Ayrıştırılamazsa hata fırlatır.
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

  // Seçimin baş/son boşlukları korunur; yalnızca içerik biçimlenir.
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

/** Seçili metnin harflerini değiştirir. */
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

/** Kullanıcının editör ayarları (Settings → Editor). */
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

/** Koyu temada oneDark sözdizimi renkleri, açıkta CodeMirror varsayılanları. */
function themeExtension(theme: ResolvedTheme) {
  const dark = theme === 'dark';
  const base = EditorView.theme(
    {
      ...editorThemeSpec,
      // Parametreler (:id, ?) sözdizimi renklerinden ayrışsın.
      '.cm-sql-param': { color: dark ? '#e879f9' : '#a21caf', fontWeight: '600' },
    },
    { dark },
  );
  return dark ? [oneDark, base] : [base];
}

/** Sağ tık menüsü; açıldığı andaki seçime göre olay içinde oluşturulur. */
function buildMenuItems(
  view: EditorView,
  handlers: Pick<SqlEditorProps, 'onRun' | 'onExplain'>,
  runFormat: (view: EditorView) => boolean,
  setNotice: (message: string) => void,
  overrides: ShortcutOverrides,
  insertFile: () => void,
): MenuEntry[] {
  const selected = selectedText(view);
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
      label: hasSelection ? 'Run Selection' : 'Run Query',
      shortcut: shortcutFor('runQuery', overrides) || undefined,
      disabled: !handlers.onRun,
      onSelect: () => handlers.onRun?.(selected, selectionStart(view)),
    },
    {
      label: hasSelection ? 'Explain Selection' : 'Explain Query',
      shortcut: shortcutFor('explainQuery', overrides) || undefined,
      disabled: !handlers.onExplain,
      onSelect: () => handlers.onExplain?.(selected),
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
    // Dosya seçici kullanıcı hareketi içinde açılmalı: odak sonradan verilir.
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

  // Tamamlama kaynağı tek sefer oluşur, güncel bağlamı bu ref'ten okur.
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

  // Editörle birlikte oluşturulur (bkz. aşağıdaki efekt).
  const objectCompletion = useRef<CompletionSource | null>(null);

  // Biçimlendirme hatası gibi kısa bildirimler birkaç saniye sonra kaybolur.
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
        `Could not format SQL: ${error instanceof Error ? error.message.split('\n')[0] : 'parse error'}`,
      );
    }
    return true;
  }, []);

  // Güncel callback'leri sakla (ref render sırasında değil, commit sonrası güncellenir).
  const handlers = useRef({ onChange, onRun, onExplain, onSave, onOpenTable, onCursorChange, onFileLoaded });

  useLayoutEffect(() => {
    handlers.current = { onChange, onRun, onExplain, onSave, onOpenTable, onCursorChange, onFileLoaded };
  }, [onChange, onRun, onExplain, onSave, onOpenTable, onCursorChange, onFileLoaded]);

  /** Ayarlardaki kısayollarla editör tuş haritası. */
  const buildKeymap = useCallback(
    (overrides: ShortcutOverrides) => {
      const bindings: Array<[string, (view: EditorView) => boolean]> = [
        [
          shortcutFor('explainQuery', overrides),
          (view) => {
            handlers.current.onExplain?.(selectedText(view));
            return true;
          },
        ],
        [
          shortcutFor('runQuery', overrides),
          (view) => {
            handlers.current.onRun?.(selectedText(view), selectionStart(view));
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

      return Prec.highest(
        keymap.of(
          bindings.flatMap(([shortcut, run]) => {
            const key = codeMirrorKey(shortcut);
            return key ? [{ key, run, preventDefault: true }] : [];
          }),
        ),
      );
    },
    [runFormat],
  );

  // Kısayollar değişince tuş haritası yenilenir.
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: keysCompartment.current.reconfigure(buildKeymap(shortcutOverrides)),
    });
  }, [buildKeymap, shortcutOverrides]);

  // Editör örneğini yalnızca bir kez oluştur.
  useEffect(() => {
    if (!containerRef.current) return;

    const shortcuts = keysCompartment.current.of(buildKeymap(shortcutOverridesRef.current));

    // Ctrl/Cmd+tık: tablo adını aç (CodeMirror'ın çoklu imleç eklemesinin önüne geçer).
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

    const view = new EditorView({
      doc: value,
      parent: containerRef.current,
      extensions: [
        shortcuts,
        errorField,
        // Snippet: tetikleyici + Tab (öneri listesi açık değilken de çalışır).
        Prec.high(
          keymap.of([{ key: 'Tab', run: (view) => expandSnippet(view, snippetsRef.current) }]),
        ),
        tableLinks,
        tableLinkHover,
        basicSetup,
        statementGutter,
        languageCompartment.current.of(
          languageExtension(databaseType, objectCompletion.current, snippetCompletionSource.current),
        ),
        themeCompartment.current.of(themeExtension(theme)),
        optionsCompartment.current.of(optionsExtension(editorOptions)),
        paramsCompartment.current.of(parameterHighlighter(databaseType ?? null, queryParameters)),
        EditorView.domEventHandlers({
          contextmenu: (event, view) => {
            event.preventDefault();

            // Seçimin dışına sağ tıklanırsa imleç oraya taşınır (seçim içindeyse korunur).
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
              items: buildMenuItems(view, handlers.current, runFormat, setNotice, shortcutOverridesRef.current, insertFile),
            });
            return true;
          },
          // Bırakılan dosya: kodlaması tespit edilerek bırakılan yere eklenir
          // (CodeMirror'ın kendi bırakması dosyayı UTF-8 sayar). Pencere
          // düzeyindeki bırakma (yeni sekmede açma) preventDefault ile atlanır.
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
            handlers.current.onChange(update.state.doc.toString());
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
    // Editörün yaşam döngüsü bileşen yaşam döngüsüne bağlıdır.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Parametre vurgusu: bağlantı tipine (PostgreSQL'de ? yok) ve ayara göre.
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: paramsCompartment.current.reconfigure(
        parameterHighlighter(databaseType ?? null, queryParameters),
      ),
    });
  }, [databaseType, queryParameters]);

  // Son çalıştırmanın hata konumu.
  useEffect(() => {
    viewRef.current?.dispatch({ effects: setErrorRange.of(errorRange ?? null) });
  }, [errorRange]);

  // İfade durumları.
  useEffect(() => {
    viewRef.current?.dispatch({ effects: setStatementMarks.of(statementMarks ?? null) });
  }, [statementMarks]);

  // Bağlantı tipi değişince dil ayarını güncelle.
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: languageCompartment.current.reconfigure(
        languageExtension(databaseType, objectCompletion.current!, snippetCompletionSource.current!),
      ),
    });
  }, [databaseType]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: themeCompartment.current.reconfigure(themeExtension(theme)),
    });
  }, [theme]);

  // Editör ayarları ya da font değişince yeniden yapılandır (satırlar yeniden ölçülür).
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: optionsCompartment.current.reconfigure(optionsExtension(editorOptions)),
    });
  }, [editorOptions, fonts.editor]);

  // Eklenen fontlar sonradan yüklenince satır yükseklikleri yeniden ölçülür.
  useEffect(() => {
    const remeasure = () => viewRef.current?.requestMeasure();
    document.fonts.addEventListener('loadingdone', remeasure);
    return () => document.fonts.removeEventListener('loadingdone', remeasure);
  }, []);

  // React tarafından gelen değişiklikleri editöre uygula.
  useEffect(() => {
    const view = viewRef.current;

    if (!view) return;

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
      selection: () => {
        const view = viewRef.current;
        const text = view ? selectedText(view) : null;
        return view && text !== null ? { text, from: selectionStart(view) } : null;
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
 * Salt okunur SQL görüntüleyici (ör. DDL): editörle aynı renkler, satır
 * numaraları, katlama ve Ctrl+F araması.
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
          EditorState.readOnly.of(true),
          languageCompartment.current.of(sql({ dialect: type ? dialects[type] : StandardSQL })),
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
        languageCompartment.current.reconfigure(
          sql({ dialect: databaseType ? dialects[databaseType] : StandardSQL }),
        ),
      ],
    });
  }, [theme, databaseType]);

  return <div ref={hostRef} className="h-full min-h-0 overflow-hidden" />;
}
