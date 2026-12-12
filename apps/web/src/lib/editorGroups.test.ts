import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  activate,
  afterClose,
  focusGroup,
  moveToGroup,
  parseGroupLayout,
  resolveGroups,
  SINGLE_GROUP,
  unsplit,
  type GroupLayout,
} from './editorGroups.ts';

const tabs = (...ids: string[]) => ids.map((id) => ({ id }));
const abcd = tabs('a', 'b', 'c', 'd');

describe('editor groups', () => {
  it('starts as one group with the first tab active', () => {
    const view = resolveGroups(abcd, SINGLE_GROUP);
    assert.equal(view.split, false);
    assert.equal(view.activeTabId, 'a');
    assert.deepEqual(view.tabsOf(0).map((tab) => tab.id), ['a', 'b', 'c', 'd']);
  });

  it('moves a tab to the side, focusing it, and the left shows a neighbor', () => {
    let layout = activate(SINGLE_GROUP, abcd, 'b');
    layout = moveToGroup(layout, abcd, 'b', 1);
    const view = resolveGroups(abcd, layout);
    assert.equal(view.split, true);
    assert.deepEqual(view.tabsOf(1).map((tab) => tab.id), ['b']);
    assert.equal(view.focused, 1);
    assert.equal(view.activeTabId, 'b');
    assert.equal(view.activeOf(0), 'c');
  });

  it('opens new tabs in the focused group', () => {
    let layout = moveToGroup(SINGLE_GROUP, abcd, 'd', 1);
    layout = activate(layout, abcd, 'e');
    const withNew = tabs('a', 'b', 'c', 'd', 'e');
    const view = resolveGroups(withNew, layout);
    assert.equal(view.groupOf('e'), 1);
    assert.equal(view.activeTabId, 'e');
    // From the left group, a new tab stays on the left.
    layout = focusGroup(layout, withNew, 0);
    layout = activate(layout, withNew, 'f');
    assert.equal(resolveGroups(tabs('a', 'b', 'c', 'd', 'e', 'f'), layout).groupOf('f'), 0);
  });

  it('selecting a tab focuses its group and keeps the other group as it was', () => {
    let layout = moveToGroup(SINGLE_GROUP, abcd, 'c', 1);
    layout = activate(layout, abcd, 'a');
    const view = resolveGroups(abcd, layout);
    assert.equal(view.focused, 0);
    assert.equal(view.activeTabId, 'a');
    assert.equal(view.activeOf(1), 'c');
  });

  it('closing the last tab of a side joins the groups', () => {
    const layout = moveToGroup(SINGLE_GROUP, abcd, 'c', 1);
    const closed = afterClose(layout, abcd, 'c');
    const view = resolveGroups(tabs('a', 'b', 'd'), closed);
    assert.equal(view.split, false);
    assert.equal(closed.focused, 0);
  });

  it('closing the active tab shows its right neighbor within the group', () => {
    let layout: GroupLayout = moveToGroup(SINGLE_GROUP, abcd, 'd', 1);
    layout = activate(layout, abcd, 'b');
    const closed = afterClose(layout, abcd, 'b');
    const view = resolveGroups(tabs('a', 'c', 'd'), closed);
    assert.equal(view.activeOf(0), 'c');
    assert.equal(view.activeOf(1), 'd');
  });

  it('moving the only tab of a group back closes the split', () => {
    let layout = moveToGroup(SINGLE_GROUP, abcd, 'd', 1);
    layout = moveToGroup(layout, abcd, 'd', 0);
    const view = resolveGroups(abcd, layout);
    assert.equal(view.split, false);
    assert.equal(view.activeTabId, 'd');
  });

  it('a side holding every tab is no split; unsplit keeps the focused tab', () => {
    assert.equal(resolveGroups(tabs('a'), { side: ['a'], active: [null, 'a'], focused: 1 }).split, false);
    const layout = moveToGroup(SINGLE_GROUP, abcd, 'b', 1);
    const joined = unsplit(layout, abcd);
    assert.equal(resolveGroups(abcd, joined).split, false);
    assert.equal(resolveGroups(abcd, joined).activeTabId, 'b');
  });

  it('reads stored layouts defensively', () => {
    assert.deepEqual(parseGroupLayout(null), SINGLE_GROUP);
    assert.deepEqual(parseGroupLayout({ side: ['x', 3], active: ['a', 5], focused: 7 }), {
      side: ['x'],
      active: ['a', null],
      focused: 0,
    });
  });
});
