import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';

const run = (command: string, args: string[]) =>
  new Promise<string>((resolve, reject) => {
    execFile(command, args, { windowsHide: true, timeout: 3_000 }, (error, stdout) =>
      error ? reject(error) : resolve(stdout),
    );
  });

/** Sayıdaki basamaklar dışındaki her şeyi (binlik ayıracı, " K") atar. */
const digits = (text: string | undefined) => {
  const value = Number((text ?? '').replace(/\D/g, ''));
  return Number.isFinite(value) && value > 0 ? value : null;
};

/**
 * Başka bir sürecin fiziksel bellekte tuttuğu alan (bayt): Windows'ta
 * working set (Görev Yöneticisi'nin kaynağı), Linux/macOS'ta RSS.
 * Okunamazsa null.
 */
export async function processMemory(pid: number): Promise<number | null> {
  try {
    if (process.platform === 'win32') {
      // "java.exe","1234","Console","1","52.348 K"
      const output = await run('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']);
      const fields = output.trim().split('","');
      if (fields.length < 5 || digits(fields[1]) !== pid) return null;
      const kb = digits(fields.at(-1));
      return kb === null ? null : kb * 1024;
    }
    if (process.platform === 'linux') {
      const status = await readFile(`/proc/${pid}/status`, 'utf8');
      const kb = digits(/^VmRSS:\s*(\d+)/m.exec(status)?.[1]);
      return kb === null ? null : kb * 1024;
    }
    const kb = digits(await run('ps', ['-o', 'rss=', '-p', String(pid)]));
    return kb === null ? null : kb * 1024;
  } catch {
    return null;
  }
}
