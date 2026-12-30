import fs from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import { removeOwnedTree } from '../../../skills/comm-bridge/scripts/remove-owned-tree.js';
import { readConfigStrict } from '../config-store.js';
import { sha256File } from '../checksum.js';
import { acquireSource } from '../download.js';
import { parseSkillContent } from '../skill.js';
import { DEFAULT_GATEWAY_RPC_LIMIT } from './limits.js';
import { validateSandboxName } from './profile.js';

const hashText = value => createHash('sha256').update(value).digest('hex');

export function stagingRegistry(root) {
  const config = readConfigStrict(path.join(root, '.zylos/config.json'));
  if (config.state === 'error') throw config.error;
  const registry = new URL(config.config?.npm_registry ?? 'https://registry.npmjs.org/');
  if (registry.protocol !== 'https:' || !registry.hostname || isIP(registry.hostname) ||
      registry.hostname.startsWith('[') || registry.username || registry.password || registry.search || registry.hash) {
    throw new Error('Expected npm_registry to be an HTTPS URL with a domain and no credentials');
  }
  return registry;
}

export function stagingProfileHash(root, staging, registry = stagingRegistry(root), domains = []) {
  const binding = [staging, registry.href];
  if (domains.length) binding.push(domains);
  return hashText(JSON.stringify(binding));
}

export function componentStagingPath(root, name, staging) {
  validateSandboxName(name);
  const prefix = name + '-';
  if (typeof staging !== 'string' || !staging.startsWith(prefix)) {
    throw new Error('Invalid component staging directory name');
  }
  validateSandboxName(staging.slice(prefix.length));
  return path.join(root, '.zylos/staging', staging);
}

export function removeComponentStaging(root, name, staging) {
  const directory = componentStagingPath(fs.realpathSync(root), name, staging);
  const parent = path.dirname(directory);
  if (fs.realpathSync(parent) !== parent) throw new Error('Invalid component staging directory');
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })) return;
  // Lifecycle scripts can remove our access to nested directories.
  function restoreOwnerAccess(file) {
    const stat = fs.lstatSync(file);
    if (!stat.isDirectory()) return;
    fs.chmodSync(file, stat.mode | 0o700);
    for (const item of fs.readdirSync(file)) restoreOwnerAccess(path.join(file, item));
  }
  restoreOwnerAccess(directory);
  removeOwnedTree(parent, directory);
}

export function hashComponentSourceTree(directory, { includeDependencies = false, hostRules = false } = {}) {
  const hash = createHash('sha256');
  if (fs.realpathSync(directory) !== path.resolve(directory) || !fs.lstatSync(directory).isDirectory()) {
    throw new Error('Invalid staged component directory');
  }
  function visit(relative) {
    const file = path.join(directory, relative);
    const stat = fs.lstatSync(file);
    const executable = stat.mode & 0o7777;
    if (stat.isDirectory()) {
      hash.update(JSON.stringify([relative, 'directory', executable]) + '\n');
      for (const name of fs.readdirSync(file).sort()) {
        if (!includeDependencies && name === 'node_modules' && fs.lstatSync(path.join(file, name)).isDirectory()) continue;
        visit(path.join(relative, name));
      }
    } else if (stat.isFile()) {
      hash.update(JSON.stringify([relative, 'file', executable, sha256File(file)]) + '\n');
    } else if (stat.isSymbolicLink()) {
      const target = fs.readlinkSync(file);
      const resolved = path.resolve(path.dirname(file), target);
      if (!hostRules && (path.isAbsolute(target) || !resolved.startsWith(path.resolve(directory) + path.sep))) {
        throw sandboxSourceError('Staged component symlink leaves source tree: ' + relative);
      }
      hash.update(JSON.stringify([relative, 'link', target]) + '\n');
    } else {
      throw new Error('Unsupported staged component entry: ' + relative);
    }
  }
  visit('');
  return hash.digest('hex');
}

export function assertStagedSourceHash(directory, expected, { hostRules = false } = {}) {
  if (hashComponentSourceTree(directory, { hostRules }) !== expected) {
    throw Object.assign(new Error('Staged source tree changed after review'), { code: 'SANDBOX_SOURCE_CHANGED' });
  }
}

