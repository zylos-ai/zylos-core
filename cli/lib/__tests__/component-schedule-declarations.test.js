import test from 'node:test';
import assert from 'node:assert/strict';
import { componentScheduleDeclarations } from '../component-schedule-declarations.js';

const rollup = { id: 'daily-rollup', run: 'demo-rollup', cron: '15 3 * * *' };
const read = schedules => componentScheduleDeclarations({
  frontmatter: { bin: { 'demo-rollup': 'rollup.js' }, schedules },
});

test('reads cron and interval schedules with fixed arguments and timeout', () => {
  const interval = {
    id: 'hourly', run: 'demo-rollup', every: '1h', args: ['--quiet', 'a b'], timeout: '10m',
  };
  assert.deepEqual(read([rollup, interval]), [
    { ...rollup, args: [] },
    { ...interval, intervalSeconds: 3600, timeoutSeconds: 600 },
  ]);
  assert.deepEqual(read(undefined), []);
});

test('rejects invalid schedule declarations', () => {
  for (const [entries, error] of [
    [[{ ...rollup, run: 'missing' }], /bin entry/],
    [[rollup, rollup], /duplicate schedule id/],
    [[{ ...rollup, id: 'bad id' }], /schedule id/],
    [[{ ...rollup, cron: 'not a cron' }], /cron/],
    [[{ ...rollup, cron: undefined, every: '1hour-garbage' }], /every/],
    [[{ ...rollup, every: '1h' }], /exactly one/],
    [[{ ...rollup, args: [false] }], /args/],
  ]) {
    assert.throws(() => read(entries), error);
  }
});
