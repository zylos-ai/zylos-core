import { toolPath } from '../../../skills/comm-bridge/scripts/tool-paths.js';
import { execFile } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const service = 'sandbox-gateway';
const unavailable = reason => ({ status: 503, error: 'GATEWAY_RELOAD_FAILED', reason });

export async function gatewayExited({ runPm2 = exec } = {}) {
  try {
    const { stdout } = await runPm2(toolPath('pm2'), ['jlist'], { timeout: 1000, maxBuffer: 2 * 1024 * 1024 });
    // A cold PM2 daemon prints its startup notice before the list.
    const listStart = stdout.search(/(?:^|\n)\s*\[(?:\s*\{|\s*\])/);
    if (listStart < 0) return false;
    const list = JSON.parse(stdout.slice(listStart));
    // A row without a process name could be the gateway, so the list proves nothing.
    if (list.some(row => typeof row?.name !== 'string')) return false;
    const matches = list.filter(row => row.name === service);
    // The idle gateway is deleted from PM2, so a missing entry means it is not running.
    if (matches.length === 0) return true;
    return matches.length === 1 && matches[0].pid === 0 && ['stopped', 'errored'].includes(matches[0].pm2_env?.status);
  } catch {
    return false;
  }
}

export async function gatewayRequest(root, method, route, body, { timeoutMs = 5000, exited = gatewayExited } = {}) {
  const data = body === undefined ? undefined : JSON.stringify(body);
  const socketPath = path.join(root, 'sandbox/admin.sock');
  if (Buffer.byteLength(socketPath) > 107) return unavailable('GATEWAY_RELOAD_TIMEOUT');
  try {
    return await new Promise((resolve, reject) => {
      const request = http.request({
        socketPath, path: route, method, agent: false,
        signal: AbortSignal.timeout(timeoutMs),
        headers: data === undefined ? undefined : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
      }, response => {
        let content = '';
        response.setEncoding('utf8');
        response.on('data', chunk => {
          content += chunk;
          if (content.length > 2 * 1024 * 1024) request.destroy(new Error('Gateway response too large'));
        });
        response.on('end', () => {
          try {
            const result = JSON.parse(content);
            if (route.startsWith('/admin/upgrade/')) {
              resolve({ ...result, status: response.statusCode });
            } else if (response.statusCode === 200 && result?.ok === true) resolve({ ...result, status: 200 });
            else if (response.statusCode === 400 || response.statusCode === 409) resolve({ status: response.statusCode, error: result.error });
            else if (result?.reason === 'GATEWAY_APPLY_FAILED') resolve(unavailable(result.reason));
            else resolve(unavailable('GATEWAY_RELOAD_TIMEOUT'));
          } catch (error) { reject(error); }
        });
        response.on('error', reject);
      });
      request.on('error', reject);
      request.end(data);
    });
  } catch (error) {
    if (['ENOENT', 'ECONNREFUSED'].includes(error.code) && await exited()) {
      return unavailable('GATEWAY_UNREACHABLE');
    }
    return unavailable('GATEWAY_RELOAD_TIMEOUT');
  }
}

export function reloadSandboxGateway(root, source, { opId, ...options } = {}) {
  return gatewayRequest(root, 'POST', '/admin/reload', { source, opId }, options);
}

export async function restartSandboxGateway(root, { runPm2 = exec } = {}) {
  try {
    const { ensureSandboxGateway } = await import('./gateway-lifecycle.js');
    return await ensureSandboxGateway(root, { restart: true, runPm2 });
  } catch { /* A failed PM2 operation leaves readiness unconfirmed. */ }
  return unavailable('GATEWAY_RELOAD_TIMEOUT');
}

export function requestSandboxUpgrade(root, name, options) {
  return gatewayRequest(root, 'POST', '/admin/upgrade/request', { name, options });
}

export function sandboxUpgradeStatus(root, name) {
  return gatewayRequest(root, 'POST', '/admin/upgrade/status', { name });
}

export function approveSandboxUpgrade(root, name, opId, decline) {
  return gatewayRequest(root, 'POST', '/admin/upgrade/approve', { name, opId, decline });
}
