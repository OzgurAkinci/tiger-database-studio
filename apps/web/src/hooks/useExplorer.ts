import { useCallback, useMemo, useState } from 'react';
import type {
  DatabaseRoutine,
  DatabaseSchema,
  DatabaseSchemaObject,
  DatabaseTable,
} from '@tiger-database-studio/contracts';

import { errorMessage } from '../api/client';
import { connectionsApi } from '../api/connections';

export const schemaKey = (connectionId: string, schema: string) =>
  `${connectionId}::${schema}`;

/**
 * Manages the state of the connection → schema → table tree in the left panel.
 */
export function useExplorer() {
  const [expandedConnections, setExpandedConnections] = useState<Set<string>>(
    new Set(),
  );
  const [expandedSchemas, setExpandedSchemas] = useState<Set<string>>(
    new Set(),
  );
  const [schemas, setSchemas] = useState<Record<string, DatabaseSchema[]>>({});
  const [tables, setTables] = useState<Record<string, DatabaseTable[]>>({});
  const [routines, setRoutines] = useState<Record<string, DatabaseRoutine[]>>({});
  const [objects, setObjects] = useState<Record<string, DatabaseSchemaObject[]>>({});
  const [loading, setLoading] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});

  const setFlag = (key: string, value: boolean) =>
    setLoading((previous) => ({ ...previous, [key]: value }));

  const setErrorFor = (key: string, value: string) =>
    setErrors((previous) => ({ ...previous, [key]: value }));

  const loadSchemas = useCallback(
    async (connectionId: string, force = false) => {
      if (!force && schemas[connectionId]) return;

      setFlag(connectionId, true);
      setErrorFor(connectionId, '');

      try {
        const response = await connectionsApi.getSchemas(connectionId);
        setSchemas((previous) => ({
          ...previous,
          [connectionId]: response.schemas,
        }));
      } catch (error) {
        setErrorFor(connectionId, errorMessage(error, 'Schemas could not be loaded.'));
      } finally {
        setFlag(connectionId, false);
      }
    },
    [schemas],
  );

  const loadTables = useCallback(
    async (connectionId: string, schema: string, force = false) => {
      const key = schemaKey(connectionId, schema);

      if (!force && tables[key]) return;

      setFlag(key, true);
      setErrorFor(key, '');

      try {
        const response = await connectionsApi.getTables(connectionId, schema);
        setTables((previous) => ({ ...previous, [key]: response.tables }));
      } catch (error) {
        setErrorFor(key, errorMessage(error, 'Tables could not be loaded.'));
      } finally {
        setFlag(key, false);
      }
    },
    [tables],
  );

  /** Function/procedure list; on error (permissions etc.) it is empty and the error is kept under `<key>::routines`. */
  const loadRoutines = useCallback(
    async (connectionId: string, schema: string, force = false) => {
      const key = schemaKey(connectionId, schema);

      if (!force && routines[key]) return;

      setErrorFor(`${key}::routines`, '');
      try {
        const response = await connectionsApi.getRoutines(connectionId, schema);
        setRoutines((previous) => ({ ...previous, [key]: response.routines }));
      } catch (error) {
        setRoutines((previous) => ({ ...previous, [key]: [] }));
        setErrorFor(`${key}::routines`, errorMessage(error, 'Functions and procedures could not be loaded.'));
      }
    },
    [routines],
  );

  /** Indexes, sequences, triggers and synonyms; on error the list is empty and the error is kept under `<key>::objects`. */
  const loadObjects = useCallback(
    async (connectionId: string, schema: string, force = false) => {
      const key = schemaKey(connectionId, schema);

      if (!force && objects[key]) return;

      setErrorFor(`${key}::objects`, '');
      try {
        const response = await connectionsApi.getSchemaObjects(connectionId, schema);
        setObjects((previous) => ({ ...previous, [key]: response.objects }));
      } catch (error) {
        setObjects((previous) => ({ ...previous, [key]: [] }));
        setErrorFor(`${key}::objects`, errorMessage(error, 'Schema objects could not be loaded.'));
      }
    },
    [objects],
  );

  const toggleConnection = useCallback(
    (connectionId: string) => {
      const expanding = !expandedConnections.has(connectionId);

      setExpandedConnections((previous) => {
        const next = new Set(previous);
        if (expanding) next.add(connectionId);
        else next.delete(connectionId);
        return next;
      });

      if (expanding) void loadSchemas(connectionId);
    },
    [expandedConnections, loadSchemas],
  );

  const toggleSchema = useCallback(
    (connectionId: string, schema: string, withRoutines = false) => {
      const key = schemaKey(connectionId, schema);
      const expanding = !expandedSchemas.has(key);

      setExpandedSchemas((previous) => {
        const next = new Set(previous);
        if (expanding) next.add(key);
        else next.delete(key);
        return next;
      });

      if (expanding) {
        void loadTables(connectionId, schema);
        void loadObjects(connectionId, schema);
        if (withRoutines) void loadRoutines(connectionId, schema);
      }
    },
    [expandedSchemas, loadTables, loadRoutines, loadObjects],
  );

  /** Expands a connection (and a schema) without collapsing anything: Reveal in Explorer. */
  const expandTo = useCallback(
    (connectionId: string, schema?: string, withRoutines = false) => {
      setExpandedConnections((previous) => (previous.has(connectionId) ? previous : new Set(previous).add(connectionId)));
      void loadSchemas(connectionId);
      if (!schema) return;
      const key = schemaKey(connectionId, schema);
      setExpandedSchemas((previous) => (previous.has(key) ? previous : new Set(previous).add(key)));
      void loadTables(connectionId, schema);
      void loadObjects(connectionId, schema);
      if (withRoutines) void loadRoutines(connectionId, schema);
    },
    [loadSchemas, loadTables, loadObjects, loadRoutines],
  );

  const refreshConnection = useCallback(
    async (connectionId: string) => {
      const prefix = `${connectionId}::`;

      const keep = <T,>(previous: Record<string, T>) =>
        Object.fromEntries(
          Object.entries(previous).filter(([key]) => !key.startsWith(prefix)),
        );

      setTables(keep);
      setRoutines(keep);
      setObjects(keep);

      await loadSchemas(connectionId, true);

      // Also reload the tables of expanded schemas.
      await Promise.all(
        [...expandedSchemas]
          .filter((key) => key.startsWith(prefix))
          .flatMap((key) => [
            loadTables(connectionId, key.slice(prefix.length), true),
            loadRoutines(connectionId, key.slice(prefix.length), true),
            loadObjects(connectionId, key.slice(prefix.length), true),
          ]),
      );
    },
    [expandedSchemas, loadSchemas, loadTables, loadRoutines, loadObjects],
  );

  /** Reloads everything listed under one schema (tables, views, routines and other objects) and shows it. */
  const refreshSchema = useCallback(
    async (connectionId: string, schema: string, withRoutines = false) => {
      const key = schemaKey(connectionId, schema);
      setExpandedSchemas((previous) => (previous.has(key) ? previous : new Set(previous).add(key)));
      await Promise.all([
        loadTables(connectionId, schema, true),
        loadObjects(connectionId, schema, true),
        ...(withRoutines ? [loadRoutines(connectionId, schema, true)] : []),
      ]);
    },
    [loadTables, loadObjects, loadRoutines],
  );

  /** Collapses the connection and drops its loaded objects (e.g. after disconnecting). */
  const collapseConnection = useCallback((connectionId: string) => {
    const prefix = `${connectionId}::`;
    const isOwn = (key: string) => key === connectionId || key.startsWith(prefix);
    const drop = <T,>(previous: Record<string, T>) =>
      Object.fromEntries(Object.entries(previous).filter(([key]) => !isOwn(key)));
    const dropKeys = (previous: Set<string>) =>
      new Set([...previous].filter((key) => !isOwn(key)));

    setExpandedConnections(dropKeys);
    setExpandedSchemas(dropKeys);
    setSchemas(drop);
    setTables(drop);
    setRoutines(drop);
    setObjects(drop);
    setLoading(drop);
    setErrors(drop);
  }, []);

  // Stable while nothing changes, so the memoized tree can skip re-rendering.
  return useMemo(
    () => ({
      expandedConnections,
      expandedSchemas,
      schemas,
      tables,
      routines,
      objects,
      loading,
      errors,
      loadSchemas,
      loadTables,
      loadRoutines,
      loadObjects,
      toggleConnection,
      toggleSchema,
      refreshConnection,
      refreshSchema,
      collapseConnection,
      expandTo,
    }),
    [
      expandedConnections,
      expandedSchemas,
      schemas,
      tables,
      routines,
      objects,
      loading,
      errors,
      loadSchemas,
      loadTables,
      loadRoutines,
      loadObjects,
      toggleConnection,
      toggleSchema,
      refreshConnection,
      refreshSchema,
      collapseConnection,
      expandTo,
    ],
  );
}

export type ExplorerState = ReturnType<typeof useExplorer>;
