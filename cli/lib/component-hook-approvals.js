import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { parseSessionGroup } from '../../skills/comm-bridge/scripts/c4-session-group.js';
import { assertHookComponent, HOOK_EVENTS, hookError } from './component-hook-declarations.js';
import { sourceTreeSha256 } from './sandbox/source-tree.mjs';

const digestPattern = /^[0-9a-f]{64}$/;

function approvalDirectory(root, create = false) {
  const directory = path.join(root, 'sandbox', 'hook-approvals');
  if (create) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700 ||
      fs.realpathSync(directory) !== path.join(fs.realpathSync(root), 'sandbox', 'hook-approvals')) {
    throw new Error('Hook approval directory must be canonical and owner-only');
  }
  return directory;
}

function approvalFile(root, { component, event, legacy }, create) {
  assertHookComponent(component);
  if (!HOOK_EVENTS.includes(event)) throw new Error('Unknown component hook event');
  const suffix = legacy ? '.' + createHash('sha256').update(legacy.name).digest('hex') : '';
  return path.join(approvalDirectory(root, create), component + '.' + event + suffix + '.json');
}

function validScope(event, scope) {
  if (scope === 'all') return event === 'session_start';
  return scope === 'own_channel' || (Array.isArray(scope) && scope.length > 0 &&
    scope.every(group => group !== 'all' && parseSessionGroup(group) !== null));
}

function readApproval(root, declaration) {
  let fd;
  try {
    const file = approvalFile(root, declaration);
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) return null;
    const approval = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (approval?.version === 1 && digestPattern.test(approval.digest) &&
        validScope(declaration.event, approval.scope)) return approval;
  } catch (error) {
    if (error.code !== 'ENOENT') throw hookError('HOOK_APPROVAL_REQUIRED', 'Component hook approval is unreadable');
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return null;
}

export function describeComponentHook(declaration) {
  const { directory, ...metadata } = declaration;
  const sourceDigest = metadata.entry ? sourceTreeSha256(directory) : null;
  const digest = createHash('sha256').update(JSON.stringify([metadata, sourceDigest])).digest('hex');
  return { ...metadata, sourceTreeSha256: sourceDigest, digest };
}

export function approveComponentHook(root, declaration, digest, scope = 'own_channel') {
  if (!validScope(declaration.event, scope)) {
    throw new Error('Supply own_channel, exact session groups, or all by itself for session_start');
  }
  const description = describeComponentHook(declaration);
  if (description.digest !== digest) throw new Error('Hook changed. Inspect its current digest before approving.');
  const file = approvalFile(root, declaration, true);
  const temporary = file + '.' + randomUUID();
  const approval = { version: 1, digest, scope };
  try {
    fs.writeFileSync(temporary, JSON.stringify(approval) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    try {
      fs.unlinkSync(temporary);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return approval;
}

export function authorizeComponentHook(root, declaration, group) {
  const approval = readApproval(root, declaration);
  const reject = () => {
    throw hookError('HOOK_APPROVAL_REQUIRED',
      `Component hook ${declaration.component}/${declaration.event} requires current owner approval. Inspect and approve it with zylos sandbox hooks.`);
  };
  const scope = approval?.scope ?? 'own_channel';
  const inScope = scope === 'all' || (scope === 'own_channel'
    ? parseSessionGroup(group)?.namespace === declaration.component
    : scope.includes(group));
  if (!inScope) return null;
  if (!approval) {
    if (declaration.entry) reject();
    return null;
  }
  let description;
  try { description = describeComponentHook(declaration); } catch { reject(); }
  if (approval.digest === description.digest) return { ...description, directory: declaration.directory };
  if (declaration.entry) reject();
  return null;
}

export function removeComponentHookApprovals(root, component) {
  assertHookComponent(component);
  let directory;
  try { directory = approvalDirectory(root); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  for (const file of fs.readdirSync(directory)) {
    if (HOOK_EVENTS.some(event => {
      const prefix = component + '.' + event;
      return file === prefix + '.json' ||
        (file.startsWith(prefix + '.') && /^[0-9a-f]{64}\.json$/.test(file.slice(prefix.length + 1)));
    })) {
      try {
        fs.unlinkSync(path.join(directory, file));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
}
