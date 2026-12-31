import { toolPath } from '../../../skills/comm-bridge/scripts/tool-paths.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { parse as parseDotenv } from 'dotenv';
import { ZYLOS_DIR, readZylosConfigOrThrow } from '../config.js';
import { readEnvFile } from '../env.js';
import { parseSkillMd } from '../skill.js';
import { loadComponents } from '../components.js';
import { resolvePublicWebSelection } from '../caddy.js';
import { renderProgramNotice } from '../../../skills/comm-bridge/scripts/notice-language.js';
import { notifyOwner, OPS_NOTICE_OFF, OWNER_NOTICE_SEND_UNKNOWN } from '../../../skills/comm-bridge/scripts/c4-owner-alert.js';
import { hashComponentProfile, readComponentProfile, validateSandboxName } from './profile.js';
import { assertTransactionAdmission, UPGRADE_BLOCKED_EXIT, UPGRADE_IN_PROGRESS, withComponentAdmission } from './admission.js';
import { stagingProfileHash } from './staging.js';
import { namespaceArgs, probeSandboxSupport } from './probe.js';
import { componentMountArgs, sandboxComponentCodeDirectory } from './mounts.js';
import { sandboxGatewayRequest } from './gateway.js';
import * as defaultStartAlerts from './start-alert.js';
import { execBindName, execSocketName, ingressBindName, ingressSocketName, prepareSandboxSocketDir, readBootId, readProcStat, removeSandboxRun, socketNames, writeSandboxRun } from './run-record.js';

const runner = fileURLToPath(import.meta.url);

export function componentHookProcess(root, { component, directory, entry, legacy }) {
  assertTransactionAdmission(root, component);
  let profile;
  try {
    profile = readComponentProfile(root, component);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!profile?.enabled) {
    const args = [fileURLToPath(new URL('./hook-entry.mjs', import.meta.url)), entry];
    if (legacy) args.push('legacy');
    return {
      command: process.execPath,
      args,
      cwd: directory,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: os.homedir(), ZYLOS_DIR: root },
    };
  }
  return {
    command: process.execPath,
    args: [runner, JSON.stringify({ root, name: component, id: randomUUID(), hook: { entry, legacy: Boolean(legacy) } })],
    env: { ZYLOS_DIR: root },
    sandboxed: true,
  };
}

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

export function bindIngressSocket(directory) {
  return bindRunSocket(directory, ingressBindName, ingressSocketName);
}

async function bindRunSocket(directory, bindName, socketName) {
  const temporary = path.join(directory, bindName);
  const listener = createServer(socket => socket.destroy());
  listener.listen(temporary);
  try {
    await once(listener, 'listening');
    fs.chmodSync(temporary, 0o600);
    // libuv unlinks the original bind path when the parent closes its handle.
    fs.renameSync(temporary, path.join(directory, socketName));
    return { fd: listener._handle.fd, close: () => listener.close() };
  } catch (error) {
    listener.close();
    throw error;
  }
}

export function spawnComponentSandbox({ root = ZYLOS_DIR, name, id = randomUUID(), staging, stagingDomains, opId, hook, role, command, args = [] }, { stdio = 'inherit' } = {}) {
  const options = JSON.stringify({ root, name, id, staging, stagingDomains, opId, hook, role, command, args });
  return spawn(process.execPath, [runner, options], { detached: true, stdio });
}

function matchesDotenv(content, expected) {
  const parsed = parseDotenv(content);
  const entries = Object.entries(expected);
  return Object.keys(parsed).length === entries.length
    && entries.every(([key, value]) => Object.hasOwn(parsed, key) && parsed[key] === value);
}

