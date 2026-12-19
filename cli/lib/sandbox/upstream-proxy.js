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

function selectProxy(names, settings, env, warnings) {
  for (const name of names) {
    const value = settings[name]?.trim() || env[name]?.trim();
    if (!value) continue;
    let url;
    try { url = parseUpstreamProxy(value); }
    catch {
      warnings.push('The sandbox gateway skipped ' + name + ' because it is not a valid HTTP or HTTPS proxy URL.');
      continue;
    }
    if (url.port === '18080' &&
        ['127.0.0.1', 'localhost', 'localhost.', '[::ffff:7f00:1]'].includes(url.hostname)) continue;
    return { name, url };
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

function resolveUpstreamProxies(settings, env) {
  const warnings = [];
  const connect = selectProxy(CONNECT_NAMES, settings, env, warnings);
  const http = selectProxy(HTTP_NAMES, settings, env, warnings);
  const missing = proxyWarning(settings, connect);
  if (missing) warnings.push(missing);
  return { connect, http, warning: warnings.join(' ') || null };
}

export async function sandboxProxyWarning(root) {
  const settings = await readProxySettings(root);
  return resolveUpstreamProxies(settings, process.env).warning;
}

export function configureUpstreamProxies(settings, { env = process.env, log = console.info, warn = console.warn } = {}) {
  const { connect, http, warning } = resolveUpstreamProxies(settings, env);
  if (warning) warn(warning);
  for (const [kind, selected] of [['CONNECT', connect], ['HTTP', http]]) {
    log(selected ? 'Sandbox gateway ' + kind + ' upstream via ' + selected.name + ' (' + selected.url.origin + ')'
      : 'Sandbox gateway ' + kind + ' upstream unset');
  }
  return { connect: connect?.url ?? null, http: http?.url ?? null };
}
