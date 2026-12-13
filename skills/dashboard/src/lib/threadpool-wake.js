import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { removeOwnedTree } from '../../../comm-bridge/scripts/remove-owned-tree.js';

const INTERVAL_MS = 60_000;
const HOLD_MS = 20;
const read = promisify(fs.read);

export function threadpoolSize(value = process.env.UV_THREADPOOL_SIZE) {
  // libuv reads the value into a 16-byte buffer, including its terminator.
  if (value === undefined || Buffer.byteLength(value) >= 16) return 4;
  const digits = /^[\t\n\v\f\r ]*[+-]?\d+/.exec(value);
  // libuv assigns atoi's int result to an unsigned int before capping it.
  return Math.min(1024, (Number(digits?.[0]) >>> 0) || 1);
}

function openFifo(dataDir) {
  const root = fs.realpathSync(dataDir);
  const dir = fs.mkdtempSync(path.join(root, '.threadpool-wake-'));
  const fifo = path.join(dir, 'hold');
  const { O_RDONLY, O_WRONLY, O_NONBLOCK } = fs.constants;
  let keeper, writer, reader;
  try {
    execFileSync('mkfifo', ['-m', '600', fifo], { timeout: 1000, stdio: 'ignore' });
    // Open a temporary nonblocking reader so the writer can open immediately.
    keeper = fs.openSync(fifo, O_RDONLY | O_NONBLOCK);
    writer = fs.openSync(fifo, O_WRONLY | O_NONBLOCK);
    reader = fs.openSync(fifo, O_RDONLY);
    // Open descriptors keep the pipe alive after removal from the directory.
    removeOwnedTree(root, dir);
    return { reader, writer };
  } catch (error) {
    if (reader !== undefined) fs.closeSync(reader);
    if (writer !== undefined) fs.closeSync(writer);
    removeOwnedTree(root, dir);
    throw error;
  } finally {
    if (keeper !== undefined) fs.closeSync(keeper);
  }
}

export class ThreadpoolWake {
  constructor({ dataDir, platform = process.platform, size = threadpoolSize(), timers = globalThis,
    log = message => process.stderr.write(`${message}\n`) }) {
    Object.assign(this, { dataDir, platform, size, timers, log });
  }

  start() {
    if (this.platform !== 'darwin' || this.interval) return;
    this.interval = this.timers.setInterval(() => this.run(), INTERVAL_MS);
    this.interval.unref();
  }

  stop() {
    this.timers.clearInterval(this.interval);
    this.interval = null;
    this.release?.();
  }

  async run() {
    if (this.release) return;
    try {
      const { reader, writer } = openFifo(this.dataDir);
      let timer;
      let released = false;
      this.release = () => {
        if (released) return;
        released = true;
        this.timers.clearTimeout(timer);
        // EOF releases current readers and any requests still queued in libuv.
        fs.closeSync(writer);
      };
      try {
        const reads = Array.from({ length: this.size }, () => read(reader, Buffer.alloc(1), 0, 1, null));
        timer = this.timers.setTimeout(this.release, HOLD_MS);
        timer.unref();
        const results = await Promise.allSettled(reads);
        const failure = results.find(result => result.status === 'rejected');
        if (failure) throw failure.reason;
      } finally {
        this.release();
        this.release = null;
        fs.closeSync(reader);
      }
    } catch (error) {
      this.log(`[threadpool-wake] round failed: ${error.code || error.name}`);
    }
  }
}
