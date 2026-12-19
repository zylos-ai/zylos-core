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
