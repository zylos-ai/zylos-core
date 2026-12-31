import { selectPm2Fixture } from './helpers/pm2-path.js';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { notifyOwner, OPS_NOTICE_OFF } from '../../../skills/comm-bridge/scripts/c4-owner-alert.js';
import { assertComponentAdmission } from '../sandbox/admission.js';
import { runUpgradeEntry } from '../upgrade-entry.js';
import { previewComponentProfile, readComponentProfile } from '../sandbox/profile.js';
import { sandboxSocketDir, writeSandboxRun } from '../sandbox/run-record.js';
import { drainComponentRuns } from '../sandbox/upgrade-drain.js';
import { commitComponentUpgrade, findService, recoverComponentUpgrades, waitForUpgradeProbe } from '../sandbox/upgrade-transaction.js';

function fixture(t, name = 'demo', root) {
  if (!root) {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-upgrade-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  }
  const opId = 'test-operation';
  const live = path.join(root, '.claude/skills', name);
  const staged = path.join(root, '.zylos/staging', name + '-' + opId);
  const data = path.join(root, 'components', name);
  const profiles = path.join(root, 'sandbox/profiles/components');
  const marker = path.join(root, 'sandbox/upgrades', name + '.json');
  for (const directory of [live, staged, data, profiles]) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(live, 'version'), 'old');
  fs.writeFileSync(path.join(staged, 'version'), 'new');
  fs.writeFileSync(path.join(data, 'value'), 'original data');
  const profile = { ...previewComponentProfile(root, name, live).profile, enabled: true, autoUpgrade: true };
  fs.writeFileSync(path.join(profiles, name + '.json'), JSON.stringify(profile), { mode: 0o600 });
  const options = { opId, stagingDir: staged, targetProfile: profile, checkEligibility() {} };
  const events = [];
  const notices = [];
  const deps = {
    findService: async (_root, name) => ({ name, pid: 20, pm2_env: { env: {} } }),
    stopService: async () => { events.push('stop'); },
    startService: async () => { events.push('start'); },
    drain: async () => { events.push('drain'); },
    reload: async () => { events.push('reload'); return { status: 200 }; },
    alert: message => events.push(message),
    notifyFailure: async notice => { notices.push(notice); },
  };
  const receipt = path.join(path.dirname(marker), name + '.restart');
  return { root, name, live, staged, data, marker, receipt, profile, options, events, notices, deps };
}

const read = (directory, file) => fs.readFileSync(path.join(directory, file), 'utf8');

test('eligibility failure leaves the installed tree and processes alone', async t => {
  const f = fixture(t);
  f.options.checkEligibility = () => { throw new Error('autoUpgrade disabled'); };
  await assert.rejects(commitComponentUpgrade(f.root, f.name, f.options, f.deps), /autoUpgrade disabled/);
  assert.equal(read(f.live, 'version'), 'old');
  assert.equal(fs.existsSync(f.marker), false);
  assert.deepEqual(f.events, []);
});

test('backup failure clears the upgrade marker and starts the old service', async t => {
  const f = fixture(t);
  f.options.serviceScript = 'service.js';
  fs.renameSync(f.data, f.data + '.old');
  fs.symlinkSync(f.data + '.old', f.data);
  await assert.rejects(commitComponentUpgrade(f.root, f.name, f.options, f.deps), /data directory is invalid/);
  assert.equal(read(f.live, 'version'), 'old');
  assert.equal(fs.existsSync(f.marker), false);
  assert.deepEqual(f.events, ['stop', 'drain', 'stop', 'drain', 'start']);
});

test('failed new-profile reload rolls back before starting any new code', async t => {
  const f = fixture(t);
  f.options.postUpgrade = 'hook.js';
  f.options.serviceScript = 'service.js';
  f.options.targetProfile = { ...f.profile, network: { allowDomains: ['example.com'] } };
  const statuses = [503, 200];
  f.deps.reload = async () => { f.events.push('reload'); return { status: statuses.shift() }; };
  f.deps.spawnRun = () => assert.fail('must not launch');
  await assert.rejects(commitComponentUpgrade(f.root, f.name, f.options, f.deps), /gateway could not load/);
  assert.equal(read(f.live, 'version'), 'old');
  assert.deepEqual(readComponentProfile(f.root, f.name), f.profile);
  assert.deepEqual(f.events, ['stop', 'drain', 'reload', 'stop', 'drain', 'reload', 'start']);
});

test('failed post-upgrade hook restores code and data before the probe', async t => {
  const f = fixture(t);
  Object.assign(f.options, {
    postUpgrade: 'hook.js', serviceScript: 'service.js', rollback: 'undo.js', version: '2',
    targetProfile: { ...f.profile, network: { allowDomains: ['example.com'] } },
  });
  const registry = path.join(f.root, '.zylos/components.json');
  fs.writeFileSync(registry, JSON.stringify({ demo: { version: '1' } }));
  f.deps.spawnRun = (root, txn, id, script) => {
    assert.equal(txn.runId, id);
    f.events.push(txn.phase);
    if (txn.phase === 'post_upgrade') {
      assert.equal(script, 'hook.js');
      fs.writeFileSync(path.join(f.data, 'value'), 'hook modified data');
      return { closed: Promise.resolve({ code: 1 }) };
    }
    assert.equal(txn.phase, 'rollback');
    assert.equal(script, 'undo.js');
    assertComponentAdmission(root, txn.name, txn.opId, { id, parentPid: process.pid });
    assert.equal(read(f.live, 'version'), 'new');
    assert.equal(read(f.data, 'value'), 'hook modified data');
    assert.deepEqual(readComponentProfile(f.root, f.name), f.options.targetProfile);
    return { closed: Promise.resolve({ code: 0 }) };
  };
  await assert.rejects(commitComponentUpgrade(f.root, f.name, f.options, f.deps), /hook failed/);
  assert.equal(read(f.live, 'version'), 'old');
  assert.equal(read(f.data, 'value'), 'original data');
  assert.deepEqual(readComponentProfile(f.root, f.name), f.profile);
  assert.equal(JSON.parse(fs.readFileSync(registry, 'utf8')).demo.version, '1');
  assert.deepEqual(f.events, ['stop', 'drain', 'reload', 'post_upgrade', 'drain', 'rollback', 'stop', 'drain', 'reload', 'start']);
  assert.equal(fs.existsSync(f.marker), false);
});

test('rollback timeout after a failed probe still restores local state', async t => {
  const f = fixture(t);
  Object.assign(f.options, { serviceScript: 'service.js', rollback: 'undo.js' });
  let probeId;
  f.deps.spawnRun = (root, txn, id, script) => {
    if (txn.phase === 'probing') {
      probeId = id;
      return {};
    }
    assert.equal(txn.phase, 'rollback');
    assert.equal(script, 'undo.js');
    assert.throws(() => assertComponentAdmission(root, txn.name, txn.opId, { id: probeId, parentPid: process.pid }),
      { code: 'UPGRADE_IN_PROGRESS' });
    assert.equal(read(f.live, 'version'), 'new');
    assert.equal(read(f.data, 'value'), 'probe modified data');
    f.events.push('rollback');
    return { closed: new Promise(() => {}) };
  };
  f.deps.probe = async () => {
    fs.writeFileSync(path.join(f.data, 'value'), 'probe modified data');
    throw new Error('probe failed');
  };
  let elapsed = 0;
  f.deps.hookWait = async ms => { elapsed += ms; };
  const warnings = [];
  f.deps.alert = warning => warnings.push(warning);
  await assert.rejects(commitComponentUpgrade(f.root, f.name, f.options, f.deps), /probe failed/);
  assert.equal(elapsed, 60_000);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /rollback hook.*timed out/);
  assert.equal(read(f.live, 'version'), 'old');
  assert.equal(read(f.data, 'value'), 'original data');
  assert.deepEqual(f.events, ['stop', 'drain', 'drain', 'rollback', 'stop', 'drain', 'reload', 'start']);
  assert.equal(fs.existsSync(f.marker), false);
});

