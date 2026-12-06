import type { INestApplication } from '@nestjs/common';
import { Logger } from '@nestjs/common';

/**
 * Service lifecycle: a single graceful shutdown path.
 *
 * The service shuts down in the following cases, always with the same steps
 * (`app.close()`: database pools, SSH tunnels, the Java bridge and
 * studio.sqlite are closed and the HTTP port is released):
 *
 * - Electron sends a shutdown request (`POST /internal/shutdown` or a
 *   utilityProcess message).
 * - SIGINT / SIGTERM / SIGHUP / SIGBREAK (Ctrl+C in a terminal).
 * - The parent process (Electron) is gone: even if Electron crashes or is
 *   killed, the service is not orphaned holding the port.
 *
 * If shutdown does not finish in time, the process is terminated forcibly.
 */

const FORCE_EXIT_AFTER_MS = 5_000;
const PARENT_CHECK_INTERVAL_MS = 1_000;

const logger = new Logger('Lifecycle');

let app: INestApplication | null = null;
let shuttingDown: Promise<void> | null = null;

export function shutdown(reason: string, exitCode = 0): Promise<void> {
  if (shuttingDown) return shuttingDown;

  logger.log(`Shutting down (${reason})...`);

  // Exit anyway if shutdown hangs (e.g. an unresponsive database).
  const force = setTimeout(() => {
    logger.warn('Graceful shutdown timed out; exiting.');
    process.exit(exitCode || 1);
  }, FORCE_EXIT_AFTER_MS);
  force.unref();

  shuttingDown = (async () => {
    try {
      await app?.close();
      logger.log('Stopped.');
    } catch (error) {
      logger.error(`Shutdown error: ${String(error)}`);
      exitCode ||= 1;
    } finally {
      process.exit(exitCode);
    }
  })();

  return shuttingDown;
}

/** Whether the parent process is still running (signal 0 only tests existence). */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

interface ParentPort {
  on(event: 'message', listener: (event: { data: unknown }) => void): void;
}

/**
 * Installs the shutdown triggers. Must be called before `app.listen` so that a
 * Ctrl+C during startup is handled gracefully too.
 */
export function installLifecycle(nestApp: INestApplication, parentPort?: ParentPort): void {
  app = nestApp;

  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  // Ctrl+Break on Windows.
  if (process.platform === 'win32') signals.push('SIGBREAK');

  for (const signal of signals) {
    process.once(signal, () => void shutdown(signal));
  }

  // Shutdown message from Electron's utilityProcess (packaged app).
  parentPort?.on('message', (event) => {
    const message = (event?.data ?? event) as { type?: string } | undefined;
    if (message?.type === 'shutdown') void shutdown('requested by the app');
  });

  const parentPid = Number(process.env.TUKAKA_PARENT_PID);

  if (Number.isInteger(parentPid) && parentPid > 0) {
    const timer = setInterval(() => {
      if (!isAlive(parentPid)) {
        clearInterval(timer);
        void shutdown(`parent process ${parentPid} exited`);
      }
    }, PARENT_CHECK_INTERVAL_MS);
    // The timer alone must not keep the process alive.
    timer.unref();
  }
}
