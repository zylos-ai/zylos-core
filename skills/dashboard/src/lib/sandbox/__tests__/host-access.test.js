import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createHostComponentAccess } from '../host-access.js';
import { SANDBOX_ROUTES, createHostComponentHandler, createSandboxInternalHandler } from '../internal-channel.js';

// A promise the test settles by hand, to hold a lookup or a pre-check at a chosen point.
function gate() {
  let open;
  const promise = new Promise(resolve => { open = resolve; });
  return { promise, open };
}

function response() {
  const res = new EventEmitter();
  Object.assign(res, {
    status: null, body: null, headersSent: false, destroyed: false, setHeader() {},
    writeHead(status) { this.status = status; this.headersSent = true; },
    end(text) { this.body = text ? JSON.parse(text) : null; },
    destroy() { this.destroyed = true; this.emit('close'); },
  });
  return res;
}

// The real host access and handler; the Core modules are stubs whose grants and timing the test controls.
// Routes that reach a handler stay open, like a stream, until a revalidation closes them.
function host() {
  const state = { grants: [{ action: 'instance.read' }, { action: 'usage.read' }], lookups: [], checks: [] };
  const modules = {
    'sandbox/host-component.js': {
      resolveHostComponent: value => ({ name: value }),
      async hostComponentGrants() {
        const dashboardApi = state.grants;
        const held = state.lookups.shift();
        if (held) await held.promise;
        if (held?.failure) throw held.failure;
        return { dashboardApi };
      },
    },
    'sandbox/dashboard-policy.js': { dashboardRequestDecision: () => ({ grant: true, groups: [] }) },
    'sandbox/c4-group-scope.js': { componentOwnsGroup: async () => true },
  };
  const access = createHostComponentAccess({ zylosDir: '/nonexistent', loadCoreModule: async name => modules[name] });
  const served = [];
  const handlers = Object.fromEntries(SANDBOX_ROUTES.map(route => [route.handler, async request => {
    served.push(route.handler);
    request.res.writeHead(200);
  }]));
  const admit = access.admit;
  const handle = createHostComponentHandler(handlers, {
    resolve: access.resolve, track: access.track,
    async admit(req, name) {
      const held = state.checks.shift();
      if (held) await held.promise;
      return admit(req, name);
    },
  });
  const send = (target, res = response()) => ({ res, done: handle({ method: 'GET', url: target, headers: { 'x-zylos-component': 'openmax' } }, res) });
  return { state, access, served, send };
}

test('a grant removed while a host request is being admitted is not used to serve or track it', async () => {
  const { state, access, served, send } = host();
  // Both requests read the old grants, then wait in the pre-checks while the profile is saved without usage.read.
  const held = gate();
  state.checks.push(held, held);
  const removed = send('/api/usage/summary');
  const kept = send('/api/instance');
  await new Promise(resolve => setImmediate(resolve));
  state.grants = [{ action: 'instance.read' }];
  await access.revalidate('openmax');
  held.open();
  await Promise.all([removed.done, kept.done]);

  assert.equal(removed.res.status, 403);
  assert.equal(removed.res.body.error.code, 'API_NOT_ALLOWED');
  assert.equal(kept.res.status, 200);
  assert.deepEqual(served, ['instance']);
  // The request that was served is tracked under the new grants: a later save that removes them closes it.
  state.grants = [];
  await access.revalidate('openmax');
  assert.equal(kept.res.destroyed, true);
});

test('an older revalidation that finishes last does not close what a newer save still grants', async () => {
  const { state, access, send } = host();
  const open = send('/api/usage/summary');
  await open.done;
  assert.equal(open.res.status, 200);

  // The first save removes usage.read, but its lookup is held until a second save has put it back. Whether that
  // lookup then returns the old grants or fails, the newer save decides.
  for (const failure of [null, Object.assign(new Error('profile unreadable'), { code: 'INVALID_SANDBOX_PROFILE' })]) {
    const held = gate();
    held.failure = failure;
    state.grants = [{ action: 'instance.read' }];
    state.lookups.push(held);
    const first = access.revalidate('openmax');
    await new Promise(resolve => setImmediate(resolve));
    state.grants = [{ action: 'instance.read' }, { action: 'usage.read' }];
    await access.revalidate('openmax');
    held.open();
    await first;
    assert.equal(open.res.destroyed, false, failure?.code ?? 'old grants');
  }

  // A save that really removes the grant still closes it.
  state.grants = [{ action: 'instance.read' }];
  await access.revalidate('openmax');
  assert.equal(open.res.destroyed, true);
});

test('an internal full-access stream closes when its own saved profile is narrowed or disabled', async () => {
  const { state, access } = host();
  const instance = { action: 'instance.read' };
  const allSchedules = { action: 'schedules.read', scope: { channel: '*' } };
  const grants = [instance, allSchedules];
  state.grants = grants;
  const handlers = Object.fromEntries(SANDBOX_ROUTES.map(({ handler }) => [handler, assert.fail]));
  const profile = { enabled: true, grants };
  const handle = createSandboxInternalHandler(handlers, {
    track: access.track,
    readGrants: () => {
      if (!profile.enabled) throw new Error('Profile disabled');
      return profile.grants;
    },
    checkPeer: async () => ({ peerMatches: true }),
    main: (_req, res) => res.writeHead(200),
  });
  const req = { method: 'GET', url: '/api/stream', headers: {
    'x-zylos-sandbox-source': 'component:openmax',
    'x-zylos-sandbox-channel': 'openmax',
    'x-zylos-sandbox-actions': 'instance.read',
    'x-zylos-sandbox-grants': Buffer.from(JSON.stringify(grants)).toString('base64'),
  } };
  const narrow = () => { profile.grants = [instance, { ...allSchedules, scope: { channel: 'openmax' } }]; };
  const disable = () => { profile.enabled = false; };
  for (const revoke of [narrow, disable]) {
    Object.assign(profile, { enabled: true, grants });
    const res = response();
    try {
      await handle(req, res);
      assert.equal(res.status, 200);
      await access.revalidate('openmax');
      assert.equal(res.destroyed, false);
      // Host grants still match the forwarded snapshot. Only the sandbox profile lost access.
      revoke();
      await access.revalidate('openmax');
      assert.equal(res.destroyed, true, revoke.name);
    } finally {
      if (!res.destroyed) res.destroy();
    }
  }
});
