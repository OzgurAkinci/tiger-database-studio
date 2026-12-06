import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ScriptProgress } from './scriptRun.ts';
import { splitStatements } from './sqlStatements.ts';

const sql = "INSERT INTO t VALUES (1);\nINSERT INTO t VALUES (2);\nSELECT * FROM t;\nINSERT INTO nope VALUES (1);\nSELECT 1;";
const ranges = splitStatements(sql, 'postgresql');

describe('ScriptProgress', () => {
  it('turns events into editor marks, results and errors', () => {
    // The script starts at character 10 of the editor text.
    const progress = new ScriptProgress(sql, ranges, (offset) => offset + 10);
    progress.apply({ type: 'start', total: 5, mode: 'statements' });
    progress.apply({ type: 'result', index: 0, rowCounts: [1, 1], durationMs: 2 });

    let marks = progress.marks(true);
    assert.deepEqual(
      marks.map((mark) => mark.status),
      ['ok', 'ok', 'running'],
    );
    assert.equal(marks[0].from, 10);
    assert.equal(marks[0].detail, 'Statement 1: 1 row affected');

    progress.apply({
      type: 'rows',
      index: 2,
      set: { columns: ['id'], rows: [{ id: 1 }, { id: 2 }], rowCount: 2, truncated: false },
      durationMs: 1,
    });
    progress.apply({
      type: 'error',
      index: 3,
      message: 'relation "nope" does not exist',
      errorPosition: { offset: 12 },
      durationMs: 1,
    });
    progress.apply({ type: 'done', status: 'error', executed: 4, failed: 1, rowCount: 2, durationMs: 9 });

    marks = progress.marks(false);
    assert.deepEqual(
      marks.map((mark) => mark.status),
      ['ok', 'ok', 'ok', 'error'],
    );

    const result = progress.result('c1')!;
    assert.equal(result.resultSets?.length, 4);
    assert.deepEqual(result.columns, ['id']);
    assert.equal(result.resultSets?.[3].error, 'relation "nope" does not exist');
    assert.match(progress.errorText()!, /^Statement 4 of 5: relation "nope"/);
    assert.match(progress.errorText()!, /1 statement after it did not run/);

    // The word "nope" is marked in the editor.
    const range = progress.errorRange()!;
    const editorText = ' '.repeat(10) + sql;
    assert.equal(editorText.slice(range.from, range.to), 'nope');
  });

  it('maps a whole-script error back to its statement in batch mode', () => {
    const progress = new ScriptProgress(sql, ranges, (offset) => offset);
    progress.apply({ type: 'start', total: 5, mode: 'batch', reason: 'own transactions' });
    progress.apply({
      type: 'error',
      index: -1,
      message: 'boom',
      errorPosition: { offset: sql.indexOf('nope') },
      durationMs: 1,
    });
    progress.apply({ type: 'done', status: 'error', executed: 0, failed: 1, rowCount: 0, durationMs: 1 });

    assert.deepEqual(Array.from(progress.statuses, (status) => status ?? '-'), ['-', '-', '-', 'error', '-']);
    assert.equal(progress.summaryNotice(), 'own transactions');
    assert.equal(sql.slice(progress.errorRange()!.from, progress.errorRange()!.to), 'nope');
  });

  it('marks committed statements whose changes were lost', () => {
    const progress = new ScriptProgress(sql, ranges, (offset) => offset);
    progress.apply({ type: 'result', index: 0, rowCounts: [1, 1], durationMs: 1 });
    progress.apply({ type: 'rolledBack', from: 0, to: 1, message: 'lost' });
    assert.deepEqual(progress.statuses.slice(0, 2), ['rolledBack', 'rolledBack']);
  });
});
