import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { allNodes, createDocument, deferred, tick } from './fixtures/workbench-dom.js';

// The browser's descriptors file is built from the source one; tests read the source.
const browserDescriptors = new URL('../public/runtime-descriptors.js', import.meta.url).pathname;
const sourceDescriptors = new URL('../../../cli/lib/runtime/descriptors.js', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL && new URL(specifier, context.parentURL).pathname === browserDescriptors) {
      return next(sourceDescriptors, context);
    }
    return next(specifier, context);
  },
});
const { LOGINS, runLogin } = await import('../public/js/wb/settings-credential-login.js');

// The sign-in panel on its own: a request double whose answers each test scripts, and the panel's end recorded.
const t = (key, params) => params ? `${key}${JSON.stringify(params)}` : key;
const ok = data => ({ ok: true, data: { ok: true, ...data } });
const refused = code => ({ ok: false, data: { ok: false, error: { code, message: 'x' } } });
const started = (loginId, over = {}) => ok({ loginId, url: 'https://login.example.test/authorize', needsCode: true,
  expiresAt: new Date(Date.now() + 60_000).toISOString(), ...over });

function panel({ answer, start = { runtime: 'agy', name: 'Mine' }, confirmRestart } = {}) {
  const document = createDocument(), box = document.createElement('div');
  const calls = [], ends = [];
  const request = async (method, path, body) => {
    calls.push({ method, path, body: body === undefined ? undefined : structuredClone(body) });
    return answer(method, path, body);
  };
  const api = runLogin(box, { document, t, request, engine: 'agy', start, confirmRestart, finish: result => ends.push(result) });
  const nodes = () => allNodes(box);
  return {
    api, calls, ends,
    code: () => nodes().find(node => node.tagName === 'INPUT'),
    button: text => nodes().find(node => node.tagName === 'BUTTON' && node.textContent === text),
    deletes: () => calls.filter(call => call.method === 'DELETE').map(call => call.path),
  };
}

test('a new sign-in takes the code again after the last one expired or a send went unanswered', async context => {
  context.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.parse('2026-12-31T00:00:00Z') });
  // A poll schedules the next one only once its answer is in, so time moves on in steps with the answers let through.
  const advance = async ms => { context.mock.timers.tick(ms); await tick(); await tick(); };
  let id = 'a', state = 'waiting', send = () => ok();
  const p = panel({ answer: (method, path) => {
    if (method === 'POST' && path === LOGINS) return started(id.repeat(32), { expiresAt: new Date(Date.now() + 5_000).toISOString() });
    if (method === 'POST') return send();
    return ok({ state, expiresAt: new Date(Date.now() + 5_000).toISOString(), needsCode: true });
  } });
  await tick();
  assert.equal(p.code().disabled, false);
  // The wait runs out: the field is closed while the machine says how it ends.
  await advance(6_000);
  assert.equal(p.code().disabled, true);
  state = 'expired';
  await advance(2_000);
  assert.ok(p.button('wb.cred.login.restart'), 'an expired sign-in offers to start again');
  id = 'b'; state = 'waiting';
  p.button('wb.cred.login.restart').dispatch('click');
  await tick();
  assert.equal(p.calls.filter(call => call.method === 'POST' && call.path === LOGINS).length, 2);
  assert.equal(p.code().disabled, false, 'the new sign-in takes a code');

  // A send whose answer is lost, while the machine is still waiting: it never took the code, so the field opens again.
  send = () => { throw new Error('connection lost'); };
  const code = p.code();
  code.value = 'AUTH-CODE'; code.dispatch('input');
  p.button('wb.cred.login.submit').dispatch('click');
  await tick();
  assert.equal(code.disabled, true);
  assert.equal(code.value, '');
  await advance(2_000);
  assert.equal(code.disabled, false);
  // Once the wait is over the field stays closed, whatever the state still says.
  code.value = 'AUTH-CODE'; code.dispatch('input');
  p.button('wb.cred.login.submit').dispatch('click');
  await tick();
  await advance(6_000);
  assert.equal(code.disabled, true);
  p.api.detach();
});

test('a state read while a code is on its way leaves the field closed', async context => {
  context.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const sent = deferred();
  const p = panel({ answer: (method, path) => {
    if (method === 'POST' && path === LOGINS) return started('j'.repeat(32));
    if (method === 'POST') return sent.promise;
    return ok({ state: 'waiting', needsCode: true });
  } });
  await tick();
  const code = p.code();
  code.value = 'AUTH-CODE'; code.dispatch('input');
  p.button('wb.cred.login.submit').dispatch('click');
  await tick();
  // The poll already due answers "waiting" before the machine has the code: that says nothing about this send.
  context.mock.timers.tick(2_000);
  await tick(); await tick();
  assert.equal(code.disabled, true);
  sent.resolve(ok());
  await tick();
  p.api.detach();
});

