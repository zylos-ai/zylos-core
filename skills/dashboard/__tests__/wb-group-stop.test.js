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
const { STOP_WAIT_MS, createGroupDetail, groupActionButtons, groupStopLineCurrent, groupStopPending, groupStopText, rememberGroupStop } =
  await import('../public/js/wb/detail.js');

const running = (sessionGroup, runId = 'run-1', extra = {}) => ({
  sessionGroup, presence: 'running', state: { kind: 'working' }, live: { runId, sessionId: 'session-1' }, name: null, ...extra,
});
const stopOf = (row, writable = true, options) => groupActionButtons(row, writable, options).find(item => item.action === 'stop');

test('stop is offered for a running non-Origin group, and never for Origin or the single-mode row', () => {
  assert.deepEqual(stopOf(running('telegram:1')), { action: 'stop', disabled: false, reason: null });
  assert.equal(stopOf(running('origin')), undefined);
  assert.equal(stopOf(running(null)), undefined);
  // The existing actions keep their order; stop is added after them.
  assert.deepEqual(groupActionButtons(running('telegram:1')).map(item => item.action), ['interrupt', 'chop-chop', 'restart', 'stop']);
});

test('stop is unavailable, with its reason, when read-only, not running, or already waiting to stop', () => {
  assert.deepEqual(stopOf(running('telegram:1'), false), { action: 'stop', disabled: true, reason: 'wb.readOnly' });
  const offline = { sessionGroup: 'telegram:1', presence: 'not_running', state: { kind: 'offline' }, live: null };
  assert.deepEqual(stopOf(offline), { action: 'stop', disabled: true, reason: 'wb.actions.stopNotRunning' });
  assert.deepEqual(stopOf(running('telegram:1'), true, { stopPending: true }),
    { action: 'stop', disabled: true, reason: 'wb.actions.stopPending' });
});

test('a remembered stop is pending only for the same running run and within the wait', () => {
  const pending = new Map();
  rememberGroupStop('telegram:1', 'run-1', 1000, pending);
  assert.equal(groupStopPending(running('telegram:1'), 1000 + STOP_WAIT_MS - 1, pending), true);
  // Fenced rows stay pending: the state pill then shows stopping as well.
  assert.equal(groupStopPending(running('telegram:1', 'run-1', { state: { kind: 'stopping' } }), 2000, pending), true);
  assert.equal(groupStopPending(running('telegram:2'), 2000, pending), false, 'another group has no stop');

  assert.equal(groupStopPending(running('telegram:1', 'run-2'), 2000, pending), false, 'a replaced run is not waiting');
  assert.equal(groupStopPending({ ...running('telegram:1'), presence: 'not_running' }, 2000, pending), false, 'an ended run is not waiting');
  // A detail first draws the list row, which carries no run; that must not drop the mark before the full row arrives.
  assert.equal(groupStopPending({ sessionGroup: 'telegram:1', name: null }, 2000, pending), false);
  assert.equal(groupStopPending(running('telegram:1'), 3000, pending), true, 'the same run is still waiting after those reads');

  assert.equal(groupStopPending(running('telegram:1'), 1000 + STOP_WAIT_MS, pending), false, 'the mark expires after the wait');
  assert.equal(pending.has('telegram:1'), false);
});

test('the accepted line belongs to the accepted run, tolerates a row that still shows the submitted run, and expires', () => {
  const pending = new Map();
  rememberGroupStop('telegram:1', 'run-2', 1000, pending);
  const line = { runId: 'run-2', submittedRun: 'run-1' };
  assert.equal(groupStopLineCurrent(running('telegram:1', 'run-1'), line, 1000 + STOP_WAIT_MS - 1, pending), true, 'the page has not seen the switch yet');
  assert.equal(groupStopLineCurrent(running('telegram:1', 'run-2'), line, 2000, pending), true);
  assert.equal(groupStopLineCurrent(running('telegram:1', 'run-3'), line, 2000, pending), false, 'a later run ends it');
  assert.equal(groupStopLineCurrent({ ...running('telegram:1', 'run-2'), presence: 'not_running' }, line, 2000, pending), false);
  assert.equal(groupStopLineCurrent(running('telegram:1', 'run-2'), { runId: 'run-9', submittedRun: 'run-9' }, 2000, pending), false,
    'a line for another stop is not current');
  assert.equal(groupStopLineCurrent(running('telegram:1', 'run-1'), line, 1000 + STOP_WAIT_MS, pending), false, 'it expires with the wait');
});

