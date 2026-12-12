import { lstat, readFile, readdir, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { readSandboxRun, runSocketNames } from './run-record.js';

const missingProcess = error => error.code === 'ENOENT' || error.code === 'ESRCH';
const decodeMount = value => value?.replace(/\\([0-7]{3})/g,
  (_, octal) => String.fromCharCode(Number.parseInt(octal, 8)));

export async function hasSandboxBindings(socketDir, { proc = '/proc', uid = process.getuid() } = {}) {
  const directory = socketDir;
  for (const pid of await readdir(proc)) {
    if (!/^[1-9][0-9]*$/.test(pid)) continue;
    const processDir = path.join(proc, pid);
    try {
      if ((await lstat(processDir)).uid !== uid) continue;
      const [mounts, args] = await Promise.all([
        readFile(path.join(processDir, 'mountinfo'), 'utf8'),
        readFile(path.join(processDir, 'cmdline'), 'utf8'),
      ]);
      if (args.split('\0').includes(directory)) return true;
      if (mounts.split('\n').some(line => {
        const root = decodeMount(line.split(' ')[3]);
        // mountinfo roots are relative to the underlying filesystem.
        return root === directory || (root && root.endsWith('/sandbox/sockets/' + path.basename(directory)));
      })) return true;
    } catch (error) {
      if (!missingProcess(error)) throw error;
    }
  }
  return false;
}

async function exists(file) {
  try { await lstat(file); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

export async function recoverSandboxRuns({ root, verify, register,
  bindings = hasSandboxBindings, boot = async () => (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim(),
}) {
  const runDir = path.join(root, 'sandbox/run');
  const files = await readdir(runDir).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  if (!files.length) return;
  const bootId = await boot().catch(() => null);
  for (const file of files) {
    if (!/^[a-z0-9][a-z0-9._-]{0,95}\.json$/.test(file)) continue;
    const id = file.slice(0, -5);
    try {
      const record = await readSandboxRun(root, id);
      if (record.state === 'failed') continue;
      const identity = await verify(record);
      if (identity.status === 'live' && identity.runner === 'verified') {
        if (await exists(record.socketDir)) await register(id);
        continue;
      }
      if (identity.status !== 'exited' || !bootId) continue;
      if (record.bootId === bootId && (record.state !== 'running' || await bindings(record.socketDir))) continue;

      const component = record.target.slice('component:'.length);
      const upgraded = () => exists(path.join(root, 'sandbox/upgrades', component + '.json'));
      if (await upgraded()) continue;
      const next = await readSandboxRun(root, id);
      if (JSON.stringify(next) !== JSON.stringify(record) || await upgraded()) continue;
      if (await exists(record.socketDir)) {
        const stat = await lstat(record.socketDir);
        if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) continue;
        for (const name of runSocketNames) {
          const socket = path.join(record.socketDir, name);
          if (await exists(socket)) {
            const info = await lstat(socket);
            if (!info.isSocket() || info.uid !== process.getuid()) throw new Error('Unexpected socket file');
            await unlink(socket);
          }
        }
        await rmdir(record.socketDir);
      }
      await unlink(path.join(runDir, file));
    } catch { /* Unverifiable or concurrently changed state stays closed and is retained. */ }
  }
}
