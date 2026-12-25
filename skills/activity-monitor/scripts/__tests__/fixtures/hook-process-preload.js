import fs from 'node:fs';
import { register, syncBuiltinESMExports } from 'node:module';

Date.now = () => Number(process.env.HOOK_FIXTURE_TIME);
const processes = JSON.parse(process.env.HOOK_FIXTURE_PROCESSES);
const readFile = fs.readFileSync;
fs.readFileSync = function (file, ...args) {
  const match = typeof file === 'string' && /^\/proc\/(\d+)\/stat$/.exec(file);
  if (match) {
    const pid = Number(match[1]);
    const [comm, parent, start] = processes[pid === process.ppid ? 'trigger' : pid];
    return `${pid} (${comm}) S ${parent} ${'0 '.repeat(17)}${start} 0\n`;
  }
  return readFile.call(this, file, ...args);
};
syncBuiltinESMExports();
register('./hook-module-trace.js', import.meta.url, { data: process.env.HOOK_FIXTURE_TRACE });
