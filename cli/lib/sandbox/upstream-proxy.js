import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'dotenv';
import { parseUpstreamProxy } from './egress.js';

const CONNECT_NAMES = ['HTTPS_PROXY', 'https_proxy'];
const HTTP_NAMES = ['HTTP_PROXY', 'http_proxy'];

export async function readProxySettings(root) {
  try { return parse(await readFile(path.join(root, '.env'), 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

function selectProxy(names, settings, env) {
  for (const name of names) {
    const value = settings[name]?.trim() || env[name]?.trim();
    if (!value) continue;
    const url = URL.canParse(value) && new URL(value);
    if (url && url.port === '18080' &&
        ['127.0.0.1', 'localhost', 'localhost.', '[::ffff:7f00:1]'].includes(url.hostname)) continue;
    return { name, value };
  }
  return null;
}

function proxyWarning(settings, connect) {
  if (connect) return null;
  if (settings.PROXY?.trim()) {
    return 'The sandbox gateway no longer reads PROXY. Set HTTPS_PROXY (and HTTP_PROXY if needed).';
  }
  const hasOtherProxy = Object.keys(settings).some(name =>
    /_PROXY(?:_URL)?$/i.test(name) && !['NO_PROXY', 'HTTPS_PROXY'].includes(name.toUpperCase()) &&
    settings[name].trim());
  return hasOtherProxy
    ? 'The sandbox gateway cannot use the other proxy variables in .env for CONNECT. Set HTTPS_PROXY.'
    : null;
}

export async function sandboxProxyWarning(root) {
  const settings = await readProxySettings(root);
  return proxyWarning(settings, selectProxy(CONNECT_NAMES, settings, process.env));
}

export function configureUpstreamProxies(settings, { env = process.env, log = console.info, warn = console.warn } = {}) {
  const connect = selectProxy(CONNECT_NAMES, settings, env);
  const http = selectProxy(HTTP_NAMES, settings, env);
  const warning = proxyWarning(settings, connect);
  if (warning) warn(warning);
  const proxies = {
    connect: parseUpstreamProxy(connect?.value),
    http: parseUpstreamProxy(http?.value),
  };
  for (const [kind, selected, url] of [['CONNECT', connect, proxies.connect], ['HTTP', http, proxies.http]]) {
    log(url ? `Sandbox gateway ${kind} upstream via ${selected.name} (${url.origin})`
      : `Sandbox gateway ${kind} upstream unset`);
  }
  return proxies;
}
