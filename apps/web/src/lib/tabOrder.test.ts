import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { moveTabTo, pinnedFirst, tabsToClose } from './tabOrder.ts';

const tabs = (spec: string) => spec.split(' ').map((id) => ({ id: id.replace('*', ''), pinned: id.endsWith('*') }));
const ids = (list: Array<{ id: string }>) => list.map((tab) => tab.id).join(' ');

describe('tab order', () => {
  it('moves tabs', () => {
    assert.equal(ids(moveTabTo(tabs('a b c d'), 'a', 2)), 'b c a d');
    assert.equal(ids(moveTabTo(tabs('a b c d'), 'd', 0)), 'd a b c');
    assert.equal(ids(moveTabTo(tabs('a b c'), 'c', 99)), 'a b c');
  });

  it('returns the same array when nothing moves', () => {
    const list = tabs('a b c');
    assert.equal(moveTabTo(list, 'b', 1), list);
    assert.equal(moveTabTo(list, 'x', 0), list);
  });

  it('keeps pinned tabs first', () => {
    assert.equal(ids(moveTabTo(tabs('p* a b'), 'b', 0)), 'p b a');
    assert.equal(ids(moveTabTo(tabs('p* q* a'), 'p', 2)), 'q p a');
    assert.equal(ids(pinnedFirst(tabs('a p* b'))), 'p a b');
  });

  it('picks tabs to close, sparing pinned ones', () => {
    const list = tabs('p* a b c');
    assert.deepEqual(tabsToClose(list, 'a', 'others'), ['b', 'c']);
    assert.deepEqual(tabsToClose(list, 'a', 'right'), ['b', 'c']);
    assert.deepEqual(tabsToClose(list, 'b', 'right'), ['c']);
    assert.deepEqual(tabsToClose(list, null, 'all'), ['a', 'b', 'c']);
  });
});
