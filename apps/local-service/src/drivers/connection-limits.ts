/**
 * Veritabanı bağlantı sınırları. Her bağlantı profili için havuz en fazla
 * POOL_SIZE bağlantı açar (boştakiler 60 sn sonra kapanır). Manual transaction
 * sekmeleri ve çalışan betikler havuzdan birer bağlantıyı uzun süre ayırır;
 * bunlar MAX_DEDICATED_CONNECTIONS ile sınırlıdır ki gezinti, otomatik
 * tamamlama ve Data Viewer için her zaman boş bağlantı kalsın.
 */
export const POOL_SIZE = 5;
export const MAX_DEDICATED_CONNECTIONS = 3;

/** Havuz doluysa bir bağlantı için en fazla bu kadar beklenir. */
export const ACQUIRE_TIMEOUT_MS = 15_000;

/**
 * Uygulamanın kendi yaptığı değişiklikler (Data Viewer'da satır düzenleme)
 * kilitli bir satırı en fazla bu kadar bekler; beklerken tuttuğu kilitler
 * başkalarını sıraya sokmasın diye süre dolunca geri alınır.
 */
export const EDIT_LOCK_TIMEOUT_MS = 10_000;
export const EDIT_STATEMENT_TIMEOUT_MS = 60_000;

export const POOL_BUSY_MESSAGE =
  'All connections to this database are busy (long-running queries or open transactions). ' +
  'Try again when one finishes, or commit or roll back an open transaction.';

/**
 * Bekleme süresi sınırsız olan havuzlar (mysql2) için: süre dolarsa hata
 * verir; bağlantı sonradan gelirse havuza geri bırakılır.
 */
export function acquireWithTimeout<T>(
  acquire: () => Promise<T>,
  release: (item: T) => void,
  timeoutMs = ACQUIRE_TIMEOUT_MS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      reject(new Error(POOL_BUSY_MESSAGE));
    }, timeoutMs);

    acquire().then(
      (item) => {
        if (settled) {
          release(item);
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(item);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}
