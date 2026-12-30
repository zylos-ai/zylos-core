import { writeExecResult } from './exec-result.js';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { constants } from 'node:os';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { toolPath } from '../../../skills/comm-bridge/scripts/tool-paths.js';
import { componentSkillDirectory, loadComponents } from '../components.js';
import { parseSkillMd } from '../skill.js';
import { assertTransactionAdmission, UPGRADE_BLOCKED_EXIT, UPGRADE_IN_PROGRESS } from './admission.js';
import { frame, readFrames, sendFrames, writeChunk, writeFrame } from './exec-protocol.mjs';
import { execSocketName, readSandboxRun, verifySandboxRunIdentity } from './run-record.js';
import { validateSandboxName } from './profile-storage.js';
import { EXEC_UNAVAILABLE } from './exit-codes.js';

export { EXEC_UNAVAILABLE };
const missing = error => error.code === 'ENOENT';

async function findRun(root, name, verify) {
  const files = await fs.readdir(path.join(root, 'sandbox/run')).catch(error => {
    if (missing(error)) return [];
    throw error;
  });
  const candidates = [];
  for (const file of files.filter(file => /^[a-z0-9][a-z0-9._-]{0,95}\.json$/.test(file))) {
    const record = await readSandboxRun(root, file.slice(0, -5)).catch(error => {
      if (!missing(error)) throw error;
    });
    if (record?.target === 'component:' + name && record.state === 'running' &&
        record.role !== 'helper' && record.opId === undefined && !record.staging) candidates.push(record);
  }
  const record = candidates.sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  if (record && (await verify(record)).status === 'live') return record;
}

async function serviceStopped(root, name) {
  const record = loadComponents(path.join(root, '.zylos/components.json'))[name];
  const directory = componentSkillDirectory(root, name, record);
  const service = parseSkillMd(directory)?.frontmatter?.lifecycle?.service?.name || 'zylos-' + name;
  try {
    const { stdout } = await promisify(execFile)(toolPath('pm2'), ['jlist'], { timeout: 1000, maxBuffer: 2 * 1024 * 1024 });
    const matches = JSON.parse(stdout).filter(row => row.name === service);
    return !matches.length || matches.length === 1 && matches[0].pid === 0 &&
      ['stopped', 'errored'].includes(matches[0].pm2_env?.status);
  } catch {
    return false;
  }
}

function refused(message) {
  return console.error('zylos-exec: ' + message + '. Command did not start. Safe to retry.');
}

function interrupted() {
  console.error('zylos-exec: Service execution disconnected before exit status. Command may have partially executed. Verify before retrying.');
  process.kill(process.pid, 'SIGKILL');
}

function exitStatus(code, signal) {
  return code ?? 128 + (constants.signals[signal] ?? 0);
}

async function runLegacy(options) {
  const { role, workdir, ...helper } = options;
  if (workdir === 'share') {
    refused('The service must be restarted before using its share working directory');
    return EXEC_UNAVAILABLE;
  }
  const child = spawn(process.execPath,
    [fileURLToPath(new URL('./runner.js', import.meta.url)), JSON.stringify({ ...helper, role: 'helper' })],
    { stdio: 'inherit' });
  const stop = () => child.kill('SIGTERM');
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  for (const signal of signals) process.on(signal, stop);
  try {
    const [code, signal] = await once(child, 'exit');
    return exitStatus(code, signal);
  } finally {
    for (const signal of signals) process.off(signal, stop);
  }
}