export function projectedEnvironment(root, profile, { staging, hook }) {
  const env = Object.create(null);
  if (!staging && !hook && profile.env.allowNames.length) {
    const file = readEnvFile(path.join(root, '.env'));
    for (const key of profile.env.allowNames) {
      const value = file.get(key) ?? process.env[key];
      if (value !== undefined) env[key] = value;
    }
  }
  const proxy = 'http://127.0.0.1:18080';
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) {
    env[name] = env[name.toLowerCase()] = proxy;
  }
  if (!staging) Object.assign(env, {
    ZYLOS_COMPONENT: profile.name, ZYLOS_SKILL_DIR: '/zylos/component', ZYLOS_DATA_DIR: '/zylos/data',
  });
  env.NODE_USE_ENV_PROXY = '1';
  env.NO_PROXY = env.no_proxy = 'localhost,127.0.0.1';
  const expected = Object.create(null);
  let dotenv = '';
  for (const [key, value] of Object.entries(env)) {
    expected[key] = value;
    // A later assignment can change how dotenv parses the preceding lines.
    const line = ['', "'", '"', '`']
      .map(quote => `${key}=${quote}${value}${quote}\n`)
      .find(candidate => matchesDotenv(dotenv + candidate, expected));
    if (line === undefined) {
      throw fail('INVALID_SANDBOX_ENV', 'Cannot serialize sandbox environment variable ' + key);
    }
    dotenv += line;
  }
  return { json: JSON.stringify(env), dotenv };
}

// Build a kernel pipe with an owner-only FIFO, and unlink its name before spawn.
async function readyPipe(socketDir) {
  const fifo = path.join(socketDir, '.ready-' + randomUUID());
  execFileSync('/usr/bin/mkfifo', ['-m', '600', '--', fifo], { timeout: 5000 });
  let temporaryFd, writer;
  try {
    temporaryFd = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    writer = fs.openSync(fifo, fs.constants.O_WRONLY);
    const reader = await fs.promises.open(fifo, fs.constants.O_RDONLY);
    return { writer, stream: reader.createReadStream() };
  } catch (error) {
    if (writer !== undefined) fs.closeSync(writer);
    throw error;
  } finally {
    if (temporaryFd !== undefined) fs.closeSync(temporaryFd);
    fs.unlinkSync(fifo);
  }
}

async function readStartup(stream) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > 4096) throw new Error('Oversized sandbox startup response');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function verifyGatewaySockets(socketDir, staging) {
  for (const name of staging ? ['egress.sock'] : socketNames) {
    const stat = fs.lstatSync(path.join(socketDir, name));
    if (!stat.isSocket() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600) {
      throw fail('SANDBOX_GATEWAY_UNAVAILABLE', 'Expected a private gateway socket: ' + name);
    }
  }
}

function feed(stream, text) {
  return new Promise((resolve, reject) => {
    stream.on('error', reject);
    stream.end(text, resolve);
  });
}

export function waitForSandboxChild(child) {
  return new Promise(resolve => {
    const onClose = (code, signal) => {
      child.off('error', onError);
      resolve({ code, signal });
    };
    const onError = error => {
      // After a successful spawn, an error does not prove the child exited.
      if (child.pid !== undefined) return;
      child.off('close', onClose);
      resolve({ error });
    };
    child.once('close', onClose);
    child.on('error', onError);
  });
}

export function classifySandboxExit(name, { code, signal, stopped }) {
  // Admission alone can return the reserved upgrade-blocked exit code.
  const exitCode = code === UPGRADE_BLOCKED_EXIT ? 1 : (code ?? 1);
  if (code === 0 || stopped) return { exitCode };
  return { exitCode, stderr: `Component ${name} exited with status ${code ?? signal}` };
}

async function notifyChannelStartupFailure(root, name, reason, { startAlerts, userAlert }) {
  try {
    const installed = loadComponents(path.join(root, '.zylos/components.json'));
    if (!Object.hasOwn(installed, name)) return;
    const directory = sandboxComponentCodeDirectory(root, name);
    if (parseSkillMd(directory)?.frontmatter?.type !== 'communication') return;
    // Best-effort cooldown. Concurrent failures can both send before either records.
    if (await startAlerts.reported(name, null)) return;
    const message = renderProgramNotice({
      zh: `${name} 组件没能启动，通过它收发的消息暂时不可用。`,
      en: `The ${name} component could not start. Sending and receiving messages through it is temporarily unavailable.`,
    });
    try {
      if (await userAlert(message) !== true) return;
    } catch (error) {
      if (error?.code !== OWNER_NOTICE_SEND_UNKNOWN) throw error;
    }
    await startAlerts.record(name, null, reason);
  } catch (error) {
    console.error('Could not report channel startup failure:', error?.message ?? error);
  }
}

