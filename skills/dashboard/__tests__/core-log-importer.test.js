import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { Store } from '../src/lib/store.js';
import { CoreLogImporter } from '../src/lib/core-log-importer.js';
import { groupRunDir, RUN_FILES, sessionGroupRunRoot } from '../../../cli/lib/session-group-paths.js';

const line = (event = 'a', size = 128) => {
  const text = JSON.stringify({ v: 1, ts: 0, event });
  return text + ' '.repeat(Math.max(0, size - Buffer.byteLength(text) - 1)) + '\n';
};
const injectedIdentity = async handle => ({ ...await handle.stat(), dev: 17, ino: 49 });

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'core-import-'));
  const file = path.join(root, 'events.jsonl');
  const dbPath = path.join(root, 'dashboard.db');
  const store = new Store(dbPath);
  const importer = new CoreLogImporter({ store, zylosDir: root, batchLines: 2, ...options });
  t.after(async () => { await importer.stop(); store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, file, dbPath, store, importer,
    write: text => fs.writeFileSync(file, text),
    append: text => fs.appendFileSync(file, text),
    read: () => importer.importStream({ stream: 'events:origin', file }),
    rows: () => store.db.prepare('SELECT * FROM core_log_cursors ORDER BY generation').all(),
    events: () => store.queryEvents(),
    diagnostics: () => store.getSourceHealth().map(r => r.extra),
  };
}

test('routine router events and cancelled supervisor releases advance cursors without being stored', async t => {
  const f = fixture(t, { batchLines: 1 });
  const router = { stream: 'router', file: path.join(f.root, 'router-events.jsonl') };
  const supervisor = { stream: 'supervisor', file: path.join(f.root, 'supervisor-events.jsonl') };
  const routerLog = line('periodic_failed') + line('periodic_attempt');
  const supervisorLog = line('reclaim_done') + line('reclaim_cancelled');
  fs.writeFileSync(router.file, routerLog);
  fs.writeFileSync(supervisor.file, supervisorLog);

  await f.importer.importStream(router);
  await f.importer.importStream(supervisor);

  const eventTypes = () => f.events().map(event => event.event_type).sort();
  assert.deepEqual(eventTypes(), ['periodic_failed', 'reclaim_done']);
  const cursor = stream => f.rows().find(row => row.stream === stream);
  assert.equal(cursor('router').byte_offset, Buffer.byteLength(routerLog));
  assert.equal(cursor('supervisor').byte_offset, Buffer.byteLength(supervisorLog));

  const appended = line('periodic_failed');
  fs.appendFileSync(router.file, appended);
  await f.importer.importStream(router);

  assert.deepEqual(eventTypes(), ['periodic_failed', 'periodic_failed', 'reclaim_done']);
  assert.equal(cursor('router').byte_offset, Buffer.byteLength(routerLog + appended));
  assert.deepEqual(f.diagnostics(), []);
});

