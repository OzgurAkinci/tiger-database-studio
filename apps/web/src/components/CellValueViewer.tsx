import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { Check, ChevronDown, ChevronRight, Copy, Maximize2, Minimize2, Save, X } from '../icons';
import {
  cellFileName,
  describeCell,
  hexDump,
  highlightJson,
  highlightXml,
  tokenLines,
  type CellDetail,
  type Token,
  type TokenKind,
} from '../lib/cellValue';
import { saveBlobFile, saveTextFile } from '../lib/sqlFile';

/**
 * Cell value viewer beside the result grid: JSON as a tree or colored text,
 * XML colored (SVG also as a picture), long text with line numbers, and binary
 * values as an image, hex dump or UTF-8 text. It can be widened by dragging or
 * expanded over the window, and the value can be copied or saved to a file.
 */

type Mode = 'tree' | 'formatted' | 'raw' | 'preview' | 'image' | 'hex' | 'text';

const MODE_LABELS: Record<Mode, string> = {
  tree: 'Tree',
  formatted: 'Formatted',
  raw: 'Raw',
  preview: 'Preview',
  image: 'Image',
  hex: 'Hex',
  text: 'Text',
};

const KIND_LABELS: Record<CellDetail['kind'], string> = {
  null: 'NULL',
  boolean: 'Boolean',
  number: 'Number',
  json: 'JSON',
  xml: 'XML',
  binary: 'Binary',
  text: 'Text',
};

function modesFor(detail: CellDetail): Mode[] {
  switch (detail.kind) {
    case 'json':
      return ['tree', 'formatted', 'raw'];
    case 'xml':
      return detail.svg ? ['preview', 'formatted', 'raw'] : ['formatted', 'raw'];
    case 'binary':
      return [
        ...(detail.imageMime ? (['image'] as const) : []),
        ...(detail.utf8 !== undefined ? (['text'] as const) : []),
        'hex',
      ];
    default:
      return ['text'];
  }
}

const WIDTH_KEY = 'tiger.cellViewer.width';
const MODES_KEY = 'tiger.cellViewer.modes';
const MIN_WIDTH = 260;
const DEFAULT_WIDTH = 380;
/** Larger texts are shown without colors and line numbers (rendering cost). */
const HIGHLIGHT_LIMIT = 300_000;
const LINE_NUMBER_LIMIT = 20_000;

