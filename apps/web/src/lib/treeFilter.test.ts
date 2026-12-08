import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { nameMatcher } from './treeFilter.ts';

describe('explorer name filter', () => {
  it('is off for an empty query', () => {
    assert.equal(nameMatcher('   '), null);
  });

  it('finds the text anywhere in the name, ignoring case and Turkish I forms', () => {
    const match = nameMatcher('musteri')!;
    assert.equal(match('MUSTERI_ADRES'), true);
    assert.equal(match('TBL_MÜŞTERİ'.replace('Ü', 'U').replace('Ş', 'S')), true);
    assert.equal(match('müşteri'), false);
    assert.equal(match('ORDERS'), false);
    assert.equal(nameMatcher('İd')!('customer_id'), true);
  });

  it('supports * % ? _ wildcards', () => {
    assert.equal(nameMatcher('ord*hist')!('ORDER_HISTORY'), true);
    assert.equal(nameMatcher('ord%hist')!('X_ORD_HIST'), true);
    assert.equal(nameMatcher('t?p')!('TOP'), true);
    assert.equal(nameMatcher('t?p')!('TP'), false);
    assert.equal(nameMatcher('a.b*')!('AXB'), false);
  });
});
