import { spawn } from 'node:child_process';
import { accessSync, constants as fsConstants, existsSync, realpathSync, statSync } from 'node:fs';
import { constants } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeBinExecutable, resolveBinTarget, validBinEntry } from './bin.js';
import { collisionMessage, commandProviders, isCoreCommandEntry, readCommandRegistry } from './bin-entries.js';
import { componentSkillDirectory } from './component-skill-directory.js';
import { parseSkillMd } from './skill.js';
import { EXEC_UNAVAILABLE, UPGRADE_BLOCKED_EXIT } from './sandbox/exit-codes.js';
import { componentSandboxSelected } from './sandbox/component-sandbox-selection.js';
import { validateSandboxName } from './sandbox/profile-storage.js';
import { recordPath } from './sandbox/component-operation-path.js';
import { readExecResult, writeExecResult } from './sandbox/exec-result.js';
import { componentShareDirectory } from './sandbox/share.js';

export const componentExecUsage = 'zylos component exec <name> -- <command> [args...]';

function fail(message, code = 125) {
  console.error('zylos-exec: ' + message.replace(/[\r\n]+/g, ' '));
  return code;
}

function printHostShareHint(directory) {
  console.error('zylos-exec: If the command uses files, put them in ' + directory.replace(/[\r\n]+/g, ' ') + ' and pass only their filenames.');
}

function findHostCommand(root, directory, command, registry) {
  if (command.includes('/')) return command;
  let denied = false;
  for (const entry of (process.env.PATH ?? '/usr/bin:/bin').split(path.delimiter)) {
    const candidate = path.resolve(directory, entry, command);
    if (isCoreCommandEntry(root, candidate, registry)) continue;
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch (error) {
      if (error.code === 'EACCES') denied = true;
      else if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR' && error.code !== 'ELOOP') throw error;
    }
  }
  throw Object.assign(new Error(command + (denied ? ': permission denied' : ': command not found')),
    { exitCode: denied ? 126 : 127 });
}

export async function componentExec(root, invocation) {
  const declared = invocation[0] === '--declared';
  const structured = declared && invocation[1] === '--schedule-result';
  const report = structured ? writeExecResult : () => {};
  let [name, separator, command, ...args] = declared ? invocation.slice(structured ? 2 : 1) : invocation;
  root = path.resolve(root);
  let directory, sandbox, executable, options;
  try {
    if (!name || separator !== '--' || !command) throw new Error('Usage: ' + componentExecUsage);
    validateSandboxName(name);
    const components = declared
      ? readCommandRegistry(root)
      : (await import('./components.js')).loadComponents(path.join(root, '.zylos/components.json'));
    let skillDir, target;
    if (declared) {
      const { commands, failures } = commandProviders(root, components, command);
      const providers = commands.get(command) ?? [];
      const blocked = failures.filter(({ claimed }) => claimed.includes(command));
      if (blocked.length) {
        const issues = blocked.map(({ component, reason }) => 'Could not read SKILL.md for ' + component + ' (' + reason + ')');
        report('refused');
        const status = fail(issues.join('. '));
        if (providers.length) {
          console.error(collisionMessage(command, providers.map(provider => provider.component),
            'Run ' + command + ' explicitly from a verified component:'));
        }
        return status;
      }
      if (providers.length > 1) {
        report('refused');
        console.error(collisionMessage(command, providers.map(provider => provider.component)));
        return 125;
      }
      if (providers[0]?.component !== name) {
        throw new Error('No current component bin entry for ' + name + ' -- ' + JSON.stringify(command));
      }
      ({ directory: skillDir, target } = providers[0]);
    } else {
      if (!Object.hasOwn(components, name)) throw new Error('Component is not installed: ' + name);
      skillDir = componentSkillDirectory(root, name, components[name]);
      const bins = parseSkillMd(skillDir)?.frontmatter?.bin;
      if (bins && Object.hasOwn(bins, command)) {
        const script = bins[command];
        target = validBinEntry(command, script) && resolveBinTarget(skillDir, script);
        if (!target) throw new Error('Invalid component bin entry: ' + JSON.stringify(command));
      }
    }
    directory = componentShareDirectory(root, name);
    sandbox = componentSandboxSelected(root, name);
    if (!sandbox && existsSync(recordPath(root, name))) {
      const { operationIsInProgress, read: readOperation } = await import('./sandbox/component-operation.js');
      const operation = readOperation(root, name);
      if (operation?.kind === 'switch' && operationIsInProgress(operation)) {
        report('upgrade');
        return fail('Component is switching to sandbox mode. Try again later.', UPGRADE_BLOCKED_EXIT);
      }
    }
    let argv0 = command;
    if (target) {
      try { makeBinExecutable(target); }
      catch (error) { report('refused'); return fail(error.message, 126); }
      argv0 = sandbox ? '/zylos/component/' + path.relative(realpathSync(skillDir), target) : target;
    } else if (!sandbox) {
      argv0 = findHostCommand(root, directory, command, components);
    }
    if (sandbox) {
      executable = process.execPath;
      args = [
        fileURLToPath(new URL('./sandbox/service-exec.js', import.meta.url)),
        JSON.stringify({ root, name, command: argv0, args, workdir: 'share' }),
      ];
      if (structured) args.push('--schedule-result');
      options = { stdio: structured ? ['inherit', 'inherit', 'inherit', 'pipe'] : 'inherit', shell: false };
    } else {
      executable = argv0;
      options = { cwd: directory, env: { ...process.env, PWD: directory }, stdio: 'inherit', shell: false };
    }
  } catch (error) {
    report('refused');
    if (directory && sandbox === false) printHostShareHint(directory);
    return fail(error.message, error.exitCode);
  }

  try {
    const child = spawn(executable, args, options);
    const result = structured && sandbox ? readExecResult(child.stdio[3]) : null;
    const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map(signal => [signal, () => child.kill(signal)]);
    for (const [signal, handler] of handlers) process.on(signal, handler);
    try {
      const [code, signal] = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => resolve([code, signal]));
      });
      report(result ? (await result ?? 'unknown') : 'job');
      if (!sandbox && (signal || code !== 0)) printHostShareHint(directory);
      if (signal) return 128 + constants.signals[signal];
      if (sandbox && code !== 0 && code !== EXEC_UNAVAILABLE && code !== UPGRADE_BLOCKED_EXIT) {
        return fail('Put input files in ' + directory + ' and pass only their filenames.', code);
      }
      return code;
    } finally {
      for (const [signal, handler] of handlers) process.off(signal, handler);
    }
  } catch (error) {
    report('refused');
    if (!sandbox) printHostShareHint(directory);
    return fail(error.message, error.code === 'ENOENT' ? 127 : 126);
  }
}
