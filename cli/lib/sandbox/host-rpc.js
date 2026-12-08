import { spawn } from 'node:child_process';
import { json, readJson, rpcError } from './gateway-http.js';

const reserved = new Set(['/c4/receive', '/c4/send', '/c4/control', '/component/upgrade-request']);
const maxBody = 1024 * 1024;
const subprocessTimeout = 4000;

function runSubprocess(spec, { signal }) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(spec.file, spec.args, { detached: true, stdio: ['ignore', 'ignore', 'ignore'] });
    function stop() {
      if (!child.pid) return;
      try { process.kill(-child.pid, 'SIGKILL'); } catch (error) {
        if (error.code !== 'ESRCH') child.kill('SIGKILL');
      }
    }
    const deadline = setTimeout(stop, subprocessTimeout);
    signal.addEventListener('abort', stop, { once: true });
    child.once('error', reject);
    child.once('close', code => {
      clearTimeout(deadline);
      signal.removeEventListener('abort', stop);
      if (code === 0) resolve();
      else reject(rpcError(502, 'SANDBOX_RPC_CHILD_FAILED'));
    });
  });
}

export function guardHostRpc({ routes = new Map(), run = runSubprocess } = {}) {
  const budgets = new Map();
  let readers = 0;

  function drain(component, budget) {
    while (budget.active < 8 && budget.waiting.length) {
      const job = budget.waiting.shift();
      if (job.signal.aborted) {
        job.reject(job.signal.reason);
        continue;
      }
      budget.active += 1;
      Promise.resolve().then(job.start).then(job.resolve, job.reject).finally(() => {
        budget.active -= 1;
        drain(component, budget);
      });
    }
    if (!budget.active && !budget.waiting.length) budgets.delete(component);
  }

  return async (component, req, res) => {
    if (req.method !== 'POST' || !reserved.has(req.url)) throw rpcError(404, 'ROUTE_NOT_FOUND');
    if (Number(req.headers['content-length']) > maxBody) throw rpcError(413, 'SANDBOX_RPC_BODY_TOO_LARGE');
    const handler = routes.get(req.url);
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    if (readers >= 32) throw rpcError(429, 'SANDBOX_RPC_LIMIT');
    readers += 1;
    let data;
    try {
      data = await readJson(req, maxBody);
    } catch (error) {
      if (error.status === 413) throw rpcError(413, 'SANDBOX_RPC_BODY_TOO_LARGE');
      throw rpcError(400, 'INVALID_SANDBOX_RPC');
    } finally {
      readers -= 1;
    }
    if (!handler) throw rpcError(501, 'SANDBOX_RPC_UNAVAILABLE');
    const budget = budgets.get(component) ?? { active: 0, waiting: [] };
    if (budget.waiting.length >= 16) throw rpcError(429, 'SANDBOX_RPC_LIMIT');
    budgets.set(component, budget);
    await new Promise((resolve, reject) => {
      budget.waiting.push({
        start: () => run(handler({ component, data }), controller),
        signal: controller.signal, resolve, reject,
      });
      drain(component, budget);
    });
    json(res, 200, { ok: true });
  };
}
