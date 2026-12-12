import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ThreadpoolWake, threadpoolSize } from '../src/lib/threadpool-wake.js';

test('pool size follows libuv parsing and limits', () => {
  for (const [input, size] of [['2', 2], ['0', 1], ['2000', 1024], ['abc', 1], ['', 1], [' 2xyz', 2], ['-1', 1024], ['1234567890123456', 4]]) {
    assert.equal(threadpoolSize(input), size, String(input));
  }
  const env = { ...process.env };
  delete env.UV_THREADPOOL_SIZE;
  const url = new URL('../src/lib/threadpool-wake.js', import.meta.url);
  assert.equal(execFileSync(process.execPath, ['--input-type=module', '-e',
    `import { threadpoolSize } from '${url}'; process.stdout.write(String(threadpoolSize()));`],
  { env, encoding: 'utf8', timeout: 3000 }), '4');
});

test('Linux does not start the wake interval or create a FIFO', () => {
  const wake = new ThreadpoolWake({ dataDir: '/unused', platform: 'linux', timers: {
    setInterval: () => assert.fail('wake interval started on Linux'),
  } });
  wake.start();
});

test('one round holds both real workers, skips a busy tick, and releases on stop', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const url = new URL('../src/lib/threadpool-wake.js', import.meta.url);
  const script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { setTimeout as wait } from 'node:timers/promises';
    import { ThreadpoolWake } from '${url}';
    const dir = process.argv[1];
    const timers = {
      setInterval(callback, ms) {
        assert.equal(ms, 60_000);
        this.tick = callback;
        return { unref: () => { this.intervalUnref = true; } };
      },
      clearInterval() { this.tick = null; },
      setTimeout(callback, ms) {
        assert.equal(ms, 20);
        assert.equal(this.release, undefined, 'overlapping round');
        this.release = callback;
        return { unref: () => {} };
      },
      clearTimeout() { this.release = undefined; },
    };
    const wake = new ThreadpoolWake({ dataDir: dir, platform: 'darwin', timers, log: assert.fail });
    wake.start();
    assert.equal(timers.intervalUnref, true);
    const first = timers.tick();
    let complete = false;
    const stat = fs.promises.stat(dir).then(() => { complete = true; });
    await wait(150);
    assert.equal(complete, false, 'stat escaped the occupied threadpool');
    await timers.tick();
    timers.release();
    await Promise.all([first, stat]);
    assert.equal(complete, true);
    const next = timers.tick();
    wake.stop();
    await next;
    assert.equal(timers.tick, null);
    assert.deepEqual(fs.readdirSync(dir), []);
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script, dir], {
    env: { ...process.env, UV_THREADPOOL_SIZE: '2' }, timeout: 3500, stdio: 'pipe',
  });
});
