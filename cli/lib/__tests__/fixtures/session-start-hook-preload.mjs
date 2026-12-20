import fs, { writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { load } from './session-start-hook-loader.mjs';

const scripts = pathToFileURL(path.join(process.env.FIXTURE_HOOK_SCRIPTS, path.sep)).href;
registerHooks({ load: load.bind(null, scripts) });

const loadMs = Number(process.env.FIXTURE_LOAD_MS);
if (loadMs > 0) await sleep(loadMs);

const shard = process.argv.at(-1);
const stdinMarker = process.env.FIXTURE_PRODUCER_STDIN_MARKER;
if (shard === (process.env.FIXTURE_PRODUCER || 'component-hooks') && stdinMarker) {
  const stdin = process.stdin;
  const on = stdin.on;
  stdin.on = function markStdinRead(event, listener) {
    const stream = on.call(this, event, listener);
    if (event === 'data') {
      stdin.on = on;
      writeFileSync(stdinMarker, '');
    }
    return stream;
  };
}
if (shard === process.env.FIXTURE_SLOW_WRITE) {
  const writeSync = fs.writeSync;
  fs.writeSync = function delayStdout(fd, ...args) {
    if (fd === 1) {
      fs.writeSync = writeSync;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FIXTURE_SLOW_WRITE_MS));
    }
    return writeSync(fd, ...args);
  };
}
const blockExit = () => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FIXTURE_SLOW_EXIT_MS));
};
if (shard === process.env.FIXTURE_SLOW_EXIT) {
  process.once('exit', blockExit);
}
if (shard === process.env.FIXTURE_SLOW_EXIT_AFTER_FLAG) {
  const exit = process.exit;
  process.exit = function exitAfterFlag(code) {
    process.once('exit', blockExit);
    exit.call(process, code);
  };
}

if (shard === process.env.FIXTURE_STALL_AFTER_OUTPUT) {
  const exit = process.exit;
  let deferred = false;
  process.exit = function deferNormalExit(code) {
    if (deferred) return exit.call(process, code);
    // The backstop captured this function when it was installed.
    deferred = true;
    setTimeout(() => {}, 60_000);
  };
}
