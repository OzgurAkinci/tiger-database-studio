import type {
  ActivityAction,
  ActivitySnapshot,
  TableRelationsResponse,
  ApiMessage,
  ApplyChangesPayload,
  ApplyChangesResponse,
  ErDiagramResponse,
  ExportPageRequest,
  ExportPageResponse,
  ImportRowsRequest,
  ImportRowsResponse,
  SchemaSnapshotResponse,
  ExplainResponse,
  RoutineDefinitionResponse,
  RoutinesResponse,
  SetCredentialPayload,
  ChangePasswordPayload,
  TableDetailsResponse,
  DatabaseRoutine,
  DatabaseSchemaObject,
  ObjectDefinitionResponse,
  SchemaObjectsResponse,
  ColumnsResponse,
  CompletionMetadata,
  ConnectionProfile,
  ConnectionTestResponse,
  TestConnectionPayload,
  CreateConnectionPayload,
  DisconnectResponse,
  ExecuteQueryPayload,
  ExecuteQueryResponse,
  ExecuteScriptPayload,
  ScriptEvent,
  SchemasResponse,
  TableDataPayload,
  TableDataResponse,
  TablesResponse,
  TransactionState,
  UpdateConnectionPayload,
} from '@tiger-database-studio/contracts';

import { jsonBody, request, requestStream } from './client';

const enc = encodeURIComponent;

