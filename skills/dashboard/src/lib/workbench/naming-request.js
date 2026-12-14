import { randomUUID } from 'node:crypto';

const ACTIVE_WINDOW = 3 * 24 * 60 * 60_000;
const CANDIDATE_LIMIT = 20;
const RETAINED_BATCHES = 16;
const BATCH_INPUT_CODE_POINTS = 1800;

export function selectNamingCandidates(groups, cutoff) {
  return groups.filter(group => group.lastActivityAt !== null && group.lastActivityAt >= cutoff)
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
    .slice(0, CANDIDATE_LIMIT);
}

function batchInput(item) {
  let remaining = BATCH_INPUT_CODE_POINTS;
  const messages = [];
  for (const { role, text } of item.messages.toReversed()) {
    if (!remaining) break;
    const excerpt = Array.from(text).slice(0, remaining);
    remaining -= excerpt.length;
    messages.push({ role, text: excerpt.join('') });
  }
  return { id: item.id, messages: messages.reverse() };
}

function readTitles(output, pending, validateTitle) {
  if (typeof output !== 'string') return new Map();
  const text = output.trim();
  const fenced = /^```json[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(text);
  const rows = JSON.parse(fenced?.[1] ?? text);
  if (!Array.isArray(rows)) return new Map();
  const requested = new Set(pending.map(item => item.id));
  const results = new Map();
  for (const row of rows) {
    if (!requested.has(row?.id)) continue;
    const title = results.has(row.id) ? null : validateTitle(row.title);
    results.set(row.id, title);
  }
  return results;
}

export function createNamingBatches({ listNames, getName, setNameIfEmpty, prepareNames, inferNames, validateTitle, now = Date.now }) {
  const batches = new Map();
  const lifetime = new AbortController();
  let running = null, active;

  async function run(batch) {
    try {
      const cutoff = now() - ACTIVE_WINDOW;
      const groups = selectNamingCandidates(await listNames({ unnamed: true, activeSinceMs: ACTIVE_WINDOW }), cutoff);
      const prepared = await prepareNames(groups, lifetime.signal);
      let pending = [];
      function record({ sessionGroup }, status, displayName) {
        batch.results.push({ sessionGroup, status, ...(displayName && { displayName }) });
      }
      function keepExisting(item) {
        const existing = getName(item.sessionGroup).displayName;
        if (existing) record(item, 'already_named', existing);
        return Boolean(existing);
      }
      function write(item, title) {
        try {
          const saved = setNameIfEmpty(item.sessionGroup, title);
          record(item, saved.written ? 'named' : 'already_named', saved.displayName);
        } catch { record(item, 'failed'); }
      }
      lifetime.signal.throwIfAborted();
      for (const [index, item] of prepared.entries()) {
        if (keepExisting(item)) continue;
        if (item.title) write(item, item.title);
        else if (!item.messages?.length) record(item, 'no_content');
        else pending.push({ ...item, id: String(index + 1) });
      }
      for (let attempt = 0; attempt < 2 && pending.length; attempt++) {
        let titles;
        try { titles = readTitles(await inferNames(pending.map(batchInput), lifetime.signal), pending, validateTitle); }
        catch { titles = new Map(); }
        lifetime.signal.throwIfAborted();
        pending = pending.filter(item => {
          if (keepExisting(item)) return false;
          const title = titles.get(item.id);
          if (!title) return true;
          write(item, title);
          return false;
        });
      }
      for (const item of pending) record(item, 'failed');
      batch.status = 'completed';
    } catch {
      batch.status = 'failed';
    } finally {
      running = null;
    }
  }

  return {
    start() {
      if (running) return { ok: true, batchId: running.batchId };
      const batch = { batchId: randomUUID(), status: 'running', results: [] };
      if (batches.size >= RETAINED_BATCHES) batches.delete(batches.keys().next().value);
      batches.set(batch.batchId, batch);
      running = batch;
      active = run(batch);
      return { ok: true, batchId: batch.batchId };
    },
    get: batchId => batches.get(batchId),
    close() {
      lifetime.abort();
      return active;
    },
  };
}
