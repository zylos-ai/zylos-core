import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';

const schemaPath = new URL('../public/chat-schema.js', import.meta.url).pathname;
const sourceSchema = new URL('../../comm-bridge/scripts/c4-content-schema.js', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL && new URL(specifier, context.parentURL).pathname === schemaPath) return next(sourceSchema, context);
    return next(specifier, context);
  }
});
const { createConversationState } = await import('../public/js/wb/conversation-state.js');

// Pure controller tests: official runner owns these paths. No HTTP, database,
// PM2 or tmux is used, and scheduled polling belongs only to this fake clock.
for (const key of ['HOME', 'ZYLOS_DIR', 'PM2_HOME', 'TMPDIR']) assert.ok(path.isAbsolute(process.env[key]), key);
const runnerRoot = path.dirname(process.env.HOME);
assert.match(path.basename(runnerRoot), /^zylos-tests-/);
assert.equal(process.env.ZYLOS_DIR, path.join(process.env.HOME, 'zylos'));
assert.equal(process.env.PM2_HOME, path.join(process.env.HOME, '.pm2'));
assert.equal(process.env.TMPDIR, path.join(runnerRoot, 'tmp'));
console.info('conversation state isolation', JSON.stringify(Object.fromEntries(['HOME', 'ZYLOS_DIR', 'PM2_HOME', 'TMPDIR'].map(key => [key, process.env[key]]))), 'no HTTP/DB/PM2/tmux');
const controllers = new Set(), scheduled = new Map();
let timerId = 0;
const timers = {
  document: { hidden: false, visibilityState: 'visible' },
  now: () => 1000,
  setTimeout(fn, ms) { const id = ++timerId; scheduled.set(id, { fn, ms }); return id; },
  clearTimeout(id) { scheduled.delete(id); }
};
afterEach(() => {
  for (const state of controllers) state.destroy();
  controllers.clear();
  assert.equal(scheduled.size, 0, 'controller timers are reclaimed on every test outcome');
});

function fixture(extra = () => undefined, { identity } = {}) {
  const calls = [];
  const state = createConversationState({ ...timers, identity, request: async (path, options) => {
    calls.push({path,options}); const result = extra(path,options); if (result !== undefined) return result;
    if (path === '/api/instance') return { session_mode: { sessionMode: 'multi' } };
    if (path.includes('/messages?')) return {items:[],nextCursor:null,afterCursor:'after'};
    if (path.includes('?')) return {items:[],nextCursor:null};
    const id = decodeURIComponent(path.split('/').at(-1)); return {conversation:{id,state:'active'},conversationId:id,stored:false};
  }});
  controllers.add(state);
  return {state,calls};
}
test('unknown send preserves edited input and needs deliberate retry', async () => {
  const {state,calls}=fixture((path,options)=>options?.method==='POST'?{stored:null,needsReconciliation:true,preserveInput:true,retryAllowed:true}:undefined);
  await state.open(); await state.select('g:A'); state.setInput('first'); await state.send(); state.setInput('edited'); await state.send();
  assert.equal(calls.filter(x=>x.options?.method==='POST').length,1); assert.equal(state.snapshot().input,'edited');
  await state.send({retry:true}); assert.equal(calls.filter(x=>x.options?.method==='POST').at(-1).options.body.retry,true); state.destroy();
});
test('a jump replaces the loaded messages with the target page, then newer ones load on to the latest', async () => {
  const row = id => ({ id, channel: 'dashboard', direction: 'out', content: `m${id}`, timestamp: '2026-11-30 12:00:00' });
  const span = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => row(from + i));
  const {state} = fixture(path => {
    if (!path.includes('/messages?')) return undefined;
    const q = new URLSearchParams(path.split('?')[1]);
    const anchor = q.get('anchor'), cursor = q.get('cursor');
    if (anchor === 'read') return { items: span(18, 20), nextCursor: 'b20', afterCursor: 'a20', readUpTo: 20, unreadCount: 0 };
    if (anchor) { const id = Number(anchor); return { items: span(id - 1, id + 1), nextCursor: `b${id - 1}`, afterCursor: `a${id + 1}`, readUpTo: 20, unreadCount: 0 }; }
    if (q.get('direction') === 'after') {
      const from = Number(cursor.slice(1)) + 1, to = Math.min(from + 2, 20);
      return { items: span(from, to), nextCursor: to < 20 ? `a${to}` : null, afterCursor: `a${to}` };
    }
    return { items: span(18, 20), nextCursor: 'b18', afterCursor: 'a20' };
  });
  await state.open(); await state.select('g:A');
  const ids = () => state.snapshot().messages.map(message => message.id);
  assert.deepEqual(ids().slice(-3), [18, 19, 20]);
  assert.equal(await state.jumpTo(5), 'shown');
  assert.deepEqual(ids(), [4, 5, 6]);
  for (let i = 0; i < 100 && ids().at(-1) !== 20; i++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(ids(), span(4, 20).map(message => message.id));
});