export const connectionsApi = {
  findAll: () => request<ConnectionProfile[]>('/connections'),

  findOne: (id: string) => request<ConnectionProfile>(`/connections/${id}`),

  create: (payload: CreateConnectionPayload) =>
    request<ConnectionProfile>('/connections', {
      method: 'POST',
      ...jsonBody(payload),
    }),

  update: (id: string, payload: UpdateConnectionPayload) =>
    request<ConnectionProfile>(`/connections/${id}`, {
      method: 'PATCH',
      ...jsonBody(payload),
    }),

  /** Copies the connection with its saved password and SSH secret. */
  clone: (id: string) =>
    request<ConnectionProfile>(`/connections/${id}/clone`, { method: 'POST' }),

  remove: (id: string) =>
    request<ApiMessage>(`/connections/${id}`, { method: 'DELETE' }),

  setCredential: (id: string, payload: SetCredentialPayload) =>
    request<ApiMessage>(`/connections/${id}/credential`, {
      method: 'POST',
      ...jsonBody(payload),
    }),

  /** Changes the database user's password on the server and saves it for the connection. */
  changePassword: (id: string, payload: ChangePasswordPayload) =>
    request<ApiMessage>(`/connections/${id}/change-password`, {
      method: 'POST',
      ...jsonBody(payload),
    }),

  deleteCredential: (id: string) =>
    request<ApiMessage>(`/connections/${id}/credential`, { method: 'DELETE' }),

  /** Tests settings from the connection dialog without saving them. */
  testDraft: (payload: TestConnectionPayload) =>
    request<ConnectionTestResponse>('/connections/test', {
      method: 'POST',
      ...jsonBody(payload),
    }),

  testConnection: (id: string) =>
    request<ConnectionTestResponse>(`/connections/${id}/test`, {
      method: 'POST',
    }),

  /** Closes the connection's pools; open manual transactions are rolled back. */
  disconnect: (id: string) =>
    request<DisconnectResponse>(`/connections/${id}/disconnect`, { method: 'POST' }),

  /** Disconnects and opens a fresh, verified connection. */
  reconnect: (id: string) =>
    request<ConnectionTestResponse>(`/connections/${id}/reconnect`, { method: 'POST' }),

  getSchemas: (id: string) =>
    request<SchemasResponse>(`/connections/${id}/schemas`),

  getTables: (id: string, schema: string) =>
    request<TablesResponse>(`/connections/${id}/schemas/${enc(schema)}/tables`),

  getColumns: (id: string, schema: string, table: string) =>
    request<ColumnsResponse>(
      `/connections/${id}/schemas/${enc(schema)}/tables/${enc(table)}/columns`,
    ),

  getTableData: (
    id: string,
    schema: string,
    table: string,
    payload: TableDataPayload,
  ) =>
    request<TableDataResponse>(
      `/connections/${id}/schemas/${enc(schema)}/tables/${enc(table)}/data`,
      { method: 'POST', ...jsonBody(payload) },
    ),

  getTableRelations: (id: string, schema: string, table: string) =>
    request<TableRelationsResponse>(
      `/connections/${id}/schemas/${enc(schema)}/tables/${enc(table)}/relations`,
    ),

  getTableDetails: (id: string, schema: string, table: string) =>
    request<TableDetailsResponse>(
      `/connections/${id}/schemas/${enc(schema)}/tables/${enc(table)}/details`,
    ),

  applyChanges: (
    id: string,
    schema: string,
    table: string,
    payload: ApplyChangesPayload,
  ) =>
    request<ApplyChangesResponse>(
      `/connections/${id}/schemas/${enc(schema)}/tables/${enc(table)}/changes`,
      { method: 'POST', ...jsonBody(payload) },
    ),

  /** CSV / Excel import: inserts one chunk of rows into the table. */
  importRows: (id: string, schema: string, table: string, payload: ImportRowsRequest, signal?: AbortSignal) =>
    request<ImportRowsResponse>(
      `/connections/${id}/schemas/${enc(schema)}/tables/${enc(table)}/import`,
      { method: 'POST', ...jsonBody(payload), ...(signal && { signal }) },
    ),

  /** Large export: one page of a table or a single SELECT. */
  exportPage: (id: string, payload: ExportPageRequest, signal?: AbortSignal) =>
    request<ExportPageResponse>(`/connections/${id}/export-page`, {
      method: 'POST',
      ...jsonBody(payload),
      ...(signal && { signal }),
    }),

  getRoutines: (id: string, schema: string) =>
    request<RoutinesResponse>(`/connections/${id}/schemas/${enc(schema)}/routines`),

  getRoutineDefinition: (
    id: string,
    schema: string,
    routine: Pick<DatabaseRoutine, 'id' | 'name' | 'type'>,
  ) =>
    request<RoutineDefinitionResponse>(
      `/connections/${id}/schemas/${enc(schema)}/routines/${enc(routine.id)}/definition?name=${enc(routine.name)}&type=${routine.type}`,
    ),

  getSchemaObjects: (id: string, schema: string) =>
    request<SchemaObjectsResponse>(`/connections/${id}/schemas/${enc(schema)}/objects`),

  getObjectDefinition: (id: string, schema: string, object: DatabaseSchemaObject) =>
    request<ObjectDefinitionResponse>(
      `/connections/${id}/schemas/${enc(schema)}/objects/definition?name=${enc(object.name)}&type=${object.type}${
        object.table ? `&table=${enc(object.table)}` : ''
      }`,
    ),

  getSchemaSnapshot: (id: string, schema: string) =>
    request<SchemaSnapshotResponse>(`/connections/${id}/schemas/${enc(schema)}/snapshot`),

  getErDiagram: (id: string, schema: string) =>
    request<ErDiagramResponse>(`/connections/${id}/schemas/${enc(schema)}/er`),

  /** Activity Monitor: sessions in the database. */
  getActivity: (id: string) => request<ActivitySnapshot>(`/connections/${id}/activity`),

  /** Cancels a session's query or terminates the session. */
  activityAction: (id: string, sessionId: string, action: ActivityAction) =>
    request<{ success: boolean }>(`/connections/${id}/activity/${enc(sessionId)}/${action}`, { method: 'POST' }),

  explain: (id: string, sql: string, schema?: string | null) =>
    request<ExplainResponse>(`/connections/${id}/explain`, {
      method: 'POST',
      ...jsonBody({ sql, ...(schema ? { schema } : {}) }),
    }),

  forgetSshHostKey: (host: string, port: number) =>
    request<ApiMessage>(
      `/ssh/known-hosts?host=${enc(host)}&port=${port}`,
      { method: 'DELETE' },
    ),

  getCompletion: (id: string) =>
    request<CompletionMetadata>(`/connections/${id}/completion`),

  executeQuery: (id: string, payload: ExecuteQueryPayload) =>
    request<ExecuteQueryResponse>(`/connections/${id}/query`, {
      method: 'POST',
      ...jsonBody(payload),
    }),

  /** Runs a script statement by statement, reporting progress as events. */
  executeScript: (
    id: string,
    payload: ExecuteScriptPayload,
    onEvent: (event: ScriptEvent) => void,
    signal?: AbortSignal,
  ) =>
    requestStream<ScriptEvent>(
      `/connections/${id}/script`,
      { method: 'POST', ...jsonBody(payload), signal },
      onEvent,
    ),

  // --- Manual transaction sessions ---

  transactionState: (id: string, sessionId: string) =>
    request<TransactionState>(`/connections/${id}/transactions/${sessionId}`),

  commitTransaction: (id: string, sessionId: string) =>
    request<TransactionState>(`/connections/${id}/transactions/${sessionId}/commit`, {
      method: 'POST',
    }),

  rollbackTransaction: (id: string, sessionId: string) =>
    request<TransactionState>(`/connections/${id}/transactions/${sessionId}/rollback`, {
      method: 'POST',
    }),

  /** Closes the session; uncommitted changes are rolled back. */
  endTransaction: (id: string, sessionId: string) =>
    request<TransactionState>(`/connections/${id}/transactions/${sessionId}`, {
      method: 'DELETE',
    }),
};
