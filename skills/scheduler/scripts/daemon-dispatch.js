/** One Scheduler execution: claim, receive once, and account for that history id. */
import { now, cleanupHistory } from './database.js';
import { updateNextRunTime, processCompletedTasks, settleStaleDeliveries, settleScriptRun, settleInterruptedScripts } from './daemon-tasks.js';
import { runScript, DEFAULT_SCRIPT_TIMEOUT_SECONDS } from './script-runner.js';
import { sendViaC4 } from './runtime.js';
import { resolveDispatchSessionGroup } from './dispatch-session-group.js';
import { getRecentConversations, getConversationsByRange } from '../../comm-bridge/scripts/c4-db.js';

export const executionMarker = (taskId, historyId) => `[Scheduled Task: ${taskId} #${historyId}]`;

export async function dispatchTask(db, candidate, dependencies = {}) {
  const claim = db.transaction(() => {
    const changed = db.prepare("UPDATE tasks SET status='running', updated_at=? WHERE id=? AND status='pending'")
      .run(now(), candidate.id);
    if (!changed.changes) return null;
    const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(candidate.id);
    const historyId = Number(db.prepare("INSERT INTO task_history(task_id,executed_at,status) VALUES(?,?,'started')")
      .run(task.id, now()).lastInsertRowid);
    return { task, historyId };
  }).immediate();
  if (!claim) {
    console.log(`[Scheduler] Task ${candidate.id} already claimed/modified, skipping`);
    return { claimed: false };
  }
  const { task, historyId } = claim;
  console.log(`[Scheduler] Dispatching task ${task.id} (${task.name}) #${historyId}`);
  const marker = executionMarker(task.id, historyId);
  if (task.command != null) {
    const execution = dispatchScript(db, task, historyId, marker, dependencies);
    const { pendingScripts } = dependencies;
    if (!pendingScripts) return execution;
    const pending = execution.catch(error => {
      console.error(`[Scheduler] Script accounting failed for ${task.id}: ${error.message}`);
    });
    pendingScripts.add(pending);
    void pending.then(() => pendingScripts.delete(pending));
    return { claimed: true, historyId };
  }
  const result = await deliver(db, task, historyId, marker, `${marker}\n${task.prompt}`, dependencies);
  // Account only for the claimed task and exact delivery history row.
  db.transaction(() => {
    const live = db.prepare("SELECT 1 FROM tasks t JOIN task_history h ON h.task_id=t.id WHERE t.id=? AND t.status='running' AND h.id=? AND h.status='started'")
      .get(task.id, historyId);
    if (!live) return;
    const timestamp = now();
    if (result.category === 'success' || result.category === 'C') {
      // Ordinary receipt success preserves existing diagnostic details. A committed
      // receipt with a notification warning overrides them, without failing delivery.
      const warning = result.category === 'C' ? result.code ?? null : null;
      db.prepare("UPDATE task_history SET status='success',completed_at=?,duration_ms=(?-executed_at)*1000,error=COALESCE(?,error) WHERE id=? AND status='started'")
        .run(timestamp, timestamp, warning, historyId);
      if (task.type === 'one-time') {
        db.prepare("UPDATE tasks SET status='completed',last_run_at=?,updated_at=?,last_error=COALESCE(?,last_error),failed_at=NULL WHERE id=?")
          .run(timestamp, timestamp, warning, task.id);
      } else {
        if (updateNextRunTime(db, task)) {
          db.prepare('UPDATE tasks SET last_error=COALESCE(?,last_error),failed_at=NULL WHERE id=?').run(warning, task.id);
        }
      }
      return;
    }
    if (result.category === 'U') {
      db.prepare('UPDATE tasks SET last_error=? WHERE id=?').run(result.code, task.id);
      db.prepare("UPDATE task_history SET error=? WHERE id=? AND status='started'")
        .run(result.code, historyId);
      return;
    }
    db.prepare("UPDATE task_history SET status='failed',completed_at=?,error=?,duration_ms=(?-executed_at)*1000 WHERE id=? AND status='started'")
      .run(timestamp, result.code, timestamp, historyId);
    if (result.category === 'T') {
      db.prepare("UPDATE tasks SET status='pending',last_error=?,updated_at=? WHERE id=?")
        .run(result.code, timestamp, task.id);
    } else if (task.type === 'one-time') {
      db.prepare("UPDATE tasks SET status='failed',last_error=?,failed_at=?,updated_at=? WHERE id=?")
        .run(result.code, timestamp, timestamp, task.id);
    } else {
      if (updateNextRunTime(db, task)) {
        db.prepare('UPDATE tasks SET last_error=? WHERE id=?').run(result.code, task.id);
      }
    }
  }).immediate();
  if (result.category !== 'success' && result.category !== 'C') {
    console.error(`[Scheduler] Dispatch ${task.id} #${historyId}: ${result.code} (${result.category})`);
  }
  return { claimed: true, historyId, ...result };
}

