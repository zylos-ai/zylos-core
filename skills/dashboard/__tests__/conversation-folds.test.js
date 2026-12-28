import test from 'node:test';
import assert from 'node:assert/strict';
import { messageRuns, scheduledTaskText } from '../public/js/wb/conversation-folds.js';

test('two or more consecutive side messages form one run; a lone one or an interrupted pair does not', () => {
  const side = new Set([2, 3, 4, 6, 8, 9]);
  const rows = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(id => ({ id }));
  const runs = messageRuns(rows, row => side.has(row.id));
  assert.deepEqual(runs.map(run => run && [rows[run.first].id, rows[run.last].id]),
    [null, [2, 4], [2, 4], [2, 4], null, null, null, [8, 9], [8, 9]]);
  assert.equal(runs[1], runs[3], 'members share one run');
});

test('with a minimum of one, a lone side message forms a run of its own', () => {
  const side = new Set([2, 4, 5]);
  const rows = [1, 2, 3, 4, 5, 6].map(id => ({ id }));
  const runs = messageRuns(rows, row => side.has(row.id), 1);
  assert.deepEqual(runs.map(run => run && [rows[run.first].id, rows[run.last].id]),
    [null, [2, 2], null, [4, 5], [4, 5], null]);
});

test('a scheduled task run loses its marker and completion instruction; other rows are not scheduled', () => {
  const content = '[Scheduled Task: daily-report #12]\nCheck the reports.\n\n---- After completing this task, run: node cli.js done 12';
  assert.equal(scheduledTaskText({ channel: 'dashboard', direction: 'in', content }), 'Check the reports.');
  assert.equal(scheduledTaskText({ channel: 'dashboard', direction: 'out', content }), null);
  assert.equal(scheduledTaskText({ channel: 'telegram', direction: 'in', content }), null);
  assert.equal(scheduledTaskText({ channel: 'dashboard', direction: 'in', content: 'Run [Scheduled Task: x] later' }), null);
});
