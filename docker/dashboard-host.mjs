#!/usr/bin/env node
// Lets the published Dashboard port reach Dashboard inside the container: sets `host` to 0.0.0.0 in
// components/dashboard/config.json when the file has no `host` or has 127.0.0.1 (the value zylos init
// writes, which the host can never reach inside a container). On first boot seed the
// host before init provisions auth and starts Dashboard. Keep any custom host
// and existing file permissions.
import fs from 'node:fs';
import path from 'node:path';

const file = process.argv[2];
if (!file) {
  console.error('usage: dashboard-host.mjs <components/dashboard/config.json>');
  process.exit(2);
}
let text;
let mode = 0o600;
try {
  text = fs.readFileSync(file, 'utf8');
  mode = fs.statSync(file).mode & 0o777;
} catch (error) {
  if (error.code !== 'ENOENT') {
    console.error(`Dashboard config unreadable (${error.code ?? error.message}); host unchanged`);
    process.exit(1);
  }
  text = '{}';
}
let config;
try { config = JSON.parse(text); } catch {
  console.error('Dashboard config is not valid JSON; host unchanged');
  process.exit(1);
}
if (!config || typeof config !== 'object' || Array.isArray(config)) {
  console.error('Dashboard config is not a JSON object; host unchanged');
  process.exit(1);
}
if (Object.hasOwn(config, 'host') && config.host !== '127.0.0.1') {
  console.log(`Dashboard host kept: ${config.host}`);
  process.exit(0);
}
const previous = Object.hasOwn(config, 'host') ? config.host : 'unset';
config.host = '0.0.0.0';
const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
try {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(temporary, JSON.stringify(config, null, 2) + '\n', { mode, flag: 'wx' });
  fs.chmodSync(temporary, mode);
  fs.renameSync(temporary, file);
} catch (error) {
  try { fs.unlinkSync(temporary); } catch { /* already gone */ }
  console.error(`Dashboard config not written (${error.code ?? error.message}); host unchanged`);
  process.exit(1);
}
console.log(`Dashboard host set: 0.0.0.0 (was ${previous})`);
