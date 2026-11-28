#!/usr/bin/env node
/**
 * C4 Communication Bridge - Session Init
 * Called by session start hook. Outputs context prompt for Claude Code as
 * uniform `=== LABEL ===` blocks (see session-format.js), shared with the
 * memory injection step so the combined session-start context reads
 * consistently:
 * Emits the current scope's delivered tail and on-demand memory pointers.
 *
 * Usage: node c4-session-init.js
 */

let logHookTiming=()=>{},formatSection,withinBudget,DEFAULT_SHARD_BUDGET;
async function normalHelpers(){
 if(formatSection)return;
 const [diagnostic,format,registry]=await Promise.all([import('./c4-diagnostic.js'),import('./session-format.js'),import('../../activity-monitor/scripts/shard-registry.js')]);
 logHookTiming=diagnostic.logHookTiming;formatSection=format.formatSection;withinBudget=registry.withinBudget;DEFAULT_SHARD_BUDGET=registry.DEFAULT_SHARD_BUDGET;
}
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
const require=createRequire(import.meta.url);

function recoveryText(value, limit) {
  const text = String(value);
  return text.length > limit ? text.slice(0, limit - 12) + ' [truncated]' : text;
}

// Ordinary entrypoints only consult the explicit active marker. Historical
// transactions are inspected by upgrade admission and explicit recovery tools.
function hasRecoveryMaterials(root) {
  const present = file => {
    try { return fs.lstatSync(file); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  };
  try {
    for (const relative of ['.zylos', '.zylos/upgrade']) {
      const file = path.join(root, relative), stat = present(file);
      if (!stat) continue;
      if (stat.isSymbolicLink()) {
        if (relative !== '.zylos' || !fs.statSync(file).isDirectory()) return true;
      } else if (!stat.isDirectory()) return true;
    }
    return !!present(path.join(root, '.zylos/upgrade/active.json'));
  } catch { return true; }
}

function recoveryContext() {
  try {
    const root = fs.realpathSync(process.env.ZYLOS_DIR || path.join(os.homedir(), 'zylos'));
    if (!hasRecoveryMaterials(root)) return null;
    const directory = path.join(root, '.zylos', 'upgrade');
    const entry = path.join(directory, 'bootstrap.cjs');
    for (const parent of [path.join(root, '.zylos'), directory]) {
      const stat = fs.lstatSync(parent);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw Error('untrusted stable upgrade discovery directory');
      }
    }
    for (const [file, isDirectory] of [
      [directory, true],
      ...['bootstrap.cjs', 'maintenance.cjs'].map(name => [path.join(directory, name), false]),
    ]) {
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || (isDirectory ? !stat.isDirectory() : !stat.isFile())) {
        throw Error('untrusted stable upgrade discovery material');
      }
    }
    const context = require(entry).bootstrap(root);
    return context.active ? context : null;
  } catch (error) {
    const code = typeof error?.code === 'string' && error.code ? recoveryText(error.code, 128) : 'UPGRADE_RECOVERY_REQUIRED';
    const reason = recoveryText(error?.message || error, 8192);
    const next = typeof error?.next === 'string' && error.next
      ? recoveryText(error.next, 2048)
      : 'Run zylos recovery status, then zylos recovery resume; preserve ambiguous materials for inspection.';
    return {
      active: true, blocked: true, recovery_required: true,
      code, error: reason, next,
      prompt: 'SYSTEM RECOVERY TASK: Upgrade discovery failed. Keep normal C4/database access isolated. Use only the fixed file-only upgrade status entry after verifying its ownership and permissions. Preserve transaction materials; report recovery_required if trusted discovery remains unavailable. Do not query C4 or execute journal command strings.',
    };
  }
}