async function deliver(db, task, historyId, marker, prompt, dependencies) {
  const receive = () => receiveDelivery(db, task, historyId, marker, prompt, dependencies);
  return dependencies.enqueueDelivery ? dependencies.enqueueDelivery(receive) : receive();
}

async function receiveDelivery(db, task, historyId, marker, prompt, dependencies) {
  const recent = dependencies.getRecentConversations || getRecentConversations;
  const range = dependencies.getConversationsByRange || getConversationsByRange;
  const send = dependencies.sendViaC4 || sendViaC4;
  let result;
  let lowerId;
  try {
    lowerId = recent(1)[0]?.id ?? 0;
  } catch {
    result = { category: 'T', code: 'CONVERSATION_BOUND_UNAVAILABLE' };
  }
  if (!result) {
    const destination = resolveDispatchSessionGroup(db, task, historyId, dependencies);
    result = await send(prompt, { priority: task.priority, requireIdle: task.require_idle === 1,
      sessionComponent: destination.session_component, sessionGroupName: destination.session_group_name,
      replyChannel: task.reply_channel, replyEndpoint: task.reply_endpoint });
    if (result.category === 'U') {
      try {
        const rows = range(lowerId + 1, Number.MAX_SAFE_INTEGER);
        const committed = rows.some(row => row.direction === 'in' && row.content.split('\n', 1)[0] === marker);
        result = { ...result, category: committed ? 'success' : 'T', code: committed ? undefined : 'RECEIVE_NOT_COMMITTED', readback: committed ? 'found' : 'absent' };
      } catch {
        result = { ...result, category: 'U', code: 'RECEIVE_RESULT_UNKNOWN', readback: 'failed' };
      }
    }
  }
  return result;
}

async function dispatchScript(db, task, historyId, marker, dependencies) {
  const timeout = task.timeout_seconds ?? DEFAULT_SCRIPT_TIMEOUT_SECONDS;
  const run = dependencies.runScript ?? runScript;
  let outcome;
  try {
    outcome = await run(task.command, timeout, { ...dependencies, taskId: task.id, ownedSchedule: task.owner_component != null });
  } catch (launchError) {
    outcome = { launchError };
  }
  if (!db.prepare(`SELECT 1 FROM tasks t JOIN task_history h ON h.task_id=t.id
    WHERE t.id=? AND t.status='running' AND h.id=? AND h.status='started'`).get(task.id, historyId)) {
    return { claimed: true, historyId };
  }

  let status = 'failed';
  let error;
  let detail;
  if (outcome.interrupted || dependencies.signal?.aborted) {
    error = 'INTERRUPTED';
  } else if (outcome.timedOut) {
    status = 'timeout';
    error = 'TIMEOUT';
    detail = `timed out after ${timeout} seconds`;
  } else if (outcome.launchError) {
    error = 'SCRIPT_START_FAILED';
    detail = `could not start the shell (${outcome.launchError.code ?? 'unknown error'})`;
  } else if (outcome.code === 0) {
    status = 'success';
    error = null;
  } else if (task.owner_component != null) {
    error = ['EXEC_UNAVAILABLE', 'UPGRADE_IN_PROGRESS', 'COMMAND_FAILED', 'RESULT_UNKNOWN'].includes(outcome.scheduleResult)
      ? outcome.scheduleResult : 'RESULT_UNKNOWN';
    detail = error;
  } else if (outcome.exitSignal) {
    error = `SIGNAL_${outcome.exitSignal}`;
    detail = `terminated by ${outcome.exitSignal}`;
  } else {
    error = `EXIT_${outcome.code}`;
    detail = `exit code ${outcome.code}`;
  }

  if (detail && task.owner_component == null) {
    const message = [
      marker,
      `Script task: ${task.name} (${task.id})`,
      `Command: ${task.command}`,
      `Result: ${detail}`,
      `Output tail (stdout and stderr):\n${(outcome.output ?? '').replaceAll('\0', '\uFFFD')}`,
      ...(task.prompt ? [`Instructions:\n${task.prompt}`] : []),
    ].join('\n');
    let receipt;
    try {
      receipt = await deliver(db, task, historyId, marker, message, dependencies);
    } catch (deliveryError) {
      receipt = { category: 'T', code: deliveryError.code ?? 'RECEIVE_FAILED' };
    }
    if (receipt.category !== 'success') {
      console.error(`[Scheduler] Script wake-up ${task.id} #${historyId}: ${receipt.code} (${receipt.category})`);
      error += `; ${receipt.code}`;
    }
  }
  settleScriptRun(db, task, historyId, status, error);
  return { claimed: true, historyId, status, error };
}

