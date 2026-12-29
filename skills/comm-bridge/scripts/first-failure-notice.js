import { isMainModule } from './is-main-module.js';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getDb, close, clearStatusNoticeCooldownReservation } from './c4-db.js';
import { PENDING_MAX_AGE_SECONDS } from './c4-config.js';
import { createStore } from './c4-v2-store.js';
import { reserveStatusNotice, sendStatusNotice, logStatusNotice } from './status-notice.js';
import { messageForStatus } from './status-notice-templates.js';
import { runtimeRoot } from '../../activity-monitor/scripts/runtime-generation.js';
import { currentOutageNotice } from '../../activity-monitor/scripts/outage-notice.js';
import { quotaNoticeAt } from './status-notice-catalog.js';

export const FIRST_NOTICE_QUOTA_WAIT_MS = 750;

const externalChannels = "channel NOT IN ('void','system','internal','control','scheduler')";
const deliveredInbound = "direction='in' AND status IN ('running','delivered') AND endpoint_id IS NOT NULL AND endpoint_id!=''";

// Called before the atomic health write; this endpoint cannot change afterwards.
export function freezeFirstFailureNotice(database, { runtime, identity, event, result, sessionGroup = null }) {
  if (event.event !== 'stop_failure' || result.status !== 'processed' || result.verify || !result.notice?.eligible ||
      !identity?.session_id || !Number.isSafeInteger(identity.claude_pid) || identity.claude_pid<=0) return null;
  const target = database.prepare(`SELECT id, channel, endpoint_id FROM conversations
    WHERE ${deliveredInbound}
    AND (${externalChannels} OR (channel='internal' AND ? IS NOT NULL))
    AND (? IS NULL OR session_group IS ?) ORDER BY id DESC LIMIT 1`).get(sessionGroup, sessionGroup, sessionGroup);
  if (!target) return null;
  return { event_id:event.event_id, runtime, session_group:sessionGroup, session_id:identity.session_id,
    claude_pid:identity.claude_pid, conversation_id:target.id, channel:target.channel, endpoint:target.endpoint_id,
    health:event.error === 'rate_limit' ? 'rate_limited' : result.notice.noticeCode === 'auth_failed' ? 'auth_failed' : 'unavailable',
    reason:result.notice.reason || event.error, error:event.error, created_at:event.received_at, notice:result.notice, status:'pending' };
}

function findExternalFallback(database, intent, sessionGroup) {
  return database.prepare(`
    SELECT candidate.channel, candidate.endpoint_id
    FROM (
      SELECT id, channel, endpoint_id, timestamp FROM conversations
      WHERE session_group=? AND id<? AND ${externalChannels} AND ${deliveredInbound}
      ORDER BY id DESC LIMIT 1
    ) candidate
    WHERE ? - unixepoch(candidate.timestamp) <= ?
      AND NOT EXISTS (
        SELECT 1 FROM conversations
        WHERE session_group=? AND id>candidate.id AND direction='out' AND ${externalChannels}
      )
  `).get(sessionGroup,intent.conversation_id,intent.created_at / 1000,PENDING_MAX_AGE_SECONDS,sessionGroup);
}

function sameScope(intent, identity) {
  return !!identity && intent.runtime === identity.runtime && intent.session_id === identity.session_id &&
    intent.claude_pid === identity.claude_pid;
}

// Only the child performs channel I/O; AM remains the sole state writer.
export function sendNoticeWorker(claim, message, route, { zylosDir = runtimeRoot(), spawnWorker = spawn } = {}) {
  return new Promise(resolve => {
    let done = false;
    const finish = (result, workerExitCode = null, workerSignal = null) => {
      if (done) return;
      done = true;
      logStatusNotice(claim, route, result.outcome, { status:result.exitCode, signal:result.signal,
        workerExitCode, workerSignal }, {zylosDir});
      resolve(result);
    };
    let child;
    try { child = spawnWorker(process.execPath, [fileURLToPath(import.meta.url), '--send'], {
      env:{...process.env, ZYLOS_DIR:zylosDir}, stdio:['pipe','pipe','ignore'], timeout:35000, killSignal:'SIGKILL',
    }); } catch (error) {
      finish({outcome:['ENOENT','EACCES'].includes(error.code)?'failed':'uncertain'});
      return;
    }
    let output = '';
    let workerError;
    child.stdout.on('data', chunk => { if (output.length < 8192) output += chunk; });
    child.stdin.on('error', () => {});
    child.once('error', error => { workerError = error; });
    child.once('close', (code, signal) => {
      if (workerError) {
        finish({outcome:['ENOENT','EACCES'].includes(workerError.code) && !child.pid ? 'failed':'uncertain'},code,signal);
        return;
      }
      try {
        const result = code === 0 && !signal ? JSON.parse(output) : null;
        if (!['sent','failed','uncertain'].includes(result?.outcome)) throw new Error('Invalid worker result');
        finish(result,code,signal);
      } catch { finish({outcome:'uncertain'},code,signal); }
    });
    child.stdin.end(JSON.stringify({claim,message,route}));
  });
}

