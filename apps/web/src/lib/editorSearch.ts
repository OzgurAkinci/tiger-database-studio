/**
 * Find / replace widget for CodeMirror editors: a compact box floating at the
 * top right of the editor (in place of CodeMirror's full-width search bar),
 * with option toggles, a match counter and a collapsible replace row.
 *
 * Keys in the find field: Enter / Shift+Enter next / previous match,
 * Alt+Enter select all matches, Escape close. In the replace field: Enter
 * replaces the current match, Ctrl+Enter replaces all. Alt+C / Alt+W / Alt+R
 * toggle match case / whole word / regular expression.
 */
import {
  closeSearchPanel,
  findNext,
  findPrevious,
  getSearchQuery,
  openSearchPanel,
  replaceAll,
  replaceNext,
  search,
  SearchQuery,
  selectMatches,
  setSearchQuery,
} from '@codemirror/search';
import { Prec, type EditorState, type Extension } from '@codemirror/state';
import { EditorView, keymap, runScopeHandlers, type Panel, type ViewUpdate } from '@codemirror/view';

import { ArrowDown, ArrowUp, ChevronRight, X } from '../icons/icon-data';
import type { IconData } from '../icons/Icon';

/** Counting stops here; larger counts are shown as "10000+". */
const MAX_COUNTED = 10_000;

/** The replace row stays open for the next Ctrl+F once it was used. */
let replaceOpenByDefault = false;

function icon(data: IconData, size = 15): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  for (const [name, value] of Object.entries({
    width: String(size),
    height: String(size),
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '2',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  })) {
    svg.setAttribute(name, value);
  }
  for (const [tag, attributes] of data.node) {
    const child = document.createElementNS(ns, tag);
    for (const [name, value] of Object.entries(attributes)) {
      if (name !== 'key') child.setAttribute(name, value);
    }
    svg.append(child);
  }
  return svg;
}

function button(
  className: string,
  title: string,
  content: string | SVGSVGElement,
  onClick: () => void,
): HTMLButtonElement {
  const element = document.createElement('button');
  element.type = 'button';
  element.className = className;
  element.title = title;
  element.setAttribute('aria-label', title);
  element.append(content);
  // Keep the focus in the input while clicking the buttons.
  element.addEventListener('mousedown', (event) => event.preventDefault());
  element.addEventListener('click', onClick);
  return element;
}

/** Number of matches and the position of the selected one (0 when none is selected). */
function countMatches(state: EditorState, query: SearchQuery): { total: number; current: number } {
  if (!query.search || !query.valid) return { total: 0, current: 0 };
  const { from, to } = state.selection.main;
  const cursor = query.getCursor(state);
  let total = 0;
  let current = 0;
  for (let next = cursor.next(); !next.done; next = cursor.next()) {
    total++;
    if (next.value.from === from && next.value.to === to) current = total;
    if (total >= MAX_COUNTED) break;
  }
  return { total, current };
}

class FindPanel implements Panel {
  readonly dom: HTMLElement;
  readonly top = true;
  private query: SearchQuery;
  private readonly searchField: HTMLInputElement;
  private readonly replaceField: HTMLInputElement;
  private readonly toggles: Record<'caseSensitive' | 'wholeWord' | 'regexp', HTMLButtonElement>;
  private readonly counter: HTMLElement;
  private readonly replaceRow: HTMLElement;
  private readonly expander: HTMLButtonElement;
  private readonly navigation: HTMLButtonElement[];
  private readonly replaceButtons: HTMLButtonElement[];
  private replaceOpen: boolean;
  private readonly view: EditorView;

