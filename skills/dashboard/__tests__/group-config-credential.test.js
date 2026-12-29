import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGroupConfig } from '../src/lib/workbench/group-config.js';

// R11 server side: the group detail's `config.credential` is rebuilt from the named fields of
// Core's credential read and the public credential list; a failed read shows only a known code.
const SENTINEL = 'R11-SENTINEL-4f2a';
const ID = 'abcdefghijkl', OTHER = 'mnopqrstuvwx', THIRD = 'yz0123456789';

function fixture({ credential, list, runtime = { ok: true, data: { resolved: { runtime: 'claude' } } } }) {
  const calls = [], listCalls = [];
  let closed = 0;
  const loadCoreModule = async name => {
    if (name === 'c4-read-store.js') return { openReadStore: async () => ({ store: {}, close: () => { closed += 1; } }) };
    if (name === 'config.js') return { readSessionMode: () => ({ mode: 'multi' }) };
    throw new Error(`unexpected module ${name}`);
  };
  const createHandler = () => async (kind, request) => {
    calls.push([kind, request]);
    if (kind === 'runtime') return runtime;
    if (kind === 'model') return { ok: true, data: { desired: { mode: 'default', runtime: 'claude' } } };
    if (credential instanceof Error) throw credential;
    return credential;
  };
  const loadCredentials = async () => ({ listCredentials: async request => {
    listCalls.push(request);
    if (list instanceof Error) throw list;
    return list;
  } });
  const groupConfig = createGroupConfig({ zylosDir: '/nonexistent', loadCoreModule, createHandler, loadCredentials,
    execute: async () => { throw new Error('reads must not run the CLI'); } });
  return { groupConfig, calls, listCalls, closed: () => closed };
}

const listing = { ok: true, data: [
  { id: ID, runtime: 'claude', name: 'Team key', kind: 'api-key', last4: 'wxyz', baseHost: 'https://api.example', secret: SENTINEL },
  { id: OTHER, runtime: 'claude', name: 'x'.repeat(65), kind: SENTINEL },
  { id: THIRD, runtime: 'codex', name: 'Other engine', kind: 'login' },
  { id: `../${SENTINEL}`, runtime: 'claude', name: 'bad id', kind: 'api-key' },
  { id: 'builtin', runtime: 'claude', name: 'Local login', kind: 'login' },
] };

test('the credential read is projected to configured, resolved, running and options only', async () => {
  for (const [running, expected] of [
    [null, null], [ID, ID], [{ launchConfig: { credential: ID }, path: SENTINEL }, 'unknown'], [`../${SENTINEL}`, 'unknown'], [undefined, 'unknown'],
  ]) {
    const f = fixture({ list: listing, credential: { ok: true, data: {
      sessionGroup: 'telegram:a', configured: ID, resolved: { id: ID, source: 'group', path: SENTINEL }, running, path: SENTINEL } } });
    const config = await f.groupConfig.get('telegram:a');
    assert.deepEqual(config.credential, {
      configured: ID,
      resolved: { id: ID, source: 'group' },
      running: expected,
      options: [
        { id: ID, name: 'Team key', kind: 'api-key' },
        { id: OTHER, name: null, kind: null },
        { id: 'builtin', name: 'Local login', kind: 'login' },
      ],
    }, JSON.stringify(running));
    assert.equal(Object.hasOwn(config, 'credentialError'), false);
    assert.equal(JSON.stringify(config).includes(SENTINEL), false);
    assert.deepEqual(f.calls.at(-1), ['credential', { action: 'get', sessionGroup: 'telegram:a', runtime: 'claude' }]);
    assert.deepEqual(f.listCalls, [{ runtime: 'claude' }]);
    assert.equal(f.closed(), 1);
  }
});

test('an unset or invalid configured value and an invalid resolved value become null', async () => {
  for (const [configured, resolved] of [
    [null, { id: ID, source: 'default' }],
    [SENTINEL, { id: ID, source: SENTINEL }],
    [42, { id: `../${SENTINEL}`, source: 'group' }],
    [undefined, null],
  ]) {
    const f = fixture({ list: { ok: true, data: [] }, credential: { ok: true, data: { configured, resolved, running: null } } });
    const { credential } = await f.groupConfig.get('telegram:a');
    assert.equal(credential.configured, null);
    assert.deepEqual(credential.resolved, resolved?.source === 'default' ? { id: ID, source: 'default' } : null);
    assert.deepEqual(credential.options, []);
  }
});

// T2a for R11: a failed read keeps the engine and model and shows only a known code with fixed wording.
test('a failed credential read shows a known code with fixed wording and keeps the engine and model', async () => {
  const fixed = 'The credential setting could not be read or changed';
  for (const [setup, code] of [
    [{ credential: { ok: false, error: { code: `ODD_${SENTINEL}`, message: SENTINEL } }, list: listing }, 'CREDENTIAL_ERROR'],
    [{ credential: { ok: false, error: { code: 'SESSION_GROUP_INVALID', message: SENTINEL } }, list: listing }, 'SESSION_GROUP_INVALID'],
    [{ credential: { ok: true, data: { configured: ID } }, list: { ok: false, error: { code: SENTINEL, message: SENTINEL } } }, 'CREDENTIAL_ERROR'],
    [{ credential: Object.assign(new Error(SENTINEL), { code: SENTINEL }), list: listing }, 'CREDENTIAL_ERROR'],
    [{ credential: { ok: true, data: { configured: ID } }, list: new Error(SENTINEL) }, 'CREDENTIAL_ERROR'],
    [{ credential: undefined, list: listing }, 'CREDENTIAL_ERROR'],
  ]) {
    const f = fixture(setup);
    const config = await f.groupConfig.get('telegram:a');
    assert.equal(config.credential, null);
    assert.equal(config.credentialError.code, code);
    if (code === 'CREDENTIAL_ERROR') assert.equal(config.credentialError.message, fixed);
    assert.deepEqual(Object.keys(config.credentialError).sort(), ['code', 'message']);
    assert.equal(config.runtime.data.resolved.runtime, 'claude');
    assert.equal(config.model.ok, true);
    assert.equal(JSON.stringify(config).includes(SENTINEL), false);
    assert.equal(f.closed(), 1);
  }
});

test('without a resolved engine the credential is not read', async () => {
  const f = fixture({ runtime: { ok: true, data: { resolved: null } }, credential: { ok: true, data: {} }, list: listing });
  const config = await f.groupConfig.get('telegram:a');
  assert.equal(config.runtime.error.code, 'RESULT_UNKNOWN');
  assert.equal(Object.hasOwn(config, 'credential'), false);
  assert.deepEqual(f.calls.map(([kind]) => kind), ['runtime']);
  assert.deepEqual(f.listCalls, []);
});
