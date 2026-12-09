import { FolderTree, Table2 } from '../icons';
import type { DocumentView } from '../hooks/useDocumentView';

interface DocumentViewToggleProps {
  view: DocumentView;
  onChange: (view: DocumentView) => void;
  /** Why the tree cannot be opened now (e.g. pending edits). */
  treeDisabledReason?: string | null;
}

export default function DocumentViewToggle({ view, onChange, treeDisabledReason }: DocumentViewToggleProps) {
  const options = [
    ['table', 'Table', Table2, 'Columns view (editable)'],
    ['tree', 'Tree', FolderTree, treeDisabledReason ?? 'Documents as an expandable tree'],
  ] as const;
  return (
    <div role="radiogroup" aria-label="Document view" className="flex shrink-0 items-center rounded border border-(--c-2b303b) p-0.5">
      {options.map(([value, label, Icon, title]) => (
        <button
          key={value}
          type="button"
          role="radio"
          aria-checked={view === value}
          title={title}
          disabled={value === 'tree' && view !== 'tree' && Boolean(treeDisabledReason)}
          onClick={() => onChange(value)}
          className={`flex h-5 items-center gap-1 rounded px-1.5 text-[11px] disabled:opacity-40 ${
            view === value ? 'bg-(--c-252b36) text-white' : 'text-gray-500 hover:text-gray-200'
          }`}
        >
          <Icon size={12} />
          {label}
        </button>
      ))}
    </div>
  );
}
