import { useCallback, useEffect, useState } from 'react';
import type { JdbcDriver } from '@tukaka/contracts';

import { driversApi } from '../api/drivers';

/** Tanımlı JDBC sürücüleri (Drivers bölümü ve bağlantı formu için). */
export function useDrivers() {
  const [drivers, setDrivers] = useState<JdbcDriver[]>([]);

  const reload = useCallback(async () => {
    try {
      setDrivers(await driversApi.findAll());
    } catch {
      // Servis eski sürümse ya da erişilemiyorsa liste boş kalır.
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
