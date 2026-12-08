import http from 'node:http';

export const GATEWAY_SERVICE = 'sandbox-gateway';
export const RELOAD_TIMEOUT_MS = 10000;
const HEALTH_TIMEOUT_MS = 2000;
const READY_DEADLINE_MS = 20000;

/**
 * Why a reload did not confirm. Only an answer from the gateway proves it applied nothing (APPLY_FAILED). A refused
 * connection proves the gateway is gone only once PM2 confirms the process is not online (UNREACHABLE); anything less
 * certain, including a timeout or a connection that broke mid-request, is RELOAD_TIMEOUT, because the old grants and
 * long-lived connections may still be in force.
 */
export const RELOAD_REASONS = Object.freeze(['GATEWAY_APPLY_FAILED', 'GATEWAY_UNREACHABLE', 'GATEWAY_RELOAD_TIMEOUT']);

function requestSocket(socketPath, { method, path, body = null, timeout }) {
  return new Promise(resolve => {
    let settled = false;
    const finish = value => { if (!settled) { settled = true; resolve(value); } };
    const payload = body === null ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      socketPath, method, path,
      headers: payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {},
    }, res => {
      const chunks = [];
      let size = 0;
      res.on('data', chunk => { size += chunk.length; if (size <= 64 * 1024) chunks.push(chunk); });
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { parsed = null; }
        finish({ kind: 'response', status: res.statusCode, body: parsed });
      });
      res.on('error', () => finish({ kind: 'broken' }));
      res.on('aborted', () => finish({ kind: 'broken' }));
    });
    req.setTimeout(timeout, () => { finish({ kind: 'timeout' }); req.destroy(); });
    req.on('error', error => {
      finish(['ENOENT', 'ECONNREFUSED'].includes(error.code) ? { kind: 'refused', code: error.code } : { kind: 'broken', code: error.code });
    });
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * Client for sandbox-gateway's admin socket. `processStatus` answers with the PM2 status of sandbox-gateway
 * ('online', 'stopped', ... or null when it is not in the PM2 list) and throws when PM2 cannot be asked;
 * `restartProcess` restarts it. Both are replaceable in tests, as are the socket request and the clock.
 */
export function createGatewayClient({ socketPath, processStatus, restartProcess, request = requestSocket,
  reloadTimeoutMs = RELOAD_TIMEOUT_MS, readyDeadlineMs = READY_DEADLINE_MS, sleep = ms => new Promise(done => setTimeout(done, ms)),
  now = Date.now, log = () => {} }) {

  async function gatewayExited() {
    try {
      const status = await processStatus();
      return status !== 'online' && status !== 'launching';
    } catch (error) {
      log(`[sandbox] could not read the ${GATEWAY_SERVICE} PM2 status: ${error.message}`);
      return false;
    }
  }

  /** Ask the gateway to apply the saved profiles. Returns { ok: true } or { ok: false, reason, gateway? }. */
  async function reload(source = null) {
    const body = source ? { source } : {};
    const answer = await request(socketPath, { method: 'POST', path: '/admin/reload', body, timeout: reloadTimeoutMs });
    if (answer.kind === 'response') {
      if (answer.status >= 200 && answer.status < 300) return { ok: true };
      const detail = answer.body && typeof answer.body === 'object' ? answer.body : {};
      const reason = typeof detail.reason === 'string' && RELOAD_REASONS.includes(detail.reason) ? detail.reason : 'GATEWAY_APPLY_FAILED';
      const gateway = {
        status: answer.status,
        error: typeof detail.error === 'string' ? detail.error.slice(0, 200) : null,
        message: typeof detail.message === 'string' ? detail.message.slice(0, 1000) : null,
      };
      return { ok: false, reason, gateway };
    }
    if (answer.kind === 'refused' && await gatewayExited()) return { ok: false, reason: 'GATEWAY_UNREACHABLE' };
    return { ok: false, reason: 'GATEWAY_RELOAD_TIMEOUT' };
  }

  async function healthy() {
    const answer = await request(socketPath, { method: 'GET', path: '/admin/health', timeout: HEALTH_TIMEOUT_MS });
    return answer.kind === 'response' && answer.status === 200;
  }

  /** Restart sandbox-gateway and wait until its admin socket answers the health check. */
  async function restart() {
    await restartProcess();
    const deadline = now() + readyDeadlineMs;
    for (;;) {
      if (await healthy()) return { ok: true };
      if (now() >= deadline) return { ok: false };
      await sleep(500);
    }
  }

  return { reload, healthy, restart };
}