test('stop results read as stop results; failures keep the shared wording', () => {
  assert.equal(groupStopText({ ok: true, submission: 'accepted', result: 'accepted', runId: 'run-1' }), 'wb.actions.stopAccepted');
  assert.equal(groupStopText({ ok: true, submission: 'accepted', result: 'already_accepted', runId: 'run-1' }), 'wb.actions.stopAccepted');
  assert.equal(groupStopText({ ok: true, submission: 'accepted', result: 'not_running' }), 'wb.actions.stopNotRunning');
  assert.equal(groupStopText({ ok: false, submission: 'unknown', unknown: true }), 'wb.actions.unknown');
  assert.equal(groupStopText({ ok: false, submission: 'not_submitted', error: { code: 'GROUP_STOP_FAILED', message: 'socket closed' } }),
    'wb.actions.notSubmitted · GROUP_STOP_FAILED · socket closed');
  assert.equal(groupStopText({ ok: false, submission: 'rejected', requestId: 'stop-1', reason: 'transition_open' }), 'transition_open');
});

// The detail panel on the fixture DOM: stop posts an empty body, then waits until the run changes.
function panel({ group, stopReply, answer = true, clock = Date.now, failDetail = () => false, holdDetail = () => null }) {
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
  const detail = createGroupDetail({ root, document, fetch, isVisible: () => true, now: clock,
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

test('when the group switches between the reread and the post, the accepted line follows the accepted run', async () => {
  let time = 2_000_000;
  const view = panel({ group: 'telegram:panel-switch', clock: () => time, stopReply: () => {
    view.setRow(running('telegram:panel-switch', 'run-2'));
    return { ok: true, submission: 'accepted', result: 'accepted', runId: 'run-2', requestId: 'r1' };
  } });
  await view.detail.open(view.row);
  await view.detail.act('stop');
  assert.equal(view.posts.length, 1);
  assert.deepEqual(view.notes(), ['wb.actions.stopAccepted'], 'kept while the page still shows the submitted run');
  await view.detail.updateSnapshot({ rows: [view.row] });
  await tick();
  assert.equal(view.detail.state.row.live.runId, 'run-2');
  assert.equal(view.stopButton().disabled, true, 'the accepted run is waiting to stop');
  assert.deepEqual(view.notes(), ['wb.actions.stopAccepted']);
  time += STOP_WAIT_MS;
  await view.detail.updateSnapshot({ rows: [view.row] });
  await tick();
  assert.equal(view.stopButton().disabled, false);
  assert.deepEqual(view.notes(), [], 'the line goes when the wait ends');
});

test('the accepted line goes with the waiting state in the open panel: on run replacement and when the wait ends', async () => {
  const accept = row => ({ ok: true, submission: 'accepted', result: 'accepted', runId: row.live.runId, requestId: 'r1' });
  const replaced = panel({ group: 'telegram:panel-line-run', stopReply: accept });
  await replaced.detail.open(replaced.row);
  await replaced.detail.act('stop');
  assert.deepEqual(replaced.notes(), ['wb.actions.stopAccepted']);
  replaced.setRow(running('telegram:panel-line-run', 'run-2'));
  await replaced.detail.updateSnapshot({ rows: [replaced.row] });
  await tick();
  assert.equal(replaced.stopButton().disabled, false);
  assert.deepEqual(replaced.notes(), []);

  let time = 1_000_000;
  const expired = panel({ group: 'telegram:panel-line-expiry', stopReply: accept, clock: () => time });
  await expired.detail.open(expired.row);
  await expired.detail.act('stop');
  time += STOP_WAIT_MS - 1;
  await expired.detail.updateSnapshot({ rows: [expired.row] });
  await tick();
  assert.deepEqual(expired.notes(), ['wb.actions.stopAccepted'], 'still waiting just before the wait ends');
  time += 1;
  await expired.detail.updateSnapshot({ rows: [expired.row] });
  await tick();
  assert.equal(expired.stopButton().disabled, false);
  assert.deepEqual(expired.notes(), []);
});

test('a refused or uncertain stop leaves the button available and reports the result', async () => {
  const refused = panel({ group: 'telegram:panel-refused', stopReply: () => ({ ok: false, submission: 'rejected', result: 'rejected', error: { code: 'other_fence', message: 'Another operation is in progress' } }) });
  await refused.detail.open(refused.row);
  await refused.detail.act('stop');
  assert.equal(refused.posts.length, 1);
  assert.equal(refused.stopButton().disabled, false);
  assert.equal(refused.notes().length, 1);
  assert.notEqual(refused.notes()[0], 'wb.actions.stopAccepted');

  const unknown = panel({ group: 'telegram:panel-unknown', stopReply: () => ({ ok: false, submission: 'unknown', unknown: true, requestId: 'r2' }) });
  await unknown.detail.open(unknown.row);
  await unknown.detail.act('stop');
  assert.equal(unknown.stopButton().disabled, false);
  assert.deepEqual(unknown.notes(), ['wb.actions.unknown']);
});
