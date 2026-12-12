import { useCallback, useEffect, useRef, useState } from 'react';
import type { CompletionMetadata } from '@tiger-database-studio/contracts';

import { connectionsApi } from '../api/connections';
import { invalidateMetadataCache } from '../lib/sql-completion';

/**
 * Caches editor autocompletion data per connection.
 */
export function useCompletion(connectionIds: Array<string | null>) {
  const [cache, setCache] = useState<Record<string, CompletionMetadata>>({});
  /** Connections whose metadata is being loaded (Quick Open shows "Indexing"). */
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const requested = useRef(new Set<string>());

  const load = useCallback(async (connectionId: string) => {
    requested.current.add(connectionId);
    setPending((previous) => new Set(previous).add(connectionId));

    try {
      const metadata = await connectionsApi.getCompletion(connectionId);
      setCache((previous) => ({ ...previous, [connectionId]: metadata }));
    } catch {
      // Autocompletion is optional; on error, continue with keywords only.
      requested.current.delete(connectionId);
    } finally {
      setPending((previous) => {
        const next = new Set(previous);
        next.delete(connectionId);
        return next;
      });
    }
  }, []);

  const key = connectionIds.filter(Boolean).join('|');

  useEffect(() => {
    for (const id of key ? key.split('|') : []) {
      if (!requested.current.has(id)) {
        void load(id);
      }
    }
  }, [key, load]);

  const invalidate = useCallback(
    (connectionId: string) => {
      // Also refresh the schema/table/column cache (connection refreshed or edited).
      invalidateMetadataCache(connectionId);
      setCache((previous) => {
        const next = { ...previous };
        delete next[connectionId];
        return next;
      });
      void load(connectionId);
    },
    [load],
  );

  return { completion: cache, completionPending: pending, invalidateCompletion: invalidate };
}
