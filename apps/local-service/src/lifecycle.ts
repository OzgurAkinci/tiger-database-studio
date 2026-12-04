import type { INestApplication } from '@nestjs/common';
import { Logger } from '@nestjs/common';

/**
 * Servisin yaşam döngüsü: tek bir düzgün kapanış yolu.
 *
 * Servis şu durumlarda kapanır ve her durumda aynı adımları izler
 * (`app.close()`: veritabanı havuzları, SSH tünelleri, Java köprüsü ve
 * studio.sqlite kapatılır, HTTP portu serbest bırakılır):
 *
 * - Electron kapanış isteği gönderir (`POST /internal/shutdown` ya da
 *   utilityProcess mesajı).
 * - SIGINT / SIGTERM / SIGHUP / SIGBREAK (terminalde Ctrl+C).
 * - Ebeveyn süreç (Electron) artık yoksa: Electron çökse ya da zorla
 *   kapatılsa bile servis yetim kalıp portu tutmaz.
 *
 * Kapanış belirli sürede bitmezse süreç zorla sonlandırılır.
 */

const FORCE_EXIT_AFTER_MS = 5_000;
const PARENT_CHECK_INTERVAL_MS = 1_000;

const logger = new Logger('Lifecycle');

let app: INestApplication | null = null;
let shuttingDown: Promise<void> | null = null;

export function shutdown(reason: string, exitCode = 0): Promise<void> {
  if (shuttingDown) return shuttingDown;

  logger.log(`Shutting down (${reason})...`);

  // Kapanış takılırsa (ör. yanıt vermeyen bir veritabanı) yine de çık.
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

/** Ebeveyn süreç hâlâ çalışıyor mu? (sinyal 0 yalnızca varlığı sınar) */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: süreç var ama başka kullanıcıya ait.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

interface ParentPort {
  on(event: 'message', listener: (event: { data: unknown }) => void): void;
}

/**
 * Kapanış tetikleyicilerini kurar. `app.listen` öncesinde çağrılmalıdır ki
 * başlarken gelen Ctrl+C de düzgün işlensin.
 */
export function installLifecycle(nestApp: INestApplication, parentPort?: ParentPort): void {
  app = nestApp;

  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  // Windows'ta Ctrl+Break.
  if (process.platform === 'win32') signals.push('SIGBREAK');

  for (const signal of signals) {
    process.once(signal, () => void shutdown(signal));
  }

  // Electron utilityProcess (paketlenmiş uygulama) kapanış mesajı.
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
    // Zamanlayıcı tek başına süreci ayakta tutmasın.
    timer.unref();
  }
}
