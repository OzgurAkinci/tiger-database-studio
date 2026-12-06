import type { ServiceMemory } from '@tukaka/contracts';

import { request } from './client';

/** Memory usage of the local service and Java bridges. */
export function getServiceMemory(): Promise<ServiceMemory> {
  return request<ServiceMemory>('/system/memory');
}
