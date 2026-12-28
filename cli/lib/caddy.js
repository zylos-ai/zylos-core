import { toolPath } from '../../skills/comm-bridge/scripts/tool-paths.js';
/**
 * Caddy route management for zylos components.
 *
 * Components declare `http_routes` in SKILL.md frontmatter.
 * This module manages marker-based route blocks in the Caddyfile:
 *   # BEGIN zylos-component:<name>
 *   ...routes...
 *   # END zylos-component:<name>
 *
 * Routes are inserted inside the existing domain { ... } block.
 * Uses `caddy validate` before reload; auto-rollback on failure.
 *
 * User-space Caddy:
 *   Binary:    ~/zylos/bin/caddy
 *   Caddyfile: ~/zylos/http/Caddyfile
 *   Managed by PM2 (no sudo needed for validate/reload)
 */

import fs from 'node:fs';
import path from 'node:path';
import { execSync, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { CADDYFILE, CADDY_BIN, ZYLOS_DIR, getZylosConfig } from './config.js';
import { readPm2List } from './pm2.js';

/**
 * Check if Caddy is available (binary + Caddyfile exist).
 */
export function isCaddyAvailable(zylosDir) {
  const caddyBin = zylosDir ? path.join(zylosDir, 'bin/caddy') : CADDY_BIN;
  const caddyfile = zylosDir ? path.join(zylosDir, 'http/Caddyfile') : CADDYFILE;
  return fs.existsSync(caddyBin) && fs.existsSync(caddyfile);
}

/**
 * Generate Caddy handle blocks from http_routes array.
 *
 * Supported route types:
 *   - reverse_proxy: proxies to a target, optionally stripping a prefix
 *
 * @param {Array} httpRoutes - Array of { path, type, target, strip_prefix? }
 * @returns {string} Caddy configuration block (indented for domain block)
 */
export function generateRouteBlocks(httpRoutes, publicWeb) {
  const lines = [];
  for (const route of httpRoutes) {
    if (route.type === 'reverse_proxy') {
      // For wildcard paths like /foo/*, redirect bare /foo to /foo/
      if (route.path.endsWith('/*')) {
        const basePath = route.path.slice(0, -2);
        lines.push(`    redir ${basePath} ${basePath}/ permanent`);
      }
      lines.push(`    handle ${route.path} {`);
      if (route.strip_prefix) {
        lines.push(`        uri strip_prefix ${route.strip_prefix}`);
      }
      if (route.strip_prefix || publicWeb) {
        lines.push(`        reverse_proxy ${route.target} {`);
        if (route.strip_prefix) lines.push(`            header_up X-Forwarded-Prefix ${route.strip_prefix}`);
        if (publicWeb) lines.push(`            header_up X-Zylos-Public-Route ${route.publicGrant}`);
        lines.push('        }');
      } else {
        lines.push(`        reverse_proxy ${route.target}`);
      }
      lines.push(`    }`);
    }
  }
  return lines.join('\n');
}

const hostPortsComment = '# zylos-host-ports';

/**
 * Generate a copyable Caddy snippet for manual component route setup.
 * The snippet is intended to be pasted inside an existing Caddy site block.
 *
 * @param {string} componentName
 * @param {Array} httpRoutes - Array of { path, type, target, strip_prefix? }
 * @param {boolean} [publicWeb] - Include the public web grant header on sandbox routes.
 * @param {Object<string, number|null>} [hostPorts] - Host ports by route path, with null for unknown ports. An empty record is valid.
 * @returns {string} Caddy configuration snippet with zylos markers
 */
export function generateManualRouteSnippet(componentName, httpRoutes, publicWeb, hostPorts) {
  return [
    `    # BEGIN zylos-component:${componentName}`,
    ...(hostPorts ? [`    ${hostPortsComment} ${JSON.stringify(hostPorts)}`] : []),
    ...(httpRoutes.length || !hostPorts ? [generateRouteBlocks(httpRoutes, publicWeb)] : []),
    `    # END zylos-component:${componentName}`,
  ].join('\n');
}

/** Inspect exact marker lines before any operation can remove a route block. */
export function inspectCaddyRouteMarkers(content, componentName) {
  const begin = `# BEGIN zylos-component:${componentName}`;
  const end = `# END zylos-component:${componentName}`;
  const unpairedError = `Unpaired Caddy route markers for ${componentName}; repair the Caddyfile before continuing`;
  const lines = content.split('\n');
  const blocks = [];
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const marker = lines[i].trim(); // Also accepts indentation, trailing spaces and CRLF.
    if (marker === begin) {
      if (start !== -1) return { success: false, error: unpairedError };
      start = i;
    } else if (marker === end) {
      if (start === -1) return { success: false, error: unpairedError };
      blocks.push({ start, end: i, lines: lines.slice(start + 1, i) });
      start = -1;
    }
  }
  if (start !== -1) return { success: false, error: unpairedError };
  return { success: true, blocks };
}

