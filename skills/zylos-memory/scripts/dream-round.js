import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readOwnerName } from '../../comm-bridge/scripts/dashboard-source.js';
import { durableJson } from '../../activity-monitor/scripts/runtime-generation.js';
import { makeDreamBatches } from './dream-history.js';
import { repairPageHeaders, stageTwoInput, tidyReference, unparsableHeaderWarning, PAGE_SOFT_LIMIT } from './dream-pages.js';
import { DREAM_RESULT_SCHEMAS, parseDreamResult, stageOneBatchSchema } from './dream-results.js';
import { publishReferenceFile } from './reference-index.js';
import { resolveAllowedMemoryPath } from './self-write.js';
import { reviewGlobalRules, ruleReviewMaterial } from './dream-rule-review.js';
import { readCorrections, updateCorrections, publishCorrections } from './dream-corrections.js';
import { readThinkingPatterns, thinkingPatternsPath, thinkingPatternsSummary } from './dream-thinking-patterns.js';

const TEMPLATE = new URL('../templates/dreaming/', import.meta.url);
const PARALLEL_BATCHES = 3;
const MAX_ATTEMPTS = 3;

function promptVariables(root, timezone, corrections) {
  const memory = path.join(root, 'memory');
  const identity = path.join(memory, 'identity.md');
  const name = fs.existsSync(identity) ? /^I am (.+?)(?: \(named by|[.!?](?:\s|$)|$)/m.exec(fs.readFileSync(identity, 'utf8'))?.[1] : null;
  return {
    AGENT_NAME: name || 'the agent',
    OWNER_NAME: readOwnerName(path.join(memory, 'references.md')),
    TZ: timezone,
    CORRECTION_TYPES: JSON.stringify([...new Set(corrections.map(record => record.type))]),
  };
}

function prompt(stage, variables) {
  return fs.readFileSync(fileURLToPath(new URL(`${stage}-system-final.md`, TEMPLATE)), 'utf8')
    .replace(/\{\{(AGENT_NAME|OWNER_NAME|TZ|CORRECTION_TYPES)\}\}/g, (_, key) => variables[key]);
}

async function retry(call, input, parse) {
  let lastError, correction = '';
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    let invocation;
    try { invocation = await call(input + correction); }
    catch (error) { lastError = error; continue; }
    if (!parse) return invocation;
    try { return parse(invocation.answer); }
    catch (error) {
      invocation.fail(error);
      lastError = error;
      correction = `\n\nValidation error: ${error.message}.\n`;
    }
  }
  throw lastError;
}

function completedExtractions(batches, results) {
  const blocked = new Set();
  const incomplete = new Map();
  const completed = [];
  for (const [index, batch] of batches.entries()) {
    const result = results[index];
    for (const { group, end } of batch.groups) {
      if (blocked.has(group)) continue;
      if (!result) {
        blocked.add(group);
        incomplete.delete(group);
        continue;
      }
      const entries = incomplete.get(group) ?? [];
      entries.push(result.groups.find(row => row.group === group));
      if (end === null) {
        // Include earlier fragments only once the complete message can be covered.
        incomplete.set(group, entries);
      } else {
        completed.push({ group, end, entries });
        incomplete.delete(group);
      }
    }
  }
  return completed;
}

function advanceDreamCheckpoints(db, completed) {
  for (const { group, end, entries } of completed) {
    if (end <= db.getCoverageEnd(group)) continue;
    if (entries) db.createCheckpoint(group, end, entries.at(-1).summary);
    else db.createCheckpoint(group, end, null, { noContent: true });
  }
}

