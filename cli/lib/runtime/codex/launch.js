import { credentials, ensureCredentialLinks } from './credentials.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stringify } from 'smol-toml';
import { detectConfigLockCapability, configLockArgs } from '../../config-lock.js';
import { ZYLOS_DIR } from '../../config.js';
import { buildKickPrompt } from '../kick-prompt.js';
import { context, projectModelConfigPath, rootModelEntry } from './context.js';
import { instructions } from './instructions.js';
import { adapterError, launchEnvironment, runtimeExecutable } from '../session-command.js';

export const env = Object.freeze({
  fromDotenv: Object.freeze([]),
  fromDotenvOrProcess: Object.freeze(['CODEX_APPS_MODE', 'CODEX_BYPASS_PERMISSIONS']),
  fixed: Object.freeze({}),
});
export const helpProbe = 'always';
export const promptPlacement = 'kick';
export const efforts = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']);
export const overrideHelpFlags = Object.freeze(['--model']);
const PROJECT_DOC_MAX_BYTES = 65_536;

export function buildArgs(config, { help = '', bypassPermissions = true, env: sessionEnv, sessionIdentity = {}, credential }) {
  const args = ['-c', 'tools.experimental_request_user_input.enabled=false',
    '-c', 'features.goals=false'];
  if (sessionEnv?.CODEX_APPS_MODE !== 'inherit') args.push('-c', 'features.apps=false');
  if (/(?:^|\s)--no-daemon(?:\s|$)/m.test(help)) args.push('--no-daemon');
  if (bypassPermissions && sessionEnv?.CODEX_BYPASS_PERMISSIONS !== 'false') {
    args.push('--dangerously-bypass-approvals-and-sandbox');
  }
  if (config.mode === 'override') {
    args.push('--model', config.model);
    if (config.effort !== null) args.push('-c', `model_reasoning_effort=${JSON.stringify(config.effort)}`);
  }
  for (const [name, value] of Object.entries(sessionIdentity)) {
    const setting = stringify({ [name]: value }).trimEnd();
    args.push('-c', `shell_environment_policy.set.${setting}`);
  }
  if (credential && !credential.builtin) args.push(...credentials.launch(credential).args);
  args.push('-c', `project_doc_max_bytes=${PROJECT_DOC_MAX_BYTES}`, buildKickPrompt());
  return args;
}

const WORKER = fileURLToPath(new URL('./trust-worker.js', import.meta.url));

function runTrustWorker(executable, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, options);
    let diagnostic = '', failure;
    child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-2048); });
    child.on('error', error => { failure = error; });
    child.on('close', (code, signal) => {
      if (failure) reject(failure);
      else if (code === 0 && !signal) resolve();
      else reject(new Error(diagnostic.trim() || `Trust worker failed (${code ?? signal})`));
    });
  });
}

// Keep synchronous trust work off the supervisor's event loop and preserve its
// environment. When available, the lock covers the entire shared-home trust
// transaction; missing lock tooling warns and still permits startup.
async function ensureLaunchHooksTrusted({ zylosDir, projectDir = zylosDir,
  codexBin = 'codex', env = process.env }) {
  const capability = detectConfigLockCapability({ env });
  const homeDir = env.HOME || os.homedir();
  const requestedHome = path.resolve(projectDir, env.CODEX_HOME || path.join(homeDir, '.codex'));
  fs.mkdirSync(requestedHome, { recursive: true, mode: 0o700 });
  const codexHome = fs.realpathSync(requestedHome);
  const workerArgs = [WORKER, JSON.stringify({ zylosDir, projectDir, codexBin, homeDir, codexHome })];
  if (!capability) {
    process.stderr.write('Warning: Codex hook trust lock unavailable; continuing without concurrency protection.\n');
    await runTrustWorker(process.execPath, workerArgs, {
      env, cwd: projectDir, stdio: ['ignore', 'ignore', 'pipe'],
    });
    return;
  }
  const lockFile = path.join(codexHome, 'zylos-hooks-trust.lock');
  const fd = fs.openSync(lockFile, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('Codex hook trust lock is not a regular file');
    const args = configLockArgs(capability, 30_000, [process.execPath, ...workerArgs]);
    await runTrustWorker(capability.executable, args, {
      env, cwd: projectDir, stdio: ['ignore', 'ignore', 'pipe', fd],
    });
  } catch (cause) {
    throw new Error('Codex hook trust failed before runtime launch', { cause });
  } finally {
    fs.closeSync(fd);
  }
}