export async function runComponentSandbox({ root, name, id, staging, stagingDomains = [], opId, hook, role = staging || hook ? 'helper' : 'service', command, args = [] }, {
  alert = message => process.env.ZYLOS_SYSTEM_SEND === '1' ? undefined : notifyOwner(message, { readConfig: readZylosConfigOrThrow, log: console.error }),
  userAlert = message => notifyOwner(message, {
    readConfig: readZylosConfigOrThrow, log: console.error,
    audience: 'user', reportUnknown: true,
  }),
  probe = probeSandboxSupport, gateway = sandboxGatewayRequest, startupTimeout = 10000,
  startAlerts = defaultStartAlerts,
} = {}) {
  if (role !== 'service' && role !== 'helper') throw new Error('Invalid sandbox run role');
  const formalService = role === 'service' && opId === undefined && !staging && !hook;
  const dedupe = formalService && process.env.ZYLOS_SYSTEM_SEND !== '1';
  let record, child, closed;
  let admissionAttempted = false;
  let completed = false;
  let startupCancelled = false;
  let parentWatch, stopTimer, stopPipe;
  const stop = new AbortController();
  const stopRunner = () => {
    if (stop.signal.aborted) return;
    stop.abort(new Error('Sandbox runner stopped'));
    if (stopPipe) {
      stopPipe.end('S');
      stopTimer = setTimeout(() => child.kill('SIGKILL'), 5000);
      stopTimer.unref();
    } else child?.kill('SIGKILL');
  };
  const stopped = once(stop.signal, 'abort').then(() => { throw stop.signal.reason; });
  stopped.catch(() => {});
  process.on('SIGTERM', stopRunner);
  process.on('SIGINT', stopRunner);
  try {
    root = path.resolve(root);
    validateSandboxName(name);
    validateSandboxName(id);
    if (!staging) assertTransactionAdmission(root, name, opId, { id });
    const support = probe();
    if (!support.ok) throw fail(support.code, support.stderr || 'Component sandbox support unavailable');
    if (hook) {
      command = '/zylos/runtime/bin/node';
      args = ['/zylos/hook-entry.mjs', hook.entry];
      if (hook.legacy) args.push('legacy');
    }
    if (staging && command === undefined) {
      command = toolPath('npm');
      args = ['install'];
    }
    if (typeof command !== 'string' || !command || !Array.isArray(args) || args.some(arg => typeof arg !== 'string')) {
      throw new Error('Expected a sandbox command and string arguments');
    }
    const runnerStat = readProcStat(process.pid);
    if (runnerStat.ppid <= 1) throw new Error('Sandbox launcher has exited');
    parentWatch = setInterval(() => {
      try { if (readProcStat(process.pid).ppid === runnerStat.ppid) return; }
      catch { /* Stop if the process identity can no longer be verified. */ }
      stopRunner();
    }, 500);
    parentWatch.unref();
    if (runnerStat.pgid !== process.pid) throw new Error('Sandbox wrapper must be a process group leader');
    const admit = () => {
      const upgrade = staging ? undefined : assertTransactionAdmission(root, name, opId, { id });
      const profile = staging ? { name } : readComponentProfile(root, name);
      if (!staging && !profile.enabled) throw fail('SANDBOX_PROFILE_DISABLED', 'Component sandbox profile is disabled');
      const socketDir = prepareSandboxSocketDir(root, id);
      try {
        const stagedCode = upgrade?.phase === 'pre_upgrade' ? name + '-' + upgrade.opId : undefined;
        const codeDirectory = staging ? undefined : sandboxComponentCodeDirectory(root, name, stagedCode);
        const mounts = componentMountArgs(root, profile, socketDir, { staging, hook, codeDirectory });
        const env = projectedEnvironment(root, profile, { staging, hook });
        const routes = role === 'service' && !staging && !hook && profile.publicWeb?.enabled
          ? parseSkillMd(codeDirectory)?.frontmatter?.http_routes : undefined;
        const { port } = resolvePublicWebSelection(root, name, Array.isArray(routes) ? routes : [], profile);
        const admitted = {
          id, state: 'admitted', kind: 'component', target: 'component:' + name, role,
          bootId: readBootId(), pgid: process.pid, runnerPid: process.pid, runnerPidStartTime: runnerStat.startTime,
          childPid: null, childPidStartTime: null, innerPid: null, innerPidStartTime: null,
          socketDir, profileHash: staging ? stagingProfileHash(root, staging, undefined, stagingDomains) : hashComponentProfile(profile),
          startedAt: new Date().toISOString(), lastError: null,
          ...(opId ? { opId } : {}), ...(staging ? { staging, stagingDomains } : {}),
          ...(port && { publicWebRoutes: profile.publicWeb.routes }),
        };
        writeSandboxRun(root, admitted, { create: true });
        return { socketDir, mounts, env, admitted, port };
      } catch (error) {
        try { fs.rmdirSync(socketDir); } catch { /* An existing admission owns this directory. */ }
        throw error;
      }
    };
    const { socketDir, mounts, env, admitted, port } = staging ? admit() : withComponentAdmission(root, name, admit);
    record = admitted;
    admissionAttempted = true;
    try {
      await gateway(root, 'register', id, { signal: stop.signal });
      verifyGatewaySockets(socketDir, staging);
    } catch (error) {
      stop.signal.throwIfAborted();
      throw fail('SANDBOX_GATEWAY_UNAVAILABLE', error.message);
    }

    const ready = await readyPipe(socketDir);
    let ingress, listener;
    try {
      if (port) ingress = await bindIngressSocket(socketDir);
      if (formalService) {
        listener = await bindRunSocket(socketDir, execBindName, execSocketName);
      }
      stop.signal.throwIfAborted();
      child = spawn(support.executable, [
        ...namespaceArgs, ...mounts, '--info-fd', '3',
        ...(staging ? ['--setenv', 'ZYLOS_NPM_STAGING', '1'] : []),
        ...(ingress ? ['--setenv', 'ZYLOS_INGRESS_PORT', String(port)] : []),
        '--ro-bind-data', '5', '/zylos/environment.json', '--ro-bind-data', '7', '/zylos/.env',
        '--remount-ro', '/',
        '--', '/zylos/runtime/bin/node', '/zylos/entry.mjs', command, ...args,
      ], { env: { LC_ALL: 'C' }, stdio: ['inherit', 'inherit', 'inherit', 'pipe', ready.writer, 'pipe', 'pipe', 'pipe',
        ...(listener ? [ingress?.fd ?? 'ignore', listener.fd, 'pipe'] : ingress ? [ingress.fd] : [])] });
      closed = waitForSandboxChild(child);
      child.stdio[10]?.on('error', () => {});
    } catch (error) {
      ready.stream.destroy();
      throw error;
    } finally {
      ingress?.close();
      listener?.close();
      fs.closeSync(ready.writer);
    }
    const timeout = AbortSignal.timeout(startupTimeout);
    try {
      // Drain every pipe concurrently, including when bwrap dies during setup.
      const info = readStartup(child.stdio[3]);
      const readiness = readStartup(ready.stream);
      const supplied = Promise.all([feed(child.stdio[5], env.json), feed(child.stdio[7], env.dotenv)]);
      child.stdio[6].on('error', () => {});
      const spawned = once(child, 'spawn').then(() => {
        if (startupCancelled) return;
        record.childPidStartTime = readProcStat(child.pid).startTime;
        record.childPid = child.pid;
        writeSandboxRun(root, record);
      });
      const identified = Promise.all([info, spawned]).then(([text]) => {
        if (startupCancelled) return;
        const pid = JSON.parse(text)['child-pid'];
        if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('bwrap did not report an inner PID');
        record.innerPidStartTime = readProcStat(pid).startTime;
        record.innerPid = pid;
        writeSandboxRun(root, record);
      });
      await Promise.race([
        Promise.all([readiness, identified, supplied]).then(([ready]) => {
          if (ready !== 'R') throw new Error('Invalid sandbox readiness signal');
        }),
        closed.then(({ code, signal, error }) => {
          throw error ?? new Error('bwrap exited during startup (' + (code ?? signal) + ')');
        }),
        stopped,
        once(timeout, 'abort').then(() => { throw new Error('Timed out waiting for sandbox readiness'); }),
      ]);
      stop.signal.throwIfAborted();
      record.state = 'running';
      writeSandboxRun(root, record);
      await feed(child.stdio[6], 'A');
      stopPipe = child.stdio[10];
    } finally {
      ready.stream.destroy();
    }
    if (dedupe) {
      try { await startAlerts.clear(name); }
      catch (error) { console.error('Could not clear sandbox start alert cooldowns:', error?.message ?? error); }
    }
    const { code, signal } = await closed;
    const { exitCode, stderr } = classifySandboxExit(name, { code, signal, stopped: stop.signal.aborted });
    completed = true;
    if (stderr) console.error(stderr);
    return exitCode;
  } catch (error) {
    if (error.code === UPGRADE_IN_PROGRESS) throw error;
    startupCancelled = true;
    child?.kill('SIGKILL');
    await closed;
    const reason = error.code ?? 'SANDBOX_START_FAILED';
    const message = 'Component sandbox for ' + name + ' failed [' + reason + ']: ' + error.message;
    if (record) {
      record.state = 'failed';
      record.lastError = message;
      try { writeSandboxRun(root, record); }
      catch (writeError) { console.error('Could not record sandbox failure:', writeError.message); }
    }
    let reported = false;
    if (dedupe) {
      try { reported = await startAlerts.reported(name, message); }
      catch (dbError) { console.error('Could not check sandbox start alert cooldown:', dbError?.message ?? dbError); }
    }
    if (reported) {
      console.error('Sandbox start alert suppressed (already reported): ' + message);
    } else if (!hook) {
      let delivered;
      try { delivered = await alert(message); }
      catch (alertError) { console.error('Could not deliver sandbox alert:', alertError?.message ?? alertError); }
      if (dedupe && (delivered === true || delivered === OPS_NOTICE_OFF)) {
        try { await startAlerts.record(name, message, reason); }
        catch (dbError) { console.error('Could not record sandbox start alert cooldown:', dbError?.message ?? dbError); }
      }
    }
    if (dedupe && !stop.signal.aborted) {
      await notifyChannelStartupFailure(root, name, reason, { startAlerts, userAlert });
    }
    throw error;
  } finally {
    if (admissionAttempted) {
      try {
        await gateway(root, 'unregister', id);
        if (completed || staging) removeSandboxRun(root, record);
      }
      catch (error) { console.error('Could not release sandbox gateway admission:', error.message); }
    }
    clearInterval(parentWatch);
    clearTimeout(stopTimer);
    process.off('SIGTERM', stopRunner);
    process.off('SIGINT', stopRunner);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const options = JSON.parse(process.argv[2]);
    options.id ??= randomUUID();
    // Direct forked callers need a separate process group, including PM2.
    if (process.platform === 'linux' && readProcStat(process.pid).pgid !== process.pid) {
      const child = spawnComponentSandbox(options);
      const forward = () => child.kill('SIGTERM');
      for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, forward);
      const { code, error } = await waitForSandboxChild(child);
      if (error) throw error;
      process.exitCode = code ?? 1;
    } else process.exitCode = await runComponentSandbox(options);
  }
  catch (error) {
    console.error(error.message);
    process.exitCode = error.code === UPGRADE_IN_PROGRESS ? UPGRADE_BLOCKED_EXIT : 1;
  }
}
