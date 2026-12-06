import type { ServiceMemory } from '@tukaka/contracts';

/** Göstergedeki bir satır (bayt). */
export interface MemoryPart {
  label: string;
  bytes: number;
  detail?: string;
}

export interface MemorySnapshot {
  /** Bilinen bölümlerin toplamı. */
  total: number;
  parts: MemoryPart[];
  /** Electron süreçleri ölçüldü mü (masaüstü uygulaması). */
  complete: boolean;
}

const ELECTRON_GROUPS: Array<{ label: string; types: string[]; detail?: string }> = [
  { label: 'Interface', types: ['Tab'], detail: 'Editor, results and the rest of the window' },
  { label: 'App (main process)', types: ['Browser'] },
  { label: 'Graphics (GPU)', types: ['GPU'] },
];

/**
 * Electron süreçleri, local service ve Java köprülerini tek tabloya toplar.
 * Paketli uygulamada servis Electron'un bir alt sürecidir: iki kez sayılmaz.
 * @param desktop Electron süreçleri; tarayıcıda null.
 * @param service Servisin bildirdiği bellek; erişilemiyorsa null.
 * @param browserHeap Tarayıcıda arayüzün JS heap'i (Chromium), varsa.
 */
export function memorySnapshot(
  desktop: DesktopProcessMemory[] | null,
  service: ServiceMemory | null,
  browserHeap: number | null = null,
): MemorySnapshot {
  const parts: MemoryPart[] = [];
  const servicePid = service?.service.pid;
  const processes = (desktop ?? []).filter((item) => item.pid !== servicePid);

  if (desktop) {
    const grouped = new Set<number>();
    for (const group of ELECTRON_GROUPS) {
      const members = processes.filter((item) => group.types.includes(item.type));
      members.forEach((item) => grouped.add(item.pid));
      if (members.length) {
        parts.push({
          label: group.label,
          bytes: members.reduce((sum, item) => sum + item.workingSetBytes, 0),
          detail: members.length > 1 ? `${members.length} processes` : group.detail,
        });
      }
    }
    const other = processes.filter((item) => !grouped.has(item.pid));
    if (other.length) {
      parts.push({
        label: 'Other helpers',
        bytes: other.reduce((sum, item) => sum + item.workingSetBytes, 0),
        detail: [...new Set(other.map((item) => item.name ?? item.type))].join(', '),
      });
    }
  } else if (browserHeap !== null) {
    parts.push({ label: 'Interface (JS heap)', bytes: browserHeap, detail: 'Browser tab, JavaScript only' });
  }

  if (service) {
    parts.push({
      label: 'Local service',
      bytes: service.service.rss,
      detail: `Database connections and queries · JS heap ${formatBytes(service.service.heapUsed)}`,
    });
    const java = service.javaBridges.filter((bridge) => bridge.rss !== null);
    if (java.length) {
      parts.push({
        label: 'Java bridge',
        bytes: java.reduce((sum, bridge) => sum + (bridge.rss ?? 0), 0),
        detail: 'IBM i and JDBC connections',
      });
    }
  }

  return {
    total: parts.reduce((sum, part) => sum + part.bytes, 0),
    parts,
    complete: desktop !== null && service !== null,
  };
}

export function formatBytes(bytes: number): string {
  const mb = bytes / 1024 / 1024;
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
  if (mb >= 100) return `${Math.round(mb)} MB`;
  return `${mb.toFixed(1)} MB`;
}