test('quiet groups skip stream scans and transactions while late appends and missed notifications are imported', async t => {
  let at = 0;
  const watchers = new Map();
  const scanned = [];
  const f = fixture(t, {
    now: () => at,
    readDirectory(dir) {
      scanned.push(dir);
      return fs.readdirSync(dir);
    },
    watchDirectory(dir, _options, notify) {
      const watcher = new EventEmitter();
      watcher.notify = notify;
      watcher.close = () => watchers.delete(dir);
      watchers.set(dir, watcher);
      return watcher;
    },
  });
  const env = { ZYLOS_DIR: f.root };
  const quiet = groupRunDir('quiet', env);
  const old = groupRunDir('old', env);
  for (const group of [quiet, old]) fs.mkdirSync(group, { recursive: true });
  fs.writeFileSync(path.join(old, RUN_FILES.EVENTS), line('initial'));
  await f.importer.poll();
  assert.deepEqual(f.events().map(row => row.event_type), ['initial']);

  const transaction = f.store.db.transaction.bind(f.store.db);
  let transactions = 0;
  f.store.db.transaction = callback => { transactions++; return transaction(callback); };
  scanned.length = 0;
  watchers.get(old).notify('change', RUN_FILES.STATUSLINE);
  await f.importer.poll();
  assert.ok(!scanned.includes(quiet) && !scanned.includes(old));
  assert.equal(transactions, 0);

  fs.appendFileSync(path.join(old, RUN_FILES.EVENTS), line('late'));
  watchers.get(old).notify('change', RUN_FILES.EVENTS);
  await f.importer.poll();
  assert.ok(scanned.includes(old) && !scanned.includes(quiet));
  assert.deepEqual(f.events().map(row => row.event_type), ['initial', 'late']);

  fs.appendFileSync(path.join(old, RUN_FILES.EVENTS), line('missed-notification'));
  at += 60_000;
  await f.importer.poll();
  assert.deepEqual(f.events().map(row => row.event_type), ['initial', 'late', 'missed-notification']);

  const added = groupRunDir('added', env);
  fs.mkdirSync(added);
  fs.writeFileSync(path.join(added, RUN_FILES.EVENTS), line('new-group'));
  watchers.get(sessionGroupRunRoot(env)).notify('rename', 'added');
  await f.importer.poll();
  assert.deepEqual(f.events().map(row => row.event_type), ['initial', 'late', 'missed-notification', 'new-group']);
  await f.importer.stop();
  assert.equal(watchers.size, 0);
});

test('watch registration failure polls existing and new groups on the next round', async t => {
  let at = 0;
  const f = fixture(t, {
    now: () => at,
    watchDirectory() { throw Object.assign(new Error('watch limit'), { code: 'ENOSPC' }); },
  });
  const env = { ZYLOS_DIR: f.root };
  const existing = groupRunDir('existing', env);
  fs.mkdirSync(existing, { recursive: true });
  fs.writeFileSync(path.join(existing, RUN_FILES.EVENTS), line('initial'));
  await f.importer.poll();
  fs.appendFileSync(path.join(existing, RUN_FILES.EVENTS), line('appended'));
  const added = groupRunDir('added', env);
  fs.mkdirSync(added, { recursive: true });
  fs.writeFileSync(path.join(added, RUN_FILES.EVENTS), line('new-group'));
  at += 1000;
  await f.importer.poll();
  assert.deepEqual(new Set(f.events().map(row => row.event_type)), new Set(['initial', 'appended', 'new-group']));
  assert.equal(f.store.db.prepare("SELECT status FROM source_health WHERE name='core-log:watch'").get().status, 'warning');
});

test('a failed group watcher retries on the next poll even with a working root watcher', async t => {
  let at = 0;
  let failedGroup;
  const watchers = new Map();
  const f = fixture(t, {
    now: () => at,
    watchDirectory(dir, _options, notify) {
      if (dir === failedGroup) throw Object.assign(new Error('watch limit'), { code: 'ENOSPC' });
      const watcher = new EventEmitter();
      watcher.notify = notify;
      watcher.close = () => watchers.delete(dir);
      watchers.set(dir, watcher);
      return watcher;
    },
  });
  const env = { ZYLOS_DIR: f.root };
  failedGroup = groupRunDir('existing', env);
  fs.mkdirSync(failedGroup, { recursive: true });
  const file = path.join(failedGroup, RUN_FILES.EVENTS);
  fs.writeFileSync(file, line('initial'));
  await f.importer.poll();
  assert.ok(watchers.has(sessionGroupRunRoot(env)));
  assert.ok(!watchers.has(failedGroup));
  assert.deepEqual(f.events().map(row => row.event_type), ['initial']);

  fs.appendFileSync(file, line('appended'));
  at += 1_000;
  await f.importer.poll();
  assert.deepEqual(f.events().map(row => row.event_type), ['initial', 'appended']);
});