  constructor(view: EditorView) {
    this.view = view;
    this.query = getSearchQuery(view.state);
    this.replaceOpen = replaceOpenByDefault && !view.state.readOnly;

    this.searchField = this.field('Find', this.query.search, true);
    this.searchField.addEventListener('keydown', (event) => this.onSearchKey(event));

    this.replaceField = this.field('Replace', this.query.replace, false);
    this.replaceField.addEventListener('keydown', (event) => this.onReplaceKey(event));

    const toggle = (key: keyof FindPanel['toggles'], label: string, title: string) =>
      button('tg-find-toggle', title, label, () => this.toggle(key));
    this.toggles = {
      caseSensitive: toggle('caseSensitive', 'Aa', 'Match case (Alt+C)'),
      wholeWord: toggle('wholeWord', 'ab', 'Match whole word (Alt+W)'),
      regexp: toggle('regexp', '.*', 'Use regular expression (Alt+R)'),
    };
    this.toggles.wholeWord.classList.add('tg-find-word');

    this.counter = document.createElement('span');
    this.counter.className = 'tg-find-count';
    this.counter.setAttribute('aria-live', 'polite');

    this.navigation = [
      button('tg-find-button', 'Previous match (Shift+Enter)', icon(ArrowUp), () => findPrevious(view)),
      button('tg-find-button', 'Next match (Enter)', icon(ArrowDown), () => findNext(view)),
    ];
    const close = button('tg-find-button', 'Close (Escape)', icon(X), () => closeSearchPanel(view));

    this.expander = button('tg-find-expander', 'Toggle replace (Ctrl+Shift+H)', icon(ChevronRight, 14), () => {
      this.setReplaceOpen(!this.replaceOpen);
      (this.replaceOpen ? this.replaceField : this.searchField).focus();
    });

    this.replaceButtons = [
      button('tg-find-text-button', 'Replace (Enter)', 'Replace', () => replaceNext(view)),
      button('tg-find-text-button', 'Replace all (Ctrl+Enter)', 'All', () => replaceAll(view)),
    ];

    const searchBox = this.box(this.searchField, Object.values(this.toggles));
    const findRow = this.row('tg-find-row', [searchBox, this.counter, ...this.navigation, close]);
    this.replaceRow = this.row('tg-find-row', [this.box(this.replaceField, []), ...this.replaceButtons]);

    const rows = document.createElement('div');
    rows.className = 'tg-find-rows';
    rows.append(findRow, this.replaceRow);

    this.dom = document.createElement('div');
    this.dom.className = 'tg-find';
    this.dom.setAttribute('role', 'search');
    this.dom.addEventListener('keydown', (event) => this.onPanelKey(event));
    this.dom.append(this.expander, rows);

    this.setReplaceOpen(this.replaceOpen);
    this.render();
  }

  private field(placeholder: string, value: string, main: boolean): HTMLInputElement {
    const input = document.createElement('input');
    input.className = 'tg-find-input';
    input.placeholder = placeholder;
    input.value = value;
    input.spellcheck = false;
    input.setAttribute('aria-label', placeholder);
    if (main) input.setAttribute('main-field', 'true');
    input.addEventListener('input', () => this.commit());
    return input;
  }

  private box(input: HTMLInputElement, extras: HTMLElement[]): HTMLElement {
    const box = document.createElement('div');
    box.className = 'tg-find-box';
    box.append(input, ...extras);
    return box;
  }

  private row(className: string, children: HTMLElement[]): HTMLElement {
    const row = document.createElement('div');
    row.className = className;
    row.append(...children);
    return row;
  }

  mount() {
    this.searchField.select();
  }

  /** Called by the Ctrl+Shift+H binding. */
  showReplace() {
    if (this.view.state.readOnly) return;
    this.setReplaceOpen(true);
    this.replaceField.focus();
    this.replaceField.select();
  }

  private setReplaceOpen(open: boolean) {
    const allowed = open && !this.view.state.readOnly;
    this.replaceOpen = allowed;
    replaceOpenByDefault = allowed;
    this.replaceRow.hidden = !allowed;
    this.expander.hidden = this.view.state.readOnly;
    this.expander.classList.toggle('tg-open', allowed);
    this.expander.setAttribute('aria-expanded', String(allowed));
  }

  private toggle(key: keyof FindPanel['toggles']) {
    this.commit({ [key]: !this.query[key] });
  }