test('the unread divider and local decrement use only replies at the selected Dashboard address', async () => {
  const id = 'g:646173682D6F776E65643A61';
  const rows = [
    { id: 1, channel: 'openmax', direction: 'in', endpoint_id: 'a' },
    { id: 2, channel: 'dashboard', direction: 'out', endpoint_id: 'hosted|msg:1' },
    { id: 3, channel: 'internal', direction: 'out', endpoint_id: 'a' },
    { id: 4, channel: 'dashboard', direction: 'in', endpoint_id: 'a' },
    { id: 5, channel: 'dashboard', direction: 'out', endpoint_id: 'a|msg:4' },
    { id: 6, channel: 'dashboard', direction: 'out', endpoint_id: 'a' },
  ].map(row => ({ ...row, timestamp: '2026-11-30 12:00:00', content: 'message' }));
  let localUnread;
  const { state } = fixture((path, options) => {
    if (path === `/api/conversations/${encodeURIComponent(id)}`) {
      return { conversation: { id, localId: 'a', state: 'active' }, conversationId: id, stored: false };
    }
    if (options?.method === 'PUT') return { readUpTo: options.body.upTo };
    if (!path.includes('/messages?')) return undefined;
    const query = new URLSearchParams(path.split('?')[1]);
    if (query.get('anchor') === 'read' && query.get('limit') === '1') {
      localUnread = state.snapshot().unreadCount;
      const { readUpTo } = state.snapshot();
      return { items: [], readUpTo, unreadCount: readUpTo === 2 ? 2 : 1 };
    }
    return { items: rows, readUpTo: 0, unreadCount: 2 };
  });
  await state.open();
  await state.select(id);
  assert.equal(state.snapshot().unreadDividerId, 5);

  await state.markRead(2);
  assert.equal(localUnread, 2);
  await state.markRead(5);
  assert.equal(localUnread, 1);
});

// A new conversation's AI configuration rides on its first send; a send whose outcome is open freezes it.
const posts = calls => calls.filter(call => call.options?.method === 'POST' && call.path.endsWith('/send')).map(call => call.options.body);
const draftPath = `/api/conversations/${encodeURIComponent('d:N')}`;

test('a new conversation sends its chosen configuration with the first message only', async () => {
  const { state, calls } = fixture((path, options) => options?.method === 'POST' && path.endsWith('/send')
    ? { stored: true, conversationId: 'g:41', messageId: 5 } : undefined);
  await state.open(); await state.select('d:N');
  assert.equal(state.setLaunchConfig({ runtime: 'codex', model: 'gpt-5' }), false, 'an incomplete model pair is not chosen');
  assert.equal(state.setLaunchConfig({ runtime: 'codex' }), true);
  assert.deepEqual(state.snapshot().launch, { selected: { runtime: 'codex' }, frozen: undefined });
  state.setInput('hi'); await state.send();
  assert.deepEqual(posts(calls)[0].launchConfig, { runtime: 'codex' });
  assert.equal(state.snapshot().selectedId, 'g:41');
  assert.deepEqual(state.snapshot().launch, { selected: null, frozen: undefined });
  assert.equal(state.setLaunchConfig({ runtime: 'claude' }), false, 'a started conversation has its saved configuration');
  state.setInput('again'); await state.send();
  assert.equal(Object.hasOwn(posts(calls)[1], 'launchConfig'), false);
});

