import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { sendError } from './c4-send-args.js';
import { openAllowedFile } from './allowed-path.js';

// Outbound attachment protocol for external channels: the whole message is one
// line, `[MEDIA:<type>]<absolute path>`, so one file per message and no text.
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
// Channel parsers differ (leading spaces, CR, everything after the tag as the
// path), so any message whose first non-blank text opens `[MEDIA:` must be
// exactly one line: a one-token type and no blanks around the path.
const MEDIA_LINE = /^\[MEDIA:([^\]\s]+)\](\S(?:[^\r\n]*\S)?)$/;

/** True when the first non-blank text opens an attachment tag, closed or not. */
export function opensOutboundMedia(message) {
  return message.trimStart().startsWith('[MEDIA:');
}

const forbidden = detail => sendError('MEDIA_SOURCE_FORBIDDEN',
  `Attachment source is not allowed (${detail}). Nothing was sent or recorded. ` +
  'Copy the file into ~/zylos/workspace or /tmp first; credential and key files are never sent.');
const unreadable = detail => sendError('MEDIA_SOURCE_UNREADABLE',
  `Attachment source cannot be read (${detail}). Nothing was sent or recorded.`);
const formatInvalid = () => sendError('MEDIA_FORMAT_INVALID',
  'An attachment message must be exactly one line, [MEDIA:<type>]<absolute path>, with nothing before or after it ' +
  'and no spaces around the path. Use --attach <absolute path> instead, with any text on stdin. Nothing was sent or recorded.');
const stageFailed = detail => sendError('MEDIA_STAGE_FAILED',
  `Attachment could not be prepared for the sandboxed component (${detail}). Nothing was sent or recorded.`);

/** Parse a one-line attachment message, or return null for a message without one. */
export function parseOutboundMedia(message) {
  if (!opensOutboundMedia(message)) return null;
  const match = MEDIA_LINE.exec(message);
  if (!match) throw formatInvalid();
  return {
    tag: match[1],
    path: match[2],
    replacePath: replacement => `[MEDIA:${match[1]}]${replacement}`,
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

// Staging and cleanup run on the host inside directories a sandboxed component
// can change. Each step opens its directory without following a final link and
// works through that descriptor (`/proc/self/fd/<fd>/<name>`), so a directory
// swapped for a link after the check cannot move a host write or delete
// outside the component's own data directory.
const PROC_FD = '/proc/self/fd';
const MAX_REMOVE_DEPTH = 8;
const at = (fd, name) => (name === undefined ? `${PROC_FD}/${fd}` : `${PROC_FD}/${fd}/${name}`);
const openDirectory = dir => fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
const closeQuietly = fd => { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* Already closed. */ } };

/** Remove `name` from the directory open as `parentFd`; links are removed, never followed. */
function removeAt(parentFd, name, depth = 0) {
  const entry = at(parentFd, name);
  let fd;
  try { fd = openDirectory(entry); }
  catch (error) {
    if (error.code === 'ENOENT') return;
    if (error.code !== 'ENOTDIR' && error.code !== 'ELOOP') throw error;
    fs.unlinkSync(entry);
    return;
  }
  try {
    if (depth >= MAX_REMOVE_DEPTH) throw new Error('Staged copy is nested too deeply to remove');
    for (const child of fs.readdirSync(at(fd))) removeAt(fd, child, depth + 1);
  } finally { closeQuietly(fd); }
  fs.rmdirSync(entry);
}

/** Remove expired staged copies from the staging directory open as `outboundFd`. */
function pruneAt(outboundFd, now) {
  const errors = [];
  for (const name of fs.readdirSync(at(outboundFd))) {
    if (!STAGE_ID.test(name)) continue;
    try {
      const stat = fs.lstatSync(at(outboundFd, name));
      if (stat.isDirectory() && now - stat.mtimeMs > OUTBOUND_MEDIA_TTL_MS) removeAt(outboundFd, name);
    } catch (error) { if (error.code !== 'ENOENT') errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, 'Could not remove expired outbound media');
}

/** Open a component's staging directory, or return undefined when it is absent or not a plain directory. */
function openOutbound(dataFd) {
  try { return openDirectory(at(dataFd, OUTBOUND_MEDIA_DIR)); }
  catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return undefined;
    throw error;
  }
}

/**
 * Remove expired staged copies for every component. Staging only happens for
 * sandboxed components, which need Linux; elsewhere there is nothing to remove.
 */
export function cleanupOutboundMedia(root, { now = Date.now() } = {}) {
  if (process.platform !== 'linux') return;
  let components;
  let entries;
  try {
    components = fs.realpathSync(path.join(root, 'components'));
    entries = fs.readdirSync(components, { withFileTypes: true });
  } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  const errors = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    let dataFd;
    let outboundFd;
    try {
      dataFd = openDirectory(path.join(components, entry.name));
      outboundFd = openOutbound(dataFd);
      if (outboundFd !== undefined) pruneAt(outboundFd, now);
    } catch (error) { if (error.code !== 'ENOENT') errors.push(error); }
    finally { closeQuietly(outboundFd); closeQuietly(dataFd); }
  }
  if (errors.length) throw new AggregateError(errors, 'Could not remove expired outbound media');
}

