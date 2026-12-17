import { resolve4, resolve6 } from 'node:dns/promises';
import { BlockList, createConnection, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { pipeline } from 'node:stream/promises';
import http from 'node:http';
import https from 'node:https';

const excluded = new BlockList();
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
// Include special-purpose and transition ranges even where some assignments
// inside them are globally reachable.
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3], ['2001::', 23], ['2001:db8::', 32],
  ['2002::', 16], ['3fff::', 20],
]) excluded.addSubnet(address, bits, isIP(address) === 6 ? 'ipv6' : 'ipv4');

export function isPublicAddress(address, interfaces = networkInterfaces) {
  if (address.includes('%')) return false;
  const family = isIP(address);
  const local = new BlockList();
  for (const addresses of Object.values(interfaces())) {
    for (const row of addresses ?? []) {
      const localFamily = isIP(row.address);
      if (localFamily) local.addAddress(row.address.split('%')[0], localFamily === 6 ? 'ipv6' : 'ipv4');
    }
  }
  if (family && local.check(address, family === 6 ? 'ipv6' : 'ipv4')) return false;
  if (family === 4) return !excluded.check(address);
  return family === 6 && globalV6.check(address, 'ipv6') && !excluded.check(address, 'ipv6');
}

export function parseAuthority(authority) {
  const match = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+):([1-9][0-9]{0,4})$/i.exec(authority);
  if (!match) throw new Error('Invalid CONNECT authority');
  const domain = match[1].toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  const port = Number(match[2]);
  const valid = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(domain);
  if (port > 65535 || domain.length > 253 || (!isIP(domain) && (!valid || /^\d+$/.test(domain.split('.').at(-1))))) {
    throw new Error('Invalid CONNECT authority');
  }
  return { domain, port };
}

export async function resolvePublicAddresses(domain, { v4 = resolve4, v6 = resolve6, interfaces = networkInterfaces } = {}) {
  const lookup = async resolve => {
    try {
      // Query an absolute name and require success (or an explicit negative)
      // from both address families.
      return await resolve(domain + '.');
    } catch (error) {
      if (error.code === 'ENODATA') return [];
      throw error;
    }
  };
  const answers = isIP(domain) ? [domain] : (await Promise.all([lookup(v4), lookup(v6)])).flat();
  if (!answers.length || answers.some(address => !isPublicAddress(address, interfaces))) {
    throw Object.assign(new Error('Destination does not resolve exclusively to public addresses'), {
      code: answers.length ? 'NON_PUBLIC_ADDRESS' : 'ENODATA',
    });
  }
  return [...new Set(answers)];
}

export function parseUpstreamProxy(value) {
  if (!value) return null;
  const proxy = new URL(value);
  if (!['http:', 'https:'].includes(proxy.protocol) || proxy.pathname !== '/' || proxy.search || proxy.hash) {
    throw new Error('Invalid sandbox upstream proxy');
  }
  return proxy;
}

export function dialPinnedAddress(address, port, { proxy, signal, connect = createConnection } = {}) {
  if (!isPublicAddress(address)) return Promise.reject(new Error('Expected a public IP address'));
  if (!proxy) {
    return new Promise((resolve, reject) => {
      const socket = connect({ host: address, port, family: isIP(address), signal });
      socket.on('error', reject);
      socket.once('connect', () => resolve(socket));
    });
  }
  return proxyConnect(isIP(address) === 6 ? '[' + address + ']:' + port : address + ':' + port, proxy, signal);
}

/**
 * Open a tunnel to a host name through the upstream proxy, which resolves the name. Only for a component whose owner
 * turned on network.proxyResolve: the gateway does not see the address the proxy connects to.
 */
export function dialThroughProxy(domain, port, { proxy, signal } = {}) {
  if (!proxy) return Promise.reject(new Error('Expected an upstream proxy'));
  if (isIP(domain)) return Promise.reject(new Error('Expected a host name'));
  return proxyConnect(domain + ':' + port, proxy, signal);
}

function proxyConnect(authority, proxy, signal) {
  const transport = proxy.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const headers = { Host: authority };
    if (proxy.username || proxy.password) {
      const login = decodeURIComponent(proxy.username) + ':' + decodeURIComponent(proxy.password);
      headers['Proxy-Authorization'] = 'Basic ' + Buffer.from(login).toString('base64');
    }
    const request = transport.request({
      hostname: proxy.hostname.replace(/^\[|\]$/g, ''),
      port: proxy.port || undefined,
      method: 'CONNECT',
      path: authority,
      headers,
      agent: false,
      signal,
      maxHeaderSize: 8192,
    });
    request.on('error', reject);
    request.once('connect', (response, socket, head) => {
      socket.on('error', reject);
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new Error('Upstream proxy rejected CONNECT'));
        return;
      }
      socket.pause();
      if (head.length) socket.unshift(head);
      resolve(socket);
    });
    request.end();
  });
}

export function parseHttpTarget(target) {
  const authority = /^http:\/\/([^/?#]+)/i.exec(target)?.[1];
  if (!authority || /[@\\#\x00- \x7f]/.test(target)) throw new Error('Expected an absolute HTTP request target');
  const url = new URL(target);
  const endpoint = parseAuthority(authority + (url.port || /:\d+$/.test(authority) ? '' : ':80'));
  return { ...endpoint, host: authority, path: url.pathname + url.search };
}

function forwardHeaders(headers) {
  const excluded = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'expect']);
  for (const token of (headers.connection ?? '').split(',')) excluded.add(token.trim().toLowerCase());
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !excluded.has(name)));
}

export async function forwardPinnedHttp(req, res, target, upstream, signal, ready) {
  const agent = new http.Agent({ keepAlive: false });
  agent.createConnection = () => upstream;
  try {
    const response = await new Promise((resolve, reject) => {
      const request = http.request({
        agent, signal, method: req.method, host: target.domain, port: target.port, path: target.path,
        headers: { ...forwardHeaders(req.headers), host: target.host, connection: 'close' },
      }, resolve);
      request.once('error', reject);
      // A proxy tunnel arrives paused (see proxyConnect) and the HTTP client never resumes a paused socket. By the
      // 'socket' event its data listener is attached, so nothing is lost.
      request.once('socket', socket => socket.resume());
      req.once('error', error => request.destroy(error));
      req.pipe(request);
    });
    ready();
    res.writeHead(response.statusCode, { ...forwardHeaders(response.headers), connection: 'close' });
    await pipeline(response, res);
  } finally {
    agent.destroy();
    upstream.destroy();
  }
}