test('a page that cannot write, such as single-session mode, does not choose a configuration', async () => {
  const { state } = fixture(path => path === '/api/instance' ? { session_mode: { sessionMode: 'single' } } : undefined);
  await state.open(); await state.select('d:N');
  assert.equal(state.snapshot().canWrite, false);
  assert.equal(state.setLaunchConfig({ runtime: 'codex' }), false);
});

test('a first send with an open outcome freezes its configuration, and the retry repeats it', async () => {
  const pair = { runtime: 'codex', model: 'gpt-5', effort: 'low' };
  const { state, calls } = fixture((path, options) => options?.method === 'POST' && path.endsWith('/send')
    ? { stored: null, needsReconciliation: true, preserveInput: true, retryAllowed: true } : undefined);
  await state.open(); await state.select('d:N');
  state.setLaunchConfig(pair); state.setInput('hi'); await state.send();
  assert.deepEqual(state.snapshot().launch.frozen, pair);
  assert.equal(state.setLaunchConfig({ runtime: 'claude' }), false);
  await state.send({ retry: true });
  assert.deepEqual(posts(calls).map(body => [body.launchConfig, body.retry]), [[pair, undefined], [pair, true]]);
});

test('a reloaded open first send stored without its configuration retries with the one the server froze', async () => {
  const stored = { text: 'hi', quote: null, annotations: [], seq: 0, pending: { content: 'hi', quote: null, answered: true } };
  const calls = [];
  const state = createConversationState({ ...timers,
    draftScope: () => ({ authRoot: 'root', instance: 'local' }),
    composeDrafts: { load: () => structuredClone(stored), save: () => ({ saved: true }), remove() {} },
    request: async (path, options) => {
      calls.push({ path, options });
      if (path === '/api/instance') return { session_mode: { sessionMode: 'multi' } };
      if (path.endsWith('/send')) return { stored: true, conversationId: 'g:41', messageId: 5 };
      if (path === draftPath) return { conversation: { id: 'd:N', state: 'active', pendingContent: 'hi', pendingLaunchConfig: { runtime: 'codex' } },
        conversationId: 'd:N', stored: null, retryAllowed: true, preserveInput: true };
      if (path.includes('/messages?')) return { items: [], nextCursor: null, afterCursor: 'after' };
      if (path.includes('?')) return { items: [], nextCursor: null };
      const id = decodeURIComponent(path.split('/').at(-1)); return { conversation: { id, state: 'active' }, conversationId: id, stored: false };
    } });
  controllers.add(state);
  await state.open(); await state.select('d:N');
  assert.deepEqual(state.snapshot().launch.frozen, { runtime: 'codex' });
  await state.send({ retry: true });
  assert.deepEqual(posts(calls)[0], { content: 'hi', launchConfig: { runtime: 'codex' }, retry: true });
});

test('an open first send with no local copy and no configuration on the server stays at the global defaults', async () => {
  const { state, calls } = fixture((path, options) => {
    if (options?.method === 'POST' && path.endsWith('/send')) return { stored: true, conversationId: 'g:41', messageId: 5 };
    // Another browser made the first send without a configuration; this page has no copy of it.
    if (path === draftPath) return { conversation: { id: 'd:N', state: 'active', pendingContent: 'hi', pendingLaunchConfig: null },
      conversationId: 'd:N', stored: null, retryAllowed: true, preserveInput: true };
  });
  await state.open(); await state.select('d:N');
  assert.equal(state.snapshot().launch.frozen, null);
  assert.equal(state.setLaunchConfig({ runtime: 'codex' }), false, 'the open send keeps the configuration it was made with');
  await state.send({ retry: true });
  assert.deepEqual(posts(calls)[0], { content: 'hi', retry: true });
});

