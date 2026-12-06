import { connectionsApi } from '../../api/connections';
import { invalidateMetadataCache, metadataCacheFor, type MetadataLoader } from './metadata.ts';

export { sqlCompletionSource, type SqlCompletionEnv } from './source.ts';
export { invalidateMetadataCache };

const apiLoader = (connectionId: string): MetadataLoader => ({
  schemas: async () =>
    (await connectionsApi.getSchemas(connectionId)).schemas.map((schema) => schema.name),
  tables: async (schema) => (await connectionsApi.getTables(connectionId, schema)).tables,
  columns: async (schema, table) =>
    (await connectionsApi.getColumns(connectionId, schema, table)).columns,
});

/** Autocompletion metadata cache of the connection. */
export function connectionMetadata(connectionId: string) {
  return metadataCacheFor(connectionId, apiLoader);
}
