import { useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  FileCode2,
  Key,
  Loader2,
  Pencil,
  Search,
  Settings,
  Settings2,
  ShieldCheck,
  Table2,
  Terminal,
  Trash2,
  Upload,
  X,
  Zap,
} from '../icons';

import { useCustomFonts, type AppSettings } from '../hooks/useSettings';
import {
  addCustomFont,
  canListInstalledFonts,
  customFamilyNames,
  FONT_EXTENSIONS,
  fontStack,
  isFontAvailable,
  listInstalledFonts,
  removeCustomFamily,
  ROLE_LABELS,
  roleKind,
  SUGGESTED_FONTS,
  type CustomFontFile,
} from '../lib/fonts';
import {
  DEFAULT_SETTINGS,
  LIMITS,
  normalizeSettings,
  ROW_DENSITY_PADDING,
  rowDensityOf,
  TAB_SIZE_OPTIONS,
  type FontRole,
  type LetterCase,
  type RowDensity,
} from '../lib/settings';
import { formatSql } from '../lib/sqlFormat';
import {
  DATE_PRESETS,
  dateFormatter,
  type DateDisplaySettings,
  type DatePreset,
  type DateTimeZone,
} from '../lib/dateFormat';
import ShortcutsSettings from './ShortcutsSettings';
import SnippetsSettings from './SnippetsSettings';
import Modal, {
  inputClass,
  labelClass,
  primaryButtonClass,
  secondaryButtonClass,
} from './Modal';

interface SettingsDialogProps {
  settings: AppSettings;
  onClose: () => void;
  onSave: (settings: AppSettings) => void;
}

type Section =
  | 'appearance'
  | 'fonts'
  | 'editor'
  | 'format'
  | 'snippets'
  | 'results'
  | 'query'
  | 'shortcuts';

const SECTIONS: Array<{ id: Section; label: string; icon: ReactNode }> = [
  { id: 'appearance', label: 'Appearance', icon: <Settings2 size={15} /> },
  { id: 'fonts', label: 'Fonts', icon: <Pencil size={15} /> },
  { id: 'editor', label: 'Query editor', icon: <Terminal size={15} /> },
  { id: 'format', label: 'Formatting', icon: <FileCode2 size={15} /> },
  { id: 'snippets', label: 'Snippets', icon: <Zap size={15} /> },
  { id: 'results', label: 'Results', icon: <Table2 size={15} /> },
  { id: 'query', label: 'Execution', icon: <ShieldCheck size={15} /> },
  { id: 'shortcuts', label: 'Shortcuts', icon: <Key size={15} /> },
];

const hintClass = 'mt-1.5 text-[11px] text-(--c-737d8d)';
const sectionTitleClass = 'text-sm font-semibold text-(--c-e5e7eb)';

const SAMPLES: Record<'sans' | 'mono', string> = {
  sans: 'Müşteri siparişleri — Quick brown fox 0123456789',
  mono: "SELECT c.id, c.name FROM customers c WHERE c.city <> 'İzmir'; -- != => 0O 1lI",
};

const FORMAT_SAMPLE =
  "select c.id, c.name, count(o.id) as orders, cast(sum(o.total) as decimal(12,2)) total from customers c left join orders o on o.customer_id=c.id and o.status<>'cancelled' where c.city in ('İzmir','Ankara') or c.vip=true group by c.id, c.name having count(o.id)>3 order by total desc; update customers set vip=true where id=42;";

const CASE_OPTIONS: Array<[LetterCase, string]> = [
  ['upper', 'UPPER'],
  ['lower', 'lower'],
  ['preserve', 'As typed'],
];

// ---------------------------------------------------------------------------
// Small components
// ---------------------------------------------------------------------------

/** Number input that allows empty/partial values while typing; reports valid values. */
function NumberField({
  id,
  value,
  onChange,
  min,
  max,
  step = 1,
  suffix,
  className = 'w-24',
}: {
  id?: string;
  value: number;
  onChange: (value: number) => void;
  min: number;
  max: number;
  step?: number;
  suffix?: string;
  className?: string;
}) {
  const [text, setText] = useState(String(value));
  const [lastValue, setLastValue] = useState(value);

  // Update the input when the value changes externally (e.g. restore defaults).
  if (value !== lastValue) {
    setLastValue(value);
    setText(String(value));
  }

  return (
    <div className="flex items-center gap-2">
      <input
        id={id}
        type="number"
        min={min}
        max={max}
        step={step}
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          const parsed = Number(event.target.value);
          if (event.target.value !== '' && Number.isFinite(parsed) && parsed >= min && parsed <= max) {
            setLastValue(parsed);
            onChange(parsed);
          }
        }}
        onBlur={() => setText(String(value))}
        className={`${inputClass} ${className}`}
      />
      {suffix && <span className="text-xs text-(--c-737d8d)">{suffix}</span>}
    </div>
  );
}

