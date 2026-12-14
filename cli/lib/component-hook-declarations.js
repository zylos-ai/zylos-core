import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';
import { normalizeShardBudget, normalizeShardIndependent, validateShardNameAndOrder } from '../../skills/activity-monitor/scripts/shard-declaration.js';

export const HOOK_EVENTS = ['session_start', 'before_send'];
export const hookError = (code, message) => Object.assign(new Error(message), { code });
const invalid = message => { throw hookError('HOOK_INVALID_OUTPUT', message); };
const mapping = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hookId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const reserved = ['internal', 'void', 'system'];
const componentName = /^[a-z0-9][a-z0-9._-]{0,95}$/;

export function assertHookComponent(name) {
  if (typeof name !== 'string' || !componentName.test(name) || reserved.includes(name)) {
    throw hookError('INVALID_ARGS', 'Invalid hook component name');
  }
}

function readFrontmatter(component, skillsDir) {
  if (reserved.includes(component)) return null;
  assertHookComponent(component);
  let source;
  try {
    source = fs.readFileSync(path.join(skillsDir, component, 'SKILL.md'), 'utf8').replace(/^\uFEFF/, '');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    invalid('Cannot read component hook declaration');
  }
  const lines = source.split(/\r?\n/);
  if (!/^---[ \t]*$/.test(lines[0])) return null;
  const end = lines.findIndex((line, index) => index > 0 && /^---[ \t]*$/.test(line));
  if (end < 0) invalid('Unterminated component frontmatter');
  let metadata;
  try { metadata = yaml.load(lines.slice(1, end).join('\n'), { schema: yaml.JSON_SCHEMA }); }
  catch { invalid('Invalid component frontmatter YAML'); }
  if (metadata == null) return null;
  if (!mapping(metadata)) invalid('Component frontmatter must be a mapping');
  return metadata;
}

export function readHookMetadata(component, skillsDir, metadata = readFrontmatter(component, skillsDir)) {
  if (!metadata || !Object.hasOwn(metadata, 'c4')) return null;
  const c4 = metadata.c4;
  if (!mapping(c4)) invalid('Component c4 declaration must be a mapping');
  if (Object.hasOwn(c4, 'delivery') && c4.delivery !== 'stdin') invalid('Unsupported channel delivery declaration');
  if (Object.hasOwn(c4, 'message_deliver') && c4.message_deliver !== null) invalid('message_deliver is reserved');
  if (Object.hasOwn(c4, 'session_start_shards') && !Array.isArray(c4.session_start_shards)) {
    invalid('session_start_shards must be a list');
  }
  return Object.fromEntries(
    [...HOOK_EVENTS, 'message_deliver', 'delivery', 'session_start_shards']
      .filter(key => Object.hasOwn(c4, key))
      .map(key => [key, c4[key]]),
  );
}

/**
 * What a channel's sender accepts beyond text, from the top-level
 * `c4_capabilities` frontmatter mapping. Older Core ignores that key, so it
 * stays outside the strict `c4:` block. Unknown keys inside it are ignored for
 * later capabilities; a known key with the wrong type is an error.
 */
export function readChannelCapabilities(component, skillsDir) {
  const metadata = readFrontmatter(component, skillsDir);
  const capabilityInvalid = message => { throw hookError('CHANNEL_CAPABILITY_INVALID', message); };
  if (!metadata || !Object.hasOwn(metadata, 'c4_capabilities')) return { attachments: false };
  const capabilities = metadata.c4_capabilities;
  if (!mapping(capabilities)) capabilityInvalid('c4_capabilities must be a mapping');
  if (Object.hasOwn(capabilities, 'attachments') && typeof capabilities.attachments !== 'boolean') {
    capabilityInvalid('c4_capabilities.attachments must be true or false');
  }
  const attachments = capabilities.attachments === true;
  if (attachments && readHookMetadata(component, skillsDir, metadata)?.delivery !== 'stdin') {
    capabilityInvalid('c4_capabilities.attachments needs c4.delivery: stdin');
  }
  return { attachments };
}

export function readComponentHook(component, event, skillsDir, metadata = readHookMetadata(component, skillsDir)) {
  if (!HOOK_EVENTS.includes(event)) invalid('Invalid component hook event');
  if (!metadata || !Object.hasOwn(metadata, event)) return null;
  const hook = metadata[event];
  if (!mapping(hook) || typeof hook.hook_id !== 'string' || !hookId.test(hook.hook_id)) {
    invalid('Component hook requires a valid hook_id');
  }
  const directory = path.join(skillsDir, component);
  if (event === 'session_start' && typeof hook.text === 'string' && hook.text.trim() &&
      Object.keys(hook).every(key => ['hook_id', 'text'].includes(key))) {
    return { component, event, hookId: hook.hook_id, text: hook.text, directory };
  }
  if (Object.keys(hook).some(key => !['hook_id', 'entry', 'timeout_ms', 'async'].includes(key)) ||
      (Object.hasOwn(hook, 'async') && hook.async !== false) ||
      !Number.isFinite(hook.timeout_ms) || hook.timeout_ms <= 0) {
    invalid('Component script hook requires a relative source entry and a finite positive timeout_ms');
  }
  validateScriptEntry(directory, hook.entry);
  return { component, event, hookId: hook.hook_id, entry: hook.entry, timeoutMs: hook.timeout_ms, directory };
}

function validateScriptEntry(directory, source) {
  if (typeof source !== 'string' || !source || /[\\\0]/.test(source) ||
      source.split('/').some(part => !part || ['.', '..', 'node_modules'].includes(part))) {
    invalid('Component script hook requires a relative source entry');
  }
  try {
    const root = fs.realpathSync(directory);
    const entry = path.join(root, source);
    if (fs.realpathSync(entry) !== entry || !fs.statSync(entry).isFile()) throw new Error('Invalid entry');
  } catch {
    invalid('Component hook entry must be a regular source file inside the component');
  }
}

export function readComponentShards(component, skillsDir) {
  const declarations = [];
  const warnings = [];
  const takenNames = new Set();
  const directory = path.join(skillsDir, component);
  const list = readHookMetadata(component, skillsDir)?.session_start_shards ?? [];
  for (const [index, raw] of list.entries()) {
    try {
      if (index >= 4) invalid('at most four shards may be declared per component');
      if (!mapping(raw)) invalid('declaration must be a mapping');
      const reason = validateShardNameAndOrder(raw, takenNames);
      if (reason) invalid(reason);
      validateScriptEntry(directory, raw.entry);
      const budget = normalizeShardBudget(raw.budget);
      if (!budget) invalid('invalid shard budget');
      const { name, order, entry } = raw;
      let independent = normalizeShardIndependent(raw.independent);
      if (independent === null) {
        warnings.push(`${component}: session_start_shards[${index}]: independent must be true or false; treated as false`);
        independent = false;
      }
      declarations.push({
        component, event: 'session_start', hookId: name, entry, timeoutMs: 5000, directory,
        shard: { name, order, budget, ...(independent ? { independent } : {}) },
      });
      takenNames.add(name);
    } catch (error) {
      warnings.push(`${component}: session_start_shards[${index}]: ${error.message}`);
    }
  }
  return { declarations, warnings };
}
