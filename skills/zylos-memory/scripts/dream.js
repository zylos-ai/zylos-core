#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { enqueueMachineControl } from '../../activity-monitor/scripts/machine-control.js';
import { loadCoreModule } from '../../activity-monitor/scripts/core-modules.js';
import { durableJson } from '../../activity-monitor/scripts/runtime-generation.js';
import { readNoticeConfig, renderNotice } from '../../comm-bridge/scripts/notice-language.js';
import { notifyOwner } from '../../comm-bridge/scripts/c4-owner-alert.js';
import { dreamLock, dreamRunDirectory, DREAM_HEARTBEAT_MS } from './dream-lock.js';
import { createDreamModel } from './dream-model.js';
import { runDreamRound } from './dream-round.js';
import { isMainModule } from './is-main-module.js';
import { midnightInTimeZone } from './shared.js';

const ALERT = { scope: '*', kind: 'global', type: 'dream_consecutive_failure' };

function readRecord(file, missing = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return missing; }
}

function calendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const day = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(day.valueOf()) && day.toISOString().slice(0, 10) === value ? day : null;
}

function weeklyTidy(file, runDate, configuredWeekday, mutate) {
  const tidyWeekday = typeof configuredWeekday === 'string' && /^\d+$/.test(configuredWeekday)
    ? Number(configuredWeekday) : configuredWeekday;
  if (!Number.isInteger(tidyWeekday) || tidyWeekday < 0 || tidyWeekday > 6) {
    throw new Error('memory_tidy_weekday must be an integer from 0 to 6');
  }
  const anchor = calendarDate(runDate);
  anchor.setUTCDate(anchor.getUTCDate() - (anchor.getUTCDay() - tidyWeekday + 7) % 7);
  const since = anchor.toISOString().slice(0, 10);
  const fields = ['rules_last_date', 'tidy_last_date'];
  const state = readRecord(file, {});
  if (!state || typeof state !== 'object' || Array.isArray(state) ||
      Object.entries(state).some(([key, value]) => !fields.includes(key) || !calendarDate(value))) {
    throw new Error('Invalid weekly tidy state');
  }
  return {
    rulesDue: !state.rules_last_date || state.rules_last_date < since,
    tidyDue: !state.tidy_last_date || state.tidy_last_date < since,
    markDone: field => mutate(() => {
      state[field] = runDate;
      durableJson(file, state);
    }),
  };
}

function claimFailureAlert(file, ongoing) {
  try {
    const record = readRecord(file);
    const episode = record?.episodes?.[0];
    if (record && (record.version !== 1 || !Array.isArray(record.episodes) || record.episodes.length > 1 ||
        (record.episodes.length === 1 && (!episode || typeof episode.sent !== 'boolean' ||
          Object.keys(ALERT).some(key => episode.alert?.[key] !== ALERT[key]))))) {
      throw new Error('Invalid dream alert state');
    }
    if (ongoing && !episode?.sent) {
      durableJson(file, { version: 1, episodes: [{ alert: ALERT, sent: true }] });
      return true;
    }
    if (!ongoing && episode) durableJson(file, { version: 1, episodes: [] });
  } catch (error) {
    console.error(`Dream alert state unavailable: ${error.code ?? error.message}`);
  }
  return false;
}