function Toggle({
  checked,
  onChange,
  label,
  hint,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  hint?: string;
}) {
  return (
    <label className="flex cursor-pointer items-start justify-between gap-4 py-1">
      <span>
        <span className="block text-sm text-(--c-d5d8df)">{label}</span>
        {hint && <span className="mt-0.5 block text-[11px] text-(--c-737d8d)">{hint}</span>}
      </span>
      <span className="relative mt-0.5 inline-flex shrink-0">
        <input
          type="checkbox"
          checked={checked}
          onChange={(event) => onChange(event.target.checked)}
          className="peer sr-only"
        />
        <span className="h-5 w-9 rounded-full bg-(--c-343a46) transition peer-checked:bg-blue-600 peer-focus-visible:ring-2 peer-focus-visible:ring-blue-500/60" />
        <span className="absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-[white] transition peer-checked:translate-x-4" />
      </span>
    </label>
  );
}

function Segmented<T extends string | number>({
  value,
  options,
  onChange,
  label,
}: {
  /** Null when no option matches (e.g. custom values). */
  value: T | null;
  options: Array<[T, string]>;
  onChange: (value: T) => void;
  label: string;
}) {
  return (
    <div
      className="grid gap-2"
      style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
      role="radiogroup"
      aria-label={label}
    >
      {options.map(([optionValue, optionLabel]) => (
        <button
          key={String(optionValue)}
          type="button"
          role="radio"
          aria-checked={value === optionValue}
          onClick={() => onChange(optionValue)}
          className={`rounded-md border px-3 py-2 text-sm transition ${
            value === optionValue
              ? 'border-blue-500 bg-blue-500/10 text-blue-400'
              : 'border-(--c-343a46) bg-(--c-171b24) text-gray-400 hover:border-(--c-596273)'
          }`}
        >
          {optionLabel}
        </button>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Font selection
// ---------------------------------------------------------------------------

function FontRoleRow({
  role,
  family,
  onFamilyChange,
  choices,
  size,
}: {
  role: FontRole;
  family: string;
  onFamilyChange: (family: string) => void;
  choices: string[];
  size?: { value: number; onChange: (value: number) => void; min: number; max: number };
}) {
  const listId = `font-choices-${role}`;
  const kind = roleKind(role);
  const trimmed = family.trim();
  const available = isFontAvailable(trimmed);

  return (
    <div className="rounded-lg border border-(--c-2b303b) bg-(--c-171b24) p-3.5">
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <label htmlFor={`font-${role}`} className="text-sm font-medium text-(--c-d5d8df)">
          {ROLE_LABELS[role].title}
        </label>
        <span className="text-[11px] text-(--c-737d8d)">{ROLE_LABELS[role].description}</span>
      </div>

      <div className="flex items-center gap-2">
        <div className="relative flex-1">
          <input
            id={`font-${role}`}
            list={listId}
            value={family}
            placeholder={`Default (${kind === 'mono' ? 'monospace' : 'system UI'})`}
            onChange={(event) => onFamilyChange(event.target.value)}
            className={`${inputClass} pr-8`}
            spellCheck={false}
            autoComplete="off"
          />
          {family && (
            <button
              type="button"
              onClick={() => onFamilyChange('')}
              title="Use the default font"
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-(--c-737d8d) hover:text-white"
            >
              <X size={13} />
            </button>
          )}
          <datalist id={listId}>
            {choices.map((choice) => (
              <option key={choice} value={choice} />
            ))}
          </datalist>
        </div>
        {size && (
          <NumberField
            value={size.value}
            onChange={size.onChange}
            min={size.min}
            max={size.max}
            suffix="px"
            className="w-20"
          />
        )}
      </div>

      {trimmed && !available && (
        <p className="mt-1.5 flex items-center gap-1.5 text-[11px] text-amber-400">
          <AlertTriangle size={12} />
          “{trimmed}” is not installed or added — the default font is used instead.
        </p>
      )}

      <div
        className="mt-2.5 truncate rounded-md border border-(--c-252a33) bg-(--c-111318) px-3 py-2 text-(--c-d5d8df)"
        style={{
          fontFamily: fontStack(trimmed, role),
          fontSize: size ? `${size.value}px` : role === 'ui' ? '13px' : '12px',
        }}
        title="Preview"
      >
        {SAMPLES[kind]}
      </div>
    </div>
  );
}

function FontLibrary({
  fonts,
  installed,
  onDetectInstalled,
  detecting,
}: {
  fonts: CustomFontFile[];
  installed: string[] | null;
  onDetectInstalled: () => void;
  detecting: boolean;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [messages, setMessages] = useState<Array<{ error: boolean; text: string }>>([]);

  const families = useMemo(() => {
    const groups = new Map<string, CustomFontFile[]>();
    for (const font of fonts) groups.set(font.family, [...(groups.get(font.family) ?? []), font]);
    return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [fonts]);

  const addFiles = async (files: FileList | null) => {
    if (!files?.length) return;
    setBusy(true);
    const results: Array<{ error: boolean; text: string }> = [];

    for (const file of Array.from(files)) {
      try {
        const font = await addCustomFont(file);
        results.push({ error: false, text: `Added ${font.family} (${font.fileName}).` });
      } catch (error) {
        results.push({ error: true, text: error instanceof Error ? error.message : String(error) });
      }
    }

    setMessages(results);
    setBusy(false);
    if (inputRef.current) inputRef.current.value = '';
  };

  return (
    <div className="rounded-lg border border-(--c-2b303b) p-3.5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h4 className="text-sm font-medium text-(--c-d5d8df)">Font library</h4>
          <p className={hintClass}>
            Add font files ({FONT_EXTENSIONS.join(', ')}) — they are stored in the app and can be
            used in any section above, even if they are not installed on this computer.
          </p>
        </div>
        <div className="flex shrink-0 gap-2">
          {canListInstalledFonts() && (
            <button
              type="button"
              onClick={onDetectInstalled}
              disabled={detecting}
              className={`${secondaryButtonClass} flex items-center gap-1.5 !px-3 !py-1.5 text-xs`}
              title="List the fonts installed on this computer in the pickers"
            >
              {detecting ? <Loader2 size={13} className="animate-spin" /> : <Search size={13} />}
              {installed ? `${installed.length} installed` : 'Find installed'}
            </button>
          )}
          <button
            type="button"
            onClick={() => inputRef.current?.click()}
            disabled={busy}
            className={`${primaryButtonClass} flex items-center gap-1.5 !px-3 !py-1.5 text-xs`}
          >
            {busy ? <Loader2 size={13} className="animate-spin" /> : <Upload size={13} />}
            Add font files…
          </button>
          <input
            ref={inputRef}
            type="file"
            multiple
            accept={FONT_EXTENSIONS.join(',')}
            className="hidden"
            onChange={(event) => void addFiles(event.target.files)}
          />
        </div>
      </div>

      {messages.length > 0 && (
        <ul className="mt-2.5 space-y-0.5">
          {messages.map((message, index) => (
            <li
              key={index}
              className={`text-[11px] ${message.error ? 'text-red-400' : 'text-emerald-400'}`}
            >
              {message.text}
            </li>
          ))}
        </ul>
      )}

      {families.length > 0 ? (
        <ul className="mt-3 divide-y divide-(--c-252a33) rounded-md border border-(--c-252a33)">
          {families.map(([family, files]) => (
            <li key={family} className="flex items-center gap-3 px-3 py-2">
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm text-(--c-d5d8df)" style={{ fontFamily: `"${family}"` }}>
                  {family}
                </div>
                <div className="truncate text-[11px] text-(--c-737d8d)">
                  {files
                    .map((file) => `${file.weight}${file.style === 'italic' ? ' italic' : ''}`)
                    .join(' · ')}{' '}
                  — {files.length} file{files.length > 1 ? 's' : ''}
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  if (window.confirm(`Remove the font “${family}” from the app?`)) {
                    void removeCustomFamily(family);
                  }
                }}
                title="Remove"
                className="rounded p-1.5 text-(--c-737d8d) hover:bg-red-500/10 hover:text-red-400"
              >
                <Trash2 size={14} />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-3 text-[11px] text-(--c-737d8d)">No fonts added yet.</p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------

export default function SettingsDialog({ settings, onClose, onSave }: SettingsDialogProps) {
  const [draft, setDraft] = useState<AppSettings>(settings);
  const [section, setSection] = useState<Section>('appearance');
  const customFonts = useCustomFonts();
  const [installed, setInstalled] = useState<string[] | null>(null);
  const [detecting, setDetecting] = useState(false);
  const [detectError, setDetectError] = useState<string | null>(null);

  const set = (patch: Partial<AppSettings>) => setDraft((previous) => ({ ...previous, ...patch }));
  const setEditor = (patch: Partial<AppSettings['editor']>) =>
    setDraft((previous) => ({ ...previous, editor: { ...previous.editor, ...patch } }));
  const setResults = (patch: Partial<AppSettings['results']>) =>
    setDraft((previous) => ({ ...previous, results: { ...previous.results, ...patch } }));
  const setFormat = (patch: Partial<AppSettings['format']>) =>
    setDraft((previous) => ({ ...previous, format: { ...previous.format, ...patch } }));
  const formatPreview = useMemo(() => {
    try {
      return formatSql(FORMAT_SAMPLE, null, draft.format, draft.editor.tabSize);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }, [draft.format, draft.editor.tabSize]);
  const setFont = (role: FontRole, family: string) =>
    setDraft((previous) => ({ ...previous, fonts: { ...previous.fonts, [role]: family } }));

  const detectInstalled = async () => {
    setDetecting(true);
    setDetectError(null);
    try {
      setInstalled(await listInstalledFonts());
    } catch (error) {
      setDetectError(
        error instanceof Error && error.name === 'NotAllowedError'
          ? 'Permission to read installed fonts was denied.'
          : 'Installed fonts could not be listed.',
      );
    } finally {
      setDetecting(false);
    }
  };

  /** Picker suggestions: added fonts, installed fonts and existing suggestions. */
  const choicesFor = (role: FontRole) => {
    const custom = customFamilyNames(customFonts);
    const suggested = SUGGESTED_FONTS[roleKind(role)].filter((name) => isFontAvailable(name));
    return [...new Set([...custom, ...suggested, ...(installed ?? [])])];
  };

  const sizeFor = (role: FontRole) => {
    if (role === 'editor') {
      return {
        value: draft.editor.fontSize,
        onChange: (fontSize: number) => setEditor({ fontSize }),
        min: LIMITS.editorFontSize[0],
        max: LIMITS.editorFontSize[1],
      };
    }
    if (role === 'grid') {
      return {
        value: draft.results.fontSize,
        onChange: (fontSize: number) => setResults({ fontSize }),
        min: LIMITS.resultFontSize[0],
        max: LIMITS.resultFontSize[1],
      };
    }
    return undefined;
  };

  return (
    <Modal
      title="Settings"
      subtitle="Stored on this device"
      icon={<Settings size={18} />}
      onClose={onClose}
      widthClass="max-w-[820px]"
      footer={
        <>
          <button
            type="button"
            onClick={() => setDraft({ ...DEFAULT_SETTINGS })}
            className="mr-auto text-xs text-(--c-858d9b) hover:text-white"
            title="Reset every setting in this dialog (added fonts are kept)"
          >
            Restore defaults
          </button>
          <button type="button" onClick={onClose} className={secondaryButtonClass}>
            Cancel
          </button>
          <button type="submit" form="settings-form" className={primaryButtonClass}>
            Save
          </button>
        </>
      }
    >
      <div className="flex h-[min(560px,65vh)]">
        <nav className="w-44 shrink-0 space-y-0.5 border-r border-(--c-2b303b) bg-(--c-171b24) p-2" aria-label="Settings sections">
          {SECTIONS.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setSection(item.id)}
              aria-current={section === item.id ? 'page' : undefined}
              className={`flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-left text-sm transition ${
                section === item.id
                  ? 'bg-blue-500/10 text-blue-400'
                  : 'text-(--c-aab1bd) hover:bg-(--c-252b36) hover:text-white'
              }`}
            >
              {item.icon}
              {item.label}
            </button>
          ))}
        </nav>

        <form
          id="settings-form"
          className="min-w-0 flex-1 space-y-5 overflow-auto p-5"
          onSubmit={(event) => {
            event.preventDefault();
            onSave(normalizeSettings(draft));
          }}
        >
          {section === 'appearance' && (
            <>
              <h3 className={sectionTitleClass}>Appearance</h3>
              <div>
                <span className={labelClass}>Theme</span>
                <Segmented
                  label="Theme"
                  value={draft.theme}
                  onChange={(theme) => set({ theme })}
                  options={[
                    ['dark', 'Dark'],
                    ['dimmed', 'Dimmed'],
                    ['tiger', 'Tiger'],
                    ['light', 'Light'],
                    ['system', 'System'],
                  ]}
                />
              </div>
              <p className={hintClass}>
                Use View → Zoom In / Zoom Out (Ctrl+= / Ctrl+-) to scale the whole interface. Fonts for
                each part of the app are under <strong>Fonts</strong>.
              </p>
              <Toggle
                label="Show memory usage in the status bar"
                hint="The app's RAM use, updated every 2 seconds. Click it for a breakdown by process."
                checked={draft.showMemoryUsage}
                onChange={(showMemoryUsage) => set({ showMemoryUsage })}
              />
            </>
          )}

          {section === 'fonts' && (
            <>
              <div>
                <h3 className={sectionTitleClass}>Fonts</h3>
                <p className={hintClass}>
                  Choose a font for each part of the app. Type any installed font name, pick one from the
                  list, or add your own font files below. Leave empty for the default.
                </p>
              </div>

              <div className="space-y-3">
                {(['ui', 'editor', 'grid', 'code'] as const).map((role) => (
                  <FontRoleRow
                    key={role}
                    role={role}
                    family={draft.fonts[role]}
                    onFamilyChange={(family) => setFont(role, family)}
                    choices={choicesFor(role)}
                    size={sizeFor(role)}
                  />
                ))}
              </div>

              <FontLibrary
                fonts={customFonts}
                installed={installed}
                detecting={detecting}
                onDetectInstalled={() => void detectInstalled()}
              />
              {detectError && <p className="text-[11px] text-red-400">{detectError}</p>}
            </>
          )}

          {section === 'editor' && (
            <>
              <h3 className={sectionTitleClass}>Query editor</h3>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className={labelClass} htmlFor="setting-line-height">
                    Line height
                  </label>
                  <NumberField
                    id="setting-line-height"
                    value={draft.editor.lineHeight}
                    onChange={(lineHeight) => setEditor({ lineHeight })}
                    min={LIMITS.lineHeight[0]}
                    max={LIMITS.lineHeight[1]}
                    step={0.1}
                  />
                </div>
                <div>
                  <span className={labelClass}>Tab size</span>
                  <Segmented
                    label="Tab size"
                    value={draft.editor.tabSize}
                    onChange={(tabSize) => setEditor({ tabSize })}
                    options={TAB_SIZE_OPTIONS.map((size) => [size, `${size} spaces`])}
                  />
                </div>
              </div>
              <p className={hintClass}>The editor font and size are set under Fonts.</p>

              <div className="divide-y divide-(--c-252a33)">
                <Toggle
                  label="Autocomplete while typing"
                  hint="Show table and column suggestions as you type. When off, press Ctrl+Space."
                  checked={draft.editor.autocompleteOnTyping}
                  onChange={(autocompleteOnTyping) => setEditor({ autocompleteOnTyping })}
                />
                <Toggle
                  label="Word wrap"
                  hint="Wrap long lines instead of scrolling horizontally."
                  checked={draft.editor.wordWrap}
                  onChange={(wordWrap) => setEditor({ wordWrap })}
                />
                <Toggle
                  label="Line numbers"
                  checked={draft.editor.lineNumbers}
                  onChange={(lineNumbers) => setEditor({ lineNumbers })}
                />
                <Toggle
                  label="Highlight the current line"
                  checked={draft.editor.highlightActiveLine}
                  onChange={(highlightActiveLine) => setEditor({ highlightActiveLine })}
                />
                <Toggle
                  label="Font ligatures"
                  hint="Combine symbols such as != and => in fonts that support it (Fira Code, JetBrains Mono, Cascadia Code)."
                  checked={draft.editor.ligatures}
                  onChange={(ligatures) => setEditor({ ligatures })}
                />
              </div>
            </>
          )}

          {section === 'format' && (
            <>
              <div>
                <h3 className={sectionTitleClass}>Formatting</h3>
                <p className={hintClass}>
                  Used by Format Document / Format Selection (Shift+Alt+F or the editor's right-click menu).
                  Indentation follows the editor tab size ({draft.editor.tabSize} spaces).
                </p>
              </div>

              <div className="grid grid-cols-3 gap-4">
                {(
                  [
                    ['keywordCase', 'Keywords'],
                    ['functionCase', 'Functions'],
                    ['dataTypeCase', 'Data types'],
                  ] as const
                ).map(([key, label]) => (
                  <div key={key}>
                    <span className={labelClass}>{label}</span>
                    <select
                      aria-label={label}
                      value={draft.format[key]}
                      onChange={(event) => setFormat({ [key]: event.target.value as LetterCase })}
                      className={inputClass}
                    >
                      {CASE_OPTIONS.map(([value, text]) => (
                        <option key={value} value={value}>
                          {text}
                        </option>
                      ))}
                    </select>
                  </div>
                ))}
              </div>

              <div>
                <span className={labelClass}>Layout</span>
                <Segmented
                  label="Layout"
                  value={draft.format.indentStyle}
                  onChange={(indentStyle) => setFormat({ indentStyle })}
                  options={[
                    ['standard', 'Standard'],
                    ['tabularLeft', 'Aligned left'],
                    ['tabularRight', 'Aligned right'],
                  ]}
                />
              </div>

              <div className="grid grid-cols-3 gap-4">
                <div>
                  <span className={labelClass}>AND / OR</span>
                  <Segmented
                    label="AND / OR position"
                    value={draft.format.logicalOperatorNewline}
                    onChange={(logicalOperatorNewline) => setFormat({ logicalOperatorNewline })}
                    options={[
                      ['before', 'Line start'],
                      ['after', 'Line end'],
                    ]}
                  />
                </div>
                <div>
                  <label className={labelClass} htmlFor="setting-expression-width">
                    Inline up to
                  </label>
                  <NumberField
                    id="setting-expression-width"
                    value={draft.format.expressionWidth}
                    onChange={(expressionWidth) => setFormat({ expressionWidth })}
                    min={LIMITS.expressionWidth[0]}
                    max={LIMITS.expressionWidth[1]}
                    suffix="chars"
                  />
                </div>
                <div>
                  <label className={labelClass} htmlFor="setting-lines-between">
                    Blank lines between statements
                  </label>
                  <NumberField
                    id="setting-lines-between"
                    value={draft.format.linesBetweenQueries}
                    onChange={(linesBetweenQueries) => setFormat({ linesBetweenQueries })}
                    min={LIMITS.linesBetweenQueries[0]}
                    max={LIMITS.linesBetweenQueries[1]}
                  />
                </div>
              </div>

              <div className="divide-y divide-(--c-252a33)">
                <Toggle
                  label="Dense operators"
                  hint="Write a=b instead of a = b."
                  checked={draft.format.denseOperators}
                  onChange={(denseOperators) => setFormat({ denseOperators })}
                />
                <Toggle
                  label="Semicolon on its own line"
                  checked={draft.format.newlineBeforeSemicolon}
                  onChange={(newlineBeforeSemicolon) => setFormat({ newlineBeforeSemicolon })}
                />
              </div>

              <div>
                <span className={labelClass}>Preview</span>
                <pre
                  className="max-h-64 overflow-auto rounded-md border border-(--c-343a46) bg-(--c-111318) p-3 text-(--c-d5d8df)"
                  style={{
                    fontFamily: fontStack(draft.fonts.editor, 'editor'),
                    fontSize: Math.min(draft.editor.fontSize, 14),
                    tabSize: draft.editor.tabSize,
                  }}
                >
                  {formatPreview}
                </pre>
              </div>
            </>
          )}

          {section === 'results' && (
            <>
              <h3 className={sectionTitleClass}>Results</h3>
              <div>
                <span className={labelClass}>Row density</span>
                <Segmented<RowDensity>
                  label="Row density"
                  value={rowDensityOf(draft.results.padding)}
                  onChange={(density) => setResults({ padding: { ...ROW_DENSITY_PADDING[density] } })}
                  options={[
                    ['compact', 'Compact'],
                    ['normal', 'Normal'],
                    ['comfortable', 'Comfortable'],
                  ]}
                />
                <p className={hintClass}>Presets for the cell padding below.</p>
              </div>

              <div className="grid grid-cols-3 gap-4">
                <div>
                  <label className={labelClass} htmlFor="setting-result-font-size">
                    Font size
                  </label>
                  <NumberField
                    id="setting-result-font-size"
                    value={draft.results.fontSize}
                    onChange={(fontSize) => setResults({ fontSize })}
                    min={LIMITS.resultFontSize[0]}
                    max={LIMITS.resultFontSize[1]}
                    suffix="px"
                  />
                </div>
                <div>
                  <label className={labelClass} htmlFor="setting-cell-padding-y">
                    Cell padding, vertical
                  </label>
                  <NumberField
                    id="setting-cell-padding-y"
                    value={draft.results.padding.vertical}
                    onChange={(vertical) => setResults({ padding: { ...draft.results.padding, vertical } })}
                    min={LIMITS.cellPaddingVertical[0]}
                    max={LIMITS.cellPaddingVertical[1]}
                    suffix="px"
                  />
                </div>
                <div>
                  <label className={labelClass} htmlFor="setting-cell-padding-x">
                    Cell padding, horizontal
                  </label>
                  <NumberField
                    id="setting-cell-padding-x"
                    value={draft.results.padding.horizontal}
                    onChange={(horizontal) => setResults({ padding: { ...draft.results.padding, horizontal } })}
                    min={LIMITS.cellPaddingHorizontal[0]}
                    max={LIMITS.cellPaddingHorizontal[1]}
                    suffix="px"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className={labelClass} htmlFor="setting-null-text">
                    Show NULL as
                  </label>
                  <input
                    id="setting-null-text"
                    value={draft.results.nullText}
                    maxLength={20}
                    onChange={(event) => setResults({ nullText: event.target.value })}
                    className={inputClass}
                  />
                </div>
                <div>
                  <label className={labelClass} htmlFor="setting-page-size">
                    Data viewer page size
                  </label>
                  <NumberField
                    id="setting-page-size"
                    value={draft.pageSize}
                    onChange={(pageSize) => set({ pageSize })}
                    min={LIMITS.pageSize[0]}
                    max={LIMITS.pageSize[1]}
                    suffix="rows"
                  />
                </div>
              </div>
              <p className={hintClass}>The result grid font is set under Fonts.</p>

              <DateSettings
                value={draft.results.dates}
                onChange={(patch) => setResults({ dates: { ...draft.results.dates, ...patch } })}
              />
            </>
          )}

          {section === 'snippets' && (
            <SnippetsSettings value={draft.snippets} onChange={(snippets) => set({ snippets })} />
          )}

          {section === 'shortcuts' && (
            <ShortcutsSettings value={draft.shortcuts} onChange={(shortcuts) => set({ shortcuts })} />
          )}

          {section === 'query' && (
            <>
              <h3 className={sectionTitleClass}>Execution</h3>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className={labelClass} htmlFor="setting-max-rows">
                    Query result row limit
                  </label>
                  <NumberField
                    id="setting-max-rows"
                    value={draft.maxRows}
                    onChange={(maxRows) => set({ maxRows })}
                    min={LIMITS.maxRows[0]}
                    max={LIMITS.maxRows[1]}
                    className="w-32"
                    suffix="rows"
                  />
                  <p className={hintClass}>Results from the SQL editor are cut off after this many rows.</p>
                </div>
                <div>
                  <label className={labelClass} htmlFor="setting-timeout">
                    Query timeout
                  </label>
                  <NumberField
                    id="setting-timeout"
                    value={draft.timeoutSeconds}
                    onChange={(timeoutSeconds) => set({ timeoutSeconds })}
                    min={LIMITS.timeoutSeconds[0]}
                    max={LIMITS.timeoutSeconds[1]}
                    suffix="seconds"
                  />
                  <p className={hintClass}>PostgreSQL and MySQL only. SQLite queries cannot be interrupted.</p>
                </div>
              </div>

              <Toggle
                label="Confirm risky statements"
                hint="Ask before running UPDATE or DELETE without WHERE, DROP, TRUNCATE and ALTER … DROP."
                checked={draft.confirmDangerousQueries}
                onChange={(confirmDangerousQueries) => set({ confirmDangerousQueries })}
              />

              <div>
                <span className={labelClass}>Confirm UPDATE / DELETE with affected row count</span>
                <Segmented
                  label="Confirm data changes"
                  value={draft.confirmDataChanges}
                  onChange={(confirmDataChanges) => set({ confirmDataChanges })}
                  options={[
                    ['never', 'Never'],
                    ['production', 'On production'],
                    ['always', 'Always'],
                  ]}
                />
                <p className={hintClass}>
                  Before an UPDATE or DELETE runs, the rows it would change are counted and shown for
                  confirmation. Risky statements on production are always confirmed.
                </p>
              </div>

              <div>
                <span className={labelClass}>When a statement in a script fails</span>
                <Segmented
                  label="When a statement in a script fails"
                  value={draft.scriptOnError}
                  onChange={(scriptOnError) => set({ scriptOnError })}
                  options={[
                    ['stop', 'Stop'],
                    ['continue', 'Continue'],
                  ]}
                />
                <p className={hintClass}>
                  Scripts run statement by statement; each one is marked in the editor gutter. In Auto
                  commit mode statements that already succeeded stay committed.
                </p>
              </div>

              <Toggle
                label="Ask for query parameters"
                hint="Queries with :name or ? placeholders open a dialog for the values (? is not used on PostgreSQL, where it is a JSON operator)."
                checked={draft.queryParameters}
                onChange={(queryParameters) => set({ queryParameters })}
              />

              <div>
                <span className={labelClass}>Transactions in new query tabs</span>
                <Segmented
                  label="Default transaction mode"
                  value={draft.transactionMode}
                  onChange={(transactionMode) => set({ transactionMode })}
                  options={[
                    ['auto', 'Auto-commit'],
                    ['production', 'Manual on production'],
                    ['manual', 'Always manual'],
                  ]}
                />
                <p className={hintClass}>
                  Manual commit keeps changes in an open transaction until you press Commit. Each tab can
                  still be switched. Uncommitted changes are rolled back after 60 minutes idle.
                </p>
              </div>
            </>
          )}
        </form>
      </div>
    </Modal>
  );
}

/** Sample values: date only, date-time without time zone, and an instant (timestamptz). */
const DATE_SAMPLES: Array<[string, string]> = [
  ['date', '2024-05-06'],
  ['timestamp', '2024-05-06 14:30:05.120'],
  ['timestamptz', '2024-05-06T11:30:05Z'],
];

function DateSettings({
  value,
  onChange,
}: {
  value: DateDisplaySettings;
  onChange: (patch: Partial<DateDisplaySettings>) => void;
}) {
  const format = useMemo(() => dateFormatter(value), [value]);
  const selectClass =
    'w-full rounded-md border border-(--c-343a46) bg-(--c-171b24) px-3 py-2 text-sm text-(--c-d5d8df) outline-none focus:border-blue-500';

  return (
    <div className="space-y-3 border-t border-(--c-2b303b) pt-4">
      <h4 className="text-xs font-semibold text-(--c-d1d5db)">Dates and times</h4>
      <div className="grid grid-cols-2 gap-4">
        <div>
          <label className={labelClass} htmlFor="setting-date-preset">
            Display format
          </label>
          <select
            id="setting-date-preset"
            value={value.preset}
            onChange={(event) => onChange({ preset: event.target.value as DatePreset })}
            className={selectClass}
          >
            {DATE_PRESETS.map((item) => (
              <option key={item.preset} value={item.preset}>
                {item.label}
              </option>
            ))}
          </select>
        </div>
        <div>
          <span className={labelClass}>Values with a time zone</span>
          <Segmented<DateTimeZone>
            label="Time zone"
            value={value.timeZone}
            onChange={(timeZone) => onChange({ timeZone })}
            options={[
              ['local', 'Local time'],
              ['utc', 'UTC'],
            ]}
          />
        </div>
      </div>

      {value.preset === 'custom' && (
        <>
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className={labelClass} htmlFor="setting-date-custom">
                Date
              </label>
              <input
                id="setting-date-custom"
                value={value.customDate}
                maxLength={80}
                placeholder="dd.MM.yyyy"
                onChange={(event) => onChange({ customDate: event.target.value })}
                className={`${inputClass} font-mono`}
              />
            </div>
            <div>
              <label className={labelClass} htmlFor="setting-datetime-custom">
                Date and time
              </label>
              <input
                id="setting-datetime-custom"
                value={value.customDateTime}
                maxLength={80}
                placeholder="dd.MM.yyyy HH:mm:ss"
                onChange={(event) => onChange({ customDateTime: event.target.value })}
                className={`${inputClass} font-mono`}
              />
            </div>
          </div>
          <p className={hintClass}>
            <span className="font-mono">yyyy yy</span> year · <span className="font-mono">MMMM MMM MM M</span> month ·{' '}
            <span className="font-mono">dd d</span> day · <span className="font-mono">EEEE EEE</span> weekday ·{' '}
            <span className="font-mono">HH H</span> 24-hour · <span className="font-mono">hh h</span> 12-hour ·{' '}
            <span className="font-mono">a</span> AM/PM · <span className="font-mono">mm</span> minutes ·{' '}
            <span className="font-mono">ss</span> seconds · <span className="font-mono">SSS</span> milliseconds ·{' '}
            <span className="font-mono">XXX</span> UTC offset · <span className="font-mono">'text'</span> literal ·{' '}
            <span className="font-mono">[.SSS]</span> only when not zero
          </p>
        </>
      )}

      <div className="rounded-md border border-(--c-2b303b) bg-(--c-171b24) px-3 py-2 text-xs">
        {DATE_SAMPLES.map(([type, sample]) => (
          <div key={type} className="flex gap-3 py-0.5">
            <span className="w-24 shrink-0 text-(--c-737d8d)">{type}</span>
            <span className="font-mono text-(--c-d5d8df)">{format(sample) ?? sample}</span>
          </div>
        ))}
      </div>
      <p className={hintClass}>
        Only the result grids change: copying, exporting and editing keep the database value, and hovering a cell shows
        it. Time zone conversion applies to values that carry one (e.g. PostgreSQL timestamptz, SQL Server
        datetimeoffset); dates without a time zone are shown as stored.
      </p>
    </div>
  );
}
