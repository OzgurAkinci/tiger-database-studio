import { useEffect } from 'react';
import { X } from '../icons';
import { databases, databaseTypes } from '../lib/databases';
import { connectionMonogram } from '../lib/connectionDisplay';
import { UpdatePanel } from './UpdateIndicator';
import type { AppUpdates } from '../hooks/useAppUpdates';

interface AboutDialogProps {
  updates: AppUpdates;
  onClose: () => void;
}

/** About window: app mark, version, supported databases and the update status. */
export default function AboutDialog({ updates, onClose }: AboutDialogProps) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="About Tiger Database Studio"
        className="relative w-full max-w-[400px] overflow-hidden rounded-xl border border-(--c-343a46) bg-(--c-1a1e27) shadow-2xl"
      >
        <button
          type="button"
          onClick={onClose}
          title="Close"
          className="absolute right-3 top-3 rounded-md p-1.5 text-(--c-737d8d) hover:bg-(--c-2b303b) hover:text-(--c-e5e7eb)"
        >
          <X size={15} />
        </button>

        <div className="flex flex-col items-center px-8 pb-6 pt-9 text-center">
          <div className="relative mb-5">
            <div aria-hidden className="absolute inset-0 -m-6 rounded-full bg-blue-500/10 blur-2xl" />
            <img src="/favicon.svg" alt="" draggable={false} className="relative size-[72px] select-none" />
          </div>
          <h2 className="text-[17px] font-semibold tracking-tight text-(--c-e5e7eb)">Tiger Database Studio</h2>
          <span className="mt-2 rounded-full border border-(--c-343a46) px-2.5 py-0.5 font-mono text-[11px] text-(--c-9ca3af)">
            v{__APP_VERSION__}
          </span>
          <p className="mt-4 max-w-[290px] text-[12.5px] leading-relaxed text-(--c-9ca3af)">
            A focused desktop studio for querying, browsing and managing SQL and document databases.
          </p>
        </div>

        <div className="border-t border-(--c-2b303b) px-6 py-4">
          <p className="mb-2.5 text-center text-[10px] font-semibold uppercase tracking-[0.08em] text-(--c-626b7a)">
            Supported databases
          </p>
          <ul className="flex flex-wrap justify-center gap-1.5">
            {databaseTypes.map((type) => (
              <li
                key={type}
                title={databases[type].label}
                className="flex items-center gap-1.5 rounded-md border border-(--c-2b303b) py-0.5 pl-1 pr-2 text-[11px] text-(--c-9ca3af)"
              >
                <span className="flex h-4 min-w-5 items-center justify-center rounded-[3px] bg-(--c-252a34) px-0.5 text-[8.5px] font-semibold tracking-wide text-(--c-858d9b)">
                  {connectionMonogram(type)}
                </span>
                {databases[type].label}
              </li>
            ))}
          </ul>
        </div>

        {/* Update status exists only in the desktop app. */}
        {updates.state && (
          <div className="border-t border-(--c-2b303b) bg-(--c-171b24) px-6 py-4 text-xs text-(--c-9ca3af)">
            <UpdatePanel updates={updates} className="space-y-2" />
          </div>
        )}
      </div>
    </div>
  );
}
