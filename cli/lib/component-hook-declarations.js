import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';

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
  if (!mapping(c4) || Object.keys(c4).some(key => ![...HOOK_EVENTS, 'message_deliver', 'delivery'].includes(key))) {
    invalid('Unsupported component hook event or declaration');
  }
  if (Object.hasOwn(c4, 'delivery') && c4.delivery !== 'stdin') invalid('Unsupported channel delivery declaration');
  if (Object.hasOwn(c4, 'message_deliver') && c4.message_deliver !== null) invalid('message_deliver is reserved');
  return c4;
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
      typeof hook.entry !== 'string' || !hook.entry ||
      /[\\\0]/.test(hook.entry) ||
      hook.entry.split('/').some(part => !part || ['.', '..', 'node_modules'].includes(part)) ||
      !Number.isFinite(hook.timeout_ms) || hook.timeout_ms <= 0) {
    invalid('Component script hook requires a relative source entry and a finite positive timeout_ms');
  }
  try {
    const root = fs.realpathSync(directory);
    const entry = path.join(root, hook.entry);
    if (fs.realpathSync(entry) !== entry || !fs.statSync(entry).isFile()) throw new Error('Invalid entry');
  } catch {
    invalid('Component hook entry must be a regular source file inside the component');
  }
  return { component, event, hookId: hook.hook_id, entry: hook.entry, timeoutMs: hook.timeout_ms, directory };
}
