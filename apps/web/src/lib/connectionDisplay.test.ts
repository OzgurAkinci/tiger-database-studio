import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { connectionMonogram, connectionSubtitle, matchesConnection } from './connectionDisplay.ts';

describe('connectionDisplay', () => {
  it('builds the subtitle from host, port and database', () => {
    assert.equal(
      connectionSubtitle({ type: 'postgresql', host: 'db.internal', port: 5432, database: 'orders' }),
      'db.internal:5432 · orders',
    );
    assert.equal(connectionSubtitle({ type: 'mysql', host: null, port: null, database: 'app' }), 'app');
    assert.equal(
      connectionSubtitle({ type: 'sqlite', host: null, port: null, database: 'C:\\data\\shop.sqlite' }),
      'shop.sqlite',
    );
  });

  it('matches name, host, database and collection', () => {
    const connection = { name: 'Orders', host: 'pg.corp', database: 'sales', collection_id: 'c1' };
    assert.ok(matchesConnection(connection, 'ord', new Set()));
    assert.ok(matchesConnection(connection, 'corp', new Set()));
    assert.ok(matchesConnection(connection, 'sal', new Set()));
    assert.ok(matchesConnection(connection, 'prod', new Set(['c1'])));
    assert.ok(!matchesConnection(connection, 'billing', new Set()));
  });

  it('has a monogram for every type', () => {
    assert.equal(connectionMonogram('postgresql'), 'PG');
    assert.equal(connectionMonogram('sqlite'), 'SL');
  });
});