test('child session appends and rotated child session files are imported on watch notification', async t => {
  let at = 0;
  const watchers = new Map();
  const f = fixture(t, {
    now: () => at,
    watchDirectory(dir, _options, notify) {
      const watcher = new EventEmitter();
      watcher.notify = notify;
      watcher.close = () => watchers.delete(dir);
      watchers.set(dir, watcher);
      return watcher;
    },
  });
  const group = groupRunDir('existing', { ZYLOS_DIR: f.root });
  fs.mkdirSync(group, { recursive: true });
  const file = path.join(group, RUN_FILES.CHILD_SESSIONS);
  const record = session => JSON.stringify({ v: 1, ts: Date.now(), runtime: 'codex',
    session_group: 'existing', run_id: 'parent', session_id: session,
    transcript_path: path.join(f.root, `${session}.jsonl`) }) + '\n';
  fs.writeFileSync(file, record('initial'));
  await f.importer.poll();
  const mapping = session => f.store.getUsageTranscript(path.join(f.root, `${session}.jsonl`));
  assert.equal(mapping('initial').kind, 'child');

  fs.appendFileSync(file, record('appended'));
  at += 1_000;
  await f.importer.poll();
  assert.ok(!mapping('appended'));
  watchers.get(group).notify('change', RUN_FILES.CHILD_SESSIONS);
  await f.importer.poll();
  assert.equal(mapping('appended')?.kind, 'child');

  fs.appendFileSync(file, record('rotated'));
  const rotated = 'child-sessions.100.jsonl';
  fs.renameSync(file, path.join(group, rotated));
  fs.writeFileSync(file, '');
  watchers.get(group).notify('rename', rotated);
  at += 1_000;
  await f.importer.poll();
  assert.equal(mapping('rotated')?.kind, 'child');
});

test('two rotations between polls consume old tail, every middle and current; rename preserves identity', async t => {
  const f=fixture(t); f.write(line('old')); await f.read(); f.append(line('old-tail'));
  fs.renameSync(f.file,path.join(f.root,'events.100.jsonl')); f.write(line('middle'));
  fs.renameSync(f.file,path.join(f.root,'events.200.jsonl')); f.write(line('current')); await f.read();
  assert.deepEqual(f.events().map(e=>e.event_type),['old','old-tail','middle','current']);
  assert.equal(f.rows().length,3); assert.ok(f.rows().every(r=>r.generation===1));
  assert.equal(f.rows().filter(r=>r.status==='done').length,2);
  fs.renameSync(f.file,path.join(f.root,'events.300.jsonl')); f.write(line('next')); await f.read();
  assert.equal(f.events().length,5); assert.equal(f.rows().length,4);
  assert.equal(f.rows().filter(r=>r.status==='done').length,3);
});
async function crash(f, phase) {
  const child=spawn(process.execPath,[path.join(import.meta.dirname,'fixtures/core-import-crash.js'),f.dbPath,f.file,phase,f.importer.statFile === injectedIdentity ? 'injected' : 'native'],
    {stdio:['ignore','pipe','pipe'],env:{...process.env,ZYLOS_DIR:f.root}});
  let stderr=''; child.stderr.on('data',d=>stderr+=d);
  const result=await new Promise((resolve,reject)=>{child.on('error',reject);child.on('exit',(code,signal)=>resolve({code,signal}));});
  assert.equal(result.signal,'SIGKILL',stderr); return result;
}
test('actual process death after INSERT before COMMIT rolls both back; after COMMIT resumes without duplicate', async t => {
  const f=fixture(t); f.write(line('A')); await f.read(); const old=f.rows()[0]; f.append(line('B'));
  await crash(f,'afterInsert'); assert.deepEqual(f.rows(),[old]); assert.equal(f.events().length,1);
  await crash(f,'afterCommit'); assert.equal(f.rows()[0].byte_offset,256); assert.equal(f.events().length,2);
  await f.read(); assert.equal(f.events().length,2); assert.equal(f.rows().length,1);
});

