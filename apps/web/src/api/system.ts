import type { OpenConnectionsResponse, ServiceMemory } from '@tiger-database-studio/contracts';

import { request } from './client';

/**
 * Memory usage of the local service and Java bridges. With `java: false` the
 * bridges are listed without their memory (the desktop app measures them).
 */
export function getServiceMemory({ java = true }: { java?: boolean } = {}): Promise<ServiceMemory> {
  return request<ServiceMemory>(java ? '/system/memory' : '/system/memory?java=false');
}

/** Connections with an open pool in the local service. */
export function getOpenConnections(): Promise<OpenConnectionsResponse> {
  return request<OpenConnectionsResponse>('/system/connections');
}
