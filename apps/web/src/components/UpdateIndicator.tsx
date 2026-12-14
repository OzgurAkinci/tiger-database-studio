import type { ReactNode } from 'react';

import { CheckCircle2, CloudDownload, ExternalLink, Loader2, RefreshCw } from '../icons';
import type { AppUpdates } from '../hooks/useAppUpdates';

/** Title bar button shown once a newer version is found. */
export function UpdateIndicator({ updates }: { updates: AppUpdates }) {
  const { state } = updates;
  if (!state || !state.version) return null;

  const base =
    'flex items-center gap-1.5 rounded-md px-2 py-1 text-[11px] font-medium transition disabled:cursor-default';

  if (state.status === 'available') {
    const manual = state.mode === 'manual';
    return (
      <button
        type="button"
        onClick={() => void updates.download()}
        title={manual ? 'Open the download page of the new version' : 'Download the new version in the background'}
        className={`${base} bg-orange-500/15 text-orange-300 hover:bg-orange-500/25`}
      >
        {manual ? <ExternalLink size={13} /> : <CloudDownload size={13} />}
        Update to {state.version}
      </button>
    );
  }

  if (state.status === 'downloading') {
    return (
      <button type="button" disabled className={`${base} bg-(--c-292e39) text-gray-300`}>
        <Loader2 size={13} className="animate-spin" />
        Downloading {state.progress ?? 0}%
      </button>
    );
  }

  if (state.status === 'downloaded') {
    return (
      <button
        type="button"
        onClick={updates.install}
        title={`Restart and install version ${state.version}`}
        className={`${base} bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25`}
      >
        <RefreshCw size={13} />
        Restart to update
      </button>
    );
  }

  return null;
}

/** Update section of the About dialog: current state and the next action. */
export function UpdatePanel({
  updates,
  className = 'mt-3 space-y-2 border-t border-(--c-2b303b) pt-3',
}: {
  updates: AppUpdates;
  className?: string;
}) {
  const { state } = updates;
  if (!state) return null;

  if (state.mode === 'disabled') {
    return <p className="text-(--c-737d8d)">Updates are disabled in development builds.</p>;
  }

  const button = 'rounded-md border border-(--c-343a46) px-3 py-1.5 text-xs text-(--c-d5d8df) hover:bg-(--c-252b36) disabled:opacity-50';

  let message: ReactNode;
  let action: ReactNode = (
    <button type="button" onClick={() => void updates.check()} className={button}>
      Check for updates
    </button>
  );

  switch (state.status) {
    case 'checking':
      message = (
        <span className="flex items-center gap-1.5">
          <Loader2 size={13} className="animate-spin" /> Checking for updates…
        </span>
      );
      action = null;
      break;
    case 'not-available':
      message = (
        <span className="flex items-center gap-1.5 text-emerald-400">
          <CheckCircle2 size={13} /> You have the latest version.
        </span>
      );
      break;
    case 'available':
      message = `Version ${state.version} is available.`;
      action = (
        <button type="button" onClick={() => void updates.download()} className={button}>
          {state.mode === 'manual' ? 'Open download page' : 'Download update'}
        </button>
      );
      break;
    case 'downloading':
      message = `Downloading version ${state.version}… ${state.progress ?? 0}%`;
      action = null;
      break;
    case 'downloaded':
      message = `Version ${state.version} is ready to install.`;
      action = (
        <button type="button" onClick={updates.install} className={button}>
          Restart to update
        </button>
      );
      break;
    case 'error':
      message = <span className="text-red-400">Update check failed: {state.error}</span>;
      break;
    default:
      message = 'Updates are checked automatically.';
  }

  return (
    <div className={className}>
      <p className="text-(--c-d5d8df)">{message}</p>
      <div className="flex items-center gap-2">
        {action}
        <button type="button" onClick={updates.openReleases} className={button}>
          Release notes
        </button>
      </div>
      {state.mode === 'manual' && (
        <p className="text-[11px] text-(--c-737d8d)">
          This build cannot install updates itself; new versions are downloaded from the release page.
        </p>
      )}
    </div>
  );
}
