import type {
  ApiMessage,
  CreateJdbcDriverPayload,
  DatabaseType,
  DetectDriverClassResponse,
  DownloadDriverPayload,
  JdbcDriver,
  JdbcDriverPreset,
  MavenArtifact,
  MavenVersionsResponse,
  UpdateJdbcDriverPayload,
} from '@tiger-database-studio/contracts';

import { jsonBody, request } from './client';

const enc = encodeURIComponent;

export const driversApi = {
  findAll: () => request<JdbcDriver[]>('/drivers'),

  presets: () => request<JdbcDriverPreset[]>('/drivers/presets'),

  versions: (dbType: DatabaseType, artifact?: Partial<MavenArtifact>) => {
    const params = new URLSearchParams({ dbType });
    if (artifact?.group && artifact.artifact) {
      params.set('group', artifact.group);
      params.set('artifact', artifact.artifact);
      if (artifact.classifier) params.set('classifier', artifact.classifier);
    }
    return request<MavenVersionsResponse>(`/drivers/maven/versions?${params}`);
  },

  create: (payload: CreateJdbcDriverPayload) =>
    request<JdbcDriver>('/drivers', { method: 'POST', ...jsonBody(payload) }),

  update: (id: string, payload: UpdateJdbcDriverPayload) =>
    request<JdbcDriver>(`/drivers/${id}`, { method: 'PATCH', ...jsonBody(payload) }),

  remove: (id: string) => request<ApiMessage>(`/drivers/${id}`, { method: 'DELETE' }),

  download: (id: string, payload: DownloadDriverPayload) =>
    request<JdbcDriver>(`/drivers/${id}/download`, { method: 'POST', ...jsonBody(payload) }),

  /** Uploads a jar as raw bytes. */
  uploadFile: (id: string, file: File) =>
    request<JdbcDriver>(`/drivers/${id}/files?name=${enc(file.name)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file,
    }),

  removeFile: (id: string, name: string) =>
    request<JdbcDriver>(`/drivers/${id}/files/${enc(name)}`, { method: 'DELETE' }),

  detect: (id: string) =>
    request<DetectDriverClassResponse>(`/drivers/${id}/detect`, { method: 'POST' }),
};
