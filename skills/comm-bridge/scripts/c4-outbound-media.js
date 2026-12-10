import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { sendError } from './c4-send-args.js';
import { openAllowedFile } from './allowed-path.js';

// Outbound attachment protocol for external channels: the first non-blank
// line of a message is `[MEDIA:<type>]<absolute path>`, one file per message.
export const OUTBOUND_MEDIA_DIR = '.c4-outbound';
export const OUTBOUND_MEDIA_TTL_MS = 60 * 60 * 1000;
export const SANDBOX_DATA_DIR = '/zylos/data';

/**
 * Real-path rules that refuse a source even inside the allowed roots.
 * Name patterns compare case-insensitively.
 */
export const SENSITIVE_MEDIA_RULES = Object.freeze({
  segmentPrefixes: Object.freeze(['.env']),
  segments: Object.freeze(['.ssh', '.gnupg', '.aws', '.config', '.git']),
  names: Object.freeze([/^id_rsa/i, /^id_ed25519/i, /^id_ecdsa/i, /\.pem$/i, /\.key$/i, /\.p12$/i,
    /\.pfx$/i, /^credentials/i, /^config\.json$/i]),
});

const STAGE_ID = /^[0-9a-f]{32}$/;
// Channel parsers differ (leading spaces, CR, tag names), so any message whose
// first non-blank text opens a MEDIA tag is checked; a malformed tag is text.
const MEDIA_HEAD = /^\[MEDIA:([^\]\n]*)\]([^\n]*)/;

const forbidden = detail => sendError('MEDIA_SOURCE_FORBIDDEN',
  `Attachment source is not allowed (${detail}). Nothing was sent or recorded. ` +
  'Copy the file into ~/zylos/workspace or /tmp first; credential and key files are never sent.');
const unreadable = detail => sendError('MEDIA_SOURCE_UNREADABLE',
  `Attachment source cannot be read (${detail}). Nothing was sent or recorded.`);
const stageFailed = detail => sendError('MEDIA_STAGE_FAILED',
  `Attachment could not be prepared for the sandboxed component (${detail}). Nothing was sent or recorded.`);

/** Parse the first-line attachment, or return null for a message without one. */
export function parseOutboundMedia(message) {
  const lead = message.length - message.trimStart().length;
  const match = MEDIA_HEAD.exec(message.slice(lead));
  if (!match) return null;
  const end = lead + match[0].length;
  return {
    tag: match[1],
    path: match[2].trim(),
    replacePath: replacement => `${message.slice(0, lead)}[MEDIA:${match[1]}]${replacement}${message.slice(end)}`,
  };
}

/** Return the rule a real path breaks, or null. */
export function sensitiveMediaRule(realPath) {
  const segments = realPath.split(path.sep).filter(Boolean);
  const name = segments.at(-1) ?? '';
  for (const segment of segments) {
    const lower = segment.toLowerCase();
    if (SENSITIVE_MEDIA_RULES.segmentPrefixes.some(prefix => lower.startsWith(prefix))) return 'sensitive path';
    if (SENSITIVE_MEDIA_RULES.segments.includes(lower)) return 'sensitive path';
  }
  if (SENSITIVE_MEDIA_RULES.names.some(pattern => pattern.test(name))) return 'sensitive file name';
  return null;
}

function canonicalDirectory(dir) {
  try {
    return fs.realpathSync(dir) === dir && fs.lstatSync(dir).isDirectory();
  } catch { return false; }
}

function within(file, roots) {
  return roots.some(root => file === root || file.startsWith(root + path.sep));
}

/**
 * The allowed source roots: the workspace, the temporary directory and each
 * component's own `media` directory. A component can change its data
 * directory, so its media root counts only at its canonical location.
 */
export function mediaSourceRoots(root, { tmpRoot = '/tmp' } = {}) {
  const realRoot = fs.realpathSync(root);
  const roots = [];
  for (const dir of [path.join(realRoot, 'workspace'), tmpRoot]) {
    try { roots.push(fs.realpathSync(dir)); } catch { /* A missing root allows nothing. */ }
  }
  let entries = [];
  try { entries = fs.readdirSync(path.join(realRoot, 'components'), { withFileTypes: true }); }
  catch { /* No components. */ }
  for (const entry of entries) {
    const media = path.join(realRoot, 'components', entry.name, 'media');
    if (entry.isDirectory() && canonicalDirectory(media)) roots.push(media);
  }
  return roots;
}

