/**
 * Session-start shard registry: chain membership, order, emitters and output budgets.
 * Authoritative component contract, timing limits and lifecycle instructions:
 * ../references/session-start-shards.md
 *
 * Consumed by session-start-orchestrator.js, c4-session-init.js,
 * sync-runtime-hooks.js and the Codex runtime hook module.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { resolveCoreConfigModule } from '../../comm-bridge/scripts/core-config-loader.js';
import { CORE_SHARD_NAMES, SIDE_EFFECT_NAMES, DEFAULT_SHARD_BUDGET, normalizeShardBudget, normalizeShardIndependent, validateShardNameAndOrder } from './shard-declaration.js';

export { DEFAULT_SHARD_BUDGET, COMPONENT_ORDER_MIN, MAX_SHARD_NAME_LENGTH, SIDE_EFFECT_NAMES } from './shard-declaration.js';

/**
 * Per-shard output budget. Dual limit:
 * - maxChars: Claude Code persists hook stdout above 10,000 characters,
 *   leaving only a ~2KB preview in context.
 * - maxTokens: Codex elides hook output above its per-hook token cap
 *   (keeps exactly 2,469 tokens on codex-cli 0.142.0, measured across
 *   ASCII/CJK/mixed inputs); 2,200 leaves headroom. Estimated with the
 *   ascii/4 + non-ascii/1.3 heuristic: 11,000 lorem chars measured as
 *   2,750 tokens (4.0 chars/token) and 8,000 CJK chars as 5,970 tokens
 *   (~1.34 chars/token), so 1.3 keeps the estimate on the safe side of
 *   common CJK. Re-verify against the cap when codex-cli upgrades.
 */
export const CORE_SHARDS = Object.freeze([
  {
    name: CORE_SHARD_NAMES.identity,
    order: 1,
    emit: async payload =>
      (await import('../../zylos-memory/scripts/session-start-inject.js')).emitMemoryPart('identity', payload),
  },
  {
    // Deployment/user-provided standing directives — reads
    // ~/zylos/custom-hooks/session-start/*.md at every session start. Sits right
    // after identity so custom directives frame everything downstream.
    name: CORE_SHARD_NAMES.custom,
    order: 2,
    emit: async () =>
      (await import('./emit-custom-inject.js')).emitCustomInject(),
  },
  {
    name: CORE_SHARD_NAMES.references,
    order: 3,
    emit: async payload =>
      (await import('../../zylos-memory/scripts/session-start-inject.js')).emitMemoryPart('references', payload),
  },
  {
    // Passes the shard budget so the emitter packs whole messages
    // newest-first instead of ever falling back to the generic tail-trim +
    // spill (which would cut the newest messages of the chronological text).
    name: CORE_SHARD_NAMES.conversations,
    order: 4,
    emit: async payload =>
      (await import('../../comm-bridge/scripts/c4-session-init.js')).emitC4Conversations(payload, DEFAULT_SHARD_BUDGET),
  },
  {
    name: CORE_SHARD_NAMES.onboarding,
    order: 5,
    emit: async () => {
      if (!fs.existsSync(path.join(defaultZylosDir(), '.zylos', 'onboarding-pending'))) return '';
      const { resolveCoreConfigModule } = await import('../../comm-bridge/scripts/core-config-loader.js');
      const packageRoot = path.resolve(path.dirname(resolveCoreConfigModule()), '../..');
      return fs.readFileSync(path.join(packageRoot, 'templates', 'onboarding.md'), 'utf8');
    },
  },
].map(Object.freeze));

export function defaultZylosDir(env = process.env) {
  return path.resolve(env.ZYLOS_DIR || path.join(os.homedir(), 'zylos'));
}

export function shardsDeclarationDir(zylosDir = defaultZylosDir()) {
  return path.join(zylosDir, '.zylos', 'shards.d');
}

function normalizedClaudeRoot(zylosDir) {
  return `${path.resolve(zylosDir, '.claude').replaceAll('\\', '/').replace(/\/+$/, '')}/`;
}

