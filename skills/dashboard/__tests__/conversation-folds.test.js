import test from 'node:test';
import assert from 'node:assert/strict';
import { messageRuns, scheduledTaskText } from '../public/js/wb/conversation-folds.js';

test('consecutive side messages form one run, and a lone side message forms a run of its own', () => {
  const side = new Set([2, 4, 5, 7, 8, 9]);
  const rows = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(id => ({ id }));
  const runs = messageRuns(rows, row => side.has(row.id));
  assert.deepEqual(runs.map(run => run && [rows[run.first].id, rows[run.last].id]),
    [null, [2, 2], null, [4, 5], [4, 5], null, [7, 9], [7, 9], [7, 9], null]);
  assert.equal(runs[6], runs[8], 'members share one run');
});

test('a scheduled task run loses its marker and completion instruction; other rows are not scheduled', () => {
  const content = '[Scheduled Task: daily-report #12]\nCheck the reports.\n\n---- After completing this task, run: node cli.js done 12';
  assert.equal(scheduledTaskText({ channel: 'dashboard', direction: 'in', content }), 'Check the reports.');
  assert.equal(scheduledTaskText({ channel: 'dashboard', direction: 'out', content }), null);
  assert.equal(scheduledTaskText({ channel: 'telegram', direction: 'in', content }), null);
  assert.equal(scheduledTaskText({ channel: 'dashboard', direction: 'in', content: 'Run [Scheduled Task: x] later' }), null);
});
