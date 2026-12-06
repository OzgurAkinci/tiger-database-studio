import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ActivitySession } from '@tukaka/contracts';

import {
  activityCounts,
  blockedCount,
  blockedSessions,
  filterSessions,
  formatDuration,
  leadBlockers,
} from './activity.ts';

const session = (id: string, status: ActivitySession['status'], blockedBy: string[] = [], query: string | null = null): ActivitySession => ({
  id,
  user: 'app',
  database: 'shop',
  client: null,
  application: null,
  status,
  state: null,
  query,
  durationMs: 1000,
  transactionMs: null,
  wait: null,
  blockedBy,
  ownApp: null,
});

// 1 (boşta, transaction açık) → 2'yi bekletiyor → 2 de 3'ü bekletiyor.
const sessions = [
  session('1', 'idleInTransaction'),
  session('2', 'waiting', ['1'], 'UPDATE orders SET a = 1'),
  session('3', 'waiting', ['2'], 'ALTER TABLE orders ADD b int'),
  session('4', 'idle'),
  session('5', 'active', [], 'SELECT * FROM customers'),
];

describe('activity monitor helpers', () => {
  it('finds lock chains and their head', () => {
    const blocking = blockedSessions(sessions);
    assert.deepEqual(blocking.get('1'), ['2']);
    assert.deepEqual([...leadBlockers(sessions)], ['1']);
    assert.equal(blockedCount('1', blocking), 2);
    assert.equal(blockedCount('2', blocking), 1);
    assert.equal(blockedCount('5', blocking), 0);
  });

  it('hides idle sessions unless they block others, and searches', () => {
    const idleBlocker = [session('9', 'idle'), session('10', 'waiting', ['9'])];
    assert.deepEqual(filterSessions(idleBlocker, { hideIdle: true, search: '' }).map((s) => s.id), ['9', '10']);
    assert.deepEqual(filterSessions(sessions, { hideIdle: true, search: '' }).map((s) => s.id), ['1', '2', '3', '5']);
    assert.deepEqual(filterSessions(sessions, { hideIdle: false, search: 'orders' }).map((s) => s.id), ['2', '3']);
  });

  it('counts sessions by state', () => {
    assert.deepEqual(activityCounts(sessions), { total: 5, active: 1, waiting: 2, idleInTransaction: 1, blocking: 2 });
  });

  it('formats durations', () => {
    assert.equal(formatDuration(850), '850 ms');
    assert.equal(formatDuration(12_400), '12 s');
    assert.equal(formatDuration(243_000), '4 min 3 s');
    assert.equal(formatDuration(7_500_000), '2 h 5 min');
    assert.equal(formatDuration(273_600_000), '3 d 4 h');
    assert.equal(formatDuration(null), '');
  });
});
