import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { hasSandboxBindings } from './gateway-recovery.js';
import { readBootId, readSandboxRun, removeSandboxRun, verifySandboxRunIdentity } from './run-record.js';

const missing = error => error.code === 'ENOENT' || error.code === 'ESRCH';

async function readRun(root, id) {
  try { return await readSandboxRun(root, id); }
  catch (error) { if (!missing(error)) throw error; }
}

export async function drainComponentRuns(root, name, {
  graceMs = 5000, killWaitMs = 5000, now = () => performance.now(),
  wait = sleep, boot = readBootId, verify = verifySandboxRunIdentity,
  bindings = hasSandboxBindings, kill = process.kill.bind(process),
  release = async record => removeSandboxRun(root, record),
} = {}) {
  const bootId = await boot();
  const deadline = now() + graceMs;
  const files = await fs.readdir(path.join(root, 'sandbox/run')).catch(error => {
    if (!missing(error)) throw error;
    return [];
  });
  const ids = files.filter(file => /^[a-z0-9][a-z0-9._-]{0,95}\.json$/.test(file)).map(file => file.slice(0, -5));
  const killDeadline = deadline + killWaitMs;
  const blocked = id => Object.assign(new Error('Cannot verify that sandbox run ' + id + ' is stopped'), {
    code: 'UPGRADE_DRAIN_UNVERIFIABLE',
  });
  const signal = pid => {
    try { kill(pid, 'SIGKILL'); return true; }
    catch (error) { if (!missing(error)) throw error; return false; }
  };

  for (;;) {
    const pending = [];
    for (const id of ids) {
      const record = await readRun(root, id);
      if (!record || record.target !== 'component:' + name) continue;
      if (record.bootId !== bootId) {
        await release(record);
        continue;
      }
      const identity = await verify(record);
      const identities = [identity.runner, identity.child, identity.inner];
      // An admitted wrapper may have launched bwrap before recording its PID.
      if (record.state === 'admitted' && identity.pgid === null) throw blocked(id);
      if (identities.every(status => status === 'exited') && !await bindings(record.socketDir)) {
        await release(record);
        continue;
      }
      pending.push(id);
      if (now() < deadline) continue;
      for (const role of ['child', 'inner']) {
        const current = await verify(record);
        if (current[role] === 'verified') signal(record[role + 'Pid']);
      }
      const current = await verify(record);
      if (current.pgid !== null) signal(-current.pgid);
    }
    if (!pending.length) return;
    if (now() >= killDeadline) throw blocked(pending[0]);
    await wait(100);
  }
}
