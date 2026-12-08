import http from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { rpcError, tunnel } from './gateway-http.js';

const dashboardRoute = '/v1/sandbox/rpc';

function upstreamDashboard(root, request, options, { data, signal }, ready) {
  const body = options.method === 'POST' ? JSON.stringify(data ?? null) : undefined;
  const scope = request.grant.scope;
  return http.request({
    socketPath: path.join(root, 'sandbox/dashboard-internal.sock'), path: dashboardRoute, agent: false, signal,
    ...options,
    headers: {
      ...options.headers,
      'X-Zylos-Sandbox-Id': request.id,
      'X-Zylos-Sandbox-Component': request.component,
      'X-Zylos-Sandbox-Action': request.grant.key,
      ...(scope === undefined ? {} : { 'X-Zylos-Sandbox-Scope': encodeURIComponent(JSON.stringify(scope)) }),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }),
    },
  }, ready).end(body);
}

export function dashboardBackend(root) {
  return async request => {
    const { res, ready } = request;
    const response = await new Promise((resolve, reject) => {
      upstreamDashboard(root, request, { method: 'POST' }, request, resolve)
        .once('error', () => reject(rpcError(502, 'DASHBOARD_RPC_UNAVAILABLE')));
    });
    try {
      ready();
      const headers = { Connection: 'close' };
      if (response.headers['content-type']) headers['Content-Type'] = response.headers['content-type'];
      res.writeHead(response.statusCode, headers);
      await pipeline(response, res);
    } finally {
      response.destroy();
    }
  };
}

const wsHeaders = ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol', 'sec-websocket-extensions'];

export function dashboardUpgradeBackend(root) {
  return request => new Promise((resolve, reject) => {
    const { socket, req, ready, head } = request;
    const headers = { Connection: 'Upgrade', Upgrade: 'websocket' };
    for (const name of wsHeaders) {
      if (typeof req.headers[name] === 'string') headers[name] = req.headers[name];
    }
    upstreamDashboard(root, request, { method: 'GET', headers }, request, reply => {
      reply.destroy();
      reject(rpcError(502, 'DASHBOARD_UPGRADE_REJECTED'));
    }).once('error', reject).once('upgrade', (reply, upstream, upstreamHead) => {
      upstream.on('error', () => socket.destroy());
      try {
        if (reply.statusCode !== 101 || reply.headers.upgrade?.toLowerCase() !== 'websocket') {
          throw rpcError(502, 'DASHBOARD_UPGRADE_REJECTED');
        }
        ready();
        const lines = ['HTTP/1.1 101 Switching Protocols', 'Connection: Upgrade', 'Upgrade: websocket'];
        for (const name of [...wsHeaders.slice(2), 'sec-websocket-accept']) {
          if (typeof reply.headers[name] === 'string') lines.push(name + ': ' + reply.headers[name]);
        }
        if (upstreamHead.length) upstream.unshift(upstreamHead);
        tunnel(socket, upstream, head, lines.join('\r\n') + '\r\n\r\n');
        // Keep the RPC slot occupied until the upgrade closes.
        socket.once('close', resolve);
      } catch (error) {
        upstream.destroy();
        reject(error);
      }
    });
  });
}
