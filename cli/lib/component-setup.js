import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ZYLOS_DIR } from './config.js';
import { hasConfigureHook, runConfigureHook } from './configure-hook.js';
import { writeEnvEntries } from './env.js';
import { componentNodeCommand } from './sandbox/component-command.js';

export function runComponentSetup({ name, skillDir, dataDir, hooks, values, configureEmpty, stdio, log = () => {} }) {
  const hasValues = Object.keys(values).length > 0;
  let configureResult = null;
  let postInstallResult = null;
  let env;
  if (hasConfigureHook(hooks) && (hasValues || configureEmpty)) {
    log('Running configure hook...');
    configureResult = runConfigureHook({
      componentName: name, skillDir, dataDir, hookRef: hooks.configure, configValues: values, stdio,
    });
    log(configureResult.success ? 'Configure hook complete.' : `Configure hook failed: ${configureResult.error}`);
  } else if (hasValues) {
    env = writeEnvEntries(values, name);
    if (env.error) log(`Could not update .env (${env.error.code}): ${env.error.keys.join(', ')}`);
    if (env.written.length) log(`Saved ${env.written.length} new variable(s) to .env`);
    if (env.updated.length) log(`Updated existing: ${env.updated.join(', ')}`);
    if (env.unchanged.length) log(`Unchanged: ${env.unchanged.join(', ')}`);
  }

  if (hooks['post-install']) {
    log('Running post-install hook...');
    try {
      const hook = path.resolve(skillDir, hooks['post-install']);
      if (!fs.existsSync(hook)) throw new Error('Post-install hook not found.');
      const command = componentNodeCommand(ZYLOS_DIR, name, skillDir, hook);
      execFileSync(command.file, command.args, {
        detached: command.args[0] !== hook,
        cwd: skillDir,
        stdio,
        env: { ...process.env, ZYLOS_COMPONENT: name, ZYLOS_SKILL_DIR: skillDir, ZYLOS_DATA_DIR: dataDir },
      });
      postInstallResult = { success: true };
      log('Post-install hook complete.');
    } catch {
      postInstallResult = { success: false };
      log('Post-install hook failed.');
    }
  }
  return { configureResult, postInstallResult, ...(env && { env }) };
}