function recoveryBlock(context) {
  const details = {};
  for (const [key, limit] of [['code', 128], ['error', 8192], ['next', 2048]]) {
    if (typeof context[key] === 'string' && context[key]) details[key] = recoveryText(context[key], limit);
  }
  const fields = Object.entries(details);
  const rendered = fields.every(([key, value]) => {
    const literal = JSON.stringify(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(JSON.stringify(key) + '\\s*:\\s*' + literal).test(context.prompt);
  });
  const diagnostic = fields.length && !rendered ? '\n' + JSON.stringify(details, null, 2) : '';
  return `=== UPGRADE RECOVERY TASK ===\n${context.prompt}${diagnostic}\n=== END UPGRADE RECOVERY TASK ===`;
}

function needsRecoveryCue(context) {
  return context && (context.blocked || !context.controllerAlive);
}

async function withC4Db(label, action) {
  const recovery = recoveryContext();
  const cue = needsRecoveryCue(recovery) ? recoveryBlock(recovery) : '';
  if (recovery?.blocked) return cue;
  let close = () => {};
  try {
    await normalHelpers();
    const db = await import('./c4-db.js');
    close = db.close;
    const normal = await action(db);
    return cue ? [normal, cue].filter(Boolean).join('\n\n') : normal;
  } catch (err) {
    const wrapped = new Error(`Error in ${label}: ${err.message}`);
    wrapped.cause = err;
    throw wrapped;
  } finally {
    close();
  }
}

/** Read the current alert destination without opening C4 or tmux. */
async function alertTargetInstruction() {
  let result;
  let parseServerAlertTarget;
  try {
    const [config, observation] = await Promise.all([
      import('./local-config.js'),
      import('../../activity-monitor/scripts/supervisor-server-observation.js'),
    ]);
    result = config.readZylosConfigStrict();
    parseServerAlertTarget = observation.parseServerAlertTarget;
  }
  catch { return 'Alert target: UNAVAILABLE (instance config unreadable); do not write it.'; }
  if (result.state === 'error') return 'Alert target: UNAVAILABLE (instance config unreadable); do not write it.';
  if (result.state === 'missing' || !Object.hasOwn(result.config, 'alert_target')) {
    return 'Alert target: not set; system alerts (session unobservable, authentication failure) go to the default destination, the pinned Origin conversation at the top of Dashboard\'s conversation list. When the owner next messages you in a private chat on an IM channel (not Dashboard), ask once whether alerts should go to that chat. Before asking, run "zylos config get alert_target"; if another session has set it, do not ask. If the owner agrees, run "zylos config set alert_target <channel>:<endpoint>", where <endpoint> is the address that channel uses to send a new message to this private chat, not a reply to this particular message (see that channel\'s skill for its address format). If the owner declines, run "zylos config set alert_target default".';
  }
  const value = result.config.alert_target;
  const target = parseServerAlertTarget(value);
  if (!target) return 'Alert target: invalid value; system alerts fall back to the pinned Origin conversation in Dashboard. Tell the owner and agree on a new value before changing it.';
  if (target.default) return 'Alert target: default (the owner chose the default destination, the pinned Origin conversation at the top of Dashboard\'s conversation list). Do not ask again.';
  return `Alert target: ${value}. System alerts go there; change it only if the owner asks.`;
}

async function languageInstruction() {
  const legacy = 'Program notices keep their original wording (Chinese and English where bilingual).';
  try {
    const { NOTICE_LANGUAGES, resolveNoticeLanguage } = await import('./notice-language.js');
    const { readZylosConfigStrict } = await import('./local-config.js');
    const current = readZylosConfigStrict();
    if (current.state === 'error') throw current.error;
    const language = resolveNoticeLanguage(current.config?.language);
    if (language) return `Language: ${language}. Program notices use it; change it only if the owner asks.`;
    const supported = Object.keys(NOTICE_LANGUAGES).join(', ');
    const guidance = `Supported codes: ${supported}. Infer the owner's usual language from private IM or Dashboard messages. Run "zylos config get language". Only if still unset and the owner has not chosen legacy wording, run "zylos config set language <code>" without asking. Tell the owner in one sentence which language notices will use and that they can change it in Dashboard or ask you.`;
    const state = Object.hasOwn(current.config ?? {}, 'language') ? 'invalid value' : 'not set';
    const invalid = state === 'invalid value' ? ' Tell the owner about the invalid setting.' : '';
    return `Language: ${state}. ${legacy}${invalid} ${guidance}`;
  } catch {
    return `Language: unavailable (instance config unreadable). ${legacy} Do not write it.`;
  }
}

/** The handoff's modification time is the start of the conversation tail. */
export async function emitC4Conversations(payload, budget = null, {
  scopeReader, withDb = withC4Db,
  migrationReader = async scope => {
    const { loadCoreModule } = await import('../../activity-monitor/scripts/bootstrap-scope.js');
    const { createMigration } = await loadCoreModule('memory-migration.js');
    return createMigration({ env: { ...process.env, ZYLOS_DIR: scope.root } }).status();
  },
} = {}) {
  return withDb('c4 conversations init', async db => {
    const { isSubsession } = await import('../../activity-monitor/scripts/bootstrap-identity.js');
    const readScope = scopeReader ?? (await import('../../activity-monitor/scripts/bootstrap-scope.js')).bootstrapScope;
    const scope = await readScope();
    await normalHelpers();
    const handoffPath = path.join(scope.memoryDir, 'handoff.md');
    let afterTimestamp;
    try {
      const handoff = fs.statSync(handoffPath);
      if (!handoff.isFile()) throw new Error(`Handoff is not a file: ${handoffPath}`);
      afterTimestamp = handoff.mtime.toISOString();
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const instructions = [
      `Scope: ${scope.scope}.`,
      afterTimestamp
        ? `Before resuming work, read ${handoffPath} in full, using successive file ranges when needed. Reading does not consume it; retain unfinished items. Also read and follow the handoff procedure in ${path.join(scope.root, '.claude/skills/comm-bridge/references/handoff-follow-up.md')}.`
        : `No handoff file is available for this scope (${handoffPath}).`,
    ];
    if (!isSubsession(payload)) instructions.push(await alertTargetInstruction(), await languageInstruction());
    if (!isSubsession(payload) && (scope.scope === '*' || scope.scope === 'origin')) {
      try {
        const migration = await migrationReader(scope);
        if (migration.state === 'pending') instructions.push('References migration is pending. Use memory-migration.js status, then follow the references-layout migration instructions; this does not block READY.');
        else if (migration.state === 'unreadable') instructions.push('References migration record UNAVAILABLE; do not overwrite it.');
      } catch { instructions.push('References migration record UNAVAILABLE; do not overwrite it.'); }
    }
    const shardBudget = budget ?? DEFAULT_SHARD_BUDGET;
    // Leave room for the orchestrator's numbered envelope.
    const packBudget = { maxChars: Math.max(0, shardBudget.maxChars - 200), maxTokens: Math.max(0, shardBudget.maxTokens - 60) };
    const assemble = (messages, notice) => formatSection('RECENT CONVERSATIONS',
      [...instructions, ...(notice ? [notice] : [])].join('\n') + '\n\n' + messages.join('\n'));
    // Even empty messages use more than 10 characters for their heading.
    const limit = afterTimestamp ? Math.max(1, Math.floor(packBudget.maxChars / 10)) : 6;
    const group = scope.sessionGroup ?? '*';
    const { rows, older } = db.getRecentDeliveredConversations(group, { afterTimestamp, limit });
    const messages = [];
    let i = rows.length - 1;
    // The newest messages get first claim on the budget. Keep the tail contiguous.
    for (; i >= 0; i--) {
      const message = db.formatConversationsForAgent([rows[i]], { spill: false });
      if (!withinBudget(assemble([message, ...messages]), packBudget)) break;
      messages.unshift(message);
    }
    if (!afterTimestamp || (i < 0 && !older?.count)) return assemble(messages);

    const { shellQuote } = await import('./c4-query-format.js');
    const fetchPath = path.join(scope.root, '.claude/skills/comm-bridge/scripts/c4-fetch.js');
    const scopedOutput = group === '*' ? '' : ` --group ${shellQuote(group)}`;
    let count = older?.count ?? 0;
    let firstId = older?.firstId ?? Infinity;
    let lastId = older?.lastId ?? 0;
    const includeOmitted = ({ id }) => {
      count++;
      firstId = Math.min(firstId, id);
      lastId = Math.max(lastId, id);
    };
    for (let j = 0; j <= i; j++) includeOmitted(rows[j]);
    // Make room for the notice by removing only the oldest remaining message.
    while (true) {
      const notice = `Messages after the handoff omitted from the start of the tail: ${count}. Retrieve them by ID with: node ${shellQuote(fetchPath)} --begin ${firstId} --end ${lastId}${scopedOutput}`;
      const output = assemble(messages, notice);
      if (messages.length === 0 || withinBudget(output, packBudget)) return output;
      messages.shift();
      includeOmitted(rows[++i]);
    }
  });
}

export async function initC4Session() {
  try {
    const recovery = recoveryContext();
    if (recovery?.blocked) return needsRecoveryCue(recovery) ? recoveryBlock(recovery) + '\n' : '';
    const sections = [await emitC4Conversations()].filter(Boolean);
    return `${sections.join('\n\n')}\n`;
  } catch (err) {
    if (err.cause) throw err;
    const wrapped = new Error(`Error in session init: ${err.message}`);
    wrapped.cause = err;
    throw wrapped;
  }
}

function main() {
  const startMs = Date.now();
  (async () => {
    try {
      process.stdout.write(await initC4Session());
    } catch (err) {
      console.error(err.cause?.stack || err.stack || err.message);
      process.exitCode = 1;
    } finally {
      logHookTiming('c4-session-init', Date.now() - startMs);
    }
  })().catch((err) => {
    console.error(err?.stack || err?.message || err);
    process.exitCode = 1;
    logHookTiming('c4-session-init', Date.now() - startMs);
  });
}

// The module URL is canonicalized by Node, while argv may retain a macOS
// /var alias (or another directory symlink). Recovery cues must still run.
function isMainModule() {
  try { return !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}
if (isMainModule()) {
  main();
}
