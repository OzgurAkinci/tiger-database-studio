import { useCallback, useEffect, useState } from 'react';
import type { JdbcDriver } from '@tiger-database-studio/contracts';

import { driversApi } from '../api/drivers';

/** Defined JDBC drivers (for the Drivers section and the connection form). */
export function useDrivers() {
  const [drivers, setDrivers] = useState<JdbcDriver[]>([]);

  const reload = useCallback(async () => {
    try {
      setDrivers(await driversApi.findAll());
    } catch {
      // The list stays empty if the service is outdated or unreachable.
    }
  }, []);

  useEffect(() => {
    let cancelled = false;

    driversApi
      .findAll()
      .then((list) => {
        if (!cancelled) setDrivers(list);
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, []);

  return { drivers, reload };
}