test('failed pre-upgrade restores data before any live code switch', async t => {
  const f = fixture(t);
  Object.assign(f.options, { preUpgrade: 'before.js', postUpgrade: 'after.js', rollback: 'undo.js' });
  f.deps.spawnRun = (_root, txn, _id, script) => {
    f.events.push(txn.phase);
    assert.equal(script, 'before.js');
    assert.equal(read(f.live, 'version'), 'old');
    assert.equal(read(txn.dataSnapshot, 'value'), 'original data');
    fs.writeFileSync(path.join(f.data, 'value'), 'pre-upgrade modified data');
    return { closed: Promise.resolve({ code: 1 }) };
  };
  await assert.rejects(commitComponentUpgrade(f.root, f.name, f.options, f.deps), /pre-upgrade hook failed/);
  assert.equal(read(f.live, 'version'), 'old');
  assert.equal(read(f.data, 'value'), 'original data');
  assert.deepEqual(f.events, ['stop', 'drain', 'pre_upgrade', 'stop', 'drain', 'reload']);
  assert.equal(fs.existsSync(f.marker), false);
});

test('failed probe without a lifecycle hook restores data and holds the marker until the gateway confirms', async t => {
  const f = fixture(t);
  f.options.serviceScript = 'service.js';
  f.deps.spawnRun = () => ({});
  f.deps.probe = () => {
    assert.equal(read(f.live, 'version'), 'new');
    fs.writeFileSync(path.join(f.data, 'value'), 'probe modified data');
    throw new Error('probe failed');
  };
  f.deps.reload = async () => ({ status: 503 });
  await assert.rejects(commitComponentUpgrade(f.root, f.name, f.options, f.deps), /recovery is pending/);
  assert.equal(read(f.live, 'version'), 'old');
  assert.equal(read(f.data, 'value'), 'original data');
  assert.throws(() => assertComponentAdmission(f.root, f.name), { code: 'UPGRADE_IN_PROGRESS' });
  f.deps.reload = async () => ({ status: 200 });
  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(fs.existsSync(f.marker), false);
  assert.equal(f.events.at(-1), 'start');
});

async function abandonedUpgrade(t, { recordVersions = true } = {}) {
  const f = fixture(t);
  f.options.serviceScript = 'service.js';
  if (recordVersions) {
    f.options.version = '2.0.0';
    fs.writeFileSync(path.join(f.root, '.zylos/components.json'), JSON.stringify({ demo: { version: '1.0.0' } }));
  }
  let orphan;
  f.deps.spawnRun = (_root, txn) => {
    orphan = { ...txn, bootId: 'obsolete', ownerPid: 55 };
    return {};
  };
  f.deps.probe = () => {
    fs.writeFileSync(path.join(f.data, 'value'), 'orphan modified data');
    throw new Error('probe failed');
  };
  f.deps.drain = async () => {
    if (orphan) throw new Error('unverifiable writer');
  };
  await assert.rejects(commitComponentUpgrade(f.root, f.name, f.options, f.deps), /recovery is pending/);
  fs.writeFileSync(f.marker, JSON.stringify(orphan));
  f.deps.drain = async () => assert.equal(read(f.live, 'version'), 'new');
  f.events.length = 0;
  return f;
}

const recoveryNotice = {
  name: 'demo', current: '1.0.0', latest: '2.0.0', code: 'UPGRADE_INTERRUPTED',
  rollback: 'succeeded', restoredVersion: '1.0.0',
};

test('a dead coordinator during probing drains, restores old code and sends the failure notice', async t => {
  const f = await abandonedUpgrade(t);
  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(read(f.live, 'version'), 'old');
  assert.equal(read(f.data, 'value'), 'original data');
  assert.equal(fs.existsSync(f.marker), false);
  assert.deepEqual(f.notices, [recoveryNotice]);
});

test('a second recovery pass does not repeat the notice and missing versions use question marks', async t => {
  const f = await abandonedUpgrade(t, { recordVersions: false });
  await recoverComponentUpgrades(f.root, f.deps);
  await recoverComponentUpgrades(f.root, f.deps);
  assert.deepEqual(f.notices, [{ ...recoveryNotice, current: '?', latest: '?', restoredVersion: '?' }]);
});

function captureRecoveryAlerts(f) {
  const alerts = [];
  f.deps.alert = message => alerts.push(message);
  f.deps.now = () => 0;
  return alerts;
}

const blockedAlert = (name, error) => 'Component upgrade recovery is blocked for ' + name + ': ' + error;

test('recovery retries a broken transaction on every scan and reminds after 24 hours', async t => {
  const f = fixture(t);
  fs.mkdirSync(path.dirname(f.marker), { mode: 0o700 });
  fs.writeFileSync(f.marker, JSON.stringify({ opId: f.options.opId }));
  const alerts = captureRecoveryAlerts(f);
  const alert = blockedAlert(f.name, 'Invalid component upgrade path stagingDir');
  let now = 0;
  let attempts = 0;
  f.deps.now = () => now;
  f.deps.admission = (_root, _name, run) => {
    attempts++;
    return run();
  };

  const dayMs = 86_400_000;
  const polls = [
    [0, 1],
    [5000, 1],
    [10_000, 1],
    [dayMs - 1, 1],
    [dayMs, 2],
    [dayMs + 5000, 2],
    [2 * dayMs - 1, 2],
    [2 * dayMs, 3],
  ];
  for (const [index, [time, count]] of polls.entries()) {
    now = time;
    await recoverComponentUpgrades(f.root, f.deps);
    assert.equal(attempts, index + 1, 'recovery attempts at ' + time + ' ms');
    assert.deepEqual(alerts, Array(count).fill(alert), 'alerts at ' + time + ' ms');
  }
});

test('a changed recovery error alerts immediately and repeats are suppressed', async t => {
  const f = await abandonedUpgrade(t);
  const alerts = captureRecoveryAlerts(f);
  const first = blockedAlert(f.name, 'first failure');
  const second = blockedAlert(f.name, 'second failure');
  let error = 'first failure';
  f.deps.drain = async () => { throw new Error(error); };

  await recoverComponentUpgrades(f.root, f.deps);
  assert.deepEqual(alerts, [first]);
  error = 'second failure';
  await recoverComponentUpgrades(f.root, f.deps);
  assert.deepEqual(alerts, [first, second]);
  await recoverComponentUpgrades(f.root, f.deps);
  assert.deepEqual(alerts, [first, second]);
});

test('successful recovery clears the alert for a later failure with the same error', async t => {
  const f = await abandonedUpgrade(t);
  const alerts = captureRecoveryAlerts(f);
  const marker = fs.readFileSync(f.marker);
  const drain = f.deps.drain;
  const alert = blockedAlert(f.name, 'unverifiable writer');
  const fail = async () => { throw new Error('unverifiable writer'); };
  f.deps.drain = fail;

  await recoverComponentUpgrades(f.root, f.deps);
  assert.deepEqual(alerts, [alert]);
  await recoverComponentUpgrades(f.root, f.deps);
  assert.deepEqual(alerts, [alert]);
  f.deps.drain = drain;
  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(fs.existsSync(f.marker), false);
  assert.equal(fs.existsSync(f.receipt), false);
  assert.deepEqual(alerts, [alert]);

  fs.writeFileSync(f.marker, marker);
  f.deps.drain = fail;
  await recoverComponentUpgrades(f.root, f.deps);
  assert.deepEqual(alerts, [alert, alert]);
});

test('an empty scan clears the alert after both recovery records disappear', async t => {
  const f = fixture(t);
  const alerts = captureRecoveryAlerts(f);
  const broken = JSON.stringify({ opId: f.options.opId });
  const alert = blockedAlert(f.name, 'Invalid component upgrade path stagingDir');
  fs.mkdirSync(path.dirname(f.marker), { mode: 0o700 });
  fs.writeFileSync(f.marker, broken);
  fs.writeFileSync(f.receipt, broken);

  await recoverComponentUpgrades(f.root, f.deps);
  assert.deepEqual(alerts, [alert]);
  await recoverComponentUpgrades(f.root, f.deps);
  assert.deepEqual(alerts, [alert]);
  fs.unlinkSync(f.marker);
  fs.unlinkSync(f.receipt);
  await recoverComponentUpgrades(f.root, f.deps);
  assert.deepEqual(alerts, [alert]);

  fs.writeFileSync(f.marker, broken);
  fs.writeFileSync(f.receipt, broken);
  await recoverComponentUpgrades(f.root, f.deps);
  assert.deepEqual(alerts, [alert, alert]);
});

