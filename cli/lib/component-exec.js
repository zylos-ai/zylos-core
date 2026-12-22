import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { constants } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeBinExecutable, resolveBinTarget, validBinEntry } from './bin.js';
import { componentSkillDirectory, loadComponents } from './components.js';
import { parseSkillMd } from './skill.js';
import { UPGRADE_BLOCKED_EXIT } from './sandbox/admission.js';
import { componentSandboxSelected } from './sandbox/component-command.js';
import { validateSandboxName } from './sandbox/profile-storage.js';
import { EXEC_UNAVAILABLE } from './sandbox/service-exec.js';
import { componentShareDirectory } from './sandbox/share.js';

export const componentExecUsage = 'zylos component exec <name> -- <command> [args...]';

function fail(message, code = 125) {
  console.error('zylos-exec: ' + message.replace(/[\r\n]+/g, ' '));
  return code;
}

export async function componentExec(root, [name, separator, command, ...args]) {
  let directory, sandbox, executable, options;
  try {
    if (!name || separator !== '--' || !command) throw new Error('Usage: ' + componentExecUsage);
    validateSandboxName(name);
    const components = loadComponents(path.join(root, '.zylos/components.json'));
    if (!Object.hasOwn(components, name)) throw new Error('Component is not installed: ' + name);
    directory = componentShareDirectory(root, name);
    sandbox = componentSandboxSelected(root, name);
    if (sandbox) {
      const skillDir = componentSkillDirectory(root, name, components[name]);
      const bins = parseSkillMd(skillDir)?.frontmatter?.bin;
      let argv0 = command;
      if (bins && Object.hasOwn(bins, command)) {
        const script = bins[command];
        const target = validBinEntry(command, script) && resolveBinTarget(skillDir, script);
        if (!target) throw new Error('Invalid component bin entry: ' + JSON.stringify(command));
        try { makeBinExecutable(target); }
        catch (error) { return fail(error.message, 126); }
        argv0 = '/zylos/component/' + path.relative(realpathSync(skillDir), target);
      }
      executable = process.execPath;
      args = [
        fileURLToPath(new URL('./sandbox/service-exec.js', import.meta.url)),
        JSON.stringify({ root, name, command: argv0, args, workdir: 'share' }),
      ];
      options = { stdio: 'inherit', shell: false };
    } else {
      const bins = components[name]?.bin;
      executable = bins && Object.hasOwn(bins, command) ? bins[command] : command;
      options = { cwd: directory, env: { ...process.env, PWD: directory }, stdio: 'inherit', shell: false };
    }
  } catch (error) {
    return fail(error.message);
  }

  try {
    const child = spawn(executable, args, options);
    const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map(signal => [signal, () => child.kill(signal)]);
    for (const [signal, handler] of handlers) process.on(signal, handler);
    try {
      const [code, signal] = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => resolve([code, signal]));
      });
      if (signal) return 128 + constants.signals[signal];
      if (sandbox && code !== 0 && code !== EXEC_UNAVAILABLE && code !== UPGRADE_BLOCKED_EXIT) {
        return fail('Put input files in ' + directory + ' and pass only their filenames.', code);
      }
      return code;
    } finally {
      for (const [signal, handler] of handlers) process.off(signal, handler);
    }
  } catch (error) {
    return fail(error.message, error.code === 'ENOENT' ? 127 : 126);
  }
}
