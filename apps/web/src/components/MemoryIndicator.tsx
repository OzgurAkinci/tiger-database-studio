import { Activity } from '../icons';
import { useEffect, useRef, useState } from 'react';

import { getServiceMemory } from '../api/system';
import { formatBytes, memorySnapshot, type MemorySnapshot } from '../lib/memoryUsage';

/** Sampling interval while the details are open. */
const INTERVAL_MS = 2_000;
/**
 * Sampling interval while only the status bar figure is shown: measuring runs
 * work in three processes and starts a small probe on Windows.
 */
const IDLE_INTERVAL_MS = 10_000;
/** Number of samples kept for the chart (2 minutes at the detail interval). */
const HISTORY = 60;
/** Above this total the indicator uses a warning color. */
const WARN_BYTES = 2 * 1024 * 1024 * 1024;

interface ChromeMemory {
  memory?: { usedJSHeapSize: number };
}

async function measure(): Promise<MemorySnapshot> {
  const desktop = window.desktopAPI?.memory;
  const processes = desktop ? await desktop().catch(() => null) : null;
  // When the desktop app measured its process tree (Windows), the Java bridges
  // are already in it; the service would otherwise run tasklist for them.
  const measuredTree = processes?.some((item) => item.privateBytes !== null) ?? false;
  const service = await getServiceMemory({ java: !measuredTree }).catch(() => null);
  const heap = desktop ? null : ((performance as Performance & ChromeMemory).memory?.usedJSHeapSize ?? null);
  return memorySnapshot(processes, service, heap);
}

/** Small line chart of recent samples. */
function Trend({ values }: { values: number[] }) {
  if (values.length < 2) return null;
  const width = 240;
  const height = 36;
  const max = Math.max(...values);
  const min = Math.min(...values);
  const span = Math.max(max - min, max * 0.05, 1);
  const points = values
    .map((value, index) => {
      const x = (index / (HISTORY - 1)) * width;
      const y = height - 2 - ((value - min) / span) * (height - 4);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  return (
    <svg width={width} height={height} className="block" aria-hidden>
      <polyline points={points} fill="none" stroke="currentColor" strokeWidth={1.5} className="text-blue-400" />
    </svg>
  );
}

/** The app's current memory usage in the status bar; click for details. */
export default function MemoryIndicator() {
  const [snapshot, setSnapshot] = useState<MemorySnapshot | null>(null);
  const [history, setHistory] = useState<number[]>([]);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  const openRef = useRef(open);
  const wakeRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    let measuring = false;

    const tick = async () => {
      measuring = true;
      // Not measured while the window is hidden.
      if (document.visibilityState === 'visible') {
        const next = await measure();
        if (cancelled) return;
        setSnapshot(next);
        setHistory((previous) => [...previous, next.total].slice(-HISTORY));
      }
      measuring = false;
      if (!cancelled) timer = window.setTimeout(tick, openRef.current ? INTERVAL_MS : IDLE_INTERVAL_MS);
    };
    // Opening the details samples at once and switches to the faster interval.
    wakeRef.current = () => {
      // A running measurement schedules the next one itself.
      if (measuring) return;
      window.clearTimeout(timer);
      void tick();
    };
    void tick();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    openRef.current = open;
    if (open) wakeRef.current();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('pointerdown', onPointer);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onPointer);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const total = snapshot?.total ?? 0;
  const warn = total >= WARN_BYTES;
  const peak = history.length ? Math.max(...history) : 0;

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className={`flex items-center gap-1 rounded px-1 hover:bg-(--c-252a33) hover:text-(--c-e5e7eb) ${warn ? 'text-amber-400' : ''}`}
        title="Memory used by the app. Click for details."
        aria-expanded={open}
        aria-haspopup="dialog"
      >
        <Activity size={11} />
        RAM {snapshot ? formatBytes(total) : '…'}
      </button>

      {open && snapshot && (
        <div
          role="dialog"
          aria-label="Memory usage"
          className="absolute bottom-6 right-0 z-50 w-72 rounded-md border border-(--c-292d36) bg-(--c-171a21) p-3 text-[11px] text-(--c-d1d5db) shadow-xl"
        >
          <div className="mb-2 flex items-baseline justify-between">
            <span className="font-semibold text-(--c-e5e7eb)">Memory usage</span>
            <span className="tabular-nums text-(--c-e5e7eb)">{formatBytes(total)}</span>
          </div>

          <table className="w-full">
            <tbody>
              {snapshot.parts.map((part) => (
                <tr key={part.label} title={part.detail}>
                  <td className="py-0.5 pr-2">{part.label}</td>
                  <td className="py-0.5 text-right tabular-nums">{formatBytes(part.bytes)}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <div className="mt-3 border-t border-(--c-292d36) pt-2">
            <div className="mb-1 flex justify-between text-[10px] text-gray-500">
              <span>Recent samples</span>
              <span className="tabular-nums">Peak {formatBytes(peak)}</span>
            </div>
            <Trend values={history} />
          </div>

          <p className="mt-2 text-[10px] leading-snug text-gray-500">
            {!snapshot.complete
              ? 'Running in a browser: only the local service and this tab’s JavaScript are measured.'
              : snapshot.privateOnly
                ? `RAM each process holds alone (private working set), as in Task Manager. Libraries shared by the processes (about ${formatBytes(snapshot.sharedBytes ?? 0)}) are in memory once and are not included. Updated every 2 seconds while this panel is open.`
                : 'Physical memory (working set) of each process, updated every 2 seconds while this panel is open. It includes libraries shared between the processes, so the total is higher than the memory actually in use.'}
          </p>
        </div>
      )}
    </div>
  );
}