test('two components with restart receipts each alert once for the same restart failure', async t => {
  const first = fixture(t);
  const second = fixture(t, 'other', first.root);
  const alerts = captureRecoveryAlerts(first);
  const starts = [];
  first.deps.startService = async (_root, _service, name) => {
    starts.push(name);
    throw new Error('PM2 unavailable');
  };
  first.deps.reconcile = async () => ({ success: true, action: 'skipped' });
  first.deps.spawnRun = () => ({});
  first.deps.probe = async () => {};
  for (const f of [first, second]) {
    f.options.serviceScript = 'service.js';
    assert.equal((await commitComponentUpgrade(f.root, f.name, f.options, first.deps)).status, 'restart_pending');
    assert.equal(fs.existsSync(f.marker), false);
    assert.equal(fs.existsSync(f.receipt), true);
  }
  alerts.length = 0;
  starts.length = 0;
  const expected = [first.name, second.name].map(name => blockedAlert(name, 'PM2 unavailable')).sort();

  for (let round = 0; round < 2; round++) {
    await recoverComponentUpgrades(first.root, first.deps);
    assert.deepEqual([...alerts].sort(), expected);
  }
  assert.deepEqual(starts.sort(), ['demo', 'demo', 'other', 'other']);
});

test('skipping a live transaction owner preserves the existing recovery alert', async t => {
  const f = await abandonedUpgrade(t);
  const alerts = captureRecoveryAlerts(f);
  const orphan = fs.readFileSync(f.marker);
  const { ownerPid } = JSON.parse(orphan);
  const alert = blockedAlert(f.name, 'unverifiable writer');
  let attempts = 0;
  f.deps.drain = async () => {
    attempts++;
    throw new Error('unverifiable writer');
  };

  f.deps.ownerIsLive = () => false;
  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(attempts, 1);
  assert.deepEqual(alerts, [alert]);

  // The first recovery claimed the record. Restore its foreign owner so the
  // next scan takes the live-owner branch.
  fs.writeFileSync(f.marker, orphan);
  f.deps.ownerIsLive = txn => txn.ownerPid === ownerPid;
  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(attempts, 1);
  assert.deepEqual(fs.readFileSync(f.marker), orphan);
  assert.deepEqual(alerts, [alert]);

  f.deps.ownerIsLive = () => false;
  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(attempts, 2);
  assert.deepEqual(alerts, [alert]);
});

test('skipping a live restart receipt owner preserves the existing recovery alert', async t => {
  const f = fixture(t);
  f.options.serviceScript = 'service.js';
  f.deps.reconcile = async () => ({ success: true, action: 'skipped' });
  f.deps.spawnRun = () => ({});
  f.deps.probe = async () => {};
  const error = 'PM2 unavailable';
  f.deps.startService = async () => { throw new Error(error); };
  assert.equal((await commitComponentUpgrade(f.root, f.name, f.options, f.deps)).status, 'restart_pending');
  assert.equal(fs.existsSync(f.marker), false);

  const alerts = captureRecoveryAlerts(f);
  const alert = blockedAlert(f.name, error);
  let now = 0;
  let starts = 0;
  f.deps.now = () => now;
  f.deps.startService = async () => {
    starts++;
    throw new Error(error);
  };
  f.deps.ownerIsLive = () => false;
  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(starts, 1);
  assert.deepEqual(alerts, [alert]);

  const ownerPid = process.pid + 1;
  const txn = JSON.parse(fs.readFileSync(f.receipt, 'utf8'));
  const receipt = JSON.stringify({ ...txn, ownerPid });
  fs.writeFileSync(f.receipt, receipt);
  f.deps.ownerIsLive = owner => owner.ownerPid === ownerPid;
  now += 5_000;
  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(starts, 1);
  assert.equal(fs.readFileSync(f.receipt, 'utf8'), receipt);
  assert.deepEqual(alerts, [alert]);

  f.deps.ownerIsLive = () => false;
  now += 5_000;
  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(starts, 2);
  assert.deepEqual(alerts, [alert]);
});

test('blocked rollback recovery emits only the existing alert and can notify after it succeeds', async t => {
  const f = await abandonedUpgrade(t);
  f.deps.drain = async () => { throw new Error('unverifiable writer'); };
  await recoverComponentUpgrades(f.root, f.deps);
  assert.deepEqual(f.notices, []);
  assert.deepEqual(f.events, ['stop', 'Component upgrade recovery is blocked for demo: unverifiable writer']);
  assert.equal(fs.existsSync(f.marker), true);
  f.deps.drain = async () => {};
  await recoverComponentUpgrades(f.root, f.deps);
  assert.deepEqual(f.notices, [recoveryNotice]);
});

test('recovery replays a rollback receipt if interrupted before the admission marker is removed', async t => {
  const f = await abandonedUpgrade(t);
  const unlink = fs.unlinkSync;
  const interrupted = t.mock.method(fs, 'unlinkSync', file => {
    if (file === f.marker) throw new Error('interrupted before removing admission marker');
    return unlink(file);
  });
  await recoverComponentUpgrades(f.root, f.deps);
  interrupted.mock.restore();
  assert.equal(fs.existsSync(f.marker), true);
  assert.equal(fs.existsSync(f.receipt), true);
  assert.deepEqual(f.notices, []);
  // The fixture's drain assertion still requires new code, so replaying the
  // rollback after publishing the receipt would fail here.
  await recoverComponentUpgrades(f.root, f.deps);
  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(fs.existsSync(f.marker), false);
  assert.equal(fs.existsSync(f.receipt), false);
  assert.deepEqual(f.notices, [recoveryNotice]);
});

test('an interruption after sending and before acknowledging can replay the notice once', async t => {
  const f = await abandonedUpgrade(t);
  f.deps.reconcile = () => { f.events.push('reconcile'); };
  const unlink = fs.unlinkSync;
  const interrupted = t.mock.method(fs, 'unlinkSync', file => {
    if (file === f.receipt) throw new Error('interrupted before acknowledging the notice');
    return unlink(file);
  });
  await recoverComponentUpgrades(f.root, f.deps);
  interrupted.mock.restore();
  assert.equal(fs.existsSync(f.marker), false);
  assert.equal(fs.existsSync(f.receipt), true);
  assert.deepEqual(f.notices, [recoveryNotice]);
  await recoverComponentUpgrades(f.root, f.deps);
  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(fs.existsSync(f.receipt), false);
  assert.deepEqual(f.notices, [recoveryNotice, recoveryNotice]);
  assert.deepEqual(f.events, ['stop', 'reload', 'reconcile', 'start']);
});

test('successful hook and probe hold admissions until ready, then launch the permanent service', async t => {
  const f = fixture(t);
  Object.assign(f.options, { preUpgrade: 'before.js', postUpgrade: 'hook.js', serviceScript: 'service.js' });
  f.deps.spawnRun = (root, txn, id, script, role) => {
    assert.equal(role, txn.phase === 'probing' ? 'service' : undefined);
    assert.equal(txn.runId, id);
    f.events.push(txn.phase);
    assert.throws(() => assertComponentAdmission(f.root, f.name), { code: 'UPGRADE_IN_PROGRESS' });
    if (txn.phase === 'pre_upgrade') {
      assert.equal(script, 'before.js');
      assert.equal(read(txn.stagingDir, 'version'), 'new');
      assert.equal(read(txn.liveDir, 'version'), 'old');
      assert.equal(read(txn.dataSnapshot, 'value'), 'original data');
      assertComponentAdmission(root, txn.name, txn.opId, { id, parentPid: process.pid });
    }
    return { closed: Promise.resolve({ code: 0 }) };
  };
  f.deps.probe = async () => { assert.equal(read(f.live, 'version'), 'new'); };
  f.deps.reconcile = (root, name) => {
    assert.equal(root, f.root);
    assert.equal(name, f.name);
    assert.equal(read(f.live, 'version'), 'new');
    assertComponentAdmission(root, name);
    f.events.push('reconcile');
    return { success: true, action: 'removed' };
  };
  assert.deepEqual(await commitComponentUpgrade(f.root, f.name, f.options, f.deps), {
    opId: f.options.opId, status: 'upgraded', caddy: { success: true, action: 'removed' },
  });
  assert.deepEqual(f.events, ['stop', 'drain', 'pre_upgrade', 'drain', 'post_upgrade', 'probing', 'drain', 'reconcile', 'start']);
  assert.equal(fs.existsSync(f.marker), false);
});