function sandboxSourceError(message) {
  return Object.assign(new Error(message), { code: 'SANDBOX_SOURCE_INVALID' });
}

export function readStagedSkill(directory) {
  const skillFile = path.join(directory, 'SKILL.md');
  if (!fs.lstatSync(skillFile, { throwIfNoEntry: false })?.isFile()) {
    throw sandboxSourceError('A sandboxed component must have a regular SKILL.md file');
  }
  const content = fs.readFileSync(skillFile, 'utf8');
  try {
    return parseSkillContent(content, { strict: true });
  } catch (error) {
    throw sandboxSourceError(error.message);
  }
}

export function sandboxSourceProblem(directory) {
  try {
    readStagedSkill(directory);
    hashComponentSourceTree(directory);
    return null;
  } catch (error) {
    if (error.code !== 'SANDBOX_SOURCE_INVALID') throw error;
    return { code: error.code, message: error.message };
  }
}

function realpathWithMissingTail(directory) {
  try {
    return fs.realpathSync(directory);
  } catch (error) {
    if (error.code !== 'ENOENT' || fs.lstatSync(directory, { throwIfNoEntry: false })) throw error;
    return path.join(realpathWithMissingTail(path.dirname(directory)), path.basename(directory));
  }
}

function invalidSkillMd(message) {
  return Object.assign(new Error(message), { code: 'INVALID_SKILL_MD' });
}

export function resolveHostSkillTarget(directory, finalDir = directory, { allowExternal = true } = {}) {
  const source = fs.realpathSync(directory);
  if (!fs.lstatSync(path.join(source, 'SKILL.md'), { throwIfNoEntry: false })) return null;

  const final = path.join(realpathWithMissingTail(path.dirname(finalDir)), path.basename(finalDir));
  const insidePackage = candidate => candidate === final || candidate.startsWith(final + path.sep);
  const externalUpgrade = () => invalidSkillMd('Host upgrades do not support SKILL.md links outside the downloaded package.');
  const invalidTarget = () => invalidSkillMd('SKILL.md must resolve to a regular file.');
  let parent = final;
  let remaining = ['SKILL.md'];
  let links = 0;
  let external = false;

  // Walk in the installed namespace, reading package entries from staging.
  // Resolve path segments in order because a directory link can change where
  // subsequent segments, including "..", are interpreted.
  while (remaining.length) {
    const part = remaining.shift();
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parent === final) {
        external = true;
        if (!allowExternal) throw externalUpgrade();
      }
      parent = path.dirname(parent);
      continue;
    }

    const candidate = path.join(parent, part);
    const inPackage = insidePackage(candidate);
    const file = inPackage ? path.join(source, path.relative(final, candidate)) : candidate;
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    // Absolute paths can reach a canonical package ancestor through an alias.
    if (!inPackage && !final.startsWith(candidate + path.sep)) {
      let ancestorAlias = false;
      if (stat?.isSymbolicLink()) {
        try { ancestorAlias = final.startsWith(fs.realpathSync(candidate) + path.sep); }
        catch (error) {
          if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) throw error;
        }
      }
      if (!ancestorAlias) {
        external = true;
        if (!allowExternal) throw externalUpgrade();
      }
    }
    if (!stat) throw invalidTarget();
    if (stat.isSymbolicLink()) {
      if (++links > 40) throw invalidTarget();
      const target = fs.readlinkSync(file);
      const root = path.parse(target).root;
      if (root) parent = root;
      remaining = [...target.slice(root.length).split(path.sep), ...remaining];
      continue;
    }

    if (stat.isFile() && remaining.length === 0) return { file, external: external || !inPackage };
    if (!stat.isDirectory()) throw invalidTarget();
    parent = candidate;
  }
  throw invalidTarget();
}

