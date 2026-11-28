import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from '../../../comm-bridge/scripts/sqlite-driver.js';
import { assertCoreDatabaseAvailable } from '../../../comm-bridge/scripts/sqlite-schema.js';
import { inspectDatabase, TARGET_SCHEMA_VERSION } from './schema.js';
import { isCookieSessionActive } from './cookie-session-lifetime.js';
import { isDashboardReply } from './chat/auto-name.js';

function withPushDb(root, file, use) {
  assertCoreDatabaseAvailable(root);
  // Let a short Dashboard write finish without delaying delivery behind a long lock.
  const db = new Database(file, { fileMustExist: true, timeout: 250 });
  try {
    if (inspectDatabase(db).currentVersion !== TARGET_SCHEMA_VERSION) throw new Error('Incompatible Dashboard database');
    return use(db);
  } finally { db.close(); }
}

function activeTargets(db) {
  return db.transaction(() => {
    const now = Date.now();
    const targets = db.prepare(`SELECT p.token, p.relay, p.session_hash, p.created_at AS registered_at,
        s.token_hash, s.created_at, s.last_activity_at, s.remember
      FROM push_targets p LEFT JOIN auth_sessions s ON s.token_hash = p.session_hash`).all();
    const remove = db.prepare('DELETE FROM push_targets WHERE token = ?');
    return targets.filter(target => {
      if (target.token_hash && isCookieSessionActive(target, now)) return true;
      remove.run(target.token);
      return false;
    });
  }).immediate();
}

async function requestWake(relay, batch, { fetchImpl, timeoutMs, log }) {
  let failure = 'request failed or timed out';
  try {
    const response = await fetchImpl(relay, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tokens: batch.map(target => target.token) }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status !== 200) {
      failure = `relay returned HTTP ${response.status}`;
      await response.body?.cancel();
      throw new Error(failure);
    }
    failure = 'invalid response or response timed out';
    const body = await response.json();
    if (!Array.isArray(body?.invalid) || body.invalid.some(token => typeof token !== 'string')) {
      throw new Error(failure);
    }
    const invalid = new Set(body.invalid);
    return batch.filter(target => invalid.has(target.token));
  } catch {
    log(failure);
    return [];
  }
}

export async function wakePushTargets(row, {
  env = process.env, stderr = process.stderr, fetchImpl = globalThis.fetch, timeoutMs = 3000,
} = {}) {
  const log = reason => stderr.write(`[dashboard] Push wake skipped: ${reason}.\n`);
  try {
    if (!isDashboardReply(row)) return;
    const root = env.ZYLOS_DIR || path.join(env.HOME || os.homedir(), 'zylos');
    const file = path.join(root, 'components/dashboard/dashboard.db');
    if (!fs.existsSync(file)) return;

    const byRelay = new Map();
    for (const target of withPushDb(root, file, activeTargets)) {
      if (!byRelay.has(target.relay)) byRelay.set(target.relay, []);
      byRelay.get(target.relay).push(target);
    }

    const requests = [];
    for (const [relay, targets] of byRelay) {
      for (let start = 0; start < targets.length; start += 100) {
        requests.push(requestWake(relay, targets.slice(start, start + 100), { fetchImpl, timeoutMs, log }));
      }
    }
    const invalid = (await Promise.all(requests)).flat();
    if (invalid.length === 0) return;

    // A relay can invalidate only a token from its own batch. Keep newer
    // registrations that appeared while its request was in flight.
    withPushDb(root, file, db => db.transaction(() => {
      const remove = db.prepare(`DELETE FROM push_targets
        WHERE token = @token AND relay = @relay AND session_hash = @session_hash AND created_at = @registered_at`);
      for (const { token, relay, session_hash, registered_at } of invalid) {
        remove.run({ token, relay, session_hash, registered_at });
      }
    }).immediate());
  } catch {
    log('push target storage unavailable');
  }
}
