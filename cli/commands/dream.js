import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { SKILLS_DIR, ZYLOS_DIR } from '../lib/config.js';
import { readWorkspaceTimezone } from '../lib/env.js';
import { systemSendEnvironment } from '../../skills/comm-bridge/scripts/c4-system-send-env.js';
import { dreamLock, dreamRunDirectory } from '../../skills/zylos-memory/scripts/dream-lock.js';
import { dateInTimeZone } from '../../skills/zylos-memory/scripts/shared.js';

function readRunStatus(directory) {
  const file = path.join(directory, 'run.json');
  try {
    const { status } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (['ok', 'failed', 'started'].includes(status)) return status;
    throw new Error(`Invalid dream run status in ${file}`);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function dreamCommand(args) {
  if (args.length) {
    console.error('Usage: zylos dream');
    process.exitCode = 1;
    return;
  }

  const date = dateInTimeZone(new Date(), readWorkspaceTimezone(ZYLOS_DIR));
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() - 1);
  const directory = path.join(dreamRunDirectory(ZYLOS_DIR), day.toISOString().slice(0, 10));
  const lease = dreamLock(ZYLOS_DIR);
  if (lease.isActive()) {
    console.log('Dream skipped: already running');
    return;
  }
  const status = readRunStatus(directory);
  if (status === 'ok') {
    console.log('Dream skipped: already succeeded today');
    return;
  }
  const script = path.join(SKILLS_DIR, 'zylos-memory', 'scripts', 'dream.js');
  if (status === 'failed' || status === 'started') {
    fs.accessSync(script, fs.constants.R_OK);
    const archive = `${directory}.retry-${randomUUID()}`;
    if (lease.isActive()) {
      console.log('Dream skipped: already running');
      return;
    }
    fs.renameSync(directory, archive);
  }

  const child = spawn(process.execPath, [script, date], {
    stdio: 'inherit',
    env: systemSendEnvironment({ ...process.env, ZYLOS_DIR }),
  });
  process.exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve(code ?? 1));
  });
}
