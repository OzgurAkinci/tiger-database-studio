import { mongoActivity } from './mongo-activity';
import { explainableCommand, explainToNodes } from './mongo-explain';
import { parseMongoCommands } from './mongo-shell';

const command = (text: string) => explainableCommand(parseMongoCommands(text)[0]);

describe('explainableCommand', () => {
  it('builds find with its cursor modifiers', () => {
    expect(command('db.movies.find({ year: 1999 }, { title: 1 }).sort({ title: -1 }).skip(5).limit(10)')).toEqual({
      find: 'movies',
      filter: { year: 1999 },
      projection: { title: 1 },
      sort: { title: -1 },
      skip: 5,
      limit: 10,
    });
  });

  it('builds aggregate, count, distinct, update and delete', () => {
    expect(command('db.m.aggregate([{ $match: { a: 1 } }])')).toEqual({
      aggregate: 'm',
      pipeline: [{ $match: { a: 1 } }],
      cursor: {},
    });
    expect(command('db.m.countDocuments({ a: 1 })')).toEqual({ count: 'm', query: { a: 1 } });
    expect(command('db.m.distinct("a")')).toEqual({ distinct: 'm', key: 'a', query: {} });
    expect(command('db.m.updateMany({ a: 1 }, { $set: { b: 2 } })')).toEqual({
      update: 'm',
      updates: [{ q: { a: 1 }, u: { $set: { b: 2 } }, multi: true }],
    });
    expect(command('db.m.deleteOne({ a: 1 })')).toEqual({ delete: 'm', deletes: [{ q: { a: 1 }, limit: 1 }] });
  });

  it('rejects commands without a plan', () => {
    expect(() => command('db.m.insertOne({ a: 1 })')).toThrow('does not support insertOne');
    expect(() => command('show dbs')).toThrow('EXPLAIN supports');
  });
});

describe('explainToNodes', () => {
  it('maps a find plan stage tree', () => {
    const [root] = explainToNodes({
      queryPlanner: {
        winningPlan: {
          stage: 'LIMIT',
          limitAmount: 10,
          inputStage: {
            stage: 'FETCH',
            filter: { title: { $eq: 'x' } },
            inputStage: { stage: 'IXSCAN', indexName: 'year_1', keyPattern: { year: 1 }, direction: 'forward' },
          },
        },
      },
    });
    expect(root.label).toBe('LIMIT');
    expect(root.detail).toBe('limit 10');
    expect(root.children[0].label).toBe('FETCH');
    expect(root.children[0].detail).toContain('filter {"title":{"$eq":"x"}}');
    expect(root.children[0].children[0]).toMatchObject({ label: 'IXSCAN', detail: 'index year_1 {"year":1}' });
  });

  it('reads the queryPlan of slot-based plans', () => {
    const [root] = explainToNodes({
      queryPlanner: { winningPlan: { queryPlan: { stage: 'COLLSCAN', direction: 'forward' }, slotBasedPlan: {} } },
    });
    expect(root).toMatchObject({ label: 'COLLSCAN', detail: null, children: [] });
  });

  it('chains aggregation stages with the last one as the root', () => {
    const [root] = explainToNodes({
      stages: [
        { $cursor: { queryPlanner: { winningPlan: { stage: 'COLLSCAN' } } } },
        { $group: { _id: '$a' } },
        { $sort: { sortKey: { _id: 1 } } },
      ],
    });
    expect(root.label).toBe('$sort');
    expect(root.children[0].label).toBe('$group');
    expect(root.children[0].children[0].label).toBe('COLLSCAN');
  });

  it('shows one branch per shard', () => {
    const nodes = explainToNodes({
      queryPlanner: {
        winningPlan: {
          stage: 'SHARD_MERGE',
          shards: [
            { shardName: 's0', winningPlan: { stage: 'COLLSCAN' } },
            { shardName: 's1', winningPlan: { stage: 'IXSCAN', indexName: 'a_1' } },
          ],
        },
      },
    });
    expect(nodes[0].children.map((child) => [child.label, child.detail, child.children[0].label])).toEqual([
      ['SHARD', 'shard s0', 'COLLSCAN'],
      ['SHARD', 'shard s1', 'IXSCAN'],
    ]);
  });
});

describe('mongoActivity', () => {
  it('maps client operations and skips internal threads and the monitor', () => {
    const snapshot = mongoActivity(
      [
        {
          opid: 12,
          active: true,
          op: 'query',
          ns: 'shop.orders',
          client: '10.0.0.5:50000',
          appName: 'TUKAKA Database Studio',
          effectiveUsers: [{ user: 'ann', db: 'admin' }],
          microsecs_running: 2_500_000,
          waitingForLock: true,
          command: { find: 'orders', filter: { a: 1 }, lsid: { id: 'x' }, $db: 'shop' },
        },
        { opid: 13, active: true, op: 'none', desc: 'ReplWriterWorker' },
        { opid: 14, active: true, client: '10.0.0.5:50001', command: { currentOp: true } },
        {
          opid: 'shard0:15',
          active: false,
          client: '10.0.0.6:1',
          transaction: { timeOpenMicros: 9_000_000 },
          command: {},
        },
      ],
      null,
    );

    expect(snapshot.sessions.map((session) => session.id)).toEqual(['12', 'shard0:15']);
    expect(snapshot.sessions[0]).toMatchObject({
      user: 'ann',
      database: 'shop',
      status: 'waiting',
      state: 'query shop.orders',
      query: '{"find":"orders","filter":{"a":1}}',
      durationMs: 2500,
      wait: 'lock',
      ownApp: true,
    });
    expect(snapshot.sessions[1]).toMatchObject({ status: 'idleInTransaction', transactionMs: 9000 });
    expect(snapshot).toMatchObject({ canCancel: true, canTerminate: false, showsLocks: false });
  });
});