test('recovery leaves a live owner’s restart receipt alone until the owner exits', async t => {
  const f = fixture(t);
  f.options.serviceScript = 'service.js';
  f.deps.spawnRun = () => ({ closed: Promise.resolve({ code: 0 }) });
  f.deps.probe = async () => {};
  f.deps.reconcile = () => ({ success: true, action: 'removed' });
  f.deps.startService = async () => { throw new Error('Fixture restart failed'); };
  assert.deepEqual(await commitComponentUpgrade(f.root, f.name, f.options, f.deps), {
    opId: f.options.opId, status: 'restart_pending',
  });
  assert.equal(fs.existsSync(f.marker), false);
  const txn = JSON.parse(fs.readFileSync(f.receipt, 'utf8'));
  assert.equal(read(txn.previousDir, 'version'), 'old');
  txn.ownerPid = process.pid + 1;
  fs.writeFileSync(f.receipt, JSON.stringify(txn));

  f.events.length = 0;
  f.deps.startService = async () => { f.events.push('start'); };
  f.deps.ownerIsLive = owner => owner.ownerPid === txn.ownerPid;
  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(fs.existsSync(f.receipt), true);
  assert.equal(read(txn.previousDir, 'version'), 'old');
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.notices, []);

  f.deps.ownerIsLive = () => false;
  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(fs.existsSync(f.receipt), false);
  assert.equal(fs.existsSync(txn.previousDir), false);
  assert.deepEqual(f.events, ['start']);
  assert.deepEqual(f.notices, []);
});

test('upgrade runner receives the service role for the probe and helper roles for hooks', async t => {
  const f = fixture(t);
  Object.assign(f.options, { preUpgrade: 'before.js', postUpgrade: 'hook.js', serviceScript: 'service.js' });
  f.deps.probe = async (_root, _txn, _id, run) => {
    assert.deepEqual(await run.closed, { code: 0, signal: null });
  };
  f.deps.reconcile = () => ({ success: true, action: 'removed' });

  const runnerArgs = [];
  const spawn = t.mock.method(childProcess, 'spawn', (file, args) => {
    assert.equal(file, process.execPath);
    assert.equal(path.basename(args[0]), 'runner.js');
    const options = JSON.parse(args[1]);
    runnerArgs.push({ script: options.args[0], role: options.role });
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('exit', 0, null));
    return child;
  });
  syncBuiltinESMExports();
  try {
    await commitComponentUpgrade(f.root, f.name, f.options, f.deps);
  } finally {
    spawn.mock.restore();
    syncBuiltinESMExports();
  }

  assert.deepEqual(runnerArgs, [
    { script: '/zylos/component/before.js', role: 'helper' },
    { script: '/zylos/component/hook.js', role: 'helper' },
    { script: '/zylos/component/service.js', role: 'service' },
  ]);
});

test('probe grace starts only after the ready-fd record transitions to running', async () => {
  let time = 0;
  const txn = { name: 'demo', opId: 'op' };
  const run = { child: { pid: 40 } };
  await waitForUpgradeProbe('/ignored', txn, 'id', run, {
    probeGraceMs: 400, probeTimeoutMs: 2000, now: () => time, wait: async milliseconds => { time += milliseconds; },
    readRun: async () => ({
      target: 'component:demo', opId: 'op', runnerPid: 40, state: time < 500 ? 'admitted' : 'running',
    }),
    verify: async () => ({ runner: 'verified' }),
  });
  assert.equal(time, 900);
});

function recordFixture(t, state, bootId = 'boot') {
  const f = fixture(t);
  const id = 'older-run';
  const record = {
    id, kind: 'component', target: 'component:' + f.name, state, bootId,
    runnerPid: 300, pgid: 300, runnerPidStartTime: '111',
    childPid: state === 'running' ? 301 : null, childPidStartTime: state === 'running' ? '112' : null,
    innerPid: state === 'running' ? 302 : null, innerPidStartTime: state === 'running' ? '113' : null,
    socketDir: sandboxSocketDir(f.root, id), profileHash: 'a'.repeat(64), startedAt: new Date().toISOString(), lastError: null,
  };
  writeSandboxRun(f.root, record, { create: true });
  return { ...f, record };
}

const exited = { pgid: null, runner: 'exited', child: 'exited', inner: 'exited' };

test('admitted wrapper with exited runner blocks draining even without known bindings', async t => {
  const f = recordFixture(t, 'admitted');
  await assert.rejects(drainComponentRuns(f.root, f.name, {
    boot: () => 'boot', verify: async () => exited, bindings: async () => false,
    kill: () => assert.fail('unverified group'), release: () => assert.fail('must retain record'),
  }), { code: 'UPGRADE_DRAIN_UNVERIFIABLE' });
});

test('running record whose runner exited only signals verified individual processes', async t => {
  const f = recordFixture(t, 'running');
  let time = 0;
  const signals = [];
  const released = [];
  await drainComponentRuns(f.root, f.name, {
    boot: () => 'boot', now: () => time, wait: async ms => { time += ms; }, graceMs: 0,
    verify: async () => ({ ...exited, child: signals.length ? 'exited' : 'verified' }),
    bindings: async () => false,
    kill: (pid, signal) => signals.push([pid, signal]), release: record => released.push(record.id),
  });
  assert.deepEqual(signals, [[301, 'SIGKILL']]);
  assert.deepEqual(released, [f.record.id]);
});

test('previous-boot records are removed without consulting process IDs', async t => {
  const f = recordFixture(t, 'admitted', 'old-boot');
  const released = [];
  await drainComponentRuns(f.root, f.name, {
    boot: () => 'boot', verify: () => assert.fail('stale process IDs'), kill: () => assert.fail('stale process IDs'),
    release: record => released.push(record.id),
  });
  assert.deepEqual(released, [f.record.id]);
});

test('committed upgrade reports entry write failure and restart recovery rebuilds entries', async t => {
  const f = fixture(t);
  const registry = path.join(f.root, '.zylos/components.json');
  const registration = { version: '1.0.0', enabled: true, repo: 'example/demo' };
  const other = path.join(f.root, '.claude/skills/other');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'SKILL.md'), '---\nname: other\n---\n');
  fs.writeFileSync(path.join(f.live, 'SKILL.md'), '---\nname: demo\n---\n');
  fs.writeFileSync(path.join(f.staged, 'SKILL.md'), '---\nbin: {demo-cli: version}\n---\n');
  fs.writeFileSync(registry, JSON.stringify({ demo: registration, other: { version: '9' } }));
  Object.assign(f.options, {
    version: '1.1.0',
    source: { type: 'github-release', repo: 'example/demo', ref: '1.1.0', refType: 'tag' },
    downloadResult: { ref: 'v1.1.0', commit: 'abc123' },
    serviceScript: 'service.js',
  });
  f.deps.spawnRun = () => ({});
  f.deps.probe = async () => {
    await recoverComponentUpgrades(f.root, f.deps);
    assert.equal(read(f.live, 'version'), 'new');
    assert.equal(fs.existsSync(f.marker), true);
  };
  f.deps.startService = async () => { throw new Error('PM2 unavailable'); };
  const entry = path.join(f.root, 'bin/demo-cli');
  const renameSync = fs.renameSync;
  const rename = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === entry) throw Object.assign(new Error('entry write failed'), { code: 'ENOSPC' });
    return renameSync(from, to);
  });
  const committed = await commitComponentUpgrade(f.root, f.name, f.options, f.deps);
  rename.mock.restore();
  assert.equal(committed.status, 'restart_pending');
  assert.equal(committed.commandEntryError?.code, 'BIN_ENTRY_UPDATE_FAILED');
  assert.deepEqual(committed.commandEntryError.commands, ['demo-cli']);
  assert.equal(fs.existsSync(entry), false);
  assert.equal(fs.existsSync(f.marker), false);
  const receipt = path.join(path.dirname(f.marker), 'demo.restart');
  assert.equal(fs.existsSync(receipt), true);
  f.deps.startService = async () => { f.events.push('start'); };
  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(fs.existsSync(receipt), false);
  assert.match(fs.readFileSync(entry, 'utf8'), /--declared demo -- demo-cli/);
  assert.deepEqual(f.notices, []);
  assert.equal(f.events.at(-1), 'start');
  const installed = JSON.parse(fs.readFileSync(registry, 'utf8'));
  assert.deepEqual(installed, {
    demo: {
      ...registration, version: '1.1.0', commandBins: { 'demo-cli': 'version' },
      source: { type: 'github-release', repo: 'example/demo', ref: 'v1.1.0', refType: 'tag', commit: 'abc123' },
    },
    other: { version: '9' },
  });
});

