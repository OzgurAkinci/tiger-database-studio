import type { OpenConnectionsResponse, ServiceMemory } from '@tukaka/contracts';

import { request } from './client';

/** Memory usage of the local service and Java bridges. */
export function getServiceMemory(): Promise<ServiceMemory> {
  return request<ServiceMemory>('/system/memory');
}

/** Connections with an open pool in the local service. */
export function getOpenConnections(): Promise<OpenConnectionsResponse> {
  return request<OpenConnectionsResponse>('/system/connections');
}
