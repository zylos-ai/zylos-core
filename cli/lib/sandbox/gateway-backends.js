import http from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { SANDBOX_GROUP_CONTROL_LIMIT } from '../../../skills/dashboard/public/js/wb/sandbox-profile.js';
import { SETTINGS_REQUEST_BODY_LIMIT } from '../../../skills/dashboard/public/js/wb/dashboard-routes.js';
import { readBody, rpcError } from './gateway-http.js';

function upstreamDashboard(root, request, actions, body, ready) {
  const signal = body ? AbortSignal.any([request.signal, AbortSignal.timeout(40_000)]) : request.signal;
  return http.request({
    socketPath: path.join(root, 'sandbox/dashboard-internal.sock'), path: request.req.url,
    agent: false, signal, method: request.req.method,
    headers: {
      'X-Zylos-Sandbox-Source': 'component:' + request.component,
      'X-Zylos-Sandbox-Channel': request.component,
      'X-Zylos-Sandbox-Actions': actions.join(','),
      ...(body && { 'Content-Type': 'application/json', 'Content-Length': body.length }),
    },
  }, ready).end(body);
}

export function dashboardBackend(root) {
  return async request => {
    const { res, ready } = request;
    const limit = request.key === 'groups.control' ? SANDBOX_GROUP_CONTROL_LIMIT
      : request.key === 'instance.settings.request' && request.req.method === 'POST' ? SETTINGS_REQUEST_BODY_LIMIT
      : null;
    const body = limit === null ? undefined : await readBody(request.req, limit);
    for (;;) {
      const actions = request.actions();
      // The setup deadline covers admission and upload. Forwarded writes have their own deadline.
      if (body) request.req.socket.gatewayReady();
      const response = await new Promise((resolve, reject) => {
        upstreamDashboard(root, request, actions, body, resolve)
          .once('error', () => reject(rpcError(502, 'DASHBOARD_RPC_UNAVAILABLE')));
      });
      try {
        if (Array.isArray(request.key) && response.statusCode === 200) {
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