test('gateway recovery reuses an available service environment and falls back only when it is absent', async t => {
  for (const state of ['old runner', 'new runner', 'absent', 'read failed']) {
    await t.test(state, async t => {
      const f = fixture(t);
      Object.assign(f.options, { serviceScript: 'service.js' });
      let captured;
      Object.assign(f.deps, {
        spawnRun: () => ({}), probe: async () => {},
        findService: async (_root, name) => ({
          name, pid: 20, pm2_env: { DEPLOYED: 'before-upgrade', env: {} },
        }),
        startService: async (_root, _service, _name, env) => {
          captured = env.DEPLOYED;
          throw new Error('Interrupted before receipt cleanup');
        },
      });
      assert.equal((await commitComponentUpgrade(f.root, f.name, f.options, f.deps)).status, 'restart_pending');
      assert.equal(captured, 'before-upgrade');
      assert.equal(fs.readFileSync(f.receipt, 'utf8').includes('DEPLOYED'), false);
      let started;
      const log = [];
      if (state === 'absent') {
        for (const [key, value] of Object.entries({ GATEWAY_ONLY: '1', ZYLOS_SYSTEM_SEND: 'stale' })) {
          const previous = process.env[key];
          process.env[key] = value;
          t.after(() => {
            if (previous === undefined) delete process.env[key];
            else process.env[key] = previous;
          });
        }
      }
      const runnerRow = { name: 'zylos-' + f.name, pm2_env: {
        args: ['/fixture/cli/lib/sandbox/runner.js', JSON.stringify({ name: f.name, root: f.root, role: 'service' })],
        DEPLOYED: 'new runner', ZYLOS_COMPONENT: 'stale',
      } };
      await recoverComponentUpgrades(f.root, {
        ...f.deps,
        findService: async (root, name, component, _run, options) => {
          if (state === 'read failed') throw Error('Could not read PM2 process list');
          if (state === 'absent') return;
          if (state === 'new runner') {
            return findService(root, name, component, async (_root, command) => {
              assert.equal(command, 'jlist');
              return { stdout: JSON.stringify([runnerRow]) };
            }, options);
          }
          const env = { DEPLOYED: state, ZYLOS_COMPONENT: 'stale' };
          return { name, pm2_env: { ...env, env } };
        },
        startService: async (_root, _service, _name, env) => { started = env; },
        log: line => log.push(line),
      });
      assert.equal(fs.existsSync(f.receipt), state === 'read failed');
      if (state === 'read failed') {
        assert.equal(started, undefined);
        assert.match(f.events.at(-1), /Could not read PM2 process list/);
      } else if (state === 'absent') {
        assert.equal(started.GATEWAY_ONLY, '1');
        assert.equal(started.ZYLOS_SYSTEM_SEND, undefined);
      } else {
        assert.equal(started.DEPLOYED, state);
        assert.equal(started.ZYLOS_COMPONENT, undefined);
      }
      assert.equal(log.some(line => line.includes('PM2 service record is missing')), state === 'absent');
    });
  }
});

test('a committed restart receipt takes precedence over a leftover admission marker', async t => {
  const f = fixture(t);
  const unlink = fs.unlinkSync;
  const interrupted = t.mock.method(fs, 'unlinkSync', file => {
    if (file === f.marker) throw new Error('interrupted before removing admission marker');
    return unlink(file);
  });
  await assert.rejects(commitComponentUpgrade(f.root, f.name, f.options, f.deps), /interrupted/);
  interrupted.mock.restore();
  assert.equal(fs.existsSync(f.marker), true);
  assert.equal(fs.existsSync(f.receipt), true);
  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(read(f.live, 'version'), 'new');
  assert.equal(fs.existsSync(f.marker), false);
  assert.equal(fs.existsSync(f.receipt), false);
  assert.deepEqual(f.notices, []);
});

function switchWithHostCommands(t) {
  const f = fixture(t);
  const bin = path.join(f.root, 'bin');
  fs.mkdirSync(bin);
  const owned = path.join(bin, 'owned-command');
  const foreign = path.join(bin, 'foreign-command');
  const declaration = '---\nbin:\n  owned-command: version\n---\n';
  fs.writeFileSync(path.join(f.live, 'SKILL.md'), declaration);
  fs.writeFileSync(path.join(f.staged, 'SKILL.md'), declaration);
  fs.symlinkSync(path.join(f.live, 'version'), owned);
  fs.symlinkSync(path.join(f.root, '.claude/skills/another/version'), foreign);
  const registry = path.join(f.root, '.zylos/components.json');
  const original = { demo: { version: '1.0.0', bin: { 'owned-command': owned, 'foreign-command': foreign } } };
  fs.writeFileSync(registry, JSON.stringify(original));
  Object.assign(f.options, { kind: 'switch', previousServiceName: null });
  return { ...f, owned, foreign, registry, original };
}

test('switching to Sandbox converts legacy owned links and preserves unrelated links', async t => {
  const f = switchWithHostCommands(t);
  await commitComponentUpgrade(f.root, f.name, f.options, f.deps);
  assert.match(fs.readFileSync(f.owned, 'utf8'), /exec zylos component exec --declared demo -- owned-command/);
  assert.equal(fs.lstatSync(f.foreign).isSymbolicLink(), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.registry)), f.original);
});

test('Host-to-Sandbox switch and its rollback retain the environment captured before deleting Host', async t => {
  for (const rollback of [false, true]) {
    await t.test(rollback ? 'rollback to Host' : 'start sandbox runner', async t => {
      const f = switchWithHostCommands(t);
      const service = 'zylos-demo';
      Object.assign(f.options, { previousServiceName: service, serviceName: service, serviceScript: 'service.js' });
      f.options.targetProfile = { ...f.profile, autoUpgrade: false };
      const inputEnv = { DEPLOYED: 'host', ZYLOS_COMPONENT: 'old', OPENAI_TEST: 'synthetic' };
      const oldCallerValue = process.env.UPGRADE_CALLER_ONLY;
      process.env.UPGRADE_CALLER_ONLY = 'synthetic';
      t.after(() => {
        if (oldCallerValue === undefined) delete process.env.UPGRADE_CALLER_ONLY;
        else process.env.UPGRADE_CALLER_ONLY = oldCallerValue;
      });
      const pm2 = path.join(f.root, 'pm2-fixture');
      const startedFile = path.join(f.root, 'start.json');
      const deletedFile = path.join(f.root, 'deleted');
      const hostRow = {
        name: service, pid: 20,
        pm2_env: { status: 'online', ZYLOS_COMPONENT: f.name },
      };
      const originalRow = { ...hostRow, pm2_env: {
        ...hostRow.pm2_env, ...inputEnv, pm_exec_path: path.join(f.live, 'service.js'),
      } };
      // Stop at the sandbox launch boundary so this fixture needs no live runner.
      fs.writeFileSync(pm2, `#!${process.execPath}
const fs = require('node:fs');
const started = ${JSON.stringify(startedFile)};
const deleted = ${JSON.stringify(deletedFile)};
const args = process.argv.slice(2);
if (args[0] === 'jlist') {
  const original = ${JSON.stringify([originalRow])};
  const replacement = ${JSON.stringify([hostRow])};
  console.log(JSON.stringify(fs.existsSync(started) ? replacement : fs.existsSync(deleted) ? [] : original));
} else if (args[0] === 'delete') {
  fs.writeFileSync(deleted, '', { flag: 'wx' });
} else if (args[0] === 'start') {
  if (!fs.existsSync(deleted)) throw Error('Host registration was not deleted');
  const { DEPLOYED, ZYLOS_COMPONENT, OPENAI_TEST, UPGRADE_CALLER_ONLY } = process.env;
  fs.writeFileSync(started, JSON.stringify({ args, DEPLOYED, ZYLOS_COMPONENT, OPENAI_TEST, UPGRADE_CALLER_ONLY }), { flag: 'wx' });
  if (!${rollback}) process.exitCode = 1;
} else if (args[0] === 'save' && args[1] === '--force' && ${rollback}) {
  console.error('Interrupted after deleting the Host record');
  process.exitCode = 1;
} else if (args[0] !== 'save' && args[0] !== 'stop') {
  process.exitCode = 2;
}
`, { mode: 0o700 });
      selectPm2Fixture(pm2);
      t.after(() => selectPm2Fixture(path.join(f.root, 'missing-pm2')));
      f.deps.spawnRun = () => ({});
      f.deps.probe = async () => {};
      delete f.deps.findService;
      delete f.deps.stopService;
      delete f.deps.startService;

      const result = commitComponentUpgrade(f.root, f.name, f.options, f.deps);
      if (rollback) await assert.rejects(result, /Interrupted after deleting the Host record/);
      else assert.equal((await result).status, 'restart_pending');
      const started = JSON.parse(fs.readFileSync(startedFile, 'utf8'));
      assert.deepEqual(started.args, ['start', path.join(f.root, 'pm2/ecosystem.config.cjs'), '--only', service, '--update-env']);
      assert.equal(started.DEPLOYED, 'host');
      assert.equal(started.ZYLOS_COMPONENT, undefined);
      assert.equal(started.OPENAI_TEST, rollback ? undefined : 'synthetic');
      assert.equal(started.UPGRADE_CALLER_ONLY, undefined);
    });
  }
});

