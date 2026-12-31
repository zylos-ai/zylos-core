import test from 'node:test';
import assert from 'node:assert/strict';
import { notifyOwner, OPS_NOTICE_OFF } from '../../../comm-bridge/scripts/c4-owner-alert.js';
import { SupervisorServerHealth } from '../supervisor-server-health.js';
const failure = cause => Object.assign(new Error('unavailable'), {code:'TMUX_UNAVAILABLE',cause});
function fixture() {
  let now = 1000000;
  const alerts = [];
  const guard = new SupervisorServerHealth({now:()=>now,
    readOpsToTarget: () => true,
    readAlertTarget:()=>({channel:'fake',endpoint:'owner'}),
    sendAlert:(target,message)=>{alerts.push({target,message});return true;}});
  return {guard,alerts,advance:ms=>now+=ms,
    success:()=>guard.observeSuccess(),fail:()=>guard.observeFailure({error:failure('timeout')})};
}
test('unavailable alerts at 60 seconds then every thirty minutes, and remains unknown indefinitely', async () => {
  const f = fixture();
  f.fail(); f.advance(59999); await f.guard.advance(); assert.equal(f.alerts.length,0);
  f.advance(1); await f.guard.advance(); await f.guard.advance(); assert.equal(f.alerts.length,1);
  f.advance(600000); await f.guard.advance(); assert.equal(f.alerts.length,1);
  f.advance(1199999); await f.guard.advance(); assert.equal(f.alerts.length,1);
  f.advance(1); assert.deepEqual(await f.guard.advance(),{status:'unavailable'}); assert.equal(f.alerts.length,2);
  f.advance(24*60*60000); assert.deepEqual(await f.guard.advance(),{status:'unavailable'}); assert.equal(f.alerts.length,3);
  for (const alert of f.alerts) {
    assert.deepEqual(alert.target, target);
    assert.match(alert.message, /Sessions remain unconfirmed/);
  }
});

test('notify returns false without throwing when both sends fail', async () => {
  const attempts = [];
  const guard = new SupervisorServerHealth({
    readAlertTarget: () => ({ channel: 'fake', endpoint: 'owner' }),
    sendAlert: async target => {
      attempts.push(target.channel);
      throw new Error('Delivery failed');
    },
  });
  assert.equal(await guard.notify('test notification', { audience: 'user' }), false);
  assert.deepEqual(attempts, ['fake', 'dashboard']);
});

test('the supervisor keeps its boolean result and skips Origin after a timed-out send', async () => {
  const attempts = [];
  const guard = new SupervisorServerHealth({
    readAlertTarget: () => ({ channel: 'fake', endpoint: 'owner' }),
    sendAlert: async target => {
      attempts.push(target.channel);
      throw Object.assign(new Error('Unconfirmed delivery'), { code: 'OWNER_NOTICE_SEND_UNKNOWN' });
    },
  });
  assert.equal(await guard.notify('test notification', { audience: 'user' }), false);
  assert.deepEqual(attempts, ['fake']);
});

const target = { channel: 'fake', endpoint: 'owner' };
const origin = { channel: 'dashboard', endpoint: 'origin' };

test('user notices use the target, and Origin is attempted at most once after a definite failure', async () => {
  for (const [configuredTarget, sent, expected] of [
    [target, true, [target]],
    [target, false, [target, origin]],
    [origin, false, [origin]],
    [null, false, [origin]],
  ]) {
    const attempts = [];
    const guard = new SupervisorServerHealth({
      readAlertTarget: () => configuredTarget,
      sendAlert: destination => { attempts.push(destination); return sent; },
    });
    assert.equal(await guard.notify('test notification', { audience: 'user' }), sent);
    assert.deepEqual(attempts, expected);
  }
});

test('operational notices are logged and skipped unless the switch returns literal true', async () => {
  for (const [readOpsToTarget, expected, outcome] of [
    [undefined, [], OPS_NOTICE_OFF],
    [() => false, [], OPS_NOTICE_OFF],
    [() => 'true', [], OPS_NOTICE_OFF],
    [async () => { throw new Error('Unreadable configuration'); }, [], OPS_NOTICE_OFF],
    [async () => true, [target, target, target], true],
  ]) {
    const attempts = [], logs = [];
    const guard = new SupervisorServerHealth({
      readAlertTarget: () => target,
      readOpsToTarget,
      sendAlert: destination => { attempts.push(destination); return true; },
      log: message => logs.push(message),
    });
    const message = 'test notification';
    for (const audience of ['ops', undefined, 'invalid']) {
      assert.equal(await guard.notify(message, { audience }), outcome);
    }
    assert.deepEqual(attempts, expected);
    assert.equal(logs.length, outcome === OPS_NOTICE_OFF ? 3 : 0);
    for (const entry of logs) assert.match(entry, /ops_alerts_to_target is off.*test notification/);
  }
});

test('the owner notifier skips an unspecified audience when the configured switch is a string', async () => {
  const attempts = [];
  const sent = await notifyOwner('operational notification', {
    readConfig: () => ({ alert_target: 'fake:owner', ops_alerts_to_target: 'true' }),
    sendAlert: destination => { attempts.push(destination); return true; },
  });
  assert.equal(sent, OPS_NOTICE_OFF);
  assert.deepEqual(attempts, []);
});
