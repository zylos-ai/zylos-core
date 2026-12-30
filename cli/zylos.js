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
  await import('./main.js');
}
