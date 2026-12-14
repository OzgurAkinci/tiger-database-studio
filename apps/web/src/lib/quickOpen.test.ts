import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { fuzzyMatch, highlightParts } from './fuzzy.ts';
import { buildQuickOpenIndex, parseQuickOpenQuery, searchQuickOpen, type QuickOpenSources } from './quickOpen.ts';

describe('fuzzyMatch', () => {
  it('ranks exact > prefix > word start > acronym > inside a word > loose subsequence', () => {
    const exact = fuzzyMatch('orders', 'orders')!.score;
    const prefix = fuzzyMatch('ord', 'orders')!.score;
    const wordStart = fuzzyMatch('cust', 'order_customer')!.score;
    const acronym = fuzzyMatch('olt', 'order_line_total')!.score;
    const inside = fuzzyMatch('tom', 'customer')!.score;
    const loose = fuzzyMatch('ordli', 'order_line_items')!.score;
    assert.ok(exact > prefix && prefix > wordStart && wordStart > acronym && acronym > inside);
    assert.ok(loose > 0);
  });

  it('matches word starts and camelCase', () => {
    assert.deepEqual(fuzzyMatch('ol', 'order_lines')!.positions, [0, 6]);
    assert.deepEqual(fuzzyMatch('oL', 'orderLines')!.positions, [0, 5]);
    assert.deepEqual(fuzzyMatch('cust', 'order_customer')!.positions, [6, 7, 8, 9]);
  });

  it('ranks word-start acronyms above matches inside a word', () => {
    assert.ok(fuzzyMatch('ol', 'order_lines')!.score > fuzzyMatch('ol', 'New Collection')!.score);
    assert.equal(fuzzyMatch('ol', 'total_amount'), null);
  });

  it('rejects non-matches and scattered noise', () => {
    assert.equal(fuzzyMatch('xyz', 'orders'), null);
    assert.equal(fuzzyMatch('ordersx', 'orders'), null);
    assert.equal(fuzzyMatch('aei', 'administrative_unit'), null);
  });

  it('splits text for highlighting', () => {
    assert.deepEqual(highlightParts('orders', [0, 1]), [
      { text: 'or', match: true },
      { text: 'ders', match: false },
    ]);
  });
});

const sources = (): QuickOpenSources => ({
  connections: [
    { id: 'c1', name: 'Sales Prod' },
    { id: 'c2', name: 'Analytics Dev' },
  ],
  completion: {
    c1: {
      success: true,
      connectionId: 'c1',
      defaultSchema: 'public',
      truncated: false,
      schemas: {
        public: { orders: ['id', 'customer_id', 'total'], customers: ['id', 'email'], order_lines: ['order_id'] },
        archive: { orders: ['id'] },
      },
    },
    c2: {
      success: true,
      connectionId: 'c2',
      defaultSchema: 'main',
      truncated: false,
      schemas: { main: { events: ['id', 'customer_email'] } },
    },
  },
  schemas: {},
  tables: { 'c1::public': [{ name: 'customers', schema: 'public', type: 'view' }] },
  routines: {},
  objects: {},
  tabs: [{ id: 't1', label: 'orders report.sql', kind: 'query', connectionId: 'c1' }],
  saved: [],
  commands: [
    { label: 'File: New Query', group: 'File', shortcut: 'Ctrl+T', run: () => undefined },
    { label: 'File: New Collection', group: 'File', run: () => undefined },
  ],
});

const names = (results: ReturnType<typeof searchQuickOpen>) =>
  results.map((result) => `${result.item.kind}:${result.item.parents.length ? `${[...result.item.parents].reverse().join('.')}.` : ''}${result.item.name}`);

describe('quick open index', () => {
  const index = buildQuickOpenIndex(sources());

  it('merges explorer types into completion tables', () => {
    const customers = index.find((item) => item.key === 'table:c1:public:customers');
    assert.equal(customers?.kind, 'view');
    assert.equal(customers?.typeUnknown, false);
    assert.equal(index.find((item) => item.key === 'table:c1:public:orders')?.typeUnknown, true);
  });

  it('puts the exact table first', () => {
    assert.deepEqual(names(searchQuickOpen(index, 'orders')).slice(0, 2), ['table:public.orders', 'table:archive.orders']);
  });

  it('scopes with dotted paths', () => {
    assert.deepEqual(names(searchQuickOpen(index, 'orders.cust')), ['column:public.orders.customer_id']);
    assert.deepEqual(names(searchQuickOpen(index, 'archive.')), ['table:archive.orders']);
    assert.deepEqual(names(searchQuickOpen(index, 'arch.ord.id')), ['column:archive.orders.id']);
  });

  it('needs one word to hit the item itself', () => {
    // "orders" matches the table of customer_id but must not list its columns.
    assert.ok(!names(searchQuickOpen(index, 'orders')).some((name) => name.startsWith('column:')));
    assert.deepEqual(names(searchQuickOpen(index, 'orders cust')), ['column:public.orders.customer_id']);
  });

  it('filters by connection, kind and prefix', () => {
    assert.deepEqual(names(searchQuickOpen(index, '@analytics cust')), ['column:main.events.customer_email']);
    assert.ok(names(searchQuickOpen(index, '#id')).every((name) => name.startsWith('column:')));
    assert.deepEqual(names(searchQuickOpen(index, '>new')), ['command:File: New Query', 'command:File: New Collection']);
    // Commands matching inside a word are left out of the mixed list.
    assert.ok(!names(searchQuickOpen(index, 'ol')).includes('command:File: New Collection'));
    assert.equal(names(searchQuickOpen(index, 'ol'))[0], 'table:public.order_lines');
    assert.ok(names(searchQuickOpen(index, 'cust', { filter: 'tables' })).every((name) => /^(table|view):/.test(name)));
  });

  it('boosts recent items and lists them for an empty query', () => {
    const recent = ['table:c1:archive:orders'];
    assert.equal(searchQuickOpen(index, 'orders', { recent })[0].item.key, 'table:c1:archive:orders');
    assert.deepEqual(
      searchQuickOpen(index, '', { recent }).map((result) => result.item.key),
      ['table:c1:archive:orders', 'tab:t1'],
    );
  });

  it('limits a scoped search to the connection\'s objects', () => {
    const scoped = searchQuickOpen(index, 'e', { scopeConnectionId: 'c2' });
    assert.ok(scoped.length > 0);
    assert.ok(scoped.every((result) => result.item.connectionId === 'c2'));
    assert.ok(!scoped.some((result) => result.item.kind === 'connection' || result.item.kind === 'tab'));
  });

  it('lists schemas, tables and views of a scoped search without text', () => {
    assert.deepEqual(names(searchQuickOpen(index, '', { scopeConnectionId: 'c1' })), [
      'schema:public',
      'schema:archive',
      'view:public.customers',
      'table:public.orders',
      'table:public.order_lines',
      'table:archive.orders',
    ]);
  });

  it('parses the query syntax', () => {
    assert.deepEqual(parseQuickOpenQuery(' @prod  orders.id '), { terms: ['orders.id'], connection: 'prod', only: null });
    assert.deepEqual(parseQuickOpenQuery('>@x'), { terms: ['@x'], connection: null, only: ['command'] });
  });
});