export function readHostSkill(directory, finalDir = directory) {
  const target = resolveHostSkillTarget(directory, finalDir);
  if (!target) return { skill: null, skillContent: null, skillTargetSha256: null };

  const bytes = fs.readFileSync(target.file);
  const skillContent = bytes.toString('utf8');
  let skill;
  try {
    skill = parseSkillContent(skillContent, { strict: true });
  } catch {
    skill = parseSkillContent(skillContent);
  }
  return { skill, skillContent, skillTargetSha256: target.external ? hashText(bytes) : null };
}

export function assertHostSkillTarget(directory, finalDir, expected) {
  const mismatch = () => Object.assign(new Error('The SKILL.md target changed after review. Review a new preview.'),
    { code: 'approval_mismatch' });
  let target;
  try {
    target = resolveHostSkillTarget(directory, finalDir);
    if ((target?.external ? sha256File(target.file) : null) === expected) return;
  } catch (error) {
    if (!['INVALID_SKILL_MD', 'ENOENT', 'ENOTDIR', 'ELOOP', 'EISDIR'].includes(error.code)) throw error;
  }
  throw mismatch();
}

export async function prepareComponentStaging({ root, name, opId, source, host = false, finalDir, sandboxRequested = false }, { acquire = acquireSource } = {}) {
  root = fs.realpathSync(root);
  const staging = name + '-' + validateSandboxName(opId);
  const stagingDir = componentStagingPath(root, name, staging);
  const parent = path.dirname(stagingDir);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const info = fs.lstatSync(parent);
  if (fs.realpathSync(parent) !== path.join(fs.realpathSync(root), '.zylos/staging') ||
      !info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700) {
    throw new Error('Expected an owner-only component staging directory');
  }
  fs.mkdirSync(stagingDir, { mode: 0o700 });
  // Host acquisitions start with an absent destination, like a direct install.
  const directory = host ? path.join(stagingDir, 'source') : stagingDir;
  try {
    const downloadResult = await acquire(source, directory);
    if (!downloadResult.success) {
      throw Object.assign(new Error(downloadResult.error || 'Could not acquire staged component'), {
        code: downloadResult.errorCode || 'download_failed',
      });
    }
    const directoryMode = host ? fs.statSync(directory).mode & 0o7777 : undefined;
    // Allow archive layout to supply the contents, while retaining a private mount root.
    fs.chmodSync(directory, 0o700);
    const sandboxProblem = host ? sandboxSourceProblem(directory) : null;
    if (sandboxRequested && sandboxProblem) throw sandboxSourceError(sandboxProblem.message);
    const sourceTreeSha256 = hashComponentSourceTree(directory, { hostRules: host });
    const artifactSha256 = downloadResult.artifactSha256 ??
      hashComponentSourceTree(directory, { includeDependencies: true, hostRules: host });
    const manifest = host ? readHostSkill(directory, finalDir) : { skill: readStagedSkill(directory) };
    return { directory, staging, ...manifest, sandboxProblem, artifactSha256, sourceTreeSha256, downloadResult, directoryMode };
  } catch (error) {
    removeComponentStaging(root, name, staging);
    throw error;
  }
}

export function promoteStagedComponentToSandbox(root, name, staged) {
  const staging = name + '-' + randomUUID();
  const directory = componentStagingPath(root, name, staging);
  let moved = false;
  try {
    fs.renameSync(staged.directory, directory);
    moved = true;
    fs.rmdirSync(componentStagingPath(root, name, staged.staging));
    const skill = readStagedSkill(directory);
    assertStagedSourceHash(directory, staged.sourceTreeSha256);
    return { ...staged, directory, staging, skill };
  } catch (error) {
    if (moved) removeComponentStaging(root, name, staging);
    throw error;
  }
}

