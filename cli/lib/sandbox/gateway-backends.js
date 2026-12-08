import http from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { rpcError } from './gateway-http.js';

function upstreamDashboard(root, request, actions, ready) {
  return http.request({
    socketPath: path.join(root, 'sandbox/dashboard-internal.sock'), path: request.req.url,
    agent: false, signal: request.signal, method: 'GET',
    headers: {
      'X-Zylos-Sandbox-Source': 'component:' + request.component,
      'X-Zylos-Sandbox-Channel': request.component,
      'X-Zylos-Sandbox-Actions': actions.join(','),
    },
  }, ready).end();
}

export function dashboardBackend(root) {
  return async request => {
    const { res, ready } = request;
    for (;;) {
      const actions = request.actions();
      const response = await new Promise((resolve, reject) => {
        upstreamDashboard(root, request, actions, resolve)
          .once('error', () => reject(rpcError(502, 'DASHBOARD_RPC_UNAVAILABLE')));
      });
      try {
        if (request.key === 'stream.read' && response.statusCode === 200) {
          if (!ready(actions)) continue;
        } else request.check();
        const headers = { Connection: 'close' };
        if (response.headers['content-type']) headers['Content-Type'] = response.headers['content-type'];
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