test('diagnostic free text and receive rejection details use Sanitizer before indexing and again at output', async t => {
  const f = fixture(t); const secret = 'sk-' + 'a'.repeat(24);
  f.write(JSON.stringify({ v: 1, ts: 1, event: 'post_tool_failure', error: secret, reason: secret,
    reason_code: 'rejected', channel: 'telegram', endpoint: '123', detail: `failed: ${secret}` }) + '\n');
  await f.read(); const event = f.events()[0];
  assert.equal(event.metadata.error, '[REDACTED]'); assert.equal(event.metadata.reason, '[REDACTED]');
  assert.equal(event.metadata.detail, 'failed: [REDACTED]');
  assert.equal(event.metadata.reason_code, 'rejected'); assert.equal(event.metadata.channel, 'telegram'); assert.equal(event.metadata.endpoint, '123');
  assert.ok(!JSON.stringify(event).includes(secret));
  assert.ok(!JSON.stringify(await f.importer.sanitizeEvents([{ metadata: { error: secret, reason: secret } }])).includes(secret));
});

test('model call metrics preserve Other attribution and commit all entries with their cursor', async t => {
  const { recordCallUsage } = await import('../../../cli/lib/model-call-usage.js');
  const { getRuntime } = await import('../../../cli/lib/runtime/index.js');
  const { legacyRunDir, RUN_FILES } = await import('../../../cli/lib/session-group-paths.js');
  const { costRows, usageTokenRows } = await import('../src/lib/workbench/cost-query.js');
  const runtime = await getRuntime('codex');
  const config = { runtimeModelPrices: { codex: { fixture: { input: 2, output: 10, cacheRead: 1, cacheCreation: 3 } } } };
  let fail = false;
  const f = fixture(t, { config, transactionObserver: phase => {
    if (fail && phase === 'afterInsert') throw new Error('fixture rollback');
  } });
  const env = { ZYLOS_DIR: f.root };
  const file = path.join(legacyRunDir(env), RUN_FILES.MODEL_CALLS);
  const source = { stream: 'model-calls', file };
  const usage = { input_tokens: 100, cached_input_tokens: 20, output_tokens: 5 };
  recordCallUsage({ runtime, stdout: JSON.stringify({ type: 'turn.completed', usage }), model: 'fixture', caller: 'naming', env });
  const original = fs.readFileSync(file, 'utf8');
  assert.deepEqual((await f.importer.discover()).find(s => s.stream === source.stream), source);
  const points = () => f.store.db.prepare("SELECT * FROM metric_points WHERE source='model_call' ORDER BY id").all();
  await f.importer.importStream(source);
  assert.equal(points().length, 1);
  const bounds = { since: '1970-01-01T00:00:00Z', until: '2099-01-01T00:00:00Z', bucket: 'total' };
  const expectedCost = (80 * 2 + 20 * 1 + 5 * 10) / 1e6;
  assert.equal(costRows(f.store, bounds)[0].value, expectedCost);
  assert.equal(costRows(f.store, { ...bounds, other: true })[0].value, expectedCost);
  assert.deepEqual(costRows(f.store, { ...bounds, group: 'origin' }), []);
  assert.deepEqual(costRows(f.store, { ...bounds, group: 'another' }), []);
  assert.equal(usageTokenRows(f.store, bounds)[0].inputTokens, 100);
  assert.equal(usageTokenRows(f.store, bounds)[0].outputTokens, 5);
  fs.renameSync(file, path.join(path.dirname(file), 'model-calls.100.jsonl'));
  const next = { ...JSON.parse(original), id: 'new-call', entries: [{ model: 'fixture', usage }, { model: 'unknown', usage }] };
  fs.writeFileSync(file, original + JSON.stringify(next) + '\n');
  const restarted = new CoreLogImporter({ store: f.store, zylosDir: f.root, config, transactionObserver: phase => {
    if (fail && phase === 'afterInsert') throw new Error('fixture rollback');
  } });
  t.after(() => restarted.stop());
  // Read the new inode directly so the injected failure applies to the pending records.
  fail = true;
  const cursors = f.rows();
  await assert.rejects(restarted.importFile(source.stream, file), /fixture rollback/);
  assert.equal(points().length, 1);
  assert.deepEqual(f.rows(), cursors);
  fail = false;
  await restarted.importStream(source);
  assert.equal(points().length, 3);
  assert.deepEqual(points().map(p => JSON.parse(p.dimensions).request_id), [JSON.parse(original).id + ':0', 'new-call:0', 'new-call:1']);
  assert.equal(JSON.parse(points().at(-1).dimensions).cost, undefined);
  assert.ok(f.rows().length > cursors.length);
});

