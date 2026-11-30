/**
 * How the conversation page folds messages, the same rules as the phone App (Howard, Dashboard 2026-11-29/30):
 * messages beside the owner's own exchange (relays, scheduled-task runs, and messages to or from another channel)
 * fold to two lines, and in the owner's conversations two or more of them in a row fold into one row.
 */

// The scheduler opens each task it sends into a conversation with "[Scheduled Task: <task id> #<run>]" and ends it
// with its completion instruction; the same rules as the server's previews (comm-bridge c4-content-projection.js).
const SCHEDULED_TASK = /^\[Scheduled Task: [A-Za-z0-9_-]{1,80}(?: #\d+)?\][ \t]*(?:\r?\n)?/;
const SCHEDULER_DONE = /\s*---- After completing this task, run:[\s\S]*$/;

/** A scheduled task's run sent into the conversation: its text without the marker and instruction, else null. */
export function scheduledTaskText(row) {
  if (row?.channel !== 'dashboard' || row.direction !== 'in' || typeof row.content !== 'string'
    || !SCHEDULED_TASK.test(row.content)) return null;
  return row.content.replace(SCHEDULED_TASK, '').replace(SCHEDULER_DONE, '');
}

/**
 * For each of the oldest-first `rows`, the run of two or more consecutive rows `grouped` accepts that it belongs to,
 * as `{ first, last }` indexes (one object per run), else null.
 */
export function messageRuns(rows, grouped) {
  const runs = new Array(rows.length).fill(null);
  let start = 0;
  while (start < rows.length) {
    if (!grouped(rows[start])) { start++; continue; }
    let end = start;
    while (end + 1 < rows.length && grouped(rows[end + 1])) end++;
    if (end > start) {
      const run = { first: start, last: end };
      for (let index = start; index <= end; index++) runs[index] = run;
    }
    start = end + 1;
  }
  return runs;
}