test('a failure during registry publication rolls the switch back and rebuilds the Host entry', async t => {
  const f = switchWithHostCommands(t);
  let injected = false;
  f.deps.admission = (_root, _name, operation) => {
    const publishing = fs.existsSync(f.marker) && JSON.parse(fs.readFileSync(f.marker)).phase === 'publishing';
    const result = operation();
    if (!injected && publishing) {
      injected = true;
      throw new Error('publishing failed');
    }
    return result;
  };
  await assert.rejects(commitComponentUpgrade(f.root, f.name, f.options, f.deps), /publishing failed/);
  assert.match(fs.readFileSync(f.owned, 'utf8'), /exec zylos component exec --declared demo -- owned-command/);
  assert.equal(read(f.live, 'version'), 'old');
  assert.deepEqual(JSON.parse(fs.readFileSync(f.registry)), f.original);
  assert.equal(fs.existsSync(f.marker), false);
});

async function failedHostRollbackRestart(t, wallNow = Date.now) {
  const f = switchWithHostCommands(t);
  const service = 'zylos-demo';
  Object.assign(f.options, {
    previousServiceName: service, serviceName: service, serviceScript: 'service.js',
    targetProfile: { ...f.profile, autoUpgrade: false },
  });
  Object.assign(f.deps, {
    findService: async () => ({ name: service, pid: 20, pm2_env: { status: 'online', DEPLOYED: 'host' } }),
    spawnRun: () => ({}), probe: async () => {}, wallNow, log: () => {},
    deleteHostService: async () => { throw Error('Interrupted after deleting Host'); },
    startHostService: async () => { throw Error('Interrupted before restarting Host'); },
  });
  await assert.rejects(commitComponentUpgrade(f.root, f.name, f.options, f.deps), /recovery is pending/);
  return { f, service };
}

test('gateway recovery leaves a Host rollback pending when PM2 holds a sandbox runner', async t => {
  const { f, service } = await failedHostRollbackRestart(t);
  const receipt = fs.readFileSync(f.receipt, 'utf8');
  const row = { name: service, pm2_env: {
    args: ['/fixture/cli/lib/sandbox/runner.js', JSON.stringify({ name: f.name, root: f.root, role: 'service' })],
  } };
  const calls = [];
  await recoverComponentUpgrades(f.root, {
    ...f.deps,
    findService: (root, serviceName, component, _run, options) =>
      findService(root, serviceName, component, async (_root, command) => {
        calls.push(command);
        return { stdout: JSON.stringify([row]) };
      }, options),
    startHostService: async () => { calls.push('start Host'); },
    startService: async () => { calls.push('start sandbox'); },
  });
  assert.deepEqual(calls, ['jlist']);
  assert.match(f.events.at(-1), /PM2 service name belongs to another process/);
  assert.equal(fs.readFileSync(f.receipt, 'utf8'), receipt);
});

test('interrupted publishing rebuilds Host entries and restores registration during recovery', async t => {
  const f = switchWithHostCommands(t);
  const baselineAdmission = f.deps.admission ?? ((_root, _name, operation) => operation());
  let interrupted;
  f.deps.admission = (root, name, operation) => baselineAdmission(root, name, () => {
    if (interrupted) throw new Error('coordinator interrupted');
    const publishing = fs.existsSync(f.marker) && JSON.parse(fs.readFileSync(f.marker)).phase === 'publishing';
    const result = operation();
    if (publishing) {
      interrupted = JSON.parse(fs.readFileSync(f.marker));
      assert.equal(interrupted.phase, 'publishing');
      throw new Error('coordinator interrupted');
    }
    return result;
  });
  await assert.rejects(commitComponentUpgrade(f.root, f.name, f.options, f.deps), /recovery is pending/);
  assert.equal(fs.lstatSync(f.owned).isSymbolicLink(), true);
  assert.equal(read(f.live, 'version'), 'new');
  f.deps.admission = baselineAdmission;
  await recoverComponentUpgrades(f.root, f.deps);
  assert.match(fs.readFileSync(f.owned, 'utf8'), /exec zylos component exec --declared demo -- owned-command/);
  assert.equal(read(f.live, 'version'), 'old');
  assert.equal(fs.lstatSync(f.foreign).isSymbolicLink(), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.registry)), f.original);
  assert.equal(fs.existsSync(f.marker), false);
});

const firstFailure = 1_800_000_000_000;
const deadline = firstFailure + 600_000;
const restartError = new Error('PM2 restart failed');
const readReceipt = f => JSON.parse(fs.readFileSync(f.receipt, 'utf8'));
const abandonmentAlerts = f => f.events.filter(event => event.includes('Restart retries have stopped'));

async function failedRestart(t, overrides = {}) {
  const f = fixture(t);
  f.options.serviceScript = 'service.js';
  f.wallTime = firstFailure;
  Object.assign(f.deps, {
    spawnRun: () => ({}), probe: async () => {},
    reconcile: async () => ({ success: true, action: 'skipped' }),
    wallNow: () => f.wallTime,
    startService: async () => { f.events.push('restart failed'); throw restartError; },
    ...overrides,
  });
  if (overrides.alert === undefined && overrides.notify) delete f.deps.alert;
  const stop = f.deps.stopService;
  f.deps.stopService = async (...args) => {
    // Commit stops the old service before publishing the restart receipt.
    if (fs.existsSync(f.receipt)) f.events.push('stop after restart failure');
    await stop(...args);
  };
  f.result = await commitComponentUpgrade(f.root, f.name, f.options, f.deps);
  return f;
}

async function coreUpgradeAt(f) {
  const input = {
    schemaVersion: 1, fromVersion: '0.9.3', zylosDir: f.root,
    installedRoot: path.join(f.root, 'installed'), tempDir: path.join(f.root, 'target'),
  };
  let began = false;
  const result = await runUpgradeEntry(input, {
    maintenance: { discover: () => ({ candidates: [], diagnostics: [], marker: null }) },
    inspect: () => ({ zylosDir: f.root }),
    resolveNpm: () => '/fixture/npm-cli.js',
    validateNpmPrefix: () => {},
    begin: () => { began = true; throw new Error('Reached begin'); },
  });
  return { began, result };
}