test('runtime inference usage contributes to instance and Other totals', async t => {
  const { appendCallUsage } = await import('../../../cli/lib/model-call-usage.js');
  const { legacyRunDir } = await import('../../../cli/lib/session-group-paths.js');
  const { createRuntimeInfer } = await import('../src/lib/infer-runtime.js');
  const { costRows, usageTokenRows } = await import('../src/lib/workbench/cost-query.js');
  const config = { runtimeModelPrices: { codex: { fixture: { input: 2, output: 10, cacheRead: 1, cacheCreation: 3 } } } };
  const f = fixture(t, { config });
  const env = { ZYLOS_DIR: f.root };
  const file = path.join(legacyRunDir(env), RUN_FILES.MODEL_CALLS);
  const rows = () => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trimEnd().split('\n') : [];
  const usage = { input_tokens: 100, output_tokens: 5 };
  const runtimeInfer = createRuntimeInfer({
    loadCore: name => ({
      'runtime/run-model.js': { runModel: async () => 'answer' },
      'model-call-usage.js': { appendCallUsage },
    })[name],
    log() {},
  });
  const plan = { env, runtime: { id: 'codex', infer: {
    prepare: () => ({ decode: text => ({
      text, usage, entries: [{ model: 'fixture', usage: { ...usage, cached_input_tokens: 20 } }],
    }) }),
  } } };
  const bounds = { since: '1970-01-01T00:00:00Z', until: '2099-01-01T00:00:00Z', bucket: 'total' };
  const totals = scope => {
    const query = { ...bounds, ...scope };
    const [tokens] = usageTokenRows(f.store, query);
    return {
      input: tokens?.inputTokens ?? 0,
      output: tokens?.outputTokens ?? 0,
      cost: costRows(f.store, query)[0]?.value ?? 0,
    };
  };
  const scopes = [{}, { other: true }, { group: 'origin' }, { group: 'another' }];
  const before = scopes.map(totals);
  const beforeCount = rows().length;
  const caller = 'infer:fixture-client';
  assert.deepEqual(await runtimeInfer.run(plan, { model: 'fixture' }, [], {
    signal: new AbortController().signal, deadline: Date.now() + 10000, caller,
  }), { ok: true, text: 'answer', backend: 'fixture', usage });
  assert.equal(rows().length - beforeCount, 1);
  const source = (await f.importer.discover()).find(source => source.stream === 'model-calls');
  assert.deepEqual(source, { stream: 'model-calls', file });
  await f.importer.importStream(source);
  const point = f.store.db.prepare("SELECT * FROM metric_points WHERE source = 'model_call'").get();
  assert.equal(point.metric_name, 'usage_event');
  assert.equal(JSON.parse(point.dimensions).caller, caller);
  const cost = (80 * 2 + 20 * 1 + 5 * 10) / 1e6;
  for (const [index, scope] of scopes.entries()) {
    const after = totals(scope);
    assert.deepEqual({
      input: after.input - before[index].input,
      output: after.output - before[index].output,
      cost: after.cost - before[index].cost,
    }, 'group' in scope ? { input: 0, output: 0, cost: 0 } : { input: 100, output: 5, cost });
  }
});
