import { isIP } from 'node:net';

export const DOMAIN_PATTERN = /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)*$/;

export function normalizePublicUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\u0000-\u001f\u007f]/.test(value)) return null;
  const match = /^(https?):\/\/(\[[a-f0-9:.]+\]|[a-z0-9.-]+)(?::([0-9]+))?\/?$/i.exec(value);
  if (!match) return null;
  const [, scheme, host, port] = match;
  const protocol = scheme.toLowerCase();
  if (host.startsWith('[') ? isIP(host.slice(1, -1)) !== 6 : !DOMAIN_PATTERN.test(host)) return null;
  if (port && (protocol !== 'http' || Number(port) < 1 || Number(port) > 65535)) return null;
  try {
    const parsed = new URL(value);
    // Reject alternative IPv4 spellings that the URL parser silently interprets as IP addresses.
    if (isIP(parsed.hostname) === 4 && !isIP(host)) return null;
    return parsed.origin;
  } catch { return null; }
}

export function publicAddress({ public_url = null, domain = null, protocol = null, port = null } = {}) {
  return { public_url, listen: { domain, protocol, port } };
}
