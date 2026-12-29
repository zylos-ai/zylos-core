import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertTransactionAdmission } from './admission.js';
import { readComponentProfile } from './profile.js';

export function componentSandboxSelected(root, name) {
  try { return readComponentProfile(root, name).enabled; }
  catch (error) {
    // Invalid or unreadable profiles must go through runner admission too.
    return error.code !== 'ENOENT';
  }
}

export function componentSandboxCommand(root, name, skillDir, script, args = [], { opId, id, role = 'helper' } = {}) {
  // The authorized coordinator's wrapper checks ownership under the lock.
  if (opId === undefined) assertTransactionAdmission(root, name);
  if (opId === undefined && !componentSandboxSelected(root, name)) return null;
  const relative = path.relative(skillDir, path.resolve(skillDir, script));
  if (!relative || relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) {
    throw new Error('Component script must be inside its skill directory');
  }
  return {
    file: process.execPath,
    args: [fileURLToPath(new URL('./runner.js', import.meta.url)), JSON.stringify({
      root, name, opId, id, role, command: '/zylos/runtime/bin/node',
      args: ['/zylos/component/' + relative, ...args],
    })],
  };
}

export function componentServiceCommand(root, name, skillDir, script, args = []) {
  const command = componentSandboxCommand(root, name, skillDir, script, args);
  if (!command) return null;
  return { ...command, args: [fileURLToPath(new URL('./service-exec.js', import.meta.url)), command.args[1]] };
}

export function componentNodeCommand(root, name, skillDir, script, args = []) {
  return componentSandboxCommand(root, name, skillDir, script, args) ??
    { file: process.execPath, args: [script, ...args] };
}
