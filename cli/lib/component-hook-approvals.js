import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parseSessionGroup } from '../../skills/comm-bridge/scripts/c4-session-group.js';
import { componentShardHook, loadComponentShardDeclarations } from '../../skills/activity-monitor/scripts/shard-registry.js';
import { assertHookComponent, HOOK_EVENTS, hookError, readComponentHook } from './component-hook-declarations.js';
import { withComponentAdmission } from './sandbox/admission.js';
import { componentSandboxSelected } from './sandbox/component-command.js';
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

function hookApprovalKey({ event, legacy, shard }) {
  // Keep existing shards.d filenames and keep approvals for the two sources distinct.
  const name = shard ? 'manifest:' + shard.name : legacy?.name;
  return event + (name ? '.' + createHash('sha256').update(name).digest('hex') : '');
}

function approvalFile(root, declaration, create) {
  const { component, event } = declaration;
  assertHookComponent(component);
  if (!HOOK_EVENTS.includes(event)) throw new Error('Unknown component hook event');
  return path.join(approvalDirectory(root, create), component + '.' + hookApprovalKey(declaration) + '.json');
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
    if ((approval?.version === 1 || (approval?.version === 2 &&
        typeof approval.declarationDigest === 'string' && digestPattern.test(approval.declarationDigest))) &&
        typeof approval.digest === 'string' && digestPattern.test(approval.digest) && validScope(declaration.event, approval.scope)) return approval;
  } catch (error) {
    if (error.code !== 'ENOENT') throw hookError('HOOK_APPROVAL_REQUIRED', 'Component hook approval is unreadable');
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return null;
}

function declarationDigest(metadata) {
  return createHash('sha256').update(JSON.stringify(metadata)).digest('hex');
}

function makeApproval(declaration, digest, scope) {
  const { directory, ...metadata } = declaration;
  return { version: 2, digest, declarationDigest: declarationDigest(metadata), scope };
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
  const approval = makeApproval(declaration, digest, scope);
  withApprovalWrite(root, declaration, () => writeApproval(root, declaration, approval));
  return approval;
}

function withApprovalWrite(root, declaration, write) {
  // Uninstall and sandbox upgrades use the same admission lock on Linux.
  return process.platform === 'linux' ? withComponentAdmission(root, declaration.component, write) : write();
}

function writeApproval(root, declaration, approval) {
  const file = approvalFile(root, declaration, true);
  const temporary = file + '.' + randomUUID();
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
}

// Compatibility migration from v1 to v2 hook approvals. Once the oldest
// supported upgrade source is the release that introduced v2 or newer, remove
// this migration and the v1 runtime source-tree check. Any remaining v1
// approval, including one that skipped the transition release, then requires
// the owner to approve the hook again.
function migrateApproval(root, declaration, approval) {
  try {
    return withApprovalWrite(root, declaration, () => {
      const current = readApproval(root, declaration);
      if (!isDeepStrictEqual(current, approval)) return current;
      const migrated = makeApproval(declaration, approval.digest, approval.scope);
      writeApproval(root, declaration, migrated);
      return migrated;
    });
  } catch (error) {
    console.error(`[component-hook] Could not migrate ${declaration.component}/${declaration.event} approval: ${error.code ?? error.message}`);
    return readApproval(root, declaration);
  }
}

export function componentHookApprovalRequired(root, component) {
  return componentSandboxSelected(root, component);
}

