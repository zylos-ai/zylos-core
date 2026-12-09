import { spawn } from 'node:child_process';
import { json, readJson, rpcError } from './gateway-http.js';

const reserved = new Set(['/c4/receive', '/c4/send', '/c4/control', '/c4/owner-notice', '/component/upgrade-request']);
const maxBody = 1024 * 1024;
const subprocessTimeout = 35000;

function runSubprocess(spec, { signal }) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(spec.file, spec.args, {
      detached: true, stdio: ['pipe', 'pipe', 'pipe'], env: spec.env,
    });
    let stopped = false;
    let watchdog;
    function kill(signal) {
      if (!child.pid) return;
      try { process.kill(-child.pid, signal); } catch (error) {
        if (error.code !== 'ESRCH') child.kill(signal);
      }
    }
    function stop() {
      if (stopped) return;
      stopped = true;
      kill('SIGTERM');
      watchdog = setTimeout(() => kill('SIGKILL'), 1000);
    }
    const deadline = setTimeout(stop, subprocessTimeout);
    const buffers = { stdout: '', stderr: '' };
    for (const stream of ['stdout', 'stderr']) {
      child[stream].setEncoding('utf8');
      child[stream].on('data', chunk => { buffers[stream] = (buffers[stream] + chunk).slice(0, 8192); });
    }
    child.stdin.on('error', () => {});
    child.stdin.end(spec.input);
    signal.addEventListener('abort', stop, { once: true });
    child.once('error', reject);
    child.once('close', code => {
      clearTimeout(deadline);
      clearTimeout(watchdog);
      signal.removeEventListener('abort', stop);
      if (stopped || code === null) reject(rpcError(502, 'SANDBOX_RPC_CHILD_FAILED'));
      else resolve({ ...buffers, exitCode: code });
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

  return async (component, req, res, policy = {}) => {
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
    const output = await new Promise((resolve, reject) => {
      budget.waiting.push({
        start: async () => {
          const spec = await handler({ component, data, ...policy });
          controller.signal.throwIfAborted();
          req.socket.gatewayReady?.();
          if (typeof spec === 'function') return spec(controller);
          return run(spec, controller);
        },
        signal: controller.signal, resolve, reject,
      });
      drain(component, budget);
    });
    if (req.url === '/c4/owner-notice') json(res, 200, { ok: true });
    else json(res, req.url === '/component/upgrade-request' ? 202 : 200, { ok: true, ...output });
  };
}