test('restart retries through 9:59 and abandons after a failed attempt at 10:00', async t => {
  const f = await failedRestart(t);
  assert.equal(f.result.status, 'restart_pending');
  assert.equal(readReceipt(f).restartFailedAt, firstFailure);
  assert.equal(f.events.filter(event => event === 'restart failed').length, 1);
  assert.ok(!f.events.includes('stop after restart failure'));
  const { previousDir, profileBackup } = readReceipt(f);
  assert.ok(fs.existsSync(previousDir));
  assert.ok(fs.existsSync(profileBackup));
  await assert.rejects(commitComponentUpgrade(f.root, f.name, f.options, f.deps), /upgrade restart is pending/);

  f.events.length = 0;
  const firstReceipt = fs.readFileSync(f.receipt, 'utf8');
  f.wallTime = deadline - 1_000;
  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(f.events.filter(event => event === 'restart failed').length, 1);
  assert.equal(fs.readFileSync(f.receipt, 'utf8'), firstReceipt);
  assert.ok(!f.events.includes('stop after restart failure'));
  assert.deepEqual(abandonmentAlerts(f), []);
  const blocked = await coreUpgradeAt(f);
  assert.equal(blocked.result.code, 'COMPONENT_OPERATION_IN_PROGRESS');
  assert.equal(blocked.began, false);

  f.events.length = 0;
  const { renameSync, unlinkSync } = fs;
  t.mock.method(fs, 'renameSync', (from, to) => {
    const result = renameSync(from, to);
    if (to === f.receipt) {
      assert.equal(readReceipt(f).restartService, null);
      assert.equal(readReceipt(f).restartAbandonedAt, deadline);
      f.events.push('receipt rewritten');
    }
    return result;
  });
  t.mock.method(fs, 'unlinkSync', file => {
    const result = unlinkSync(file);
    if (file === profileBackup) f.events.push('cleanup');
    if (file === f.receipt) f.events.push('receipt deleted');
    return result;
  });
  f.wallTime = deadline;
  await recoverComponentUpgrades(f.root, f.deps);
  const [alert] = abandonmentAlerts(f);
  assert.match(alert, /service for component demo \(zylos-demo\).*10 minutes/);
  assert.match(alert, /The service is stopped/);
  assert.match(alert, /Once cleanup finishes, you can retry Core and component upgrades/);
  assert.match(alert, /Ask your agent to check the service logs and upgrade the component to a fixed version, then start the service again/);
  assert.deepEqual(f.events, [
    'restart failed', 'stop after restart failure', 'stop', alert, 'receipt rewritten', 'cleanup', 'receipt deleted',
  ]);
  assert.ok(!fs.existsSync(f.receipt));
  assert.ok(!fs.existsSync(previousDir));
  assert.ok(!fs.existsSync(profileBackup));
  assert.equal((await coreUpgradeAt(f)).began, true);

  fs.mkdirSync(f.staged);
  f.options.checkEligibility = () => { throw new Error('Reached eligibility gate'); };
  await assert.rejects(commitComponentUpgrade(f.root, f.name, f.options, f.deps), /Reached eligibility gate/);
});

test('only restart abandonment reaches the configured owner when operational alerts are off', async t => {
  const deliveries = [], results = [];
  const f = await failedRestart(t, {
    notify: (message, options) => {
      const result = notifyOwner(message, {
        ...options,
        readConfig: () => ({ alert_target: 'fixture:owner', ops_alerts: false }),
        sendAlert: async (target, message) => { deliveries.push({ target, message }); return true; },
      });
      results.push(result);
      return result;
    },
    log() {},
  });
  assert.equal(f.result.status, 'restart_pending');
  f.wallTime = deadline - 1_000;
  await recoverComponentUpgrades(f.root, f.deps);
  assert.deepEqual(await Promise.all(results), [OPS_NOTICE_OFF, OPS_NOTICE_OFF]);
  assert.deepEqual(deliveries, []);

  f.wallTime = deadline;
  await recoverComponentUpgrades(f.root, f.deps);
  assert.deepEqual(await Promise.all(results), [OPS_NOTICE_OFF, OPS_NOTICE_OFF, true]);
  assert.deepEqual(deliveries.map(({ target }) => target), [{ channel: 'fixture', endpoint: 'owner' }]);
  assert.match(deliveries[0].message, /Restart retries have stopped/);
});

test('restart succeeds at 10:00 without abandoning', async t => {
  const f = await failedRestart(t);
  assert.equal(f.result.status, 'restart_pending');
  f.events.length = 0;
  f.wallTime = deadline;
  f.deps.startService = async () => { f.events.push('restart succeeded'); };
  await recoverComponentUpgrades(f.root, f.deps);
  assert.deepEqual(f.events, ['restart succeeded']);
  assert.ok(!fs.existsSync(f.receipt));
});

test('restart recovery with a new deps object uses the recorded first failure time', async t => {
  const f = await failedRestart(t);
  let recoveryTime = deadline - 1_000;
  const deps = { ...f.deps, wallNow: () => recoveryTime };
  f.events.length = 0;
  await recoverComponentUpgrades(f.root, deps);
  assert.equal(readReceipt(f).restartFailedAt, firstFailure);
  assert.ok(!f.events.includes('stop after restart failure'));
  assert.deepEqual(abandonmentAlerts(f), []);
  recoveryTime = deadline;
  await recoverComponentUpgrades(f.root, deps);
  assert.equal(f.events.filter(event => event === 'restart failed').length, 2);
  assert.equal(f.events.filter(event => event === 'stop after restart failure').length, 1);
  assert.equal(abandonmentAlerts(f).length, 1);
  assert.ok(!fs.existsSync(f.receipt));
});

test('restart abandonment clears the receipt when stopping the service fails', async t => {
  const f = await failedRestart(t);
  f.wallTime = deadline;
  f.deps.stopService = async () => { throw new Error('PM2 refused stop'); };
  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(abandonmentAlerts(f).length, 1);
  assert.match(abandonmentAlerts(f)[0], /The service could not be stopped. Ask your agent to first confirm whether it is still running/);
  assert.ok(!fs.existsSync(f.receipt));
});

test('restart abandonment tolerates a missing PM2 service entry', async t => {
  const f = await failedRestart(t);
  const pm2 = path.join(f.root, 'fixture-pm2.mjs');
  const calls = path.join(f.root, 'pm2-calls');
  fs.writeFileSync(pm2, [
    '#!' + process.execPath,
    'import fs from "node:fs";',
    'fs.appendFileSync(' + JSON.stringify(calls) + ', process.argv[2] + "\\n");',
    'if (process.argv[2] === "jlist") console.log("[]"); else process.exitCode = 2;',
  ].join('\n'), { mode: 0o700 });
  selectPm2Fixture(pm2);
  t.after(() => selectPm2Fixture(path.join(f.root, 'missing-pm2')));
  delete f.deps.findService;
  delete f.deps.stopService;
  f.wallTime = deadline;

  await recoverComponentUpgrades(f.root, f.deps);
  assert.doesNotMatch(fs.readFileSync(calls, 'utf8'), /^stop$/m);
  assert.equal(abandonmentAlerts(f).length, 1);
  assert.match(abandonmentAlerts(f)[0], /The service is stopped/);
  assert.ok(!fs.existsSync(f.receipt));
});

test('a first failure timestamp write error preserves the restart error and starts a fresh interval', async t => {
  const { renameSync } = fs;
  const rename = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to.endsWith('.restart') && Object.hasOwn(JSON.parse(fs.readFileSync(from)), 'restartFailedAt')) {
      throw new Error('injected failure before rename');
    }
    return renameSync(from, to);
  });
  const logs = [];
  const f = await failedRestart(t, { log: message => logs.push(message) });
  rename.mock.restore();
  assert.equal(f.result.status, 'restart_pending');
  assert.match(f.events.at(-1), /restart or cleanup is pending.*PM2 restart failed/);
  assert.match(logs.at(-1), /Could not record the first restart failure.*injected failure before rename/);
  assert.ok(!Object.hasOwn(readReceipt(f), 'restartFailedAt'));

  f.wallTime = deadline;
  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(readReceipt(f).restartFailedAt, deadline);
  f.wallTime = deadline + 599_000;
  await recoverComponentUpgrades(f.root, f.deps);
  assert.ok(fs.existsSync(f.receipt));
  assert.ok(!f.events.includes('stop after restart failure'));
  f.wallTime = deadline + 600_000;
  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(abandonmentAlerts(f).length, 1);
  assert.ok(!fs.existsSync(f.receipt));
});

test('a failed abandonment write retries the stop and alert while the original receipt remains', async t => {
  const f = await failedRestart(t);
  const original = fs.readFileSync(f.receipt, 'utf8');
  const { renameSync } = fs;
  const rename = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === f.receipt) throw new Error('injected abandonment failure before rename');
    return renameSync(from, to);
  });
  f.wallTime = deadline;
  await recoverComponentUpgrades(f.root, f.deps);
  rename.mock.restore();
  assert.equal(fs.readFileSync(f.receipt, 'utf8'), original);
  assert.equal(abandonmentAlerts(f).length, 1);
  assert.equal(f.events.filter(event => event === 'stop after restart failure').length, 1);
  assert.match(f.events.at(-1), /injected abandonment failure before rename/);

  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(abandonmentAlerts(f).length, 2);
  assert.equal(f.events.filter(event => event === 'stop after restart failure').length, 2);
  assert.ok(!fs.existsSync(f.receipt));
});

