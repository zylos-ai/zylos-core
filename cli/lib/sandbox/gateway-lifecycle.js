import fs from 'node:fs';
import { toolPath } from '../../../skills/comm-bridge/scripts/tool-paths.js';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout } from 'node:timers/promises';
import { componentSandboxSelected } from './component-command.js';
import { ensurePrivateDirectory, readSandboxRun, verifySandboxRunIdentity } from './run-record.js';
import { gatewayRequest } from './gateway-client.js';
import { componentPm2Environment, ecosystemStartEnvironment } from '../pm2.js';
import { pm2SaveIsBlocked, savePm2ProcessList } from '../pm2-save.js';

const exec = promisify(execFile);
const service = 'sandbox-gateway';
const recordName = /^[a-z0-9][a-z0-9._-]{0,95}$/;
const pm2Timeout = 30_000;

async function entries(root, directory) {
  try { return await fs.promises.readdir(path.join(root, directory)); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

export async function sandboxGatewayNeeded(root) {
  if (process.platform !== 'linux') return false;
  try {
    let installed;
    try { installed = JSON.parse(await fs.promises.readFile(path.join(root, '.zylos/components.json'), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; installed = {}; }
    if (Object.keys(installed).some(name => recordName.test(name) && componentSandboxSelected(root, name))) return true;

    const upgrades = await entries(root, 'sandbox/upgrades');
    if (upgrades.some(file => !file.endsWith('.prev-profile.json') &&
        /\.(json|restart)$/.test(file) && recordName.test(file.slice(0, file.lastIndexOf('.'))))) return true;

    for (const file of await entries(root, 'sandbox/run')) {
      if (!file.endsWith('.json') || !recordName.test(file.slice(0, -5))) continue;
      let run;
      try { run = await readSandboxRun(root, file.slice(0, -5)); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if ((await verifySandboxRunIdentity(run)).status !== 'exited') return true;
    }
    return false;
  } catch {
    // Unreadable state cannot prove that it is safe to stop the gateway.
    return true;
  }
}

function tryGatewayLock(root, file, mode) {
  const dir = ensurePrivateDirectory(path.join(root, 'sandbox'));
  const fd = fs.openSync(path.join(dir, file),
    fs.constants.O_CREAT | fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
  let acquired = false;
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o600) {
      throw new Error('Invalid sandbox gateway lock');
    }
    const result = spawnSync('/usr/bin/flock', [mode, '-n', '-E', '75', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 1000,
    });
    if (result.status === 75) return null;
    if (result.status !== 0) throw new Error('Could not lock sandbox gateway lifecycle');
    acquired = true;
    return () => fs.closeSync(fd);
  } finally {
    if (!acquired) fs.closeSync(fd);
  }
}

async function waitForLock(root, file, mode) {
  const deadline = performance.now() + pm2Timeout;
  do {
    const release = tryGatewayLock(root, file, mode);
    if (release) return release;
    await setTimeout(100);
  } while (performance.now() < deadline);
  throw new Error('Timed out waiting for sandbox gateway lifecycle lock');
}

export function acquireSandboxGatewayUse(root) {
  if (process.platform !== 'linux') throw new Error('Component sandbox requires Linux');
  return waitForLock(root, 'gateway-use.lock', '-s');
}

export function sandboxGatewayHealth(root, request = gatewayRequest) {
  return request(root, 'GET', '/admin/health', undefined, { timeoutMs: 500, exited: () => false });
}

const executeTool = (name, ...args) => exec(toolPath(name), ...args);

export async function ensureSandboxGateway(root, { restart = false, runPm2 = executeTool, request = gatewayRequest } = {}) {
  const releaseUse = await acquireSandboxGatewayUse(root);
  try {
    let health = await sandboxGatewayHealth(root, request);
    if (!restart && health.status === 200) return health;

    // Multiple callers may hold a demand lock. Only one can start PM2 at a time.
    const releaseStart = await waitForLock(root, 'gateway-start.lock', '-x');
    try {
      health = await sandboxGatewayHealth(root, request);
      if (!restart && health.status === 200) return health;
      const env = componentPm2Environment({ ...process.env, ZYLOS_DIR: root, ZYLOS_SANDBOX_GATEWAY: '1' });
      try {
        await runPm2('pm2', ['startOrRestart', path.join(root, 'pm2/ecosystem.config.cjs'), '--only', service, '--update-env'],
          { env: ecosystemStartEnvironment(env), timeout: 15_000 });
      } catch {
        throw new Error('Could not start sandbox gateway through PM2');
      }
      const deadline = performance.now() + 10_000;
      do {
        health = await sandboxGatewayHealth(root, request);
        if (health.status === 200) {
          try {
            await savePm2ProcessList({ root, save: () => runPm2('pm2', ['save'], { timeout: pm2Timeout }) });
          } catch {
            throw new Error('Could not save sandbox gateway registration');
          }
          return health;
        }
        await setTimeout(250);
      } while (performance.now() < deadline);
      throw new Error('Sandbox gateway did not become ready');
    } finally {
      releaseStart();
    }
  } finally {
    releaseUse();
  }
}

export async function stopSandboxGatewayIfIdle(root, {
  runPm2 = executeTool, persist = true, duringCoreUpgrade = false, needed = sandboxGatewayNeeded,
} = {}) {
  if (!duringCoreUpgrade && pm2SaveIsBlocked(root)) return false;
  if (await needed(root)) return false;
  // Older installations may have an unconditional PM2 registration on macOS.
  const release = process.platform === 'linux' ? tryGatewayLock(root, 'gateway-use.lock', '-x') : () => {};
  if (!release) return false;
  try {
    if (await needed(root) || (!duringCoreUpgrade && pm2SaveIsBlocked(root))) return false;
    const { stdout } = await runPm2('pm2', ['jlist'], { timeout: pm2Timeout });
    const listStart = stdout.search(/(?:^|\n)\s*\[(?:\s*\{|\s*\])/);
    if (listStart < 0) throw new Error('Could not read PM2 process list');
    const registered = JSON.parse(stdout.slice(listStart));
    if (!registered.some(row => row.name === service)) return false;
    await runPm2('pm2', ['delete', service], { timeout: pm2Timeout });
    if (persist) {
      const args = registered.every(row => row.name === service) ? ['save', '--force'] : ['save'];
      await savePm2ProcessList({ root, save: () => runPm2('pm2', args, { timeout: pm2Timeout }) });
    }
    return true;
  } finally {
    release();
  }
}