  private commit(patch: Partial<Record<keyof FindPanel['toggles'], boolean>> = {}) {
    const query = new SearchQuery({
      search: this.searchField.value,
      replace: this.replaceField.value,
      caseSensitive: patch.caseSensitive ?? this.query.caseSensitive,
      wholeWord: patch.wholeWord ?? this.query.wholeWord,
      regexp: patch.regexp ?? this.query.regexp,
      literal: this.query.literal,
    });
    if (query.eq(this.query)) return;
    this.query = query;
    this.view.dispatch({ effects: setSearchQuery.of(query) });
  }

  private onSearchKey(event: KeyboardEvent) {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    if (event.altKey) selectMatches(this.view);
    else if (event.shiftKey) findPrevious(this.view);
    else findNext(this.view);
  }

  private onReplaceKey(event: KeyboardEvent) {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    if (event.ctrlKey || event.metaKey) replaceAll(this.view);
    else replaceNext(this.view);
  }

  private onPanelKey(event: KeyboardEvent) {
    if (event.altKey && !event.ctrlKey && !event.metaKey) {
      const key = ({ c: 'caseSensitive', w: 'wholeWord', r: 'regexp' } as const)[event.key.toLowerCase()];
      if (key) {
        event.preventDefault();
        this.toggle(key);
        return;
      }
    }
    if (event.key === 'Enter') return;
    // F3, Ctrl+G, Escape, Ctrl+F… from the search keymap.
    if (runScopeHandlers(this.view, event, 'search-panel')) event.preventDefault();
  }

  update(update: ViewUpdate) {
    for (const transaction of update.transactions) {
      for (const effect of transaction.effects) {
        if (effect.is(setSearchQuery) && !effect.value.eq(this.query)) this.setQuery(effect.value);
      }
    }
    if (update.docChanged || update.selectionSet || update.transactions.some((t) => t.effects.length)) {
      this.render();
    }
  }

  private setQuery(query: SearchQuery) {
    this.query = query;
    if (this.searchField.value !== query.search) this.searchField.value = query.search;
    if (this.replaceField.value !== query.replace) this.replaceField.value = query.replace;
  }

  private render() {
    const query = this.query;
    for (const [key, element] of Object.entries(this.toggles) as Array<[keyof FindPanel['toggles'], HTMLButtonElement]>) {
      element.classList.toggle('tg-active', query[key]);
      element.setAttribute('aria-pressed', String(query[key]));
    }

    const invalid = Boolean(query.search) && !query.valid;
    this.searchField.parentElement!.classList.toggle('tg-invalid', invalid);

    const { total, current } = countMatches(this.view.state, query);
    const more = total >= MAX_COUNTED ? '+' : '';
    this.counter.textContent = !query.search
      ? ''
      : invalid
        ? 'Invalid'
        : total === 0
          ? 'No results'
          : current
            ? `${current} of ${total}${more}`
            : `${total}${more} found`;
    this.counter.classList.toggle('tg-none', Boolean(query.search) && total === 0);

    for (const element of [...this.navigation, ...this.replaceButtons]) element.disabled = total === 0;
  }
}

