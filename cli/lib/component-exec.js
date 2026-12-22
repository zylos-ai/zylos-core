import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import path from 'node:path';
import { loadComponents } from './components.js';
import { componentSandboxSelected } from './sandbox/component-command.js';
import { validateSandboxName } from './sandbox/profile-storage.js';
import { componentShareDirectory } from './sandbox/share.js';

export const componentExecUsage = 'zylos component exec <name> -- <command> [args...]';

function fail(message, code = 125) {
  console.error('zylos-exec: ' + message.replace(/[\r\n]+/g, ' '));
  return code;
}

export async function componentExec(root, [name, separator, command, ...args]) {
  let directory, executable;
  try {
    if (!name || separator !== '--' || !command) throw new Error('Usage: ' + componentExecUsage);
    validateSandboxName(name);
    const components = loadComponents(path.join(root, '.zylos/components.json'));
    if (!Object.hasOwn(components, name)) throw new Error('Component is not installed: ' + name);
    if (componentSandboxSelected(root, name)) throw new Error('Component exec is unavailable in Sandbox mode');
    directory = componentShareDirectory(root, name);
    const bins = components[name]?.bin;
    executable = bins && Object.hasOwn(bins, command) ? bins[command] : command;
  } catch (error) {
    return fail(error.message);
  }

  try {
    const child = spawn(executable, args, {
      cwd: directory, env: { ...process.env, PWD: directory }, stdio: 'inherit', shell: false,
    });
    const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map(signal => [signal, () => child.kill(signal)]);
    for (const [signal, handler] of handlers) process.on(signal, handler);
    try {
      return await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => resolve(code ?? 128 + constants.signals[signal]));
      });
    } finally {
      for (const [signal, handler] of handlers) process.off(signal, handler);
    }
  } catch (error) {
    return fail(error.message, error.code === 'ENOENT' ? 127 : 126);
  }
}