export async function installStagedDependencies({ root, name, staging, domains = [] }, {
  run, stdio = ['ignore', 'ignore', 'ignore'], timeout = 300000,
} = {}) {
  const directory = componentStagingPath(root, name, staging);
  if (!fs.existsSync(path.join(directory, 'package.json'))) return;
  const lockfile = ['npm-shrinkwrap.json', 'package-lock.json'].some(file => fs.existsSync(path.join(directory, file)));
  const args = lockfile ? ['ci'] : ['install', '--no-package-lock'];
  // Leave headroom in the per-component CONNECT budget.
  const maxSockets = Math.floor(DEFAULT_GATEWAY_RPC_LIMIT / 2);
  args.push('--omit=dev', '--no-audit', '--no-fund', `--maxsockets=${maxSockets}`);
  const { spawnComponentSandbox, waitForSandboxChild } = await import('./runner.js');
  const spawn = run ?? spawnComponentSandbox;
  const startedAt = Date.now();
  const captureOutput = stdio === 'ignore' ||
    (Array.isArray(stdio) && stdio.length === 3 && stdio.every(stream => stream === 'ignore'));
  const child = spawn({ root, name, staging, stagingDomains: domains, command: '/zylos/runtime/bin/npm', args }, {
    stdio: captureOutput ? ['ignore', 'pipe', 'pipe'] : stdio,
  });
  const outputLimit = 4096;
  const output = captureOutput ? Buffer.alloc(outputLimit) : null;
  let outputLength = 0;
  let truncated = false;
  if (captureOutput) {
    function capture(chunk) {
      const overflow = outputLength + chunk.length - outputLimit;
      if (overflow > 0) {
        truncated = true;
        // Keep consuming both pipes even when the tail is full.
        if (overflow < outputLength) output.copyWithin(0, overflow, outputLength);
        else chunk = chunk.subarray(overflow - outputLength);
        outputLength = Math.max(0, outputLength - overflow);
      }
      chunk.copy(output, outputLength);
      outputLength += chunk.length;
    }
    child.stdout?.on('data', capture);
    child.stderr?.on('data', capture);
  }
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    child.kill('SIGTERM');
  }, timeout);
  try {
    const { code, signal, error } = await waitForSandboxChild(child);
    if (error) throw error;
    if (expired || code !== 0) {
      let message = expired ? 'Staged npm install timed out' : 'Staged npm install failed (' + (code ?? signal) + ')';
      let blockedDomains = [];
      try {
        const { readDenied } = await import('./profile-control.js');
        const { entries } = await readDenied(root);
        blockedDomains = [...new Set(entries.filter(entry => entry.source === 'component:' + name &&
          entry.reasonCode === 'STAGING_NOT_ALLOWED' && Date.parse(entry.lastSeen) >= startedAt)
          .map(entry => entry.target))].sort();
      } catch {
        // The denial record is diagnostic. Keep the npm failure if it is unreadable.
      }
      if (blockedDomains.length) message += '. Blocked domains outside the component manifest: ' + blockedDomains.join(', ') + '.';
      if (outputLength) {
        let tail = output.subarray(0, outputLength);
        if (truncated) {
          // A partial first line can contain a credential without its URL prefix.
          const firstLineEnd = tail.indexOf(0x0a);
          tail = tail.subarray(firstLineEnd === -1 ? tail.length : firstLineEnd + 1);
        }
        // An unterminated OSC string must not erase later diagnostic lines.
        const withoutOsc = tail.toString('utf8').replace(/(?:\x1b\]|\x9d)[^\x07\x1b\x9c\n]*(?:\x07|\x1b\\|\x9c|(?=\n)|$)/g, '');
        const sanitized = stripVTControlCharacters(withoutOsc)
          .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
          .replace(/\b[a-z][a-z\d+.-]*:\/\/[^\s<>"'`]+/gi, url => url
            .replace(/^([^:]+:\/\/)[^/?#]*@/, '$1***@')
            .replace(/^(.*?)\?[^#]*/, '$1?***'));
        const bytes = Buffer.from(sanitized);
        let start = Math.max(0, bytes.length - outputLimit);
        if (start > 0) {
          truncated = true;
          while ((bytes[start] & 0xc0) === 0x80) start++;
        }
        const diagnostic = bytes.toString('utf8', start);
        if (truncated || diagnostic) {
          message += '\nnpm output (last 4 KB):\n';
          if (truncated) message += diagnostic ? '…(truncated)\n' : '…(truncated)';
          message += diagnostic;
        }
      }
      throw Object.assign(new Error(message), { code: 'npm_install_failed', ...(blockedDomains.length && { blockedDomains }) });
    }
  } finally {
    clearTimeout(timer);
  }
}