export function authorizeComponentHook(root, declaration, group) {
  const approvalRequired = componentHookApprovalRequired(root, declaration.component);
  const approval = readApproval(root, declaration);
  const reject = () => {
    throw hookError('HOOK_APPROVAL_REQUIRED',
      `Component hook ${declaration.component}/${declaration.event} requires current owner approval. Inspect and approve it with zylos sandbox hooks.`);
  };
  const defaultScope = !approvalRequired && (declaration.legacy || declaration.shard) ? 'all' : 'own_channel';
  const inScope = (scope = defaultScope) => scope === 'all' || (scope === 'own_channel'
    ? parseSessionGroup(group)?.namespace === declaration.component
    : scope.includes(group));
  if (!inScope(approval?.scope)) return null;
  if (!approvalRequired) return declaration;
  if (!approval) {
    if (declaration.entry) reject();
    return null;
  }
  const { directory, ...metadata } = declaration;
  const expectedDeclaration = declarationDigest(metadata);
  let current = approval;
  if (approval.version === 1) {
    let description;
    try { description = describeComponentHook(declaration); } catch { reject(); }
    if (approval.digest !== description.digest) {
      if (declaration.entry) reject();
      return null;
    }
    current = migrateApproval(root, declaration, approval);
    if (current && !inScope(current.scope)) return null;
    if (current?.version === 1 && current.digest === description.digest) return declaration;
  }
  if (current?.declarationDigest === expectedDeclaration) return declaration;
  if (declaration.entry) reject();
  return null;
}

function componentScripts(root, component) {
  const skillsDir = path.join(root, '.claude', 'skills');
  const scripts = [];
  for (const event of HOOK_EVENTS) {
    try {
      const declaration = readComponentHook(component, event, skillsDir);
      if (declaration?.entry) scripts.push(declaration);
    } catch { /* An invalid declaration cannot have a current approval. */ }
  }
  const { declarations } = loadComponentShardDeclarations({ zylosDir: root });
  for (const shard of declarations) {
    const declaration = componentShardHook(shard, root);
    if (declaration?.component === component) scripts.push(declaration);
  }
  return scripts;
}

export function snapshotComponentHookApprovals(root, component) {
  if (!componentHookApprovalRequired(root, component)) return null;
  const snapshot = new Map();
  for (const declaration of componentScripts(root, component)) {
    try {
      const approval = readApproval(root, declaration);
      if (approval && approval.digest === describeComponentHook(declaration).digest) {
        snapshot.set(hookApprovalKey(declaration), { declaration, approval });
      }
    } catch { /* An unreadable approval or source tree cannot be renewed. */ }
  }
  return snapshot;
}

export function renewComponentHookApprovals(root, component, snapshot, { expectedSourceTreeSha256 } = {}) {
  if (!snapshot || !componentHookApprovalRequired(root, component)) return null;
  const renewed = [];
  const needApproval = [];
  for (const declaration of componentScripts(root, component)) {
    const shard = declaration.shard ?? declaration.legacy;
    const label = shard ? `session_start:${shard.name}` : declaration.event;
    try {
      const previous = snapshot.get(hookApprovalKey(declaration));
      const current = readApproval(root, declaration);
      const { digest, sourceTreeSha256: installedSource } = describeComponentHook(declaration);
      if (current?.digest === digest) {
        if (current.version === 1) migrateApproval(root, declaration, current);
        continue;
      }
      if (previous && isDeepStrictEqual(previous.declaration, declaration)
          && (expectedSourceTreeSha256 === undefined || expectedSourceTreeSha256 === installedSource)) {
        const renewedApproval = withApprovalWrite(root, declaration, () => {
          const latest = readApproval(root, declaration);
          const prior = previous.approval;
          const migrated = prior.version === 1 && makeApproval(declaration, prior.digest, prior.scope);
          if (!isDeepStrictEqual(latest, prior) && !isDeepStrictEqual(latest, migrated)) return false;
          writeApproval(root, declaration, makeApproval(declaration, digest, prior.scope));
          return true;
        });
        if (renewedApproval) {
          renewed.push(label);
          continue;
        }
      }
    } catch { /* A hook remains unapproved if its approval cannot safely be renewed. */ }
    needApproval.push(label);
  }
  const message = `hook approvals: renewed ${renewed.join(', ') || 'none'}; need approval: ${needApproval.join(', ') || 'none'}`;
  return {
    renewed, needApproval, message,
    inspect: needApproval.map(event => `zylos sandbox hooks inspect ${component} ${event}`),
  };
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