export async function runDream({ root, config, date: runDate, timezone, signal: requestedSignal,
  newModel = createDreamModel, database = () => import('../../comm-bridge/scripts/c4-db.js'),
  send = message => notifyOwner(message, { readConfig: () => config,
    log: error => console.error(typeof error === 'string' ? error : `Dream notification failed: ${error.code ?? 'delivery failure'}`) }),
  enqueue = enqueueMachineControl,
  lock = dreamLock(root),
}) {
  const day = calendarDate(runDate);
  if (!day) throw new Error('Expected the dream calendar date (YYYY-MM-DD)');
  // The supervisor supplies the workspace calendar date. Subtract a day without a local DST shift.
  day.setUTCDate(day.getUTCDate() - 1);
  const date = day.toISOString().slice(0, 10);
  if (requestedSignal?.aborted) requestedSignal.throwIfAborted();
  const token = await lock.acquire();
  if (!token) return { skipped: 'already running' };
  const controller = new AbortController();
  const signal = requestedSignal ? AbortSignal.any([requestedSignal, controller.signal]) : controller.signal;
  const mutate = action => {
    signal.throwIfAborted();
    return lock.guard(token, action);
  };
  const directory = path.join(dreamRunDirectory(root), date);
  const record = path.join(directory, 'run.json');
  let renewing = false;
  const timer = setInterval(async () => {
    if (renewing || signal.aborted) return;
    renewing = true;
    try { await lock.heartbeat(token); }
    catch (error) { controller.abort(error); }
    finally { renewing = false; }
  }, DREAM_HEARTBEAT_MS);
  try {
    if (readRecord(record)) return { skipped: 'already attempted' };
    await mutate(() => {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      durableJson(record, { status: 'started', date, review: 'pending' });
    });
    const weeklyFile = path.join(dreamRunDirectory(root), 'weekly-tidy.json');
    const { memory_tidy_weekday: tidyWeekday = 0 } = config;
    let weekly, weeklyWarning;
    try {
      weekly = weeklyTidy(weeklyFile, runDate, tidyWeekday, mutate);
    } catch (error) {
      weeklyWarning = {
        zh: `已跳过每周记忆整理（${weeklyFile}）。原因：${error.message}`,
        en: `Weekly memory tidy skipped (${weeklyFile}). Reason: ${error.message}`,
      };
    }
    const stats = {
      calls: [],
      stage1: { batches: 0, failedBatches: 0, extracted: 0 },
      stage2: { pages_changed: 0, pages_created: 0, skipped: 0 },
      tidy: { merged: 0, archived: 0, condensed: 0, condenseFailed: 0 },
    };
    let result;
    try {
      let model;
      const call = async options => {
        const started = performance.now();
        const attempt = { stage: options.stage, durationMs: 0, ok: false, outputBytes: 0,
          toolCalls: 0, toolResultBytes: 0, maxToolResultBytes: 0 };
        stats.calls.push(attempt);
        const fail = error => {
          attempt.ok = false;
          attempt.error = String(error?.message ?? error).replace(/\s+/g, ' ').slice(0, 500);
        };
        try {
          model ??= newModel(root, config);
          const answer = await (await model)({ ...options, reportToolStats: metrics => Object.assign(attempt, metrics) });
          attempt.outputBytes = Buffer.byteLength(answer);
          attempt.ok = true;
          return { answer, fail, allMemoryToolsDenied: attempt.allMemoryToolsDenied };
        } catch (error) {
          fail(error);
          error.toolCalls = attempt.toolCalls;
          throw error;
        } finally {
          attempt.durationMs = Math.round(performance.now() - started);
        }
      };
      const beforeTimestamp = midnightInTimeZone(runDate, timezone);
      result = await runDreamRound({ root, date, timezone, beforeTimestamp, weekly, runtime: config.runtime, db: await database(),
        model: call, directory, token, mutate, enqueue, send, alertTarget: config.alert_target,
        skipOwnerApproval: config.memory_dream_skip_owner_approval === true, signal, stats });
    } catch (error) {
      result = { failed: true, warnings: [], error: error.message };
      if (controller.signal.aborted) throw error;
    }
    if (weeklyWarning) result.warnings.unshift(weeklyWarning);
    const status = result.failed ? 'failed' : 'ok';
    await lock.guard(token, () => {
      const { review, recoveredBy } = readRecord(record);
      durableJson(record, { status, date, ...result, warnings: result.warnings.map(text => text.en), stats, review, recoveredBy });
    });
    const calls = {};
    for (const attempt of stats.calls) {
      const totals = calls[attempt.stage] ??= { total: 0, failed: 0, peakOutputBytes: 0,
        toolCalls: 0, toolResultBytes: 0, maxToolResultBytes: 0 };
      totals.total++;
      if (!attempt.ok) totals.failed++;
      totals.peakOutputBytes = Math.max(totals.peakOutputBytes, attempt.outputBytes);
      totals.toolCalls += attempt.toolCalls;
      totals.toolResultBytes += attempt.toolResultBytes;
      totals.maxToolResultBytes = Math.max(totals.maxToolResultBytes, attempt.maxToolResultBytes);
    }
    console.log(`Dream stats ${date} ${status} ${JSON.stringify({ ...stats, calls })}`);
    day.setUTCDate(day.getUTCDate() - 1);
    const previous = readRecord(path.join(dreamRunDirectory(root), day.toISOString().slice(0, 10), 'run.json'));
    const consecutiveFailure = result.failed && previous && previous.status !== 'ok';
    if (claimFailureAlert(path.join(dreamRunDirectory(root), 'alert-episodes.json'), consecutiveFailure)) {
      const reason = result.stageTwoError?.replace(/\s+/g, ' ').slice(0, 200);
      result.warnings.push({
        zh: '记忆做梦已连续两天出现失败。未处理的对话会保留到下一次运行。' + (reason ? ` 最近的第二阶段错误：${reason}` : ''),
        en: 'Memory dreaming had failures on two consecutive days. Unprocessed conversations remain available for the next run.' +
          (reason ? ` Latest Stage 2 error: ${reason}` : ''),
      });
    }
    if (result.warnings.length) {
      const { language } = readNoticeConfig();
      await send(result.warnings.map(text => renderNotice(text, { language, legacy: ['en'] })).join('\n'));
    }
    return { ...result, warnings: result.warnings.map(text => text.en) };
  } finally {
    clearInterval(timer);
    await lock.release(token);
  }
}

async function main() {
  const { ZYLOS_DIR, readZylosConfigOrThrow } = await loadCoreModule('config.js');
  const { readWorkspaceTimezone } = await loadCoreModule('env.js');
  const controller = new AbortController();
  for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => controller.abort(new Error(`Dream interrupted by ${name}`)));
  const result = await runDream({ root: ZYLOS_DIR, config: readZylosConfigOrThrow(), date: process.argv[2],
    timezone: readWorkspaceTimezone(ZYLOS_DIR), signal: controller.signal });
  console.log(result.skipped ? `Dream skipped: ${result.skipped}` : `Dream finished: ${result.failed ? 'failed' : 'ok'}`);
  if (result.failed) process.exitCode = 1;
}

if (isMainModule(import.meta.url)) {
  try { await main(); }
  catch (error) { console.error(`Memory dreaming failed: ${error.code ?? error.message}`); process.exitCode = 1; }
}
