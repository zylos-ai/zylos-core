import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { createDocument, allNodes, tick } from './fixtures/workbench-dom.js';

// detail.js imports the descriptors the Dashboard serves at runtime; tests read them from source.
const browserDescriptors = new URL('../public/runtime-descriptors.js', import.meta.url).pathname;
const sourceDescriptors = new URL('../../../cli/lib/runtime/descriptors.js', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL && new URL(specifier, context.parentURL).pathname === browserDescriptors) return next(sourceDescriptors, context);
    return next(specifier, context);
  },
});
const { createGroupDetail } = await import('../public/js/wb/detail.js');

const running = (sessionGroup, runId = 'run-1', extra = {}) => ({
  sessionGroup, presence: 'running', state: { kind: 'working' }, live: { runId, sessionId: 'session-1' }, name: null, ...extra,
});
// The detail panel on the fixture DOM: stop posts an empty body, then waits until the run changes.
function panel({ group, stopReply, answer = true, failDetail = () => false, holdDetail = () => null }) {
  const document = createDocument();
  const root = document.createElement('div');
  const posts = [];
  let row = running(group);
  let confirmed = 0;
  const fetch = async (path, options = {}) => {
    let value;
    if (options.method === 'POST') { posts.push({ path, body: options.body }); value = stopReply(row); }
    else if (path.includes('/events')) value = { items: [] };
    else if (path.includes('/runs')) value = { totalEvents: 0, totalRuns: 1, items: [] };
    else if (path.includes('/backlog')) value = { items: [] };
    else if (path.includes('/usage')) value = {};
    else if (failDetail()) return { ok: false, status: 503, json: async () => ({ error: { code: 'unavailable', message: 'unavailable' } }) };
    else {
      value = { ...row, id: row.sessionGroup };
      // A held read answers later with the server state from when it was sent.
      const gate = holdDetail();
      if (gate) { await gate; return { ok: true, json: async () => value }; }
    }
    return { ok: true, json: async () => value };
  };
  const detail = createGroupDetail({ root, document, fetch, isVisible: () => true,
    confirm: () => { confirmed++; return typeof answer === 'function' ? answer() : answer; } });
  const stopButton = () => allNodes(root).find(node => node.dataset?.wbAction === 'stop');
  const notes = () => allNodes(root).filter(node => node.classList?.contains('wb-action-result')).map(node => node.textContent);
  return { detail, posts, stopButton, notes, get confirmed() { return confirmed; },
    setRow(next) { row = next; }, get row() { return row; } };
}

test('confirming stop posts no run target, then shows the group waiting to stop until its run is replaced', async () => {
  const view = panel({ group: 'telegram:panel-accept', stopReply: row => ({ ok: true, submission: 'accepted', result: 'accepted', runId: row.live.runId, requestId: 'r1' }) });
  await view.detail.open(view.row);
  assert.equal(view.stopButton().disabled, false);

  await view.detail.act('stop');
  assert.equal(view.confirmed, 1);
  assert.deepEqual(view.posts, [{ path: '/api/groups/telegram%3Apanel-accept/actions/stop', body: '{}' }]);
  assert.equal(view.stopButton().disabled, true);
  assert.deepEqual(view.notes(), ['wb.actions.stopAccepted']);

  // Reopening from the board (a list row without the run, then the detail read) loses the result line but not the
  // waiting state, and a second click does nothing.
  await view.detail.open({ sessionGroup: 'telegram:panel-accept', name: null });
  await tick();
  assert.equal(view.stopButton().disabled, true);
  assert.deepEqual(view.notes(), ['wb.actions.stopPending']);
  await view.detail.act('stop');
  assert.equal(view.posts.length, 1);

  view.setRow(running('telegram:panel-accept', 'run-2'));
  await view.detail.updateSnapshot({ rows: [view.row] });
  await tick();
  assert.equal(view.stopButton().disabled, false, 'the new run can be stopped');
});

test('cancelling the dialog posts nothing; a run replaced or ended while it was open is not stopped', async () => {
  const cancelled = panel({ group: 'telegram:panel-cancel', answer: false, stopReply: () => assert.fail('no stop is posted') });
  await cancelled.detail.open(cancelled.row);
  await cancelled.detail.act('stop');
  assert.equal(cancelled.confirmed, 1);
  assert.deepEqual(cancelled.posts, []);

  // The server changes while the dialog is open; the page has not polled since, so its own row still shows run-1.
  let replaced;
  replaced = panel({ group: 'telegram:panel-replaced', stopReply: () => assert.fail('no stop is posted'), answer: () => {
    replaced.setRow(running('telegram:panel-replaced', 'run-9'));
    assert.equal(replaced.detail.state.row.live.runId, 'run-1');
    return true;
  } });
  await replaced.detail.open(replaced.row);
  await replaced.detail.act('stop');
  assert.deepEqual(replaced.posts, []);
  assert.deepEqual(replaced.notes(), ['wb.actions.staleTarget']);
  assert.equal(replaced.detail.state.row.live.runId, 'run-9', 'the page adopts the reread row');
  assert.equal(replaced.stopButton().disabled, false, 'the new run can still be stopped');

  let ended;
  ended = panel({ group: 'telegram:panel-ended', stopReply: () => assert.fail('no stop is posted'), answer: () => {
    ended.setRow({ sessionGroup: 'telegram:panel-ended', presence: 'not_running', state: { kind: 'offline' }, live: null, name: null });
    return true;
  } });
  await ended.detail.open(ended.row);
  await ended.detail.act('stop');
  assert.deepEqual(ended.posts, []);
  assert.deepEqual(ended.notes(), ['wb.actions.stopNotRunning']);

  // When the group cannot be reread, nothing is sent.
  let failing = false;
  const unread = panel({ group: 'telegram:panel-unread', stopReply: () => assert.fail('no stop is posted'), failDetail: () => failing,
    answer: () => { failing = true; return true; } });
  await unread.detail.open(unread.row);
  await unread.detail.act('stop');
  assert.deepEqual(unread.posts, []);
  assert.deepEqual(unread.notes(), ['wb.actions.notSubmitted · wb.readFailed']);
});

test('a confirmation reread that answers after a refresh already showed the next run does not stop that run', async () => {
  let hold = false, release, held = false;
  const gate = new Promise(resolve => { release = resolve; });
  const view = panel({ group: 'telegram:panel-late-read', stopReply: () => assert.fail('no stop is posted'),
    answer: () => { hold = true; return true; },
    holdDetail: () => { if (!hold) return null; hold = false; held = true; return gate; } });
  await view.detail.open(view.row);
  const acting = view.detail.act('stop');
  await tick();
  assert.equal(held, true, 'the confirmation reread is in flight');
  // The server replaces the run; the page's normal refresh sees it first.
  view.setRow(running('telegram:panel-late-read', 'run-2'));
  await view.detail.refresh();
  assert.equal(view.detail.state.row.live.runId, 'run-2');
  release();
  await acting;
  assert.deepEqual(view.posts, []);
  assert.equal(view.detail.state.row.live.runId, 'run-2', 'the late read for run-1 does not replace the newer row');
  assert.deepEqual(view.notes(), ['wb.actions.staleTarget']);
});

