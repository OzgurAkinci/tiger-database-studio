import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { filterSummary, keysByColumn, referencedFilters, referencingFilters } from './foreignKeys.ts';

const orderCustomer = {
  name: 'fk_order_customer',
  table: 'orders',
  columns: ['customer_id', 'region'],
  referencedSchema: 'public',
  referencedTable: 'customers',
  referencedColumns: ['id', 'region'],
};

describe('foreign key navigation', () => {
  it('builds filters to the referenced row', () => {
    assert.deepEqual(referencedFilters(orderCustomer, { id: 7, customer_id: 42, region: 'EU' }), [
      { column: 'id', operator: 'eq', value: '42' },
      { column: 'region', operator: 'eq', value: 'EU' },
    ]);
    // A NULL key does not link to a record.
    assert.equal(referencedFilters(orderCustomer, { customer_id: null, region: 'EU' }), null);
  });

  it('builds filters to the rows that reference a row', () => {
    assert.deepEqual(referencingFilters(orderCustomer, { id: 42, region: 'EU', name: 'Ada' }), [
      { column: 'customer_id', operator: 'eq', value: '42' },
      { column: 'region', operator: 'eq', value: 'EU' },
    ]);
  });

  it('maps columns to keys and summarizes filters', () => {
    const map = keysByColumn([orderCustomer]);
    assert.equal(map.get('region')?.name, 'fk_order_customer');
    assert.equal(map.get('id'), undefined);
    assert.equal(filterSummary([{ column: 'id', operator: 'eq', value: '42' }]), 'id = 42');
  });
});