test('cleanup failure after abandonment retries only cleanup', async t => {
  const f = await failedRestart(t);
  const { previousDir } = readReceipt(f);
  const { rmdirSync } = fs;
  const remove = t.mock.method(fs, 'rmdirSync', file => {
    if (file === previousDir) throw new Error('injected cleanup failure');
    return rmdirSync(file);
  });
  f.wallTime = deadline;
  await recoverComponentUpgrades(f.root, f.deps);
  remove.mock.restore();
  assert.equal(readReceipt(f).restartService, null);
  assert.equal(readReceipt(f).restartAbandonedAt, deadline);
  assert.equal(abandonmentAlerts(f).length, 1);
  assert.match((await coreUpgradeAt(f)).result.error, /sandbox upgrade cleanup pending/);

  f.events.length = 0;
  await recoverComponentUpgrades(f.root, f.deps);
  assert.deepEqual(f.events, []);
  assert.ok(!fs.existsSync(f.receipt));
  assert.ok(!fs.existsSync(previousDir));
});

test('abandoning a rollback restart persists the null service through a notice retry', async t => {
  const f = await abandonedUpgrade(t);
  let now = firstFailure;
  let starts = 0;
  let notices = 0;
  Object.assign(f.deps, {
    wallNow: () => now,
    startService: async () => { starts++; throw restartError; },
    notifyFailure: async notice => {
      assert.equal(readReceipt(f).rollbackNotice, 'ready');
      assert.equal(readReceipt(f).restartService, null);
      assert.equal(readReceipt(f).restartAbandonedAt, deadline);
      assert.ok(!fs.existsSync(readReceipt(f).profileBackup));
      assert.deepEqual(notice, recoveryNotice);
      if (++notices === 1) throw new Error('notice delivery failed');
    },
  });
  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(readReceipt(f).rollbackNotice, 'pending');
  assert.equal(readReceipt(f).restartFailedAt, firstFailure);
  assert.equal(notices, 0);

  now = deadline;
  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(starts, 2);
  assert.equal(notices, 1);
  assert.equal(readReceipt(f).rollbackNotice, 'ready');
  assert.equal(abandonmentAlerts(f).length, 1);

  f.events.length = 0;
  await recoverComponentUpgrades(f.root, f.deps);
  assert.deepEqual(f.events, []);
  assert.equal(starts, 2);
  assert.equal(notices, 2);
  assert.ok(!fs.existsSync(f.receipt));
});

test('a PM2 query failure counts toward the Host rollback restart deadline', async t => {
  let now = firstFailure;
  const { renameSync } = fs;
  const rename = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to.endsWith('.restart') && Object.hasOwn(JSON.parse(fs.readFileSync(from)), 'restartFailedAt')) {
      throw new Error('injected failure before rename');
    }
    return renameSync(from, to);
  });
  const { f } = await failedHostRollbackRestart(t, () => now);
  rename.mock.restore();
  assert.ok(!Object.hasOwn(readReceipt(f), 'restartFailedAt'));
  f.events.length = 0;
  let queries = 0;
  f.deps.findService = async () => { queries++; throw new Error('PM2 query failed'); };
  f.deps.startHostService = async () => { f.events.push('unexpected Host restart'); };

  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(readReceipt(f).restartFailedAt, firstFailure);
  assert.match(f.events.at(-1), /PM2 query failed/);
  now = deadline - 1_000;
  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(readReceipt(f).restartFailedAt, firstFailure);
  assert.deepEqual(abandonmentAlerts(f), []);
  assert.ok(!f.events.includes('stop'));

  now = deadline;
  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(queries, 3);
  assert.ok(!f.events.includes('unexpected Host restart'));
  assert.equal(f.events.filter(event => event === 'stop').length, 1);
  assert.equal(abandonmentAlerts(f).length, 1);
  assert.ok(!fs.existsSync(f.receipt));
});

test('a failed Host rollback restart stops the service with Host ownership checks', async t => {
  let now = firstFailure;
  const { f, service } = await failedHostRollbackRestart(t, () => now);
  assert.equal(readReceipt(f).restartFailedAt, firstFailure);
  now = deadline;
  const stops = [];
  let attempts = 0;
  f.deps.stopService = async (...args) => stops.push(args);
  f.deps.startHostService = async () => { attempts++; throw restartError; };

  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(attempts, 1);
  assert.deepEqual(stops, [[f.root, service, f.name, { host: true }]]);
  assert.equal(abandonmentAlerts(f).length, 1);
  assert.ok(!fs.existsSync(f.receipt));
});

test('restart receipt recovery reconciles committed schedules and keeps the rolled-back schedules', async t => {
  const { reconcileComponentSchedules, withScheduleDatabase } = await import('../component-schedule-tasks.js');
  for (const rollback of [false, true]) {
    const f = fixture(t);
    const registry = path.join(f.root, '.zylos/components.json');
    fs.writeFileSync(registry, JSON.stringify({ demo: { version: '1' } }));
    f.options.version = '2';
    const writeDeclaration = (dir, id) => fs.writeFileSync(path.join(dir, 'SKILL.md'),
      `---\nbin: { rollup: version }\nschedules:\n  - { id: ${id}, every: 1h, run: rollup }\n---\n`);
    writeDeclaration(f.live, 'old');
    writeDeclaration(f.staged, 'new');
    reconcileComponentSchedules(f.root, f.name, [{ id: 'old', intervalSeconds: 3600 }]);
    const scheduleIds = () => withScheduleDatabase(f.root, db => db.prepare(
      'SELECT owner_schedule_id FROM tasks WHERE owner_component = ? ORDER BY owner_schedule_id',
    ).all(f.name).map(row => row.owner_schedule_id));
    if (rollback) {
      f.options.serviceScript = 'service.js';
      f.deps.spawnRun = () => ({});
      f.deps.probe = async () => { throw new Error('new service failed'); };
    }
    const unlink = fs.unlinkSync;
    const interrupted = t.mock.method(fs, 'unlinkSync', file => {
      if (file === f.marker) throw new Error('interrupted before removing admission marker');
      return unlink(file);
    });
    try {
      await assert.rejects(commitComponentUpgrade(f.root, f.name, f.options, f.deps));
    } finally {
      interrupted.mock.restore();
    }
    assert.equal(fs.existsSync(f.receipt), true);
    assert.equal(JSON.parse(fs.readFileSync(f.receipt, 'utf8')).phase, rollback ? 'restoring' : 'publishing');
    assert.deepEqual(scheduleIds(), ['old']);
    await recoverComponentUpgrades(f.root, f.deps);
    assert.equal(fs.existsSync(f.receipt), false);
    assert.deepEqual(scheduleIds(), [rollback ? 'old' : 'new']);
  }
});

test('the upgrade coordinator marks publication only after writing its transaction record', async t => {
  const before = fixture(t);
  const beforeRecovery = {};
  await assert.rejects(commitComponentUpgrade(before.root, before.name, {
    ...before.options, recovery: beforeRecovery,
    checkEligibility() { throw new Error('Component stopped being eligible'); },
  }, before.deps), /Component stopped being eligible/);
  assert.equal(fs.existsSync(before.marker), false);
  assert.notEqual(beforeRecovery.published, true);

  const after = fixture(t);
  const afterRecovery = {};
  after.deps.drain = async () => {
    assert.equal(fs.existsSync(after.marker), true);
    throw new Error('Could not drain the component');
  };
  await assert.rejects(commitComponentUpgrade(after.root, after.name, {
    ...after.options, recovery: afterRecovery,
  }, after.deps), /recovery is pending/);
  assert.equal(afterRecovery.published, true);
  assert.equal(afterRecovery.rollback, 'failed');
});

test('a failed schedule reconciliation alerts the owner and completes the committed upgrade', async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, '.zylos/components.json'), JSON.stringify({ demo: { version: '1' } }));
  f.options.version = '2';
  f.options.serviceName = 'zylos-demo';
  const scheduler = path.join(f.root, 'scheduler');
  fs.mkdirSync(scheduler);
  fs.writeFileSync(path.join(scheduler, 'scheduler.db'), 'invalid SQLite database');
  const startService = f.deps.startService;
  f.deps.startService = async () => {
    throw new Error('Restart temporarily unavailable');
  };
  const result = await commitComponentUpgrade(f.root, f.name, f.options, f.deps);
  assert.equal(result.status, 'restart_pending');
  assert.equal(JSON.parse(fs.readFileSync(f.receipt, 'utf8')).schedulesReconciled, true);
  f.deps.startService = startService;
  await recoverComponentUpgrades(f.root, f.deps);
  assert.equal(f.events.at(-1), 'start');
  assert.equal(f.events.filter(event => event.includes('scheduled tasks could not be reconciled')).length, 1);
  assert.equal(fs.existsSync(f.receipt), false);
});