const CHECK_INTERVAL = 5000;
const CLEANUP_INTERVAL = 3600000;

function dispatchDueTask(db, task, dependencies) {
  const timestamp = now();
  const overdue = timestamp - task.next_run_at;
  const threshold = task.miss_threshold || 300;
  if (overdue > threshold) {
    console.log(`[Scheduler] Task ${task.id} (${task.name}) missed execution window by ${overdue}s (threshold: ${threshold}s), skipping`);
    if (task.type === 'one-time') {
      db.prepare("UPDATE tasks SET status='failed',last_error='Missed execution window',updated_at=? WHERE id=? AND status='pending'")
        .run(timestamp, task.id);
    } else {
      updateNextRunTime(db, task);
    }
    return;
  }
  return dispatchTask(db, task, dependencies);
}

export async function handleMissedTasks(db, dependencies = {}, alreadyHandled = new Set()) {
  const tasks = db.prepare("SELECT * FROM tasks WHERE status='pending' AND type IN ('recurring','interval') AND next_run_at < ?")
    .all(now() - 300);
  for (const task of tasks) {
    if (dependencies.signal?.aborted) break;
    if (!alreadyHandled.has(task.id)) await dispatchDueTask(db, task, dependencies);
  }
}

export async function runSchedulerIteration(db, dependencies = {}) {
  settleStaleDeliveries(db);
  const task = db.prepare("SELECT * FROM tasks WHERE status='pending' AND next_run_at<=? ORDER BY priority ASC,next_run_at ASC LIMIT 1").get(now());
  if (task) await dispatchDueTask(db, task, dependencies);
  processCompletedTasks(db);
  await handleMissedTasks(db, dependencies, new Set(task ? [task.id] : []));
}

export async function mainLoop(db, { shouldRun, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), dependencies = {} }) {
  settleInterruptedScripts(db);
  settleStaleDeliveries(db);
  const pendingScripts = new Set();
  // Script wake-ups share the prompt delivery lane, including receipt readback.
  let previousDelivery = Promise.resolve();
  const enqueueDelivery = receive => {
    const delivery = previousDelivery.then(receive);
    previousDelivery = delivery.catch(() => {});
    return delivery;
  };
  const iterationDependencies = { ...dependencies, pendingScripts, enqueueDelivery };
  let lastCleanup = Date.now();
  try {
    while (shouldRun()) {
      try {
        await runSchedulerIteration(db, iterationDependencies);
        if (Date.now() - lastCleanup > CLEANUP_INTERVAL) {
          cleanupHistory();
          lastCleanup = Date.now();
        }
      } catch (error) {
        // An accounting failure never causes a second receive in this attempt.
        console.error(`[${new Date().toISOString()}] Scheduler error: ${error.message}`);
      }
      await sleep(CHECK_INTERVAL);
    }
  } finally {
    await Promise.allSettled(pendingScripts);
  }
}