export async function prepare(options = {}) {
  const env = options.env || process.env;
  const root = await fs.promises.realpath(options.root || ZYLOS_DIR);
  const codexBin = (options.runtimeExecutable || runtimeExecutable)('codex', env);
  // Trust must succeed before launch can create a tmux session.
  let checkingCredentialLinks = false;
  try {
    const trustEnv = launchEnvironment(root, env);
    if (options.credential && !options.credential.builtin) {
      checkingCredentialLinks = true;
      ensureCredentialLinks(options.credential.dir, trustEnv);
      checkingCredentialLinks = false;
      trustEnv.CODEX_HOME = path.join(trustEnv.HOME || os.homedir(), '.codex');
    }
    await ensureLaunchHooksTrusted({ zylosDir: root, projectDir: root,
      codexBin, env: trustEnv });
  } catch (cause) {
    if (checkingCredentialLinks && cause.code === 'CREDENTIAL_UNAVAILABLE') throw cause;
    // Trust failing stops the launch, so Codex is not running: say so, with the trust step's own report.
    let reason = cause;
    while (reason?.cause instanceof Error) reason = reason.cause;
    const report = (reason?.message || 'hook trust failed').replace(/\.+$/, '');
    const message = `Codex did not start: ${report}. ` +
      'Hook trust must succeed before Codex starts and is tried again at the next launch; ' +
      'run `zylos init` to retry it now and see the result.';
    process.stderr.write(`${message}\n`);
    throw adapterError('LAUNCH_FAILED', message, cause);
  }

  const instructionFile = instructions.output;
  let size;
  try {
    ({ size } = await fs.promises.stat(path.join(root, instructionFile)));
  } catch (error) {
    if (error.code !== 'ENOENT') {
      process.stderr.write(`Warning: Could not check ${instructionFile} size (${error.code ?? 'unknown error'}). Codex will still start.\n`);
    }
    return;
  }
  if (size > PROJECT_DOC_MAX_BYTES) {
    process.stderr.write(`Warning: ${instructionFile} is ${size} bytes and exceeds the Codex project document limit of ${PROJECT_DOC_MAX_BYTES} bytes. Codex will not read the excess, including any user rules in that part.\n`);
  }
}

// Effort keeps the existing double-quoted, whole-line rule, including within tables.
const effortPattern = /^\s*model_reasoning_effort\s*=\s*"([^"]*)"\s*$/m;

export const modelConfig = Object.freeze({
  read(zylosDir) {
    const model = context.readDefaultModel({ zylosDir });
    try {
      const text = fs.readFileSync(projectModelConfigPath(zylosDir), 'utf8');
      return { model, effort: text.match(effortPattern)?.[1] || null };
    } catch {
      return { model, effort: null };
    }
  },

  write(zylosDir, field, value) {
    const file = projectModelConfigPath(zylosDir);
    const key = field === 'model' ? 'model' : 'model_reasoning_effort';
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      text = '';
    }
    text ||= '# Zylos project-level Codex config.\n';
    const line = `${key} = ${JSON.stringify(value)}`;
    let previous;

    if (field === 'model') {
      const entry = rootModelEntry(text);
      previous = entry?.value ?? null;
      if (previous === value) return { changed: false, previous, file, key };
      // Replace only the assignment so spacing, line endings and comments survive.
      text = entry ? text.slice(0, entry.start) + line + text.slice(entry.end) : `${line}\n${text}`;
    } else {
      const match = text.match(effortPattern);
      previous = match?.[1] || null;
      if (previous === value) return { changed: false, previous, file, key };
      text = match ? text.replace(effortPattern, line) : `${line}\n${text}`;
    }

    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text.endsWith('\n') ? text : text + '\n', { mode: 0o600 });
    return { changed: true, previous, file, key };
  },
});