async function forward(socket, request, { stdin, stdout, stderr, unknown, report }) {
  const stop = () => socket.destroy();
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  for (const signal of signals) process.on(signal, stop);
  let input;
  try {
    await writeFrame(socket, frame.request, request);
    // Do not consume stdin until the service confirms it started the command.
    for await (const { type, data } of readFrames(socket)) {
      if (!input && type === frame.stopping) return undefined;
      if (!input && type === frame.rejected) {
        refused(String(JSON.parse(data).message).replace(/[\r\n]+/g, ' '));
        report('refused');
        return EXEC_UNAVAILABLE;
      }
      if (!input && type === frame.started) {
        input = sendFrames(stdin, socket, frame.input).then(() => writeFrame(socket, frame.eof));
        input.catch(() => socket.destroy());
      } else if (input && type === frame.stdout) await writeChunk(stdout, data);
      else if (input && type === frame.stderr) await writeChunk(stderr, data);
      else if (input && type === frame.exit) {
        const { code, signal } = JSON.parse(data);
        if (!(Number.isInteger(code) && code >= 0 && code <= 255 || code === null && Object.hasOwn(constants.signals, signal))) {
          throw new Error('Invalid execution exit status');
        }
        report('job');
        return exitStatus(code, signal);
      } else throw new Error('Unexpected execution response');
    }
  } catch {
    // Any transport failure after submitting a request leaves execution uncertain.
  } finally {
    socket.destroy();
    if (input) stdin.destroy();
    for (const signal of signals) process.off(signal, stop);
  }
  report('unknown');
  return unknown();
}

async function connectAndForward(socketPath, remaining, request, streams) {
  const socket = net.createConnection(socketPath);
  socket.on('error', () => {});
  try { await once(socket, 'connect', { signal: AbortSignal.timeout(Math.max(1, Math.ceil(remaining))) }); }
  catch {
    socket.destroy();
    streams.report('refused');
    refused('Could not connect to the service execution socket');
    return EXEC_UNAVAILABLE;
  }
  return forward(socket, request, streams);
}

export async function runServiceExec(options, {
  verify = verifySandboxRunIdentity, stopped = serviceStopped, wait = sleep, now = () => performance.now(),
  legacy = runLegacy, stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, unknown = interrupted, report = () => {},
} = {}) {
  const { root, name, command, args, workdir = 'component' } = options;
  const deadline = now() + 10000;
  let stoppedRun;
  try {
    validateSandboxName(name);
    for (;;) {
      assertTransactionAdmission(root, name);
      const record = await findRun(root, name, verify);
      assertTransactionAdmission(root, name);
      if (record && record.id !== stoppedRun) {
        const socketPath = path.join(record.socketDir, execSocketName);
        const socketFile = await fs.lstat(socketPath).catch(error => {
          if (!missing(error)) throw error;
        });
        if (!socketFile && (await verify(record)).status === 'live') {
          report('refused');
          return await legacy(options);
        }
        if (socketFile && (!socketFile.isSocket() || (socketFile.mode & 0o777) !== 0o600 || socketFile.uid !== process.getuid())) {
          report('refused');
          refused('Invalid service execution socket');
          return EXEC_UNAVAILABLE;
        }
        if (socketFile) {
          const result = await connectAndForward(socketPath, deadline - now(),
            { argv: [command, ...args], workdir }, { stdin, stdout, stderr, unknown, report });
          if (result !== undefined) return result;
          stoppedRun = record.id;
        }
      }
      if (await stopped(root, name)) {
        report('refused');
        refused('Component service is not running');
        return EXEC_UNAVAILABLE;
      }
      const remaining = deadline - now();
      if (remaining <= 0) {
        report('refused');
        refused('Component service was not ready within 10 seconds');
        return EXEC_UNAVAILABLE;
      }
      await wait(Math.min(200, remaining));
    }
  } catch (error) {
    refused(error.message.replace(/[\r\n]+/g, ' '));
    report(error.code === UPGRADE_IN_PROGRESS ? 'upgrade' : 'refused');
    return error.code === UPGRADE_IN_PROGRESS ? UPGRADE_BLOCKED_EXIT : EXEC_UNAVAILABLE;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const options = JSON.parse(process.argv[2]);
    const result = process.argv[3] === '--schedule-result';
    process.exitCode = await runServiceExec(options, result ? { report: writeExecResult } : undefined);
  } catch (error) {
    refused(error.message.replace(/[\r\n]+/g, ' '));
    process.exitCode = EXEC_UNAVAILABLE;
  }
}
