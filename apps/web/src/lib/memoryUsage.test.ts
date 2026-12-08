import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { formatBytes, memorySnapshot } from './memoryUsage.ts';

const MB = 1024 * 1024;

describe('memorySnapshot', () => {
  it('groups Electron processes and measures the service once, in the process tree', () => {
    const snapshot = memorySnapshot(
      [
        { pid: 1, type: 'Browser', name: null, workingSetBytes: 80 * MB, privateBytes: null },
        { pid: 2, type: 'Tab', name: null, workingSetBytes: 200 * MB, privateBytes: null },
        { pid: 3, type: 'GPU', name: null, workingSetBytes: 50 * MB, privateBytes: null },
        { pid: 4, type: 'Utility', name: 'Network Service', workingSetBytes: 20 * MB, privateBytes: null },
        // In the packaged app the service is also an Electron child process.
        { pid: 9, type: 'Utility', name: 'TUKAKA Local Service', workingSetBytes: 99 * MB, privateBytes: null },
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
        ['Local service', 99],
        ['Java bridge', 60],
      ],
    );
    assert.equal(snapshot.total, 509 * MB);
    assert.equal(snapshot.complete, true);
    assert.equal(snapshot.privateOnly, false);
    assert.equal(snapshot.sharedBytes, null);
  });

  it('adds up private memory and measures the service and Java in the process tree', () => {
    const snapshot = memorySnapshot(
      [
        { pid: 1, type: 'Browser', name: null, workingSetBytes: 106 * MB, privateBytes: 33 * MB },
        { pid: 2, type: 'Tab', name: null, workingSetBytes: 111 * MB, privateBytes: 37 * MB },
        { pid: 3, type: 'GPU', name: null, workingSetBytes: 100 * MB, privateBytes: 32 * MB },
        { pid: 9, type: 'Utility', name: 'TUKAKA Local Service', workingSetBytes: 122 * MB, privateBytes: 70 * MB },
        { pid: 12, type: 'Child', name: 'java.exe', workingSetBytes: 90 * MB, privateBytes: 60 * MB },
        { pid: 14, type: 'Child', name: 'conhost.exe', workingSetBytes: 8 * MB, privateBytes: 1 * MB },
      ],
      {
        service: { pid: 9, rss: 122 * MB, heapUsed: 40 * MB },
        // Read by the app, not the service (?java=false).
        javaBridges: [{ pid: 12, rss: null }],
      },
    );

    assert.deepEqual(
      snapshot.parts.map((part) => [part.label, part.bytes / MB]),
      [
        ['Interface', 37],
        ['App (main process)', 33],
        ['Graphics (GPU)', 32],
        ['Other helpers', 1],
        ['Local service', 70],
        ['Java bridge', 60],
      ],
    );
    assert.equal(snapshot.total, 233 * MB);
    assert.equal(snapshot.privateOnly, true);
    // Largest shared set: the interface, 111 - 37 MB.
    assert.equal(snapshot.sharedBytes, 74 * MB);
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