const panelTheme = EditorView.theme({
  // The widget floats over the text; CodeMirror's default (300) would put it
  // above dialogs (z-50) because the panels sit outside the scroller's stacking context.
  '.cm-panels.cm-panels-top:has(> .tg-find)': {
    zIndex: '30',
    border: 'none',
    background: 'transparent',
    height: '0',
    overflow: 'visible',
  },
  '.tg-find': {
    position: 'absolute',
    top: '6px',
    right: '18px',
    display: 'flex',
    alignItems: 'stretch',
    gap: '2px',
    padding: '4px',
    borderRadius: '8px',
    border: '1px solid var(--c-343a46)',
    backgroundColor: 'var(--c-1a1e27)',
    boxShadow: '0 8px 24px rgba(0, 0, 0, 0.35)',
    fontFamily: 'inherit',
    fontSize: '12px',
    color: 'var(--c-d5d8df)',
  },
  '.tg-find-rows': { display: 'flex', flexDirection: 'column', gap: '4px' },
  '.tg-find-row': { display: 'flex', alignItems: 'center', gap: '2px' },
  '.tg-find-row[hidden]': { display: 'none' },
  '.tg-find-box': {
    display: 'flex',
    alignItems: 'center',
    gap: '1px',
    width: '250px',
    height: '26px',
    padding: '0 3px 0 0',
    borderRadius: '5px',
    border: '1px solid var(--c-343a46)',
    backgroundColor: 'var(--c-171b24)',
  },
  '.tg-find-box:focus-within': { borderColor: 'var(--color-blue-500, #3b82f6)' },
  '.tg-find-box.tg-invalid': { borderColor: 'var(--color-red-500, #ef4444)' },
  '.tg-find-input': {
    flex: '1',
    minWidth: '0',
    height: '100%',
    padding: '0 8px',
    border: 'none',
    outline: 'none',
    background: 'transparent',
    color: 'inherit',
    font: 'inherit',
  },
  '.tg-find-input::placeholder': { color: 'var(--c-737d8d)' },
  '.tg-find-toggle, .tg-find-button, .tg-find-expander, .tg-find-text-button': {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: '0',
    border: '1px solid transparent',
    borderRadius: '4px',
    background: 'transparent',
    color: 'var(--c-9ca3af)',
    cursor: 'pointer',
    padding: '0',
    font: 'inherit',
  },
  '.tg-find-toggle': {
    width: '22px',
    height: '20px',
    fontSize: '11px',
    fontWeight: '600',
    fontFamily: 'var(--font-mono, ui-monospace, monospace)',
  },
  '.tg-find-word': { textDecoration: 'underline', textUnderlineOffset: '2px' },
  '.tg-find-toggle.tg-active': {
    color: 'var(--color-blue-400, #60a5fa)',
    borderColor: 'color-mix(in srgb, var(--color-blue-500, #3b82f6) 60%, transparent)',
    backgroundColor: 'color-mix(in srgb, var(--color-blue-500, #3b82f6) 18%, transparent)',
  },
  '.tg-find-button': { width: '26px', height: '26px' },
  '.tg-find-expander': { width: '18px', alignSelf: 'stretch' },
  '.tg-find-expander[hidden]': { display: 'none' },
  '.tg-find-expander svg': { transition: 'transform 120ms ease' },
  '.tg-find-expander.tg-open svg': { transform: 'rotate(90deg)' },
  '.tg-find-text-button': { height: '26px', padding: '0 8px', fontSize: '11.5px' },
  '.tg-find-toggle:hover, .tg-find-button:hover:not(:disabled), .tg-find-expander:hover, .tg-find-text-button:hover:not(:disabled)': {
    backgroundColor: 'var(--c-2b303b)',
    color: 'var(--c-e5e7eb)',
  },
  '.tg-find-button:disabled, .tg-find-text-button:disabled': { opacity: '0.4', cursor: 'default' },
  '.tg-find-count': {
    minWidth: '72px',
    padding: '0 6px',
    fontSize: '11.5px',
    color: 'var(--c-858d9b)',
    whiteSpace: 'nowrap',
    fontVariantNumeric: 'tabular-nums',
  },
  '.tg-find-count.tg-none': { color: 'var(--color-red-400, #f87171)' },
  '.cm-searchMatch': {
    backgroundColor: 'color-mix(in srgb, #f59e0b 28%, transparent)',
    outline: '1px solid color-mix(in srgb, #f59e0b 55%, transparent)',
    borderRadius: '2px',
  },
  '.cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'color-mix(in srgb, #f97316 55%, transparent)',
  },
});

/** Opens the widget with the replace row expanded. */
function openReplace(view: EditorView): boolean {
  if (view.state.readOnly) return false;
  openSearchPanel(view);
  const panel = view.dom.querySelector('.tg-find');
  const instance = panel && panels.get(panel);
  instance?.showReplace();
  return true;
}

const panels = new WeakMap<Element, FindPanel>();

/** Find / replace widget; add after `basicSetup` so it replaces the default search bar. */
export function findWidget(): Extension {
  return [
    search({
      top: true,
      createPanel: (view) => {
        const panel = new FindPanel(view);
        panels.set(panel.dom, panel);
        return panel;
      },
    }),
    Prec.high(keymap.of([{ key: 'Mod-Shift-h', run: openReplace, scope: 'editor search-panel', preventDefault: true }])),
    panelTheme,
  ];
}
