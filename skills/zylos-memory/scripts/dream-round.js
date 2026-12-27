import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readOwnerName } from '../../comm-bridge/scripts/dashboard-source.js';
import { durableJson } from '../../activity-monitor/scripts/runtime-generation.js';
import { makeDreamBatches } from './dream-history.js';
import { repairPageHeaders, stageTwoRenderer, tidyReference, unparsableHeaderWarning, PAGE_SOFT_LIMIT } from './dream-pages.js';
import { DREAM_RESULT_SCHEMAS, parseDreamResult, stageOneBatchSchema } from './dream-results.js';
import { publishReferenceFile } from './reference-index.js';
import { resolveAllowedMemoryPath } from './self-write.js';
import { reviewGlobalRules, ruleReviewMaterial } from './dream-rule-review.js';
import { PENDING_RULES, PENDING_IDENTITY_TYPES, collectReviewBacklog, markReviewDone } from './dream-review-recovery.js';
import { readCorrections, updateCorrections, publishCorrections } from './dream-corrections.js';
import { groupCompletedRecords, takeStageTwoBatch, halveStageTwoBatch } from './dream-stage-two-batches.js';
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
    catch (error) {
      // As in Stage 2: a later attempt with the same input is unlikely to fit.
      if (error.contextOverflow) throw error;
      lastError = error;
      continue;
    }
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
    for (const { group, end, ids } of batch.groups) {
      if (blocked.has(group)) continue;
      if (!result) {
        blocked.add(group);
        incomplete.delete(group);
        continue;
      }
      const entries = incomplete.get(group)?.entries ?? [];
      const start = incomplete.get(group)?.start ?? ids[0];
      entries.push(result.groups.find(row => row.group === group));
      if (end === null) {
        // Include earlier fragments only once the complete message can be covered.
        incomplete.set(group, { start, entries });
      } else {
        completed.push({ group, start, end, entries });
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
  if (batches.length && !completed.length) return { failedBatches, failed: true, warnings };
  const pendingCandidates = path.join(directory, PENDING_RULES);
  const personalityTypes = new Set();
  const thinkingPath = thinkingPatternsPath(variables.OWNER_NAME);
  const thinkingBefore = completed.length ? readThinkingPatterns(root, thinkingPath) : null;
  const failedRepairs = new Set();
  const repair = () => repairPageHeaders(root, options => invoke('repair', options), mutate, failedRepairs);
  const recordsToEntries = records => records.flatMap(({ entries }) => entries);
  const renderer = () => {
    const render = stageTwoRenderer(root, date, thinkingPath, readThinkingPatterns(root, thinkingPath));
    return records => render(recordsToEntries(records));
  };
  let stageTwoError, part = 0, hasCandidates = false;

  async function commit(records, result) {
    const extracted = recordsToEntries(records);
    await mutate(() => {
      const { records: updated, personality_candidates } = updateCorrections(readCorrections(root), date, extracted);
      if (result?.rule_candidates.length) {
        const { candidates } = ruleReviewMaterial({
          root, candidates: result.rule_candidates, extracted, conversations, alertTarget, skipOwnerApproval,
        });
        const previous = hasCandidates ? JSON.parse(fs.readFileSync(pendingCandidates, 'utf8')) : [];
        durableJson(pendingCandidates, previous.concat(candidates));
        hasCandidates = true;
      }
      if (personality_candidates.length) {
        for (const candidate of personality_candidates) personalityTypes.add(candidate.type);
        durableJson(path.join(directory, PENDING_IDENTITY_TYPES), [...personalityTypes]);
      }
      publishCorrections(root, updated);
      if (result?.diary) publishDiary(root, date, result.diary);
      advanceDreamCheckpoints(db, records);
    });
  }

  async function processBatch(records, input, priorToolCalls = false) {
    const number = ++part;
    let invocation, error, attempt = 0, usedTools = priorToolCalls;
    for (; attempt < MAX_ATTEMPTS; attempt++) {
      signal?.throwIfAborted();
      try {
        invocation = await invoke('stage2', { input });
        if (invocation.allMemoryToolsDenied) {
          const denied = new Error('All attempted memory tools were denied during Stage 2');
          invocation.fail(denied);
          throw denied;
        }
        break;
      } catch (failure) {
        error = failure;
        usedTools ||= failure.toolCalls > 0;
        invocation = undefined;
        if (failure.contextOverflow) break;
      }
    }
    signal?.throwIfAborted();
    if (!invocation) {
      if (!error.contextOverflow) {
        stageTwoError = error.message;
        return;
      }
      if (records.length > 1) {
        for (const half of halveStageTwoBatch(records)) {
          const groups = groupCompletedRecords(half).map(records => ({ records }));
          await processGroups(groups, usedTools);
          if (stageTwoError !== undefined) break;
        }
        return;
      }
      const { group, start, end } = records[0];
      warnings.push(...(await repair()).map(unparsableHeaderWarning));
      await commit(records);
      const toolNotice = usedTools ? 'Memory tools were called, so pages may have been partially edited.' : 'No memory tool calls were recorded.';
      const zhToolNotice = usedTools ? '曾调用记忆工具，页面可能已被部分修改。' : '未记录到记忆工具调用。';
      warnings.push({
        zh: `记忆做梦的第二阶段因超出上下文跳过了会话组 ${group} 的 C4 消息 ${start}–${end}。 ${zhToolNotice}`,
        en: `Memory dreaming Stage 2 skipped group ${group}, C4 messages ${start}–${end}, after exceeding the context limit. ${toolNotice}`,
      });
      return;
    }

    let result;
    try {
      result = parseDreamResult('stage2', invocation.answer);
    } catch (error) {
      invocation.fail(error);
      fs.writeFileSync(path.join(directory, `invalid-stage2-response-${number}-${attempt + 1}.txt`),
        invocation.answer, { mode: 0o600 });
      warnings.push({
        zh: `记忆做梦的第二阶段结果无效，已跳过这一份的日记和候选规则。 ${error.message}。`,
        en: `Memory dreaming returned an invalid second-stage result. Diary and rule candidates for this batch were skipped. ${error.message}.`,
      });
    }
    warnings.push(...(await repair()).map(unparsableHeaderWarning));
    await commit(records, result);
    if (result) for (const key of Object.keys(stats.stage2)) stats.stage2[key] += result[key].length;
  }

  async function processGroups(groups, priorToolCalls) {
    while (groups.length && stageTwoError === undefined) {
      const render = renderer();
      const records = takeStageTwoBatch(groups, render);
      await processBatch(records, render(records), priorToolCalls);
    }
  }

  await processGroups(groupCompletedRecords(completed).map(records => ({ records })));
  const failed = failedBatches.length > 0 || stageTwoError !== undefined;
  signal?.throwIfAborted();
  let cleanupCandidates = [];
  if (stageTwoError === undefined && weekly?.rulesDue) {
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
  const review = await mutate(() => {
    const current = hasCandidates ? JSON.parse(fs.readFileSync(pendingCandidates, 'utf8')) : [];
    const { candidates, consumed, identitySources } = collectReviewBacklog(directory, current, warnings);
    const types = new Set([...personalityTypes, ...identitySources.keys()]);
    const pending = types.size ? readCorrections(root).filter(record => !record.review_outcome && types.has(record.type)) : [];
    const personalityCandidates = [...types].map(type => ({
      type, records: pending.filter(record => record.type === type),
    })).filter(candidate => new Set(candidate.records.map(record => record.date)).size >= 2);
    if (!candidates.length && !cleanupCandidates.length && !personalityCandidates.length) {
      markReviewDone(directory, consumed);
      return;
    }

    const reviews = path.resolve(directory, '..', 'reviews');
    fs.mkdirSync(reviews, { recursive: true, mode: 0o700 });
    const batch = path.join(reviews, `${date}-${randomUUID()}`);
    fs.mkdirSync(batch, { mode: 0o700 });
    const file = path.join(batch, 'rule-review.json');
    const material = ruleReviewMaterial({
      root, candidates: [], extracted: [], conversations: [], alertTarget, personalityCandidates, cleanupCandidates,
      skipOwnerApproval,
    });
    publishReferenceFile(file, JSON.stringify({ ...material, candidates }, null, 2) + '\n');

    const recoveredRules = candidates.slice(current.length);
    const recoveredTypes = personalityCandidates.filter(({ type }) => identitySources.has(type));
    const sources = new Set([
      ...recoveredRules.map(candidate => candidate.recoveredFrom),
      ...recoveredTypes.flatMap(({ type }) => identitySources.get(type)),
    ]);
    const recoveryNote = sources.size
      ? ` This includes ${recoveredRules.length} rule candidate(s) and ${recoveredTypes.length} identity type(s) recovered from earlier runs: ${[...sources].sort().join(', ')}.`
      : '';
    return { file, consumed, ruleCount: candidates.length, identityCount: personalityCandidates.length, recoveryNote };
  });
  if (review) {
    const { file, consumed, ruleCount, identityCount, recoveryNote } = review;
    const reference = skipOwnerApproval ? 'dream-review-automatic.md' : 'dream-rule-review.md';
    const cleanupCount = cleanupCandidates.length ? ` plus ${cleanupCandidates.length} global rule cleanup suggestion(s)` : '';
    const identityCheck = identityCount
      ? " For Who I Am, propose a change only if it still has template wording, is clearly outdated, or the agent's name, environment, or core responsibilities have changed for the long term. Temporary assignments do not qualify."
      : '';
    const content = `Memory dreaming found ${ruleCount} rule candidate(s) and ${identityCount} identity candidate(s)${cleanupCount}. Read ${file} and follow references/${reference} in the zylos-memory skill.${identityCheck}${recoveryNote}`;
    let enqueued = false;
    try {
      const queued = await enqueue(['enqueue', '--content', content, '--no-ack-suffix']);
      if (!queued.ok) throw new Error(queued.output);
      enqueued = true;
    } catch {
      warnings.push({
        zh: `记忆做梦未能将候选项加入审查队列，下次走到审查步骤时会重试。审查材料：${file}`,
        en: `Memory dreaming could not queue the candidate review. It will retry the next time dreaming reaches the review step. Review material: ${file}`,
      });
    }
    if (enqueued) {
      await mutate(() => markReviewDone(directory, consumed));
      if (cleanupCandidates.length) await weekly.markDone('rules_last_date');
    }
  }
  if (thinkingBefore) {
    const summary = thinkingPatternsSummary(thinkingBefore.entries, readThinkingPatterns(root, thinkingPath).entries);
    if (summary) await send(summary);
  }
  signal?.throwIfAborted();
  if (stageTwoError === undefined && weekly?.tidyDue) {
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
  return { failedBatches, failed, ...(stageTwoError === undefined ? {} : { stageTwoError }), warnings };
}
