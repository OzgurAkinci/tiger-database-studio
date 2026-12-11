import { useCallback, useEffect, useState } from 'react';

/**
 * App update state from the desktop shell (GitHub Releases). Null in the
 * browser, where there is nothing to update.
 */
export function useAppUpdates() {
  const updates = window.desktopAPI?.updates;
  const [state, setState] = useState<DesktopUpdateState | null>(null);

  useEffect(() => {
    if (!updates) return;
    let active = true;
    void updates.getState().then((initial) => {
      if (active) setState(initial);
    });
    const stop = updates.onState(setState);
    return () => {
      active = false;
      stop();
    };
  }, [updates]);

  const check = useCallback(async () => {
    if (updates) setState(await updates.check());
  }, [updates]);

  /** Downloads the update, or opens its release page in manual mode. */
  const download = useCallback(async () => {
    if (updates) setState(await updates.download());
  }, [updates]);

  const install = useCallback(() => void updates?.install(), [updates]);
  const openReleases = useCallback(() => void updates?.openReleases(), [updates]);

  return { state, check, download, install, openReleases };
}

export type AppUpdates = ReturnType<typeof useAppUpdates>;