function publishDiary(root, date, text) {
  const relative = `sessions/${date}.md`;
  const diary = resolveAllowedMemoryPath({ root, path: relative, allowed: candidate => candidate === relative }).target;
  let previous;
  try { previous = fs.readFileSync(diary); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const separator = previous?.at(-1) === 10 ? '\n' : '\n\n';
  const content = previous?.length ? Buffer.concat([previous, Buffer.from(separator + text)]) : Buffer.from(text);
  if (content.length > PAGE_SOFT_LIMIT) console.log(`Dream diary for ${date} exceeds the soft limit: ${content.length} bytes`);
  publishReferenceFile(diary, content);
}

/** One independent run. Opening a model call and publishing effects are separate operations. */
export async function runDreamRound({ root, date, timezone, beforeTimestamp, weekly, runtime, db, model, directory, token, mutate, enqueue, send, alertTarget, skipOwnerApproval, signal, stats }) {
  const corrections = readCorrections(root);
  const variables = promptVariables(root, timezone, corrections);
  const conversations = db.getDreamConversations({ beforeTimestamp });
  const { batches, noticeOnly } = makeDreamBatches(conversations, date, timezone);
  stats.stage1.batches = batches.length;
  const results = new Array(batches.length);
  const failedBatches = [];
  const warnings = [];
  const invoke = (stage, options) => {
    const tools = stage !== 'stage1' && stage !== 'condense' && stage !== 'ruleCleanup';
    const permissions = tools
      ? '\nIn this run use read_memory, grep_memory and glob_memory for the read tools and edit_memory for writes. Paths are relative to shared memory.\n'
      : '';
    return model({ stage, tools, token, signal, schema: DREAM_RESULT_SCHEMAS[stage], ...options,
      instructions: (options.instructions ?? prompt(stage, variables)) + permissions });
  };
  let next = 0;
  async function worker() {
    while (next < batches.length) {
      signal?.throwIfAborted();
      const index = next++;
      const batch = batches[index];
      try {
        const schema = stageOneBatchSchema(batch.groups);
        const result = await retry(input => invoke('stage1', { input, schema }), batch.input,
          answer => parseDreamResult('stage1', answer, batch.groups));
        durableJson(path.join(directory, `batch-${index + 1}.json`), result);
        results[index] = result;
        stats.stage1.extracted += result.groups.reduce((count, group) => count + group.items.length, 0);
      } catch (error) {
        stats.stage1.failedBatches++;
        failedBatches.push({ batch: index + 1, groups: batch.groups.map(({ group }) => group), error: error.message });
      }
    }
  }
  if (noticeOnly.length) await mutate(() => advanceDreamCheckpoints(db, noticeOnly));
  await Promise.all(Array.from({ length: Math.min(PARALLEL_BATCHES, batches.length) }, worker));
  signal?.throwIfAborted();
  const completed = completedExtractions(batches, results);
  const extracted = completed.flatMap(({ entries }) => entries);
  if (batches.length && !extracted.length) return { failedBatches, failed: true, warnings };
  let candidates = [], personalityCandidates = [], thinkingBefore;
  const thinkingPath = thinkingPatternsPath(variables.OWNER_NAME);
  const failedRepairs = new Set();
  const repair = () => repairPageHeaders(root, options => invoke('repair', options), mutate, failedRepairs);
  if (extracted.length) {
    thinkingBefore = readThinkingPatterns(root, thinkingPath);
    const input = stageTwoInput(root, date, extracted, thinkingPath, thinkingBefore);
    let result, invocation;
    try { invocation = await retry(input => invoke('stage2', { input }), input); }
    catch (error) { return { failedBatches, failed: true, stageTwoError: error.message, warnings }; }
    signal?.throwIfAborted();
    const { answer, fail } = invocation;
    if (invocation.allMemoryToolsDenied) {
      const error = new Error('All attempted memory tools were denied during Stage 2');
      fail(error);
      return { failedBatches, failed: true, stageTwoError: error.message, warnings };
    }
    try {
      result = parseDreamResult('stage2', answer);
      for (const key of Object.keys(stats.stage2)) stats.stage2[key] = result[key].length;
    } catch (error) {
      fail(error);
      fs.writeFileSync(path.join(directory, 'invalid-stage2-response.txt'), answer, { mode: 0o600 });
      warnings.push({
        zh: `记忆做梦的第二阶段结果无效，已跳过日记和候选规则。 ${error.message}。`,
        en: `Memory dreaming returned an invalid second-stage result. Diary and rule candidates were skipped. ${error.message}.`,
      });
    }
    warnings.push(...(await repair()).map(unparsableHeaderWarning));
    if (result?.diary) await mutate(() => publishDiary(root, date, result.diary));
    candidates = result?.rule_candidates ?? [];
  }
  signal?.throwIfAborted();
  let cleanupCandidates = [];
  if (weekly?.rulesDue) {
    let reviewed = false;
    try {
      cleanupCandidates = await reviewGlobalRules({ root, runtime, date, invoke: options => invoke('ruleCleanup', options) });
      reviewed = true;
    } catch (error) {
      // A pending migration requires operator action. Remind once per weekly period.
      reviewed = error.code === 'SPLIT_INSTRUCTIONS_PENDING';
      warnings.push({
        zh: `每周全局规则审查未能完成：${error.message}`,
        en: `Weekly global rule review could not finish: ${error.message}`,
      });
    }
    if (reviewed && !cleanupCandidates.length) await weekly.markDone('rules_last_date');
  }
  signal?.throwIfAborted();
  let review = candidates.length || cleanupCandidates.length;
  const file = path.resolve(directory, 'rule-review.json');
  if (extracted.length || review) await mutate(() => {
    // Read the ledger under the same lock used to mark review outcomes.
    const { records, personality_candidates } = extracted.length
      ? updateCorrections(readCorrections(root), date, extracted)
      : { personality_candidates: [] };
    personalityCandidates = personality_candidates;
    review ||= personalityCandidates.length;
    if (review) {
      const material = ruleReviewMaterial({ root, candidates, extracted, conversations, alertTarget,
        personalityCandidates, cleanupCandidates, skipOwnerApproval });
      publishReferenceFile(file, JSON.stringify(material, null, 2) + '\n');
    }
    if (extracted.length) {
      advanceDreamCheckpoints(db, completed);
      publishCorrections(root, records);
    }
  });
  if (review) {
    const reference = skipOwnerApproval ? 'dream-review-automatic.md' : 'dream-rule-review.md';
    const cleanupCount = cleanupCandidates.length ? ` plus ${cleanupCandidates.length} global rule cleanup suggestion(s)` : '';
    const identityCheck = personalityCandidates.length
      ? " For Who I Am, propose a change only if it still has template wording, is clearly outdated, or the agent's name, environment, or core responsibilities have changed for the long term. Temporary assignments do not qualify."
      : '';
    const content = `Memory dreaming found ${candidates.length} rule candidate(s) and ${personalityCandidates.length} identity candidate(s)${cleanupCount}. Read ${file} and follow references/${reference} in the zylos-memory skill.${identityCheck}`;
    let enqueued = false;
    try {
      const queued = await enqueue(['enqueue', '--content', content, '--no-ack-suffix']);
      if (!queued.ok) throw new Error(queued.output);
      enqueued = true;
    } catch {
      warnings.push({
        zh: `记忆做梦未能将候选项加入审查队列。审查材料：${file}`,
        en: `Memory dreaming could not queue the candidate review. Review material: ${file}`,
      });
    }
    if (enqueued && cleanupCandidates.length) await weekly.markDone('rules_last_date');
  }
  if (thinkingBefore) {
    const summary = thinkingPatternsSummary(thinkingBefore.entries, readThinkingPatterns(root, thinkingPath).entries);
    if (summary) await send(summary);
  }
  signal?.throwIfAborted();
  if (weekly?.tidyDue) {
    let tidyCompleted = false;
    try {
      const tidy = await tidyReference({ root, date, repair, mutate, stats: stats.tidy,
        call: input => retry(input => invoke('tidy', { input }), input, answer => parseDreamResult('tidy', answer)),
        condense: (input, check) => retry(input => invoke('condense', { input }), input,
          answer => check(parseDreamResult('condense', answer).body)),
      });
      tidyCompleted = tidy.completed;
      warnings.push(...tidy.warnings);
    } catch (error) {
      warnings.push({
        zh: `每周记忆整理未能完成：${error.message}`,
        en: `Weekly memory tidy could not finish: ${error.message}`,
      });
    }
    if (tidyCompleted) await weekly.markDone('tidy_last_date');
  }
  return { failedBatches, failed: failedBatches.length > 0, warnings };
}
