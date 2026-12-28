import http from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { componentBodyLimit } from '../../../skills/dashboard/public/js/wb/dashboard-routes.js';
import { readBody, rpcError, write101AndTunnel } from './gateway-http.js';

const speechForwarding = {
  timeout: 130_000, preserveContentType: true, responseHeaders: ['x-zylos-provider', 'x-zylos-warnings'],
};
const forwardingByPermission = new Map([
  ['stt.use', speechForwarding],
  ['tts.use', speechForwarding],
  ['infer.use', { timeout: 70_000, responseHeaders: ['retry-after'] }],
]);

function dashboardHeaders(request, actions) {
  return {
    'X-Zylos-Sandbox-Source': 'component:' + request.component,
    'X-Zylos-Sandbox-Channel': request.component,
    'X-Zylos-Sandbox-Actions': actions.join(','),
    ...(request.grants && { 'X-Zylos-Sandbox-Grants': Buffer.from(JSON.stringify(request.grants())).toString('base64') }),
  };
}

function upstreamDashboard(root, request, actions, body, forwarding, ready) {
  const signal = body ? AbortSignal.any([request.signal, AbortSignal.timeout(forwarding?.timeout ?? 40_000)]) : request.signal;
  const contentType = forwarding?.preserveContentType
    ? request.req.headers['content-type'] || 'application/octet-stream'
    : 'application/json';
  return http.request({
    socketPath: path.join(root, 'sandbox/dashboard-internal.sock'), path: request.req.url,
    agent: false, signal, method: request.req.method,
    headers: {
      ...dashboardHeaders(request, actions),
      ...(body && { 'Content-Type': contentType, 'Content-Length': body.length }),
    },
  }, ready).end(body);
}

export function dashboardBackend(root) {
  return async request => {
    const { res, ready } = request;
    const forwarding = forwardingByPermission.get(request.key);
    const body = ['POST', 'PUT', 'DELETE', 'PATCH'].includes(request.req.method)
      ? await readBody(request.req, componentBodyLimit(request.key))
      : undefined;
    for (;;) {
      const actions = request.actions();
      // The setup deadline covers admission and upload. Forwarded writes have their own deadline.
      if (body) request.req.socket.gatewayReady();
      const response = await new Promise((resolve, reject) => {
        upstreamDashboard(root, request, actions, body, forwarding, resolve)
          .once('error', () => reject(rpcError(502, 'DASHBOARD_RPC_UNAVAILABLE')));
      });
      try {
        if (request.req.url.split('?')[0] === '/api/stream' && response.statusCode === 200) {
          if (!ready(actions)) continue;
        } else request.check();
        const headers = { Connection: 'close' };
        if (response.headers['content-type']) headers['Content-Type'] = response.headers['content-type'];
        for (const name of forwarding?.responseHeaders ?? []) {
          if (response.headers[name]) headers[name] = response.headers[name];
        }
        if (response.statusCode === 403) request.crossChannel();
        res.writeHead(response.statusCode, headers);
        await pipeline(response, res);
        return;
      } finally {
        response.destroy();
      }
    }
  };
}

const websocketHeaders = ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol', 'sec-websocket-extensions'];

export function forwardDashboardUpgrade(root, request, head, { ready, refuse }) {
  const { req, check, signal } = request;
  const client = req.socket;
  const headers = {
    ...dashboardHeaders(request, request.actions()),
    connection: 'Upgrade',
    upgrade: 'websocket',
  };
  for (const name of websocketHeaders) {
    if (req.headers[name] !== undefined) headers[name] = req.headers[name];
  }
  return new Promise((resolve, reject) => {
    const upstream = http.request({
      socketPath: path.join(root, 'sandbox/dashboard-internal.sock'),
      path: req.url, method: req.method, agent: false, headers, signal,
    });
    upstream.once('upgrade', (response, socket, firstBytes) => {
      try {
        check();
        if (response.statusCode !== 101 || response.headers.upgrade?.toLowerCase() !== 'websocket') {
          throw rpcError(502, 'DASHBOARD_RPC_UNAVAILABLE');
        }
        ready();
        client.once('close', resolve);
        client.once('end', () => client.destroy());
        socket.once('end', () => socket.destroy());
        write101AndTunnel(client, socket, response.rawHeaders, head, firstBytes);
      } catch (error) {
        socket.destroy();
        reject(error);
      }
    });
    upstream.once('response', response => {
      try {
        check();
        refuse(response.statusCode);
        resolve();
      } catch (error) {
        reject(error);
      } finally {
        response.destroy();
      }
    });
    upstream.once('error', () => reject(rpcError(502, 'DASHBOARD_RPC_UNAVAILABLE')));
    upstream.end();
  });
}
