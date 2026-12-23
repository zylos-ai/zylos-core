import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { runtimeExecutable } from '../session-command.js';

const execute = promisify(execFile);

export function createIdentity(id) {
  return Object.freeze({
    findExecutable(env = process.env) {
      try {
        return runtimeExecutable(id, env);
      } catch (error) {
        if (error.code === 'RUNTIME_NOT_INSTALLED') return null;
        throw error;
      }
    },
  });
}

function versionCommand(identity, profiles, profile, env) {
  if (!Object.hasOwn(profiles, profile)) throw new TypeError('Unknown version probe profile');
  const executable = identity.findExecutable(env);
  if (executable === null) return null;
  const { timeout, parse, prepareEnv } = profiles[profile];
  return { executable, parse, options: {
    encoding: 'utf8', timeout, env: prepareEnv ? prepareEnv(env) : env, stdio: 'pipe',
  } };
}

export async function probeVersion(identity, profiles, { profile, env = process.env, execFile = execute } = {}) {
  const command = versionCommand(identity, profiles, profile, env);
  if (!command) return { installed: false, version: null, probeFailed: false };
  try {
    const { stdout } = await execFile(command.executable, ['--version'], command.options);
    return { installed: true, version: command.parse(stdout), probeFailed: false };
  } catch {
    return { installed: true, version: null, probeFailed: true };
  }
}

export function probeVersionSync(identity, profiles, { profile, env = process.env } = {}) {
  const command = versionCommand(identity, profiles, profile, env);
  if (!command) return null;
  try {
    return command.parse(execFileSync(command.executable, ['--version'], {
      ...command.options, killSignal: 'SIGKILL',
    }));
  } catch {
    return null;
  }
}
