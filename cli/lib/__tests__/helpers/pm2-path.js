// Import before Core so its process-wide lookup never selects the host PM2.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-pm2-'));
const command = path.join(dir, 'pm2');
fs.writeFileSync(command, '#!/bin/sh\nexit 98\n', { mode: 0o755 });
process.env.PATH = dir + path.delimiter + process.env.PATH;
after(() => fs.rmSync(dir, { recursive: true, force: true }));

export function selectPm2Fixture(file) {
  fs.rmSync(command, { force: true });
  if (fs.existsSync(file)) fs.symlinkSync(file, command);
}
