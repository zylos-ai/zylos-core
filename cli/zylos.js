#!/usr/bin/env node

import os from 'node:os';
import path from 'node:path';

// Ensure ~/.local/bin is in PATH (Claude Code installs there)
const localBin = path.join(os.homedir(), '.local', 'bin');
if (!process.env.PATH.split(':').includes(localBin)) {
  process.env.PATH = `${localBin}:${process.env.PATH}`;
}

const args = process.argv.slice(2);
if (args[0] === 'component' && args[1] === 'exec') {
  try {
    const { ZYLOS_DIR } = await import('./lib/config.js');
    const { componentExec } = await import('./lib/component-exec.js');
    process.exitCode = await componentExec(ZYLOS_DIR, args.slice(2));
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
} else if (args[0] === 'component' && args[1] === 'schedule-run') {
  const { ZYLOS_DIR } = await import('./lib/config.js');
  const { runComponentSchedule } = await import('./lib/component-schedule-run.js');
  process.exitCode = await runComponentSchedule(ZYLOS_DIR, args.slice(2));
} else {
  await clearSessionCredentials();
  await import('./main.js');
}

// Clear saved session overrides before login or service setup captures them.
async function clearSessionCredentials() {
  const raw = process.env.ZYLOS_MODEL_CONFIG;
  if (!raw) return;
  let config;
  try { config = JSON.parse(raw); } catch { return; }
  const { BUILTIN_CREDENTIAL, recordCredential } = await import('./lib/runtime-credential.js');
  const credential = recordCredential(config);
  if (!credential || credential === BUILTIN_CREDENTIAL) return;
  const { getRuntime, SUPPORTED_RUNTIMES } = await import('./lib/runtime/index.js');
  if (!SUPPORTED_RUNTIMES.includes(config.runtime)) return;
  const adapter = await getRuntime(config.runtime);
  for (const key of adapter.credentials.envKeys) delete process.env[key];
}
