import { isConversationApiPath } from './api-routes.js';
import { routePermission } from './api-key-scope.js';

function allowedMethods(url) {
  const { pathname, searchParams } = url;
  if (pathname === '/api/device-pairing' || pathname === '/api/device-pairing/claim' ||
      pathname === '/api/auth/token') return ['POST'];
  if (pathname === '/api/stream' && searchParams.get('chat') === '1') return ['GET'];
  if (pathname === '/api/capabilities/v1') return ['GET'];
  if (['/api/capabilities/v1/stt/transcribe', '/api/capabilities/v1/stt/stream-ticket',
    '/api/capabilities/v1/tts/synthesize', '/api/capabilities/v1/infer'].includes(pathname)) return ['POST'];
  if (!isConversationApiPath(pathname)) return [];
  const methods = ['GET'];
  if (routePermission('POST', pathname) === 'conversations.send') methods.push('POST');
  if (routePermission('PUT', pathname) === 'conversations.mark_read') methods.push('PUT');
  return methods;
}

export function handleDashboardCors(req, res, url) {
  const methods = allowedMethods(url);
  const preflight = req.method === 'OPTIONS';
  const method = preflight ? req.headers['access-control-request-method'] : req.method;
  if (!methods.includes(method)) return false;

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Zylos-Locale');
  if (url.pathname === '/api/capabilities/v1' || url.pathname.startsWith('/api/capabilities/v1/')) {
    res.setHeader('Access-Control-Expose-Headers', 'X-Zylos-Provider, X-Zylos-Warnings');
  }
  if (url.pathname === '/api/capabilities/v1/infer') {
    res.setHeader('Access-Control-Expose-Headers', 'Retry-After');
  }
  if (!preflight) return false;
  res.setHeader('Access-Control-Allow-Methods', methods.join(', '));
  res.writeHead(204);
  res.end();
  return true;
}
