import type { ServiceMemory } from '@tukaka/contracts';

import { request } from './client';

/** Local service ve Java köprülerinin bellek kullanımı. */
export function getServiceMemory(): Promise<ServiceMemory> {
  return request<ServiceMemory>('/system/memory');
}