function readJson<T>(key: string, fallback: T): T {
  try {
    const stored = localStorage.getItem(key);
    return stored ? (JSON.parse(stored) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage full or blocked: the choice only lasts for this session.
  }
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

const formatBytes = (bytes: number) =>
  bytes < 1024 ? `${bytes.toLocaleString()} bytes` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(2)} MB`;

interface CellValueViewerProps {
  column: string;
  rowNumber: number;
  value: unknown;
  onClose: () => void;
}

export default function CellValueViewer({ column, rowNumber, value, onClose }: CellValueViewerProps) {
  const detail = useMemo(() => describeCell(value), [value]);
  const modes = modesFor(detail);
  const [preferred, setPreferred] = useState<Partial<Record<CellDetail['kind'], Mode>>>(() => readJson(MODES_KEY, {}));
  const mode = preferred[detail.kind] && modes.includes(preferred[detail.kind]!) ? preferred[detail.kind]! : modes[0];
  const [wrap, setWrap] = useState(true);
  const [expanded, setExpanded] = useState(false);
  const [width, setWidth] = useState(() => readJson(WIDTH_KEY, DEFAULT_WIDTH));
  const [copied, setCopied] = useState(false);
  const [imageSize, setImageSize] = useState<{ width: number; height: number } | null>(null);
  const [fit, setFit] = useState(true);
  const asideRef = useRef<HTMLElement>(null);

  // A new value starts with its image size unknown and fitted.
  const [shownValue, setShownValue] = useState(value);
  if (shownValue !== value) {
    setShownValue(value);
    setImageSize(null);
    setFit(true);
  }

  const chooseMode = (next: Mode) => {
    const updated = { ...preferred, [detail.kind]: next };
    setPreferred(updated);
    writeJson(MODES_KEY, updated);
  };

  const imageUrl = useMemo(() => {
    if (detail.bytes && detail.imageMime) return `data:${detail.imageMime};base64,${toBase64(detail.bytes)}`;
    // SVG text: shown through <img>, so its scripts never run.
    if (detail.svg) return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(detail.raw)}`;
    return null;
  }, [detail]);

  /** Text of the current view, for copying. */
  const shownText = () => {
    if (detail.kind === 'null') return '';
    if (detail.kind === 'binary') return mode === 'text' && detail.utf8 !== undefined ? detail.utf8 : detail.raw;
    return mode === 'raw' ? detail.raw : detail.text;
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(shownText());
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {
      // Ignore if the clipboard is unavailable.
    }
  };

  const save = async () => {
    const name = cellFileName(column, detail);
    const extension = name.slice(name.lastIndexOf('.'));
    if (detail.bytes) {
      const mime = detail.imageMime ?? 'application/octet-stream';
      await saveBlobFile(name, new Blob([detail.bytes.slice()], { type: mime }), {
        description: detail.imageMime ? 'Image' : 'Binary data',
        mime,
        extensions: [extension],
      });
      return;
    }
    const mime = detail.kind === 'json' ? 'application/json' : detail.kind === 'xml' ? (detail.svg ? 'image/svg+xml' : 'application/xml') : 'text/plain';
    await saveTextFile(name, mode === 'raw' ? detail.raw : detail.text, { description: KIND_LABELS[detail.kind], mime, extensions: [extension] });
  };

  // Escape leaves the expanded view first, then closes the panel.
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    if (expanded) setExpanded(false);
    else onClose();
  };

  // Dragging the left edge widens the panel; the width is remembered.
  const startResize = (event: PointerEvent) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = asideRef.current?.getBoundingClientRect().width ?? width;
    const parentWidth = asideRef.current?.parentElement?.getBoundingClientRect().width ?? window.innerWidth;
    let latest = startWidth;
    const move = (moveEvent: globalThis.PointerEvent) => {
      latest = Math.round(Math.min(Math.max(startWidth + startX - moveEvent.clientX, MIN_WIDTH), parentWidth * 0.75));
      setWidth(latest);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      document.body.style.cursor = '';
      writeJson(WIDTH_KEY, latest);
    };
    document.body.style.cursor = 'col-resize';
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  // The expanded view takes focus so Escape reaches it.
  useEffect(() => {
    if (expanded) asideRef.current?.focus({ preventScroll: true });
  }, [expanded]);

  const meta =
    detail.kind === 'binary'
      ? `${formatBytes(detail.length)}${detail.imageMime ? ` · ${detail.imageMime}` : ''}${imageSize ? ` · ${imageSize.width}×${imageSize.height}` : ''}${detail.encoding === 'base64' ? ' · base64' : ''}`
      : detail.kind === 'null'
        ? null
        : `${detail.length.toLocaleString()} chars${detail.lines > 1 ? ` · ${detail.lines.toLocaleString()} lines` : ''}${detail.svg && imageSize ? ` · ${imageSize.width}×${imageSize.height}` : ''}`;

  const textMode = mode === 'formatted' || mode === 'raw' || mode === 'text';

  const iconButton = 'rounded p-1 text-gray-500 hover:bg-(--c-292e39) hover:text-white';

  const panel = (
    <aside
      ref={asideRef}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      style={expanded ? undefined : { width }}
      className={
        expanded
          ? 'fixed inset-6 z-50 flex flex-col overflow-hidden rounded-lg border border-(--c-343a46) bg-(--c-14171d) shadow-2xl outline-none'
          : 'relative flex max-w-[75%] min-w-[260px] shrink-0 flex-col border-l border-(--c-292d36) bg-(--c-14171d) outline-none'
      }
      aria-label="Cell value"
    >
      {!expanded && (
        <div
          onPointerDown={startResize}
          className="absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize hover:bg-blue-500/30"
          title="Drag to resize"
        />
      )}
      <div className="flex items-center gap-2 border-b border-(--c-292d36) px-3 py-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-xs font-semibold text-(--c-e5e7eb)" title={column}>
              {column}
            </span>
            <span className="shrink-0 rounded bg-(--c-292e39) px-1.5 py-0.5 text-[9px] uppercase text-gray-400">
              {detail.imageMime ? 'Image' : KIND_LABELS[detail.kind]}
            </span>
          </div>
          <div className="mt-0.5 truncate text-[10px] text-gray-500">
            Row {rowNumber.toLocaleString()}
            {meta && ` · ${meta}`}
          </div>
        </div>
        {detail.kind !== 'null' && (
          <button type="button" onClick={() => void save()} title="Save to file…" className={iconButton}>
            <Save size={13} />
          </button>
        )}
        <button type="button" onClick={() => void copy()} title="Copy value" className={iconButton}>
          {copied ? <Check size={13} className="text-emerald-400" /> : <Copy size={13} />}
        </button>
        <button
          type="button"
          onClick={() => setExpanded((current) => !current)}
          title={expanded ? 'Back to the panel' : 'Expand'}
          className={iconButton}
        >
          {expanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
        </button>
        <button type="button" onClick={onClose} title="Close (Esc)" className={iconButton}>
          <X size={13} />
        </button>
      </div>

      {(modes.length > 1 || textMode || mode === 'image' || mode === 'preview') && detail.kind !== 'null' && (
        <div className="flex items-center gap-1 border-b border-(--c-292d36) px-2 py-1">
          {modes.length > 1 &&
            modes.map((item) => (
              <button
                key={item}
                type="button"
                onClick={() => chooseMode(item)}
                className={`rounded px-2 py-0.5 text-[11px] ${
                  item === mode ? 'bg-blue-500/15 text-blue-400' : 'text-gray-500 hover:bg-(--c-252a34) hover:text-(--c-d5d8df)'
                }`}
              >
                {MODE_LABELS[item]}
              </button>
            ))}
          <span className="flex-1" />
          {textMode && (
            <button
              type="button"
              onClick={() => setWrap((current) => !current)}
              title={wrap ? 'Do not wrap long lines' : 'Wrap long lines'}
              className={`rounded px-1.5 py-0.5 text-[10px] ${wrap ? 'bg-blue-500/10 text-blue-400' : 'text-gray-500 hover:text-white'}`}
            >
              Wrap
            </button>
          )}
          {(mode === 'image' || mode === 'preview') && (
            <button
              type="button"
              onClick={() => setFit((current) => !current)}
              title={fit ? 'Show at actual size' : 'Fit to the panel'}
              className="rounded px-1.5 py-0.5 text-[10px] text-gray-500 hover:text-white"
            >
              {fit ? 'Fit' : '100%'}
            </button>
          )}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto">
        {detail.kind === 'null' ? (
          <span className="block p-3 text-xs italic text-gray-600">NULL</span>
        ) : (mode === 'image' || mode === 'preview') && imageUrl ? (
          <div className={`flex min-h-full p-3 ${fit ? 'items-center justify-center' : 'items-start justify-start'}`}>
            <img
              src={imageUrl}
              alt={`${column} (row ${rowNumber})`}
              onLoad={(event) =>
                setImageSize({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })
              }
              onClick={() => setFit((current) => !current)}
              style={fit ? undefined : { imageRendering: 'pixelated' }}
              className={`rounded border border-(--c-292d36) bg-[repeating-conic-gradient(#8882_0%_25%,transparent_0%_50%)] bg-[length:16px_16px] ${
                fit ? 'max-h-full max-w-full cursor-zoom-in object-contain' : 'max-w-none cursor-zoom-out'
              }`}
            />
          </div>
        ) : mode === 'tree' ? (
          <JsonTree key={`${rowNumber}:${column}`} value={detail.json} />
        ) : mode === 'hex' && detail.bytes ? (
          <pre className="whitespace-pre p-3 font-mono text-[12px] leading-relaxed text-(--c-d5d8df)">
            {hexDump(detail.bytes, expanded ? 65536 : 16384)}
          </pre>
        ) : (
          <CodeView
            text={mode === 'text' && detail.utf8 !== undefined ? detail.utf8 : mode === 'raw' ? detail.raw : detail.text}
            language={mode === 'formatted' ? (detail.kind === 'json' ? 'json' : 'xml') : null}
            wrap={wrap}
          />
        )}
      </div>
    </aside>
  );

  if (!expanded) return panel;
  return createPortal(
    <>
      <div className="fixed inset-0 z-50 bg-black/50" onClick={() => setExpanded(false)} />
      {panel}
    </>,
    document.body,
  );
}

// ---------------------------------------------------------------------------
// Colored text with line numbers
// ---------------------------------------------------------------------------

const TOKEN_CLASSES: Record<TokenKind, string> = {
  key: 'text-(--tree-key)',
  string: 'text-(--tree-string)',
  number: 'text-(--tree-number)',
  literal: 'text-(--tree-bool)',
  punct: 'text-gray-500',
  tag: 'text-(--tree-key)',
  attr: 'text-(--tree-special)',
  comment: 'italic text-(--tree-muted)',
  text: '',
};

function CodeView({ text, language, wrap }: { text: string; language: 'json' | 'xml' | null; wrap: boolean }) {
  const lines = useMemo(() => {
    if (text.length > HIGHLIGHT_LIMIT) return null;
    const tokens: Token[] = language === 'json' ? highlightJson(text) : language === 'xml' ? highlightXml(text) : [{ kind: 'text', text }];
    const split = tokenLines(tokens);
    return split.length > LINE_NUMBER_LIMIT ? null : split;
  }, [text, language]);

  const wrapClass = wrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre';

  if (!lines) {
    return <pre className={`p-3 font-mono text-[12px] leading-relaxed text-(--c-d5d8df) ${wrapClass}`}>{text}</pre>;
  }

  // One line: no gutter.
  const gutter = lines.length > 1;
  return (
    <div
      className={`grid py-2 font-mono text-[12px] leading-relaxed text-(--c-d5d8df) ${gutter ? 'grid-cols-[auto_1fr]' : 'grid-cols-1 px-3'} ${wrap ? '' : 'w-max min-w-full'}`}
    >
      {lines.map((line, index) => (
        <LineRow key={index} number={gutter ? index + 1 : null} wrapClass={wrapClass}>
          {line.map((token, tokenIndex) =>
            token.kind === 'text' ? (
              token.text
            ) : (
              <span key={tokenIndex} className={TOKEN_CLASSES[token.kind]}>
                {token.text}
              </span>
            ),
          )}
          {line.length === 0 && '​'}
        </LineRow>
      ))}
    </div>
  );
}

function LineRow({ number, wrapClass, children }: { number: number | null; wrapClass: string; children: ReactNode }) {
  return (
    <>
      {number !== null && (
        <span className="select-none border-r border-(--c-292d36) pl-3 pr-2 text-right text-[11px] text-(--tree-muted)">{number}</span>
      )}
      <span className={`${number !== null ? 'pl-3 pr-3' : ''} ${wrapClass}`}>{children}</span>
    </>
  );
}

// ---------------------------------------------------------------------------
// JSON tree
// ---------------------------------------------------------------------------

/** Children listed before a "show more" line. */
const CHILD_PAGE = 200;
/** Levels open at first. */
const OPEN_DEPTH = 2;

const pathOf = (parent: string, key: string, inArray: boolean) =>
  inArray ? `${parent}[${key}]` : /^[A-Za-z_$][\w$]*$/.test(key) ? `${parent}.${key}` : `${parent}[${JSON.stringify(key)}]`;

function JsonTree({ value }: { value: unknown }) {
  /** Per path, open or closed when the user changed it; others follow `all`, or the depth. */
  const [overrides, setOverrides] = useState<Map<string, boolean>>(() => new Map());
  const [all, setAll] = useState<boolean | null>(null);
  const [shown, setShown] = useState<Map<string, number>>(() => new Map());
  const [copiedPath, setCopiedPath] = useState<string | null>(null);

  const isOpen = (path: string, depth: number) => overrides.get(path) ?? all ?? depth < OPEN_DEPTH;

  const toggle = (path: string, depth: number) =>
    setOverrides((previous) => new Map(previous).set(path, !isOpen(path, depth)));

  const setEverything = (open: boolean) => {
    setAll(open);
    setOverrides(new Map());
  };

  const copyPath = (path: string) => {
    void navigator.clipboard?.writeText(path).then(
      () => {
        setCopiedPath(path);
        window.setTimeout(() => setCopiedPath((current) => (current === path ? null : current)), 1200);
      },
      () => undefined,
    );
  };

  const rows: ReactNode[] = [];
  const visit = (key: string | null, item: unknown, path: string, depth: number, inArray: boolean, last: boolean) => {
    const container = item !== null && typeof item === 'object';
    const entries = container ? (Array.isArray(item) ? item.map((child, index) => [String(index), child] as const) : Object.entries(item as Record<string, unknown>)) : [];
    const open = container && entries.length > 0 && isOpen(path, depth);
    const brackets = Array.isArray(item) ? ['[', ']'] : ['{', '}'];
    const comma = last ? '' : ',';

    rows.push(
      <div key={path} className="flex items-start whitespace-nowrap hover:bg-(--c-1c2028)" style={{ paddingLeft: depth * 14 }}>
        <span className="inline-flex w-4 shrink-0 justify-center pt-0.5">
          {container && entries.length > 0 && (
            <button type="button" onClick={() => toggle(path, depth)} className="text-gray-500 hover:text-white" aria-label={open ? 'Collapse' : 'Expand'}>
              {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            </button>
          )}
        </span>
        <span className="min-w-0">
          {key !== null && (
            <button
              type="button"
              onClick={() => copyPath(path)}
              title={`Copy path ${path}`}
              className={inArray ? 'text-(--tree-muted) hover:underline' : 'text-(--tree-key) hover:underline'}
            >
              {inArray ? key : JSON.stringify(key)}
            </button>
          )}
          {key !== null && <span className="text-gray-500">: </span>}
          {container ? (
            open ? (
              <span className="text-gray-500">{brackets[0]}</span>
            ) : (
              <button type="button" onClick={() => entries.length > 0 && toggle(path, depth)} className="text-gray-500 hover:text-white">
                {brackets[0]}
                {entries.length > 0 && <span className="px-1 text-[11px] text-(--tree-muted)">{Array.isArray(item) ? `${entries.length} items` : `${entries.length} keys`}</span>}
                {brackets[1]}
                {comma}
              </button>
            )
          ) : (
            <span className={`whitespace-pre-wrap break-all ${scalarClass(item)}`}>
              {JSON.stringify(item)}
              <span className="text-gray-500">{comma}</span>
            </span>
          )}
          {copiedPath === path && <span className="ml-2 text-[10px] text-emerald-400">path copied</span>}
        </span>
      </div>,
    );

    if (!open) return;
    const limit = shown.get(path) ?? CHILD_PAGE;
    entries.slice(0, limit).forEach(([childKey, child], index) =>
      visit(childKey, child, pathOf(path, childKey, Array.isArray(item)), depth + 1, Array.isArray(item), index === entries.length - 1),
    );
    if (entries.length > limit) {
      rows.push(
        <div key={`${path}…`} style={{ paddingLeft: (depth + 1) * 14 + 16 }}>
          <button
            type="button"
            onClick={() => setShown((previous) => new Map(previous).set(path, limit + CHILD_PAGE))}
            className="text-[11px] text-blue-400 hover:underline"
          >
            Show {Math.min(CHILD_PAGE, entries.length - limit)} more of {(entries.length - limit).toLocaleString()}
          </button>
        </div>,
      );
    }
    rows.push(
      <div key={`${path}}`} className="text-gray-500" style={{ paddingLeft: depth * 14 + 16 }}>
        {brackets[1]}
        {comma}
      </div>,
    );
  };
  visit(null, value, '$', 0, false, true);

  return (
    <div className="py-1.5 font-mono text-[12px] leading-relaxed text-(--c-d5d8df)">
      <div className="mb-1 flex gap-2 px-3 font-sans text-[10px]">
        <button type="button" onClick={() => setEverything(true)} className="text-gray-500 hover:text-white">
          Expand all
        </button>
        <button type="button" onClick={() => setEverything(false)} className="text-gray-500 hover:text-white">
          Collapse all
        </button>
      </div>
      <div className="px-1">{rows}</div>
    </div>
  );
}

function scalarClass(value: unknown): string {
  if (typeof value === 'string') return 'text-(--tree-string)';
  if (typeof value === 'number') return 'text-(--tree-number)';
  if (typeof value === 'boolean') return 'text-(--tree-bool)';
  return 'text-(--tree-muted)';
}