/** Check an existing Caddyfile even when the Caddy binary is unavailable. */
export function checkCaddyRouteMarkers(componentName, deps = {}) {
  const exists = deps.existsSync || fs.existsSync;
  const read = deps.readFileSync || fs.readFileSync;
  if (!exists(CADDYFILE)) return { success: true, blocks: [] };
  try {
    return inspectCaddyRouteMarkers(read(CADDYFILE, 'utf8'), componentName);
  } catch (err) {
    // An unreadable Caddyfile cannot be changed by the route step. Preserve
    // the existing non-fatal behavior; that step reports the read error.
    return { success: true, blocks: [], readError: err.message };
  }
}

function stripMarkerBlocks(content, blocks) {
  if (!blocks.length) return content;
  const lines = content.split('\n');
  const removed = new Set();
  for (const block of blocks) {
    for (let i = block.start; i <= block.end; i++) removed.add(i);
  }
  // Removing a block between other routes can leave an extra blank line on
  // every upgrade. Keep the original two-newline limit for stable output.
  return lines.filter((_, i) => !removed.has(i)).join('\n').replace(/\n{3,}/g, '\n\n');
}

function parseTargetPort(target) {
  const match = /^(?:\[[0-9a-fA-F:.]+\]|[a-zA-Z0-9._-]+):([0-9]+)$/.exec(target);
  if (!match) return null;
  const port = Number(match[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

const reservedPaths = ['/health', '/console', '/dashboard', '/sandbox'];
const coversPath = (parent, child) => parent === '/' || child === parent || child.startsWith(parent + '/');
const overlapsPath = (a, b) => coversPath(a, b) || coversPath(b, a);
const literalPath = /^\/(?:[a-z0-9._~-]+\/)*[a-z0-9._~-]+$/i;

export function publicWebRouteConflict(component, route, caddyfile = '') {
  if (route === '/' || reservedPaths.some(reserved => coversPath(reserved, route.toLowerCase()))) {
    return `Public web route ${route} is reserved.`;
  }
  if (!coversPath('/' + component, route)) return `Public web route ${route} must be under /${component}.`;
  if (!literalPath.test(route) || route.split('/').some(part => part === '.' || part === '..')) {
    return `Public web route ${route} must be a literal URL path.`;
  }
  const wanted = route.toLowerCase();
  let owner;
  for (const line of caddyfile.split('\n')) {
    const marker = /^\s*# (BEGIN|END) zylos-component:(\S+)\s*$/.exec(line);
    if (marker) {
      owner = marker[1] === 'BEGIN' ? marker[2] : undefined;
      continue;
    }
    if (!owner || owner === component) continue;
    const [directive, ...tokens] = line.trim().split(/\s+/);
    if (directive !== 'handle' && directive !== 'handle_path' && directive !== 'redir') continue;
    const matcher = tokens[0]?.replace(/^"(.*)"$/, '$1').toLowerCase();
    if (!matcher?.startsWith('/')) continue;
    const star = matcher.indexOf('*');
    const base = (star === -1 ? matcher : matcher.slice(0, star)).replace(/\/$/, '') || '/';
    if (overlapsPath(base, wanted) || (star !== -1 && !matcher.slice(0, star).endsWith('/') && wanted.startsWith(base))) {
      return `Public web route ${route} overlaps a route for ${owner}.`;
    }
  }
}

export function publicWebSocket(root = ZYLOS_DIR, name) {
  return path.join(root, 'sandbox/web', name + '.sock');
}

export function selectPublicWebRoutes(name, httpRoutes, profile, caddyfile = '', hostPorts = {}) {
  const routes = [];
  const notices = [];
  const ports = new Set();
  if (!profile?.enabled || !profile.publicWeb?.enabled) return { routes, notices };
  const grants = [...profile.publicWeb.routes].sort((a, b) => b.length - a.length);
  for (const route of httpRoutes) {
    if (route?.type !== 'reverse_proxy' || typeof route.path !== 'string') continue;
    const pathname = route.path.replace(/\/\*$/, '');
    const grant = grants.find(grant => coversPath(grant, pathname));
    if (!grant) continue;
    const conflict = publicWebRouteConflict(name, grant, caddyfile) || publicWebRouteConflict(name, pathname, caddyfile);
    if (conflict) {
      notices.push(conflict);
      continue;
    }
    if (route.strip_prefix && (!literalPath.test(route.strip_prefix) || !coversPath(route.strip_prefix, pathname))) {
      notices.push(`Public web route ${route.path} has an invalid strip prefix.`);
      continue;
    }
    const defaultPort = parseTargetPort(route.target);
    if (!defaultPort) {
      notices.push(`Public web route ${route.path} needs a valid port.`);
      continue;
    }
    const hostPort = hostPorts[route.path];
    ports.add(Number.isInteger(hostPort) ? hostPort : defaultPort);
    routes.push({ ...route, publicGrant: grant });
  }
  if (ports.size > 1) {
    notices.push('Public web routes must use the same port.');
    return { routes: [], notices };
  }
  return { routes, notices, port: [...ports][0] };
}

function readHostPortRecord(lines) {
  const comments = lines.map(line => line.trim())
    .filter(line => line === hostPortsComment || line.startsWith(hostPortsComment + ' ') || line.startsWith(hostPortsComment + '\t'));
  if (comments.length === 0) return undefined;
  if (comments.length !== 1) return null;
  try {
    const record = JSON.parse(comments[0].slice(hostPortsComment.length));
    if (record && typeof record === 'object' && !Array.isArray(record)
      && Object.values(record).every(port => port === null || (Number.isInteger(port) && port >= 1 && port <= 65535))) {
      return record;
    }
  } catch {
    // Invalid records cannot provide a port or establish that a path is new.
  }
  return null;
}

/** Read only the handle/reverse_proxy structure within this component's blocks. */
function readBlockPorts(blocks) {
  const paths = new Map();
  const reasons = new Map();
  let malformed = false;
  const records = [];
  let hasSocket = false;
  const legacySocketPaths = new Set();
  for (const block of blocks) {
    const record = readHostPortRecord(block.lines);
    if (record !== undefined) records.push(record);
    const seenInBlock = new Set();
    let current = null;
    let depth = 0;
    for (const line of block.lines) {
      const text = line.trim();
      if (text.startsWith('#')) continue;
      if (!current) {
        const match = /^handle\s+(\S+)\s*\{$/.exec(text);
        if (!match) continue;
        current = { path: match[1], targets: [] };
        depth = 1;
        continue;
      }
      const proxy = /^reverse_proxy\s+(\S+)(?:\s*\{)?$/.exec(text);
      if (proxy) current.targets.push(proxy[1]);
      depth += (text.match(/\{/g) || []).length - (text.match(/\}/g) || []).length;
      if (depth === 0) {
        const [target] = current.targets;
        if (current.targets.length === 1 && /^"?unix\//.test(target)) {
          hasSocket = true;
          if (record === undefined) legacySocketPaths.add(current.path);
          current = null;
          continue;
        }
        const port = current.targets.length === 1 ? parseTargetPort(target) : null;
        const previous = paths.get(current.path);
        if (seenInBlock.has(current.path)) {
          paths.set(current.path, null);
          reasons.set(current.path, 'duplicate path');
        } else if (previous === undefined) {
          paths.set(current.path, port);
          if (port === null) reasons.set(current.path, current.targets.length === 1 ? 'target is not a valid host:port' : 'reverse_proxy target count is not 1');
        } else if (previous !== port) {
          paths.set(current.path, null);
          reasons.set(current.path, 'duplicate blocks have different ports or an unrecognized format');
        }
        seenInBlock.add(current.path);
        current = null;
      }
    }
    if (current) {
      malformed = true;
      paths.set(current.path, null);
      reasons.set(current.path, 'incomplete handle block');
    }
  }
  const ports = [...paths.values()];
  const singlePort = !malformed && ports.length > 0 && ports.every(port => port !== null && port === ports[0])
    ? ports[0] : null;
  const globalReason = malformed ? 'incomplete handle block'
    : ports.length === 0 ? 'no recognizable handle routes'
      : new Set(ports.filter(port => port !== null)).size > 1 ? 'existing blocks use different ports'
        : 'existing port cannot be determined uniquely';
  return { paths, reasons, singlePort, globalReason, records, hasSocket, legacySocketPaths };
}

// A missing key in a complete record means the path was added in sandbox mode.
// Null means an existing port could not be determined.
function previousHostPort(old, pathname) {
  if (old.paths.has(pathname)) return old.paths.get(pathname);
  if (!old.records.length && !old.hasSocket) return old.singlePort;
  if (old.records.includes(null) || !old.records.length || old.legacySocketPaths.has(pathname)) return null;
  const values = old.records.map(record => Object.hasOwn(record, pathname) ? record[pathname] : undefined);
  return values.every(port => port === values[0]) ? values[0] : null;
}

function recordHostPorts(httpRoutes, blocks, unreadable) {
  const old = readBlockPorts(blocks);
  const entries = [];
  for (const route of unreadable || blocks.length ? httpRoutes : []) {
    if (route?.type !== 'reverse_proxy') continue;
    const port = unreadable ? null : previousHostPort(old, route.path);
    if (port !== undefined) entries.push([route.path, port]);
  }
  return Object.fromEntries(entries);
}

export function resolvePublicWebSelection(root, name, httpRoutes, profile) {
  if (!profile?.enabled || !profile.publicWeb?.enabled || !httpRoutes.length) {
    return selectPublicWebRoutes(name, httpRoutes, profile);
  }
  let caddyfile;
  let unreadable;
  try {
    caddyfile = fs.readFileSync(path.join(root, 'http/Caddyfile'), 'utf8');
  } catch (error) {
    unreadable = error.code !== 'ENOENT';
  }
  const inspection = inspectCaddyRouteMarkers(caddyfile ?? '', name);
  const hostPorts = recordHostPorts(httpRoutes, inspection.blocks ?? [], unreadable || !inspection.success);
  return selectPublicWebRoutes(name, httpRoutes, profile, caddyfile, hostPorts);
}

/** Generate routes from the new manifest, substituting only known old ports. */
export function resolveCaddyRoutePorts(componentName, httpRoutes, blocks) {
  if (!blocks.length) return { routes: httpRoutes, portSource: 'default' };
  const old = readBlockPorts(blocks);
  const routes = [];
  const fallbackReasons = [];
  let usedCaddy = false;
  for (const route of httpRoutes) {
    if (route.type !== 'reverse_proxy') { routes.push(route); continue; }
    const matched = old.paths.has(route.path);
    const port = previousHostPort(old, route.path);
    if (port === undefined) {
      routes.push(route);
      continue;
    }
    const target = typeof route.target === 'string' ? /^(.*):([0-9]+)$/.exec(route.target) : null;
    if (port !== null && target) {
      routes.push({ ...route, target: `${target[1]}:${port}` });
      usedCaddy = true;
    } else {
      routes.push(route);
      const reason = matched ? old.reasons.get(route.path) || old.globalReason : old.globalReason;
      fallbackReasons.push(`${route.path || '(unknown path)'}: ${target ? reason : 'new target format does not allow safe port replacement'}`);
    }
  }
  const notices = [];
  if (blocks.length > 1) notices.push('Duplicate route blocks found');
  if (fallbackReasons.length) {
    notices.push(`Could not determine the existing port for ${componentName} (${fallbackReasons.join('; ')}); used the new default target. If the port was customized for this deployment, set it again.`);
  }
  return { routes, portSource: usedCaddy && !fallbackReasons.length ? 'caddy' : 'default', notice: notices.join('; ') || undefined, duplicateBlocks: blocks.length > 1 };
}

/**
 * Switch the protocol in an existing Caddyfile (http ↔ https).
 * Preserves all component routes. Validates and reloads.
 *
 * @param {string} domain - The domain name
 * @param {string} protocol - 'https' or 'http'
 * @returns {{ success: boolean, error?: string }}
 */
export function switchProtocol(domain, protocol) {
  if (!isCaddyAvailable()) {
    return { success: false, error: 'caddy_not_available' };
  }

  let original;
  try {
    original = fs.readFileSync(CADDYFILE, 'utf8');
  } catch (err) {
    return { success: false, error: `Cannot read Caddyfile: ${err.message}` };
  }

  // Read port from config if set (local address mode)
  const cfg = getZylosConfig();
  const configPort = cfg.port;

  let newAddress;
  if (configPort != null) {
    // Local address mode: port overrides protocol (always HTTP on explicit port)
    newAddress = `http://${domain}:${configPort}`;
  } else {
    newAddress = protocol === 'http' ? `http://${domain}` : domain;
  }

  // Replace the site address line: matches bare domain or http://domain
  // The site address is the first non-comment, non-empty line ending with {
  const lines = original.split('\n');
  let replaced = false;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('#') || trimmed === '') continue;
    if (trimmed.endsWith('{')) {
      lines[i] = `${newAddress} {`;
      replaced = true;
      break;
    }
  }

  if (!replaced) {
    return { success: false, error: 'Cannot find site address in Caddyfile' };
  }

  // Update or add the protocol comment
  let newContent = lines.join('\n');
  if (/^# Protocol: .+$/m.test(newContent)) {
    newContent = newContent.replace(/^# Protocol: .+$/m, `# Protocol: ${protocol}`);
  } else {
    // Insert after the Domain comment for old Caddyfiles
    newContent = newContent.replace(/^(# Domain: .+)$/m, `$1\n# Protocol: ${protocol}`);
  }

  const result = validateAndDeploy(newContent, original);
  if (!result.success) return result;

  return { success: true };
}

/**
 * Find the closing `}` of the first (primary) server block in a Caddyfile.
 * Tracks brace depth starting from the first `{` to find its matching `}`.
 * Skips comment lines and Caddy global options blocks (label-less `{` at top).
 * Returns the character index of the closing brace, or -1 if not found.
 */
function findPrimaryBlockEnd(content) {
  let depth = 0;
  let inBlock = false;
  let skippingGlobal = false;

  for (let i = 0; i < content.length; i++) {
    // Skip comment lines (# to end of line)
    if (content[i] === '#') {
      while (i < content.length && content[i] !== '\n') i++;
      continue;
    }

    if (content[i] === '{') {
      depth++;
      if (!inBlock && !skippingGlobal) {
        // Check if this is a global options block: no site address before {
        const lineStart = content.lastIndexOf('\n', i) + 1;
        const before = content.slice(lineStart, i).trim();
        if (before === '' && depth === 1) {
          skippingGlobal = true;
        } else {
          inBlock = true;
        }
      }
    } else if (content[i] === '}') {
      depth--;
      if (skippingGlobal && depth === 0) {
        skippingGlobal = false;
      } else if (inBlock && depth === 0) {
        return i;
      }
    }
  }

  return -1;
}

/**
 * Apply Caddy routes for a component.
 * Reads Caddyfile, removes existing markers for this component (if any),
 * generates new route blocks, inserts before closing `}` of the domain block,
 * validates, and reloads.
 *
 * @param {string} componentName
 * @param {Array} httpRoutes - Array of { path, type, target, strip_prefix? }
 * @returns {{ success: boolean, action: string, error?: string }}
 */
export function applyCaddyRoutes(componentName, httpRoutes, deps = {}) {
  const { root, profile } = deps;
  const caddyfile = root ? path.join(root, 'http/Caddyfile') : CADDYFILE;
  const caddyBin = root ? path.join(root, 'bin/caddy') : CADDY_BIN;
  const sandboxed = profile?.enabled === true;
  if (!sandboxed && (!Array.isArray(httpRoutes) || httpRoutes.length === 0)) {
    return { success: true, action: 'skipped' };
  }

  const isAvailable = deps.isCaddyAvailable || (() => isCaddyAvailable(root));
  const deploy = deps.validateAndDeploy || ((next, previous) => validateAndDeploy(next, previous, { caddyfile, caddyBin }));
  let original;
  let readError;
  try {
    original = (deps.readFileSync || fs.readFileSync)(caddyfile, 'utf8');
  } catch (err) {
    readError = err;
  }

  const inspection = original === undefined
    ? { success: true, blocks: [] }
    : inspectCaddyRouteMarkers(original, componentName);
  if (!inspection.success) return { success: false, action: 'skipped', error: inspection.error };

  let resolved;
  let hostPorts;
  if (sandboxed) {
    const declared = Array.isArray(httpRoutes) ? httpRoutes : [];
    hostPorts = recordHostPorts(declared, inspection.blocks, readError && readError.code !== 'ENOENT');
    const selected = selectPublicWebRoutes(componentName, declared, profile, original, hostPorts);
    if (!selected.routes.length && !Object.keys(hostPorts).length) {
      const result = removeCaddyRoutes(componentName, deps);
      return { ...result, notice: [...selected.notices, result.notice].filter(Boolean).join(' ') || undefined };
    }
    const target = JSON.stringify('unix/' + publicWebSocket(root, componentName));
    resolved = {
      routes: selected.routes.map(route => ({ ...route, target })),
      notice: selected.notices.join(' ') || undefined,
      portSource: 'default',
    };
  } else try {
    resolved = resolveCaddyRoutePorts(componentName, httpRoutes, inspection.blocks);
  } catch (err) {
    resolved = {
      routes: httpRoutes,
      portSource: 'default',
      notice: `Could not determine the existing port for ${componentName} (${err.message}); used the new default target.`,
    };
  }
  if (readError && readError.code !== 'ENOENT' && !isAvailable()) {
    const notice = `Could not read Caddyfile (${readError.message}); used the new default target.`;
    resolved.notice = [resolved.notice, notice].filter(Boolean).join(' ');
  }

  try {
    if (!isAvailable()) {
      return {
        success: false,
        action: 'manual_required',
        error: 'caddy_not_available',
        caddyfile,
        caddyBin,
        manualConfig: generateManualRouteSnippet(componentName, resolved.routes, sandboxed, hostPorts),
        manualConfigPlacement: 'inside_primary_site_block',
        message: 'Zylos-managed Caddy is not available. HTTP routes were not configured automatically.',
        notice: routeNotice(resolved, 'manual'),
        portSource: resolved.portSource,
      };
    }
    if (readError) {
      return { success: false, action: 'skipped', error: `Cannot read Caddyfile: ${readError.message}` };
    }

    // All ranges are known before removal; malformed markers can never remove
    // content through EOF or touch another component's marker prefix.
    const content = stripMarkerBlocks(original, inspection.blocks);
    const isUpdate = inspection.blocks.length > 0;
    const markedBlock = generateManualRouteSnippet(componentName, resolved.routes, sandboxed, hostPorts);

    // Insert into the first (Zylos-managed) site block.
    const primaryBrace = findPrimaryBlockEnd(content);
    if (primaryBrace === -1) {
      return { success: false, action: 'skipped', error: 'Cannot find domain block in Caddyfile' };
    }

    const before = content.slice(0, primaryBrace).trimEnd();
    const after = content.slice(primaryBrace);
    const newContent = `${before}\n\n${markedBlock}\n${after}`;
    const result = newContent === original ? { success: true } : deploy(newContent, original);
    if (!result.success) {
      return { success: false, action: isUpdate ? 'updated' : 'added', error: result.error, ...resolvedMetadata(resolved, 'unmerged') };
    }

    return { success: true, action: isUpdate ? 'updated' : 'added', ...resolvedMetadata(resolved, 'merged') };
  } catch (err) {
    return { success: false, action: 'skipped', error: `Caddy route generation failed: ${err.message}`, ...resolvedMetadata(resolved, 'unmerged') };
  }
}

function routeNotice(resolved, outcome) {
  if (!resolved.duplicateBlocks) return resolved.notice;
  const detail = outcome === 'merged' ? 'merged into one' : outcome === 'manual' ? 'manual snippet generated as one block' : 'not merged';
  return resolved.notice.replace('Duplicate route blocks found', `Duplicate route blocks found; ${detail}`);
}

function resolvedMetadata(resolved, outcome) {
  return { notice: routeNotice(resolved, outcome), portSource: resolved.portSource };
}

/**
 * Remove Caddy routes for a component.
 *
 * @param {string} componentName
 * @returns {{ success: boolean, action: string, error?: string }}
 */
export function removeCaddyRoutes(componentName, deps = {}) {
  const { root } = deps;
  const caddyfile = root ? path.join(root, 'http/Caddyfile') : CADDYFILE;
  const caddyBin = root ? path.join(root, 'bin/caddy') : CADDY_BIN;
  if (!(deps.isCaddyAvailable || (() => isCaddyAvailable(root)))()) {
    return { success: true, action: 'not_found' };
  }

  let original;
  try {
    original = (deps.readFileSync || fs.readFileSync)(caddyfile, 'utf8');
  } catch (err) {
    return { success: false, action: 'not_found', error: `Cannot read Caddyfile: ${err.message}` };
  }

  const inspection = inspectCaddyRouteMarkers(original, componentName);
  if (!inspection.success) return { success: false, action: 'skipped', error: inspection.error };
  if (!inspection.blocks.length) {
    return { success: true, action: 'not_found' };
  }

  const newContent = stripMarkerBlocks(original, inspection.blocks);

  const result = deps.validateAndDeploy
    ? deps.validateAndDeploy(newContent, original)
    : validateAndDeploy(newContent, original, { caddyfile, caddyBin });
  if (!result.success) {
    return { success: false, action: 'removed', error: result.error };
  }

  return { success: true, action: 'removed', notice: inspection.blocks.length > 1 ? 'Duplicate route blocks found; removed all of them' : undefined };
}

/**
 * Validate new Caddyfile content, then atomically replace the Caddyfile
 * and gracefully reload a running Caddy or start it via PM2 if offline.
 * On validation failure, does not modify the Caddyfile.
 *
 * @param {string} newContent - New Caddyfile content
 * @param {string} originalContent - Original content for rollback
 * @returns {{ success: boolean, error?: string }}
 */
export function validateAndDeploy(newContent, originalContent, {
  caddyfile = CADDYFILE,
  caddyBin = CADDY_BIN,
  validate = file => execFileSync(caddyBin, ['validate', '--config', file, '--adapter', 'caddyfile'], {stdio:'pipe', timeout:10000}),
  reload,
} = {}) {
  let online;
  reload ??= () => {
    // Keep the same reload method during rollback. Never restart an online Caddy after a failed reload.
    online ??= readPm2List().some(process => process.name === 'caddy' && process.pm2_env?.status === 'online');
    const options = { stdio: 'pipe', timeout: 10000 };
    if (online) {
      execFileSync(caddyBin, ['reload', '--config', caddyfile, '--adapter', 'caddyfile'], options);
    } else {
      execFileSync(toolPath('pm2'), ['reload', 'caddy'], options);
    }
  };
  let temporary;
  let replaced = false;
  let originalStat;
  let target;
  const syncDirectory = () => {
    const fd = fs.openSync(path.dirname(target), 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  };
  const stage = (content, stat) => {
    temporary = path.join(path.dirname(target), `.Caddyfile.zylos-${crypto.randomUUID()}`);
    const fd = fs.openSync(temporary, 'wx', stat.mode & 0o7777);
    try {
      fs.fchownSync(fd, stat.uid, stat.gid);
      fs.fchmodSync(fd, stat.mode & 0o7777);
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
  };
  const deploy = () => {
    fs.renameSync(temporary, target);
    temporary = null;
    replaced = true;
    syncDirectory();
  };
  try {
    // Replace the resolved file, retaining symlinks used by existing installs.
    target = fs.realpathSync(caddyfile);
    const stat = fs.lstatSync(target);
    originalStat = stat;
    if (!stat.isFile()) return {success:false, error:'Caddyfile must be a regular file; unchanged.'};
    if (fs.readFileSync(target, 'utf8') !== originalContent) {
      return { success: false, error: 'Caddyfile changed before validation; retry the route update.' };
    }
    stage(newContent, stat);
    try { validate(temporary); }
    catch (error) {
      const detail = error.stderr?.toString().trim() || error.message;
      return {success:false, error:`Caddy validation failed; Caddyfile unchanged.${detail ? ` ${detail}` : ''}`};
    }
    // Do not overwrite an edit made while validation was running.
    const current = fs.lstatSync(target);
    if (fs.realpathSync(caddyfile) !== target || current.ino !== stat.ino || current.dev !== stat.dev || !fs.readFileSync(target).equals(Buffer.from(originalContent))) {
      return {success:false, error:'Caddyfile changed during validation; unchanged.'};
    }
    deploy();
    try { reload(); }
    catch {
      try {
        stage(originalContent, stat);
        deploy();
        replaced = false;
      } catch { return {success:false, error:'Caddy reload failed and restoring the Caddyfile failed; manual recovery required.'}; }
      try { reload(); } catch { /* The original bytes are restored even if Caddy remains unavailable. */ }
      return {success:false, error:'Caddy reload failed; original Caddyfile restored.'};
    }
    return {success:true};
  } catch {
    if (replaced && originalStat) {
      try {
        if (temporary) fs.unlinkSync(temporary);
        stage(originalContent, originalStat);
        deploy();
        return {success:false, error:'Caddyfile atomic deployment failed; original Caddyfile restored.'};
      } catch { return {success:false, error:'Caddyfile atomic deployment failed and restoration failed; manual recovery required.'}; }
    }
    return {success:false, error:'Caddyfile atomic deployment failed; inspect the Caddyfile before retrying.'};
  } finally {
    if (temporary) { try { fs.unlinkSync(temporary); } catch { /* best effort */ } }
  }
}
