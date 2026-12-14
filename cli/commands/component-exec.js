import path from 'node:path';
import { spawn } from 'node:child_process';
import { loadComponents, componentSkillDirectory } from '../lib/components.js';
import { assertComponentAdmission, withComponentAdmission } from '../lib/sandbox/admission.js';
import { resolveDeclaredCommand } from '../lib/sandbox/declared-command.js';
import { readComponentProfile, validateSandboxName } from '../lib/sandbox/profile.js';
import { spawnComponentSandbox, waitForSandboxChild } from '../lib/sandbox/runner.js';
import { validComponentCommand } from '../../skills/dashboard/public/js/wb/sandbox-profile.js';

export const execUsage = 'Usage: zylos component exec <name> -- <command> [args...]';

export async function componentExec(root, [name, separator, command, ...args]) {
  if (!name || separator !== '--' || !validComponentCommand(command)) throw new Error(execUsage);
  validateSandboxName(name);
  // A terminal on stdin means there is no non-interactive input to forward.
  const stdio = [process.stdin.isTTY ? 'ignore' : 'inherit', 'pipe', 'pipe'];
  let child = withComponentAdmission(root, name, () => {
    assertComponentAdmission(root, name);
    const registry = loadComponents(path.join(root, '.zylos/components.json'));
    if (!Object.hasOwn(registry, name)) throw new Error('Component is not installed: ' + name);
    let profile;
    try { profile = readComponentProfile(root, name); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      throw new Error('Component has no approved commands: ' + name);
    }
    if (profile.enabled) return null; // The runner takes admission and checks the current grant.
    const cwd = componentSkillDirectory(root, name, registry[name]);
    const { executable } = resolveDeclaredCommand(cwd, profile, command);
    const env = { ...process.env, ZYLOS_DIR: root, ZYLOS_COMPONENT: name,
      ZYLOS_SKILL_DIR: cwd, ZYLOS_DATA_DIR: path.join(root, 'components', name) };
    return spawn(executable, args, { cwd, env, stdio, detached: process.platform !== 'win32' });
  });
  child ??= spawnComponentSandbox({ root, name, declaredCommand: command, args }, { stdio });
  child.stdout.pipe(process.stdout, { end: false });
  child.stderr.pipe(process.stderr, { end: false });
  const forward = () => child.kill('SIGTERM');
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.on(signal, forward);
  try {
    const { code, error } = await waitForSandboxChild(child);
    if (error) throw error;
    return code ?? 1;
  } finally {
    for (const signal of signals) process.off(signal, forward);
  }
}