function validateDeclaration(raw, { zylosDir, takenNames }) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'declaration must be a JSON object' };
  }
  const { name } = raw;
  const error = validateShardNameAndOrder(raw, takenNames);
  if (error) return { error };
  if (typeof raw.emitter !== 'string' || !raw.emitter.trim()) {
    return { error: `shard "${name}" is missing an emitter path` };
  }

  const claudeRoot = normalizedClaudeRoot(zylosDir);
  const emitterPath = path.isAbsolute(raw.emitter)
    ? path.resolve(raw.emitter)
    : path.resolve(zylosDir, '.claude', raw.emitter);
  if (!`${emitterPath.replaceAll('\\', '/')}`.startsWith(claudeRoot)) {
    return { error: `shard "${name}" emitter must live under ${claudeRoot}` };
  }

  const budget = normalizeShardBudget(raw.budget);
  if (!budget) {
    return { error: `shard "${name}" has an invalid budget` };
  }

  let independent = normalizeShardIndependent(raw.independent);
  let warning;
  if (independent === null) {
    warning = `shard "${name}": independent must be true or false; treated as false`;
    independent = false;
  }
  return {
    declaration: { name, order: raw.order, emitterPath, budget, ...(independent ? { independent } : {}) },
    warning,
  };
}

export function legacyComponentHook(shard, root) {
  const skills = path.join(root, '.claude', 'skills');
  const [component, ...parts] = path.relative(skills, shard.emitterPath).split(path.sep);
  if (!/^[a-z0-9][a-z0-9._-]{0,95}$/.test(component) || !parts.length || parts.includes('node_modules')) return null;
  return { component, event: 'session_start', hookId: shard.name, entry: parts.join('/'), timeoutMs: 5000,
    directory: path.join(skills, component), legacy: {
      name: shard.name, order: shard.order, budget: shard.budget,
      // Only a declared flag enters the approval metadata, so approvals of undeclared shards keep their digests
      // and turning the flag on needs a new approval, as for a SKILL.md shard.
      ...(shard.independent === true ? { independent: true } : {}),
    } };
}