test('a mismatched first send restores the text and configuration the server froze for the retry', async () => {
  let sent = 0;
  const { state, calls } = fixture((path, options) => {
    if (options?.method === 'POST' && path.endsWith('/send')) {
      if (++sent === 1) throw { code: 'launch_config_mismatch', status: 409, payload: { ok: false,
        error: { code: 'launch_config_mismatch' }, launchConfig: { runtime: 'claude' }, preserveInput: true, stored: false } };
      return { stored: true, conversationId: 'g:41', messageId: 5 };
    }
    if (sent && path === draftPath) return { conversation: { id: 'd:N', state: 'active', pendingContent: 'earlier',
      pendingLaunchConfig: { runtime: 'claude' } }, conversationId: 'd:N', stored: null, retryAllowed: true, preserveInput: true };
  });
  await state.open(); await state.select('d:N');
  state.setLaunchConfig({ runtime: 'codex' }); state.setInput('mine'); await state.send();
  const s = state.snapshot();
  assert.equal(s.error, 'launch_config_mismatch');
  assert.equal(s.input, 'earlier');
  assert.deepEqual(s.launch.frozen, { runtime: 'claude' });
  assert.equal(s.canRetry, true);
  await state.send({ retry: true });
  assert.deepEqual(posts(calls)[1], { content: 'earlier', launchConfig: { runtime: 'claude' }, retry: true });
});

test('a mismatched first send that another page has since started moves to the conversation and keeps this text', async () => {
  let sent = 0;
  const { state, calls } = fixture((path, options) => {
    if (options?.method === 'POST' && path.endsWith('/send')) {
      if (++sent === 1) throw { code: 'launch_config_mismatch', status: 409, payload: { ok: false,
        error: { code: 'launch_config_mismatch' }, launchConfig: { runtime: 'claude' }, preserveInput: true, stored: false } };
      return { stored: true, conversationId: 'g:41', messageId: 6 };
    }
    // The other page's first send was stored between this refusal and the read-back.
    if (sent && path === draftPath) return { conversation: { id: 'g:41', state: 'active', pendingContent: null, pendingLaunchConfig: null },
      conversationId: 'g:41', draft: false, stored: true, messageId: 5, retryAllowed: false, preserveInput: false };
  });
  await state.open(); await state.select('d:N');
  state.setLaunchConfig({ runtime: 'codex' }); state.setInput('mine'); await state.send();
  const s = state.snapshot();
  assert.deepEqual([s.selectedId, s.error, s.input, s.canRetry], ['g:41', 'chat_conversation_started', 'mine', false]);
  assert.deepEqual(s.launch, { selected: null, frozen: undefined });
  await state.send();
  assert.equal(calls.filter(call => call.options?.method === 'POST').at(-1).path, `/api/conversations/${encodeURIComponent('g:41')}/send`);
  assert.deepEqual(posts(calls)[1], { content: 'mine' });
});

test('a configuration refused as invalid keeps the text and choice, gives the reason and counts each refusal', async () => {
  let sent = 0;
  const { state } = fixture((path, options) => {
    if (!(options?.method === 'POST' && path.endsWith('/send'))) return undefined;
    if (++sent === 1) throw { code: 'launch_config_invalid', status: 400, payload: { ok: false,
      error: { code: 'launch_config_invalid' }, reason: 'MODEL_NOT_FOUND', stored: false, preserveInput: true } };
    return { stored: false, error: 'launch_config_invalid', reason: 'RUNTIME_NOT_INSTALLED', preserveInput: true, conversationId: 'd:N' };
  });
  await state.open(); await state.select('d:N');
  state.setLaunchConfig({ runtime: 'codex', model: 'gpt-5', effort: 'low' }); state.setInput('hi'); await state.send();
  let s = state.snapshot();
  assert.deepEqual([s.error, s.errorReason, s.launchRefusals, s.input], ['launch_config_invalid', 'MODEL_NOT_FOUND', 1, 'hi']);
  assert.deepEqual(s.launch, { selected: { runtime: 'codex', model: 'gpt-5', effort: 'low' }, frozen: undefined });
  assert.equal(state.setLaunchConfig({ runtime: 'claude' }), true, 'a refused send leaves the choice editable');
  await state.send();
  s = state.snapshot();
  assert.deepEqual([s.error, s.errorReason, s.launchRefusals, s.input], ['launch_config_invalid', 'RUNTIME_NOT_INSTALLED', 2, 'hi']);
  assert.deepEqual(s.launch.selected, { runtime: 'claude' });
});
