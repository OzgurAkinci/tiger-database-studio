import { processMemory } from './process-memory';

describe('processMemory', () => {
  it('reads the memory of a running process', async () => {
    const bytes = await processMemory(process.pid);
    expect(bytes).not.toBeNull();
    // Kendi working set'imiz: kabaca Node'un bildirdiği RSS kadar.
    const rss = process.memoryUsage().rss;
    expect(bytes!).toBeGreaterThan(rss / 3);
    expect(bytes!).toBeLessThan(rss * 3);
  });

  it('returns null for a process that does not exist', async () => {
    expect(await processMemory(2_147_483_000)).toBeNull();
  });
});