async function stageCopy(handle, root, component, name, now) {
  if (process.platform !== 'linux') throw stageFailed('staging needs Linux');
  let dataFd;
  let outboundFd;
  let stageFd;
  try {
    try { dataFd = openDirectory(path.join(fs.realpathSync(root), 'components', component)); }
    catch { throw stageFailed('component data directory is unavailable'); }
    try { fs.mkdirSync(at(dataFd, OUTBOUND_MEDIA_DIR), { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw stageFailed('cannot create the staging directory'); }
    try { outboundFd = openOutbound(dataFd); } catch { /* Reported below. */ }
    if (outboundFd === undefined) throw stageFailed('staging directory is not a plain directory');
    try { pruneAt(outboundFd, now); } catch { /* The supervisor retries expired copies. */ }
    const id = randomBytes(16).toString('hex');
    try { fs.mkdirSync(at(outboundFd, id), { mode: 0o700 }); }
    catch { throw stageFailed('cannot create the staging directory'); }
    try {
      stageFd = openDirectory(at(outboundFd, id));
      const target = await fs.promises.open(at(stageFd, name),
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
      await pipeline(handle.createReadStream({ start: 0, autoClose: false }), target.createWriteStream());
    } catch {
      try { removeAt(outboundFd, id); } catch { /* The supervisor retries expired copies. */ }
      throw stageFailed('copy failed');
    }
    return { id, path: `${SANDBOX_DATA_DIR}/${OUTBOUND_MEDIA_DIR}/${id}/${name}` };
  } catch (error) {
    throw error.code === 'MEDIA_STAGE_FAILED' ? error : stageFailed('copy failed');
  } finally { closeQuietly(stageFd); closeQuietly(outboundFd); closeQuietly(dataFd); }
}

/** Copy an opened, verified source into a sandboxed component's data directory. */
export function stageOutboundFile(handle, { root, component, name, now = Date.now() }) {
  return stageCopy(handle, root, component, name, now);
}

/** Remove one staged copy now instead of waiting for it to expire. */
export function removeStagedCopy(root, component, id) {
  if (!STAGE_ID.test(id)) return;
  let dataFd;
  let outboundFd;
  try {
    dataFd = openDirectory(path.join(fs.realpathSync(root), 'components', component));
    outboundFd = openOutbound(dataFd);
    if (outboundFd !== undefined) removeAt(outboundFd, id);
  } catch { /* The supervisor removes expired copies. */ }
  finally { closeQuietly(outboundFd); closeQuietly(dataFd); }
}

const IMAGE_SIGNATURES = [
  bytes => bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  bytes => bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])),
  bytes => ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('latin1')),
  bytes => bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP',
];

/** `image` when the file starts like a PNG, JPEG, GIF or WebP image, otherwise `file`. The name is not consulted. */
export async function detectMediaKind(handle) {
  const bytes = Buffer.alloc(12);
  const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
  const head = bytes.subarray(0, bytesRead);
  return IMAGE_SIGNATURES.some(matches => matches(head)) ? 'image' : 'file';
}

/**
 * Check a first-line attachment and return the message the component should
 * receive, with the staging id when a copy was made. Every target is checked;
 * only a sandboxed target (`stage`) gets a private copy in its data directory
 * and a rewritten path.
 */
export async function prepareOutboundMediaCopy(message, { root, component, stage, tmpRoot, now = Date.now() }) {
  const media = parseOutboundMedia(message);
  if (!media) return { message };
  const { handle } = await openMediaSource(media.path, mediaSourceRoots(root, { tmpRoot }));
  try {
    if (!stage) return { message };
    const copy = await stageCopy(handle, root, component, path.basename(media.path), now);
    return { message: media.replacePath(copy.path), stageId: copy.id };
  } finally { await handle.close().catch(() => {}); }
}

export async function prepareOutboundMedia(message, options) {
  return (await prepareOutboundMediaCopy(message, options)).message;
}
