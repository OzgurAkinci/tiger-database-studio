import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ScriptProgress } from './scriptRun.ts';
import { errorOutput, outputText, panelAfterRun } from './serverOutput.ts';

describe('server output', () => {
  it('picks the panel after a run', () => {
    assert.equal(panelAfterRun({ hasRows: true, failed: false, output: 3 }), 'results');
    assert.equal(panelAfterRun({ hasRows: false, failed: false, output: 3 }), 'output');
    assert.equal(panelAfterRun({ hasRows: false, failed: false, output: 0 }), 'messages');
    assert.equal(panelAfterRun({ hasRows: true, failed: true, output: 3 }), 'messages');
  });

  it('reads the messages of an error body', () => {
    assert.deepEqual(errorOutput({ messages: [{ level: 'notice', text: 'a' }, { bogus: 1 }, null] }), [
      { level: 'notice', text: 'a' },
    ]);
    assert.deepEqual(errorOutput({ message: 'x' }), []);
    assert.deepEqual(errorOutput(undefined), []);
  });

  it('formats the output as text', () => {
    assert.equal(
      outputText([
        { level: 'output', text: 'hello' },
        { level: 'warning', text: 'Data truncated', code: '1265' },
      ]),
      'hello\nWARNING 1265: Data truncated',
    );
  });

  it('collects script messages with their statement', () => {
    const sql = 'SELECT 1; SELECT 2;';
    const progress = new ScriptProgress(sql, [{ from: 0, to: 9 }, { from: 10, to: 19 }], null);
    progress.apply({ type: 'messages', index: 1, messages: [{ level: 'output', text: 'x' }] });
    progress.apply({ type: 'messages', index: -1, messages: [{ level: 'notice', text: 'y' }] });
    assert.deepEqual(progress.output, [
      { level: 'output', text: 'x', statement: 1 },
      { level: 'notice', text: 'y' },
    ]);
  });
});