/** Open and verify an attachment source. The caller closes `handle`. */
export async function openMediaSource(sourcePath, roots) {
  if (!path.isAbsolute(sourcePath)) throw forbidden('the path must be absolute');
  try { fs.realpathSync(sourcePath); }
  catch { throw unreadable('no such file'); }
  let opened;
  try { opened = await openAllowedFile(sourcePath, roots); }
  catch (error) {
    if (error.reason === 'outside') throw forbidden('outside the allowed directories');
    if (error.reason === 'not_file') throw unreadable('not a regular file');
    if (error.reason === 'moved' || error.cause?.code === 'ELOOP') throw forbidden('the file changed while it was opened');
    throw unreadable('open failed');
  }
  try {
    // Roots were canonical when listed; a root swapped for a symlink since then is refused here.
    if (!within(opened.path, roots)) throw forbidden('outside the allowed directories');
    const rule = sensitiveMediaRule(opened.path);
    if (rule) throw forbidden(rule);
    if (opened.stat.nlink > 1) throw forbidden('hard-linked file');
    return opened;
  } catch (error) {
    await opened.handle.close().catch(() => {});
    throw error;
  }
}

/** Remove a component's staged copies older than the retention period. */
export function pruneOutboundMedia(outboundDir, { now = Date.now() } = {}) {
  const errors = [];
  for (const entry of fs.readdirSync(outboundDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !STAGE_ID.test(entry.name)) continue;
    const dir = path.join(outboundDir, entry.name);
    try {
      if (now - fs.lstatSync(dir).mtimeMs > OUTBOUND_MEDIA_TTL_MS) fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, 'Could not remove expired outbound media');
}

/** Remove expired staged copies for every component. */
export function cleanupOutboundMedia(root, { now = Date.now() } = {}) {
  let components;
  let entries;
  try {
    components = fs.realpathSync(path.join(root, 'components'));
    entries = fs.readdirSync(components, { withFileTypes: true });
  } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  const errors = [];
  for (const entry of entries) {
    const outbound = path.join(components, entry.name, OUTBOUND_MEDIA_DIR);
    if (!entry.isDirectory() || !canonicalDirectory(outbound)) continue;
    try { pruneOutboundMedia(outbound, { now }); }
    catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, 'Could not remove expired outbound media');
}

async function stageCopy(handle, root, component, name, now) {
  const data = path.join(fs.realpathSync(root), 'components', component);
  if (!canonicalDirectory(data)) throw stageFailed('component data directory is unavailable');
  const outbound = path.join(data, OUTBOUND_MEDIA_DIR);
  try { fs.mkdirSync(outbound, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw stageFailed('cannot create the staging directory'); }
  if (!canonicalDirectory(outbound)) throw stageFailed('staging directory is not a plain directory');
  try { pruneOutboundMedia(outbound, { now }); } catch { /* The supervisor retries expired copies. */ }
  const id = randomBytes(16).toString('hex');
  const dir = path.join(outbound, id);
  try { fs.mkdirSync(dir, { mode: 0o700 }); }
  catch { throw stageFailed('cannot create the staging directory'); }
  try {
    if (!canonicalDirectory(dir)) throw new Error('Staging directory moved');
    const target = await fs.promises.open(path.join(dir, name),
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    await pipeline(handle.createReadStream({ start: 0, autoClose: false }), target.createWriteStream());
  } catch {
    fs.rmSync(dir, { recursive: true, force: true });
    throw stageFailed('copy failed');
  }
  return `${SANDBOX_DATA_DIR}/${OUTBOUND_MEDIA_DIR}/${id}/${name}`;
}

/**
 * Check a first-line attachment and return the message the component should
 * receive. Every target is checked; only a sandboxed target (`stage`) gets a
 * private copy in its data directory and a rewritten path.
 */
export async function prepareOutboundMedia(message, { root, component, stage, tmpRoot, now = Date.now() }) {
  const media = parseOutboundMedia(message);
  if (!media) return message;
  const { handle } = await openMediaSource(media.path, mediaSourceRoots(root, { tmpRoot }));
  try {
    if (!stage) return message;
    return media.replacePath(await stageCopy(handle, root, component, path.basename(media.path), now));
  } finally { await handle.close().catch(() => {}); }
}