test('a late answer to an earlier sign-in\'s code leaves the next sign-in\'s field alone', async context => {
  context.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const sends = [];
  let id = 'k', state = 'waiting';
  const p = panel({ answer: (method, path) => {
    if (method === 'POST' && path === LOGINS) return started(id.repeat(32));
    if (method === 'POST') { const answer = deferred(); sends.push(answer); return answer.promise; }
    return ok({ state, needsCode: true });
  } });
  const advance = async ms => { context.mock.timers.tick(ms); await tick(); await tick(); };
  await tick();
  const code = p.code();
  code.value = 'FIRST-CODE'; code.dispatch('input');
  p.button('wb.cred.login.submit').dispatch('click');
  await tick();
  assert.equal(code.value, '', 'the code leaves the field as it is sent');
  // The first sign-in ends while its send is still unanswered; the person starts again and types the next code.
  state = 'expired';
  await advance(2_000);
  id = 'l'; state = 'waiting';
  p.button('wb.cred.login.restart').dispatch('click');
  await tick();
  code.value = 'SECOND-CODE'; code.dispatch('input');
  sends[0].resolve(ok());
  await tick(); await tick();
  assert.equal(code.value, 'SECOND-CODE');
  assert.equal(code.disabled, false);
  assert.equal(p.button('wb.cred.login.submit').disabled, false);
  // Again, but the earlier answer arrives while the next code is on its way: the field must not look free.
  p.button('wb.cred.login.submit').dispatch('click');
  await tick();
  state = 'expired';
  await advance(2_000);
  id = 'm'; state = 'waiting';
  p.button('wb.cred.login.restart').dispatch('click');
  await tick();
  code.value = 'THIRD-CODE'; code.dispatch('input');
  p.button('wb.cred.login.submit').dispatch('click');
  await tick();
  assert.equal(sends.length, 3);
  sends[1].resolve(ok());
  await tick(); await tick();
  await advance(2_000);
  assert.equal(code.disabled, true, 'the third code is still on its way');
  sends[2].resolve(ok());
  await tick();
  p.api.detach();
});

test('closing reads the list only after the machine has handled the cancel, and says a refused cancel', async () => {
  const cancelled = deferred();
  const p = panel({ answer: method => method === 'DELETE' ? cancelled.promise : started('c'.repeat(32)) });
  await tick();
  p.api.cancel();
  assert.deepEqual(p.deletes(), [LOGINS + '/' + 'c'.repeat(32)]);
  assert.equal(p.ends.length, 1, 'the panel closes at once');
  assert.equal(p.ends[0].state, 'closed');
  let settled = 'pending';
  void p.ends[0].settled.then(text => { settled = text; });
  await tick();
  assert.equal(settled, 'pending', 'the list waits for the cancel');
  cancelled.resolve(ok());
  await tick();
  assert.equal(settled, null);

  const refusing = panel({ answer: method => method === 'DELETE' ? refused('CREDENTIAL_ERROR') : started('d'.repeat(32)) });
  await tick();
  refusing.api.cancel();
  assert.equal(await refusing.ends[0].settled, 'wb.cred.login.error');
  const gone = panel({ answer: method => method === 'DELETE' ? refused('LOGIN_NOT_FOUND') : started('e'.repeat(32)) });
  await tick();
  gone.api.cancel();
  assert.equal(await gone.ends[0].settled, null, 'a sign-in already gone is what was asked for');
});

test('a start answering after the person closed is cancelled, and the close ends after that cancel', async () => {
  const start = deferred(), cancelled = deferred();
  const p = panel({ answer: method => method === 'DELETE' ? cancelled.promise : start.promise });
  await tick();
  p.api.cancel();
  let settled = 'pending';
  void p.ends[0].settled.then(text => { settled = text; });
  start.resolve(started('f'.repeat(32)));
  await tick();
  assert.deepEqual(p.deletes(), [LOGINS + '/' + 'f'.repeat(32)]);
  assert.equal(settled, 'pending');
  cancelled.resolve(ok());
  await tick();
  assert.equal(settled, null);
});

test('leaving the page does not cancel a start still being prepared', async () => {
  const start = deferred();
  const p = panel({ answer: method => method === 'DELETE' ? ok() : start.promise });
  await tick();
  p.api.detach();
  start.resolve(started('g'.repeat(32)));
  await tick();
  assert.deepEqual(p.deletes(), []);
  assert.deepEqual(p.ends, []);
});

test('starting again asks again: a confirmation covers only the start it was given for', async () => {
  const asked = [];
  let id = 'h';
  const p = panel({
    start: { runtime: 'agy', replaceId: 'abcdefabcdef' },
    confirmRestart: async error => { asked.push(error.affected); return true; },
    answer: (method, path, body) => {
      if (method === 'POST' && path === LOGINS && !body.confirmed) return refused('CONFIRMATION_REQUIRED');
      if (method === 'POST' && path === LOGINS) return id === 'h' ? refused('LOGIN_FAILED') : started(id.repeat(32));
      return ok({ state: 'waiting', needsCode: true });
    },
  });
  await tick();
  p.button('wb.cred.login.restart').dispatch('click');
  id = 'i';
  await tick();
  assert.deepEqual(p.calls.filter(call => call.method === 'POST').map(call => call.body), [
    { runtime: 'agy', replaceId: 'abcdefabcdef' },
    { runtime: 'agy', replaceId: 'abcdefabcdef', confirmed: true },
    { runtime: 'agy', replaceId: 'abcdefabcdef' },
    { runtime: 'agy', replaceId: 'abcdefabcdef', confirmed: true },
  ]);
  assert.equal(asked.length, 2, 'each start shows its own confirmation');
  p.api.detach();
});
