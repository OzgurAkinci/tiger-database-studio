import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { formatBytes, memorySnapshot } from './memoryUsage.ts';

const MB = 1024 * 1024;

describe('memorySnapshot', () => {
  it('groups Electron processes and counts the service once', () => {
    const snapshot = memorySnapshot(
      [
        { pid: 1, type: 'Browser', name: null, workingSetBytes: 80 * MB },
        { pid: 2, type: 'Tab', name: null, workingSetBytes: 200 * MB },
        { pid: 3, type: 'GPU', name: null, workingSetBytes: 50 * MB },
        { pid: 4, type: 'Utility', name: 'Network Service', workingSetBytes: 20 * MB },
        // In the packaged app the service is also an Electron child process.
        { pid: 9, type: 'Utility', name: 'TUKAKA Local Service', workingSetBytes: 99 * MB },
      ],
      {
        service: { pid: 9, rss: 100 * MB, heapUsed: 40 * MB },
        javaBridges: [{ pid: 12, rss: 60 * MB }, { pid: 13, rss: null }],
      },
    );

    assert.deepEqual(
      snapshot.parts.map((part) => [part.label, part.bytes / MB]),
      [
        ['Interface', 200],
        ['App (main process)', 80],
        ['Graphics (GPU)', 50],
        ['Other helpers', 20],
        ['Local service', 100],
        ['Java bridge', 60],
      ],
    );
    assert.equal(snapshot.total, 510 * MB);
    assert.equal(snapshot.complete, true);
  });

  it('shows what it can in the browser', () => {
    const snapshot = memorySnapshot(null, { service: { pid: 9, rss: 90 * MB, heapUsed: 30 * MB }, javaBridges: [] }, 25 * MB);
    assert.deepEqual(snapshot.parts.map((part) => part.label), ['Interface (JS heap)', 'Local service']);
    assert.equal(snapshot.total, 115 * MB);
    assert.equal(snapshot.complete, false);
  });

  it('formats sizes', () => {
    assert.equal(formatBytes(12.34 * MB), '12.3 MB');
    assert.equal(formatBytes(412.6 * MB), '413 MB');
    assert.equal(formatBytes(1536 * MB), '1.50 GB');
  });
});
