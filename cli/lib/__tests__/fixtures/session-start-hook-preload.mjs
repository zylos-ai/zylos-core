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
const stdinMarker = shard === 'references' ? process.env.FIXTURE_REFERENCES_START_MARKER
  : shard === (process.env.FIXTURE_PRODUCER || 'component-hooks') ? process.env.FIXTURE_PRODUCER_STDIN_MARKER : '';
if (stdinMarker) {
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
const writeMarker = shard === 'identity' ? process.env.FIXTURE_IDENTITY_WRITE_MARKER : '';
if (writeMarker || shard === process.env.FIXTURE_SLOW_WRITE) {
  const writeSync = fs.writeSync;
  fs.writeSync = function delayStdout(fd, ...args) {
    if (fd === 1) {
      fs.writeSync = writeSync;
      const waitBuffer = new Int32Array(new SharedArrayBuffer(4));
      if (writeMarker) {
        const deadline = performance.now() + 25_000;
        let marker = fs.statSync(writeMarker, { throwIfNoEntry: false });
        while (!marker) {
          if (performance.now() >= deadline) throw new Error(`Timed out waiting for hook marker: ${writeMarker}`);
          Atomics.wait(waitBuffer, 0, 0, 10);
          marker = fs.statSync(writeMarker, { throwIfNoEntry: false });
        }
        const delayMs = Number(process.env.FIXTURE_IDENTITY_WRITE_AFTER_MARKER_MS);
        Atomics.wait(waitBuffer, 0, 0, Math.max(0, marker.mtimeMs + delayMs - Date.now()));
      } else {
        Atomics.wait(waitBuffer, 0, 0, Number(process.env.FIXTURE_SLOW_WRITE_MS));
      }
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