export function removeLegacyComponentShards(root, component, names) {
  const { declarations } = loadLegacyShards(root, new Set(), true);
  for (const shard of declarations) {
    if ((!names || names.has(shard.name)) && legacyComponentHook(shard, root)?.component === component) {
      try {
        fs.unlinkSync(path.join(shardsDeclarationDir(root), shard.file));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
}

/**
 * Load component shard declarations from <zylosDir>/.zylos/shards.d/*.json.
 * Invalid declarations are skipped (collected in `warnings`), never fatal —
 * a malformed component file must not break session start or hook sync.
 */
function loadLegacyShards(zylosDir, takenNames, includeDuplicates = false) {
  const dir = shardsDeclarationDir(zylosDir);
  const declarations = [];
  const warnings = [];
  let files = [];
  try {
    files = fs.readdirSync(dir).filter(name => name.endsWith('.json')).sort();
  } catch {
    return { declarations, warnings };
  }

  for (const file of files) {
    const filePath = path.join(dir, file);
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (error) {
      warnings.push(`${file}: unreadable declaration (${error.message})`);
      continue;
    }
    const result = validateDeclaration(raw, { zylosDir, takenNames: includeDuplicates ? new Set() : takenNames });
    if (result.error) {
      warnings.push(`${file}: ${result.error}`);
      continue;
    }
    if (result.warning) warnings.push(`${file}: ${result.warning}`);
    if (Object.hasOwn(raw, 'claimHooks')) {
      warnings.push(`${file}: claimHooks is ignored and no longer removes legacy hooks; the component must remove its old SessionStart hooks in post-upgrade`);
    }
    takenNames.add(result.declaration.name);
    declarations.push({ ...result.declaration, file });
  }

  return { declarations, warnings };
}

function loadManifestShards(zylosDir) {
  const declarations = [];
  const warnings = [];
  const takenNames = new Set();
  const skillsDir = path.join(zylosDir, '.claude', 'skills');
  let components;
  let readComponentShards;
  try {
    const registered = JSON.parse(fs.readFileSync(path.join(zylosDir, '.zylos', 'components.json'), 'utf8'));
    components = Object.keys(registered ?? {}).sort();
    if (!components.length) return { declarations, warnings, takenNames };
    // The chain is synchronous and also runs from the installed skills copy.
    ({ readComponentShards } = createRequire(resolveCoreConfigModule())('./component-hook-declarations.js'));
  } catch (error) {
    if (error.code !== 'ENOENT') warnings.push(`Cannot load manifest shards: ${error.message}`);
    return { declarations, warnings, takenNames };
  }
  for (const component of components) {
    try {
      const result = readComponentShards(component, skillsDir);
      warnings.push(...result.warnings);
      for (const hook of result.declarations) {
        if (takenNames.has(hook.shard.name)) {
          warnings.push(`${component}: duplicate shard name "${hook.shard.name}"`);
          continue;
        }
        takenNames.add(hook.shard.name);
        declarations.push({ ...hook.shard, hook });
      }
    } catch (error) {
      warnings.push(`${component}: ${error.message}`);
    }
  }
  return { declarations, warnings, takenNames };
}

export function loadComponentShardDeclarations({ zylosDir = defaultZylosDir() } = {}) {
  const { declarations, warnings, takenNames } = loadManifestShards(zylosDir);
  const legacy = loadLegacyShards(zylosDir, takenNames);
  declarations.push(...legacy.declarations);
  warnings.push(...legacy.warnings);
  declarations.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
  return { declarations, warnings };
}

export function componentShardHook(declaration, root) {
  return declaration.hook ?? legacyComponentHook(declaration, root);
}

async function emitComponentShard(declaration, payload, root) {
  const hook = componentShardHook(declaration, root);
  if (!hook || !fs.existsSync(hook.directory)) return '';
  try {
    const { emitComponentHook } = await import('./component-session-start.js');
    return await emitComponentHook(root, hook, payload);
  } catch (error) {
    console.error(`[session-start] ${hook.component}: ${error.code ?? 'HOOK_EXEC_FAILED'} ${error.message}`);
    return '';
  }
}

/**
 * Build the injection chain: core shards followed by registered component
 * shards, each annotated with its 0-based chainIndex. The chain length N is
 * decided at runtime from this result — headers ([k/N]) and the start-prompt
 * chain-tail wait both derive from it, never from a hardcoded count.
 */
export function buildChain({ zylosDir = defaultZylosDir() } = {}) {
  const { declarations, warnings } = loadComponentShardDeclarations({ zylosDir });
  const chain = [
    ...CORE_SHARDS.map(shard => ({ ...shard, budget: { ...DEFAULT_SHARD_BUDGET }, source: 'core' })),
    ...declarations.map(declaration => ({
      name: declaration.name,
      order: declaration.order,
      budget: declaration.budget,
      source: 'component',
      independent: declaration.independent === true,
      emit: payload => emitComponentShard(declaration, payload, zylosDir),
    })),
    {
      name: CORE_SHARD_NAMES.hooks,
      budget: { ...DEFAULT_SHARD_BUDGET },
      source: 'component',
      emit: async payload =>
        (await import('./component-session-start.js')).emitRegisteredComponentHooks(zylosDir, payload),
    },
  ].map((shard, index) => ({ ...shard, chainIndex: index }));
  return { chain, warnings };
}

/**
 * Resolve a --shard argument to either a content shard (with chain position)
 * or a side-effect step. Returns null for unknown names.
 */
export function resolveShard(name, { zylosDir = defaultZylosDir() } = {}) {
  const { chain, warnings } = buildChain({ zylosDir });
  if (name === SIDE_EFFECT_NAMES.foreground || name === SIDE_EFFECT_NAMES.startPrompt) {
    return { kind: 'side-effect', name, chain, warnings };
  }
  const shard = chain.find(entry => entry.name === name);
  if (!shard) return null;
  return { kind: 'content', shard, chain, warnings };
}

/**
 * Token estimate for budget enforcement, calibrated against Codex's
 * per-hook cap: ~4 chars/token for ASCII (11,000 chars measured as 2,750
 * tokens) and ~1.34 chars/token for common CJK (8,000 chars measured as
 * 5,970 tokens); 1.3 is used so the estimate errs high, never low —
 * an underestimate here means Codex elides the shard mid-body.
 */
export function estimateTokens(text) {
  let ascii = 0;
  let other = 0;
  for (const ch of String(text)) {
    if (ch.codePointAt(0) <= 0x7f) ascii += 1;
    else other += 1;
  }
  return Math.ceil(ascii / 4 + other / 1.3);
}

export function withinBudget(text, budget = DEFAULT_SHARD_BUDGET) {
  return text.length <= budget.maxChars && estimateTokens(text) <= budget.maxTokens;
}

/**
 * Trim `text` from the tail until it satisfies both budget limits.
 */
export function fitToBudget(text, budget = DEFAULT_SHARD_BUDGET) {
  const original = String(text);
  if (withinBudget(original, budget)) {
    return { text: original, truncated: false, originalChars: original.length };
  }
  let keep = Math.min(original.length, Math.max(0, budget.maxChars));
  let slice = original.slice(0, keep);
  while (keep > 0 && estimateTokens(slice) > budget.maxTokens) {
    const ratio = budget.maxTokens / estimateTokens(slice);
    keep = Math.min(keep - 1, Math.floor(keep * ratio));
    slice = original.slice(0, Math.max(0, keep));
  }
  return { text: slice, truncated: true, originalChars: original.length };
}
