import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createConversationDeletion } from '../public/js/wb/conversation-delete.js';

const item = { id: 'g:ABC', sessionGroup: 'dashboard:example' };
const boundary = { cutoffId: 4 };

const labels = JSON.parse(fs.readFileSync(new URL('../public/i18n/wb.en.json', import.meta.url), 'utf8'));
function fixture(options = {}) {
  const calls = [], confirmations = [], removed = [];
  const controller = createConversationDeletion({
    available: () => true, t: (key, args) => /^chat\.delete\.(messages|attachments)(One)?$/.test(key)
      ? labels[key].replace('{count}', String(args.count)) : JSON.stringify({ key, ...args }),
    request: async (path, options = {}) => { calls.push({ path, ...options }); return options.method
      ? { ok: true, counts: { messages: 4, attachments: 2 } }
      : { ...boundary, ok: true, operationId: 'operation-one', messages: 4, attachments: 2, draft: false }; },
    confirm: async (...args) => { confirmations.push(args); return true; },
    onDeleted: async id => removed.push(id), ...options,
  });
  return { controller, calls, confirmations, removed };
}

test('cancelled confirmation never starts deletion', async () => {
  const f = fixture({ confirm: async () => false }); await f.controller.remove(item);
  assert.equal(f.calls.length, 1); assert.deepEqual(f.removed, []);
});

const deletes = calls => calls.filter(call => call.method === 'DELETE').map(call => call.body);
// The first DELETE answers pending, the second fails, the third finishes: three requests of one operation.
const continuing = f => {
  let deleteCount = 0;
  return async (path, options = {}) => {
    f.calls.push({ path, ...options });
    if (!options.method) return { ...boundary, ok: true, operationId: 'operation-one', messages: 4, attachments: 2, draft: false };
    deleteCount++;
    if (deleteCount === 1) return { ok: true, pending: true, operationId: 'operation-one' };
    if (deleteCount === 2) throw { payload: { ok: false, error: { code: 'TEMPORARY' } } };
    return { ok: true, counts: { messages: 4, attachments: 2 } };
  };
};

// The row reads its in-flight label from the state each DELETE is sent under.
const inFlight = (f, send, seen) => (path, options) => {
  if (options?.method) { const { state, interrupt } = f.controller.status(item); seen.push({ state, interrupt }); }
  return send(path, options);
};

test('interrupt ticked once is sent with the first request and every continuation', async () => {
  const seen = [];
  const f = fixture({ confirm: async (...args) => { f.confirmations.push(args); return { checked: true }; },
    request: (...args) => send(...args) });
  const send = inFlight(f, continuing(f), seen);
  for (let i = 0; i < 3; i++) await f.controller.remove(item);
  assert.deepEqual(f.confirmations.map(args => args[1].checkbox), [{ label: JSON.stringify({ key: 'chat.delete.interrupt' }) }]);
  assert.deepEqual(deletes(f.calls), Array(3).fill({ confirmed: true, operationId: 'operation-one', cutoffId: 4, interrupt: true }));
  assert.deepEqual(seen, Array(3).fill({ state: 'deleting', interrupt: true }));
  assert.deepEqual(f.removed, ['g:ABC']);
});

test('a deletion confirmed without interrupt never sends it, continuations included', async () => {
  const seen = [];
  const f = fixture({ confirm: async () => ({ checked: false }), request: (...args) => send(...args) });
  const send = inFlight(f, continuing(f), seen);
  for (let i = 0; i < 3; i++) await f.controller.remove(item);
  assert.deepEqual(deletes(f.calls), Array(3).fill({ confirmed: true, operationId: 'operation-one', cutoffId: 4 }));
  assert.deepEqual(seen, Array(3).fill({ state: 'deleting', interrupt: false }));
  assert.deepEqual(f.removed, ['g:ABC']);
});
