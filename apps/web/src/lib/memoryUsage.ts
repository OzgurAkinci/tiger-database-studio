import type { ServiceMemory } from '@tiger-database-studio/contracts';

/** A row in the indicator (bytes). */
export interface MemoryPart {
  label: string;
  bytes: number;
  detail?: string;
}

export interface MemorySnapshot {
  /** Total of the known parts. */
  total: number;
  parts: MemoryPart[];
  /** Whether Electron processes were measured (desktop app). */
  complete: boolean;
  /**
   * Whether every process was measured by its private working set (Windows
   * desktop app). Otherwise the parts are working sets, which include pages
   * shared with other processes.
   */
  privateOnly: boolean;
  /**
   * Estimate of the shared pages (DLLs) the processes map, counted once; not
   * part of the total. Null when private memory is not known.
   */
  sharedBytes: number | null;
}

const ELECTRON_GROUPS: Array<{ label: string; types: string[]; detail?: string }> = [
  { label: 'Interface', types: ['Tab'], detail: 'Editor, results and the rest of the window' },
  { label: 'App (main process)', types: ['Browser'] },
  { label: 'Graphics (GPU)', types: ['GPU'] },
];

/** Physical memory a process holds alone, or its working set when that is unknown. */
const ownBytes = (item: DesktopProcessMemory) => item.privateBytes ?? item.workingSetBytes;

const sum = (items: DesktopProcessMemory[]) => items.reduce((total, item) => total + ownBytes(item), 0);

/**
 * Combines Electron processes, the local service and the Java bridges into one
 * table. In the desktop app the service (and on Windows the Java bridge) is a
 * child process of the app and is measured there, without being counted twice.
 *
 * Private working sets are added up; shared pages are left out because every
 * process maps the same Electron and system DLLs, which are in memory only once.
 * @param desktop The app's processes; null in the browser.
 * @param service Memory reported by the service; null if unreachable.
 * @param browserHeap JS heap of the UI in the browser (Chromium), if available.
 */
export function memorySnapshot(
  desktop: DesktopProcessMemory[] | null,
  service: ServiceMemory | null,
  browserHeap: number | null = null,
): MemorySnapshot {
  const parts: MemoryPart[] = [];
  const byPid = new Map((desktop ?? []).map((item) => [item.pid, item]));
  const servicePid = service?.service.pid;
  const javaPids = new Set(service?.javaBridges.map((bridge) => bridge.pid));
  const processes = (desktop ?? []).filter((item) => item.pid !== servicePid && !javaPids.has(item.pid));

  if (desktop) {
    const grouped = new Set<number>();
    for (const group of ELECTRON_GROUPS) {
      const members = processes.filter((item) => group.types.includes(item.type));
      members.forEach((item) => grouped.add(item.pid));
      if (members.length) {
        parts.push({
          label: group.label,
          bytes: sum(members),
          detail: members.length > 1 ? `${members.length} processes` : group.detail,
        });
      }
    }
    const other = processes.filter((item) => !grouped.has(item.pid));
    if (other.length) {
      parts.push({
        label: 'Other helpers',
        bytes: sum(other),
        detail: [...new Set(other.map((item) => item.name ?? item.type))].join(', '),
      });
    }
  } else if (browserHeap !== null) {
    parts.push({ label: 'Interface (JS heap)', bytes: browserHeap, detail: 'Browser tab, JavaScript only' });
  }

  if (service) {
    const measured = servicePid === undefined ? undefined : byPid.get(servicePid);
    parts.push({
      label: 'Local service',
      bytes: measured ? ownBytes(measured) : service.service.rss,
      detail: `Database connections and queries · JS heap ${formatBytes(service.service.heapUsed)}`,
    });
    const java = service.javaBridges
      .map((bridge) => {
        const item = byPid.get(bridge.pid);
        return item ? ownBytes(item) : bridge.rss;
      })
      .filter((bytes): bytes is number => bytes !== null);
    if (java.length) {
      parts.push({
        label: 'Java bridge',
        bytes: java.reduce((total, bytes) => total + bytes, 0),
        detail: 'IBM i and JDBC connections',
      });
    }
  }

  const privateOnly = desktop !== null && desktop.length > 0 && desktop.every((item) => item.privateBytes !== null);
  // Every process maps mostly the same DLLs, so the largest shared set is a
  // close estimate of the shared pages counted once.
  const sharedBytes = privateOnly
    ? Math.max(0, ...desktop.map((item) => item.workingSetBytes - (item.privateBytes ?? 0)))
    : null;

  return {
    total: parts.reduce((total, part) => total + part.bytes, 0),
    parts,
    complete: desktop !== null && service !== null,
    privateOnly,
    sharedBytes,
  };
}

export function formatBytes(bytes: number): string {
  const mb = bytes / 1024 / 1024;
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
  if (mb >= 100) return `${Math.round(mb)} MB`;
  return `${mb.toFixed(1)} MB`;
}
