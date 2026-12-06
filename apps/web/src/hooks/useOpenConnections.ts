import { useCallback, useEffect, useState } from 'react';

import { getOpenConnections } from '../api/system';

/** Polling interval while the window is visible. */
const POLL_MS = 5000;

/**
 * Ids of connections with an open pool in the local service (pools open
 * lazily on first use and close on disconnect or profile changes).
 */
export function useOpenConnections() {
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());

  const refresh = useCallback(async () => {
    try {
      const result = await getOpenConnections();
      setOpen((previous) => {
        const next = new Set(result.open);
        const same = next.size === previous.size && [...next].every((id) => previous.has(id));
        return same ? previous : next;
      });
    } catch {
      // Service unreachable: keep the last known state.
    }
  }, []);

  useEffect(() => {
    const tick = () => {
      if (!document.hidden) void refresh();
    };

    tick();
    const timer = window.setInterval(tick, POLL_MS);
    window.addEventListener('focus', tick);
    document.addEventListener('visibilitychange', tick);

    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', tick);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [refresh]);

  return { open, refresh };
}
