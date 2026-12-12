import fs from 'node:fs';
import path from 'node:path';

const limit = 10 * 1024 * 1024;
const file = root => path.join(root, 'sandbox', 'host-access.log');
let warned = false;

export function lastUsed(root, component) {
  for (const name of [file(root), file(root) + '.1']) {
    try {
      const stat = fs.lstatSync(name);
      if (!stat.isFile() || stat.size > limit + 8192) continue;
      const lines = fs.readFileSync(name, 'utf8').split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i]) continue;
        try {
          const row = JSON.parse(lines[i]);
          if (row.component === component && row.status < 400 && row.time) return row.time;
        } catch { /* Skip an incomplete line. */ }
      }
    } catch { /* No readable history yet. */ }
  }
  return null;
}

export function auditAccess(root, req, res, details) {
  const start = performance.now();
  const pathname = req.url.split('?')[0];
  const stream = pathname === '/api/stream';
  function write(event) {
    try {
      const name = file(root);
      fs.mkdirSync(path.dirname(name), { recursive: true, mode: 0o700 });
      const row = { time: new Date().toISOString(), ...details, method: req.method, path: pathname,
        status: res.statusCode, durationMs: Math.round(performance.now() - start), event };
      if (fs.existsSync(name) && fs.lstatSync(name).size >= limit) fs.renameSync(name, name + '.1');
      const fd = fs.openSync(name, fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_WRONLY |
        fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
      try {
        if (!fs.fstatSync(fd).isFile()) throw new Error('invalid log');
        fs.fchmodSync(fd, 0o600);
        fs.writeFileSync(fd, JSON.stringify(row) + '\n');
      } finally { fs.closeSync(fd); }
    } catch {
      if (!warned) console.warn('[dashboard] Could not write host-access.log');
      warned = true;
    }
  }
  if (stream) {
    const head = res.writeHead;
    res.writeHead = function (...args) {
      res.writeHead = head;
      const result = head.apply(this, args);
      write('start');
      return result;
    };
  }
  res.once('close', () => write(stream ? 'end' : undefined));
}
