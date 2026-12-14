import test from 'node:test';
import assert from 'node:assert/strict';
import { createNamingBatches, selectNamingCandidates } from '../naming-request.js';
import { modelTitle } from '../../naming-model.js';

test('naming selects at most the 20 most active eligible groups', () => {
  const newest = Array.from({ length: 24 }, (_, lastActivityAt) => ({ lastActivityAt }));
  assert.deepEqual(selectNamingCandidates(newest, 0).map(row => row.lastActivityAt), newest.slice(4).reverse().map(row => row.lastActivityAt));
});

test('naming never fills the batch with groups outside the activity window', () => {
  const groups = [null, 10, 9, 11].map(lastActivityAt => ({ lastActivityAt }));
  assert.deepEqual(selectNamingCandidates(groups, 10).map(row => row.lastActivityAt), [11, 10]);
});

function setup(infer, messages = [{ role: 'user', text: 'message' }]) {
  const names = new Map([['existing', 'Existing title']]);
  const calls = [];
  const groups = ['metadata', 'empty', 'existing', 'first', 'second', 'third'];
  const batches = createNamingBatches({
    now: () => 1,
    listNames: async () => groups.map(sessionGroup => ({ sessionGroup, lastActivityAt: 1 })),
    getName: group => ({ displayName: names.get(group) }),
    setNameIfEmpty(group, title) {
      const existing = names.get(group);
      if (existing) return { written: false, displayName: existing };
      names.set(group, title);
      return { written: true, displayName: title };
    },
    prepareNames: async () => groups.map(sessionGroup => ({
      sessionGroup,
      title: sessionGroup === 'metadata' ? 'Topic title' : undefined,
      messages: sessionGroup === 'empty' ? [] : messages,
    })),
    validateTitle: value => modelTitle(value, { redactCredentials: text => text }),
    inferNames: async input => {
      calls.push(input.map(item => item.id));
      return infer(calls.length, names, input);
    },
  });
  return { batches, names, calls };
}

async function complete(batches) {
  const { batchId } = batches.start();
  assert.equal(batches.start().batchId, batchId);
  assert.equal(batches.get(batchId).status, 'running');
  await new Promise(resolve => setImmediate(resolve));
  const batch = batches.get(batchId);
  await batches.close();
  assert.equal(batch.status, 'completed');
  return Object.fromEntries(batch.results.map(row => [row.sessionGroup, row.status]));
}

const titles = entries => JSON.stringify(entries.map(([id, title]) => ({ id, title })));

test('batch naming accepts a JSON code block without using the retry', async () => {
  const { batches, calls } = setup(() =>
    '```json\r\n' + titles([['4', 'First title'], ['5', 'Second title'], ['6', 'Third title']]) + '\r\n```');
  const results = await complete(batches);
  assert.deepEqual([results.first, results.second, results.third], ['named', 'named', 'named']);
  assert.deepEqual(calls, [['4', '5', '6']]);
});

test('batch input keeps the newest messages within a per-conversation code-point budget', async () => {
  const newest = '🧪'.repeat(1700);
  const { batches } = setup((_attempt, _names, input) => {
    assert.deepEqual(input[0].messages, [
      { role: 'user', text: 'x'.repeat(100) },
      { role: 'assistant', text: newest },
    ]);
    return titles([['4', 'First title'], ['5', 'Second title'], ['6', 'Third title']]);
  }, [{ role: 'user', text: 'discarded' }, { role: 'user', text: 'x'.repeat(250) }, { role: 'assistant', text: newest }]);
  assert.equal((await complete(batches)).first, 'named');
});

test('batch naming writes valid titles before retrying invalid or missing entries together', async () => {
  const longerTitle = 'Landlord sink leak email';
  const { batches, calls, names } = setup((attempt, names) => {
    assert.equal(names.get('metadata'), 'Topic title');
    if (attempt === 1) return titles([['4', longerTitle], ['5', '超'.repeat(41)], ['unknown', 'Wrong id']]);
    assert.equal(names.get('first'), longerTitle);
    return titles([['5', '超'.repeat(40)], ['6', 'Third title']]);
  });
  assert.deepEqual(await complete(batches), {
    metadata: 'named', empty: 'no_content', existing: 'already_named', first: 'named', second: 'named', third: 'named',
  });
  assert.deepEqual(calls, [['4', '5', '6'], ['5', '6']]);
  assert.equal(names.get('second'), '超'.repeat(40));
});

test('batch naming marks unresolved titles failed after the second call', async () => {
  const { batches, calls } = setup(() => titles([
    ['4', 'First title'], ['5', 'Ambiguous'], ['5', 'Duplicate'],
  ]));
  const results = await complete(batches);
  assert.equal(results.first, 'named');
  assert.equal(results.second, 'failed');
  assert.equal(results.third, 'failed');
  assert.deepEqual(calls, [['4', '5', '6'], ['5', '6']]);
});

test('a timed-out batch call retries all unresolved titles together once', async () => {
  const { batches, calls } = setup(attempt => {
    if (attempt === 1) throw new DOMException('Timed out', 'TimeoutError');
    return titles([['4', 'First title'], ['5', 'Second title'], ['6', 'Third title']]);
  });
  const results = await complete(batches);
  assert.deepEqual([results.first, results.second, results.third], ['named', 'named', 'named']);
  assert.deepEqual(calls, [['4', '5', '6'], ['4', '5', '6']]);
});

test('batch naming reports a manual title even if the retry returns no result for that group', async () => {
  const { batches, calls, names } = setup((attempt, current) => {
    if (attempt === 1) return 'Here are the titles:\n```json\n' + titles([['4', 'First title']]) + '\n```';
    current.set('first', 'Manual title');
    return titles([['5', 'Second title'], ['6', 'Third title']]);
  });
  assert.equal((await complete(batches)).first, 'already_named');
  assert.equal(names.get('first'), 'Manual title');
  assert.deepEqual(calls, [['4', '5', '6'], ['4', '5', '6']]);
});
