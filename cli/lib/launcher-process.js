import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { readBootId, readProcStat } from './sandbox/run-record.js';

function readMacStart(pid, execute) {
  const output = execute('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
    encoding: 'utf8', timeout: 3000, env: { ...process.env, LC_ALL: 'C' },
  }).trim();
  if (!/^(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) +\d{1,2} \d\d:\d\d:\d\d \d{4}$/.test(output)) {
    throw new Error('Invalid process start time');
  }
  return output.replace(/ +/g, ' ');
}

export function createLauncherProcessReader({
  platform = process.platform,
  kill = process.kill,
  execute = execFileSync,
  stat = fs.statSync,
} = {}) {
  function boot() {
    if (platform === 'linux') return readBootId();
    if (platform === 'darwin') {
      const output = execute('/usr/sbin/sysctl', ['-n', 'kern.boottime'], { encoding: 'utf8', timeout: 3000 });
      return output.match(/^\{\s*sec = (\d+),\s*usec = (\d+)\s*\}/)?.slice(1).join('.') ?? null;
    }
    return null;
  }

  function startedAt(pid) {
    return platform === 'linux' ? readProcStat(pid).startTime : readMacStart(pid, execute);
  }

  function identity(pid = process.pid) {
    try {
      const bootId = boot();
      return bootId ? { bootId, pid, startedAt: startedAt(pid) } : null;
    } catch { return null; }
  }

  function status(record) {
    const { bootId, pid, startedAt: recordedStart } = record ?? {};
    if (!bootId || !recordedStart || !Number.isSafeInteger(pid) || pid < 1) return 'unknown';
    try {
      const currentBoot = boot();
      if (!currentBoot) return 'unknown';
      if (currentBoot !== bootId) return 'dead';
      if (platform === 'darwin') {
        try { kill(pid, 0); }
        catch (error) {
          if (error.code === 'ESRCH') return 'dead';
          if (error.code !== 'EPERM') return 'unknown';
        }
      }
      return startedAt(pid) === recordedStart ? 'alive' : 'dead';
    } catch (error) {
      if (platform === 'linux' && error.code === 'ENOENT') {
        try { stat('/proc/' + pid); }
        catch (cause) { if (cause.code === 'ENOENT') return 'dead'; }
      }
      return 'unknown';
    }
  }

  return { identity, status };
}

export const launcherProcess = createLauncherProcessReader();