export async function processFirstFailureNotices({ store, database = getDb(), identity,
  reserve = reserveStatusNotice, send = sendNoticeWorker, now = Date.now,
  quota = () => null, quotaWaitMs = 0, credentialLabel, zylosDir = runtimeRoot(), sessionGroup = 'origin', mutate = operation => operation() } = {}) {
  const intent = store.read(sessionGroup).pending_notice;
  if (!intent || intent.status !== 'pending') return 0;
  const finish = status => mutate(() => store.updatePending(intent.event_id, {status, updated_at:now()},sessionGroup));
  const current = await identity();
  if (!sameScope(intent,current)) { await finish('stale'); return 1; }
  const target = database.prepare('SELECT status, session_group, delivery_action FROM conversations WHERE id=?').get(intent.conversation_id);
  if (!['running','delivered'].includes(target?.status)) { await finish('suppressed'); return 1; }
  const checkedAt = now();
  let notice = quotaNoticeAt(intent.notice, checkedAt);
  if (intent.error === 'rate_limit') {
    const state = store.read(sessionGroup);
    if (state.evidence_id === intent.event_id && state.health === 'rate_limited') {
      const enriched = currentOutageNotice(state,current,quota(current),checkedAt);
      if (enriched.annotation || intent.notice?.quotaPools?.length) notice = enriched.notice ?? notice;
      if (!enriched.annotation && notice?.noticeCode !== 'quota_exhausted_reset' && checkedAt-intent.created_at < Math.min(quotaWaitMs,FIRST_NOTICE_QUOTA_WAIT_MS)) return 0;
    }
  }
  const route = {sessionGroup:target.session_group === '' ? 'origin' : target.session_group, runtime:intent.runtime,
    health:intent.health, reason:intent.notice?.quotaPools?.length ? notice?.reason ?? intent.reason : intent.reason,
    context:'failure',noticeKind:'first-failure',noticeCode:notice?.noticeCode,resetAt:notice?.resetAt,
    quotaPools:notice?.quotaPools};
  const body = messageForStatus(route);
  const message = credentialLabel ? credentialLabel + ' — ' + body : body;
  // A restart after this point must never resend this same pending intent.
  const markSending = () => mutate(() => store.updatePending(intent.event_id,{status:'sending',updated_at:now()},sessionGroup));
  const clearClaim = claim => clearStatusNoticeCooldownReservation(claim.key,claim.reservedAt,database);
  const sendExternal = async claim => {
    let outcome = 'uncertain';
    try { outcome = (await send(claim,message,route,{zylosDir})).outcome; }
    catch { /* The channel might have accepted the send. Keep its reservation. */ }
    if (outcome === 'failed') clearClaim(claim);
    return outcome;
  };

  if (intent.channel === 'internal') {
    if (!sameScope(intent,await identity())) { await finish('stale'); return 1; }
    if (!await markSending()) return 0;

    let receiptOutcome = 'suppressed';
    if (target.delivery_action !== 'failure_receipt') {
      let receiptClaim;
      try {
        receiptClaim = reserve('internal',intent.endpoint,route);
        if (!receiptClaim.suppressed && createStore(database).enqueueFailureReceipt(intent.conversation_id,message)) {
          receiptOutcome = 'sent';
        }
      } catch { receiptOutcome = 'failed'; }
      if (receiptClaim && !receiptClaim.suppressed && receiptOutcome !== 'sent') clearClaim(receiptClaim);
    }

    const external = findExternalFallback(database,intent,target.session_group);
    let externalClaim;
    if (external) {
      try { externalClaim = reserve(external.channel,external.endpoint_id,route); }
      catch { await finish('failed'); return 1; }
    }
    await finish(externalClaim && !externalClaim.suppressed ? await sendExternal(externalClaim) : receiptOutcome);
    return 1;
  }

  let claim;
  try { claim = reserve(intent.channel,intent.endpoint,route); }
  catch { await finish('failed'); return 1; }
  if (claim.suppressed) { await finish('suppressed'); return 1; }
  if (!sameScope(intent,await identity())) {
    clearClaim(claim);
    await finish('stale'); return 1;
  }
  if (!await markSending()) { clearClaim(claim); return 0; }
  const outcome = await sendExternal(claim);
  await finish(outcome);
  return 1;
}

const draining = new WeakMap();
export function drainFirstFailureNotices(options = {}) {
  if(!options.store)return Promise.resolve();
  const group=options.sessionGroup ?? 'origin';
  let groups=draining.get(options.store);if(!groups){groups=new Map();draining.set(options.store,groups);}
  if(groups.has(group))return groups.get(group);
  if (options.store.read(group).pending_notice?.status !== 'pending') return Promise.resolve();
  const pending = (async () => {
    await processFirstFailureNotices({...options,quotaWaitMs:FIRST_NOTICE_QUOTA_WAIT_MS});
    if (options.store.read(group).pending_notice?.status === 'pending') {
      await new Promise(resolve => setTimeout(resolve,FIRST_NOTICE_QUOTA_WAIT_MS));
      await processFirstFailureNotices(options);
    }
  })().finally(() => {groups.delete(group);});
  groups.set(group,pending);return pending;
}

if (isMainModule(import.meta.url) && process.argv[2] === '--send') {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  try {
    const {claim,message,route} = JSON.parse(input);
    process.stdout.write(JSON.stringify(await sendStatusNotice(claim,message,route,{diagnostic:false})));
  } finally { close(); }
}
