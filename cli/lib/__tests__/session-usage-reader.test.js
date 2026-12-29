import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const {createSessionReader}=await import('../session-state-reader-async.js');
const identity={present:true,ready:true,runtime:'codex',launchConfig:{runtime:'codex'},runId:'run',sessionId:'session',createdAt:123,serverGeneration:'gen',tmuxSessionId:'$1',paneId:'%1'};
const row=(timestamp='2026-10-22T01:02:03.456Z',used=10)=>({timestamp,type:'event_msg',payload:{type:'token_count',info:{last_token_usage:{input_tokens:used},model_context_window:100},rate_limits:{primary:{window_minutes:10080,used_percent:71,resets_at:42},secondary:{window_minutes:300,used_percent:23,resets_at:43}}}});
const line=value=>JSON.stringify(value)+'\n';
function fixture(){const root=fs.mkdtempSync(path.join(os.tmpdir(),'session-runtime-usage-'));const dir=path.join(root,'activity-monitor/session-groups/lark:x');fs.mkdirSync(dir,{recursive:true});const rollout=path.join(root,'rollout.jsonl');const events=path.join(dir,'events.jsonl');const event={v:1,ts:100,event:'session_start',runtime:'codex',session_group:'lark:x',run_id:'run',session_id:'session',transcript_path:rollout};fs.writeFileSync(events,line(event));fs.writeFileSync(rollout,line(row()));return {root,dir,rollout,events,event,env:{ZYLOS_DIR:root},clean:()=>fs.rmSync(root,{recursive:true,force:true})};}
test('account sample selects eligible rollout by mtime; identity replacement invalidates sample',async()=>{
 const f=fixture();try{
  const otherDir=path.join(f.root,'activity-monitor/session-groups/lark:y');fs.mkdirSync(otherDir,{recursive:true});const otherRollout=path.join(f.root,'other.jsonl');
  fs.writeFileSync(path.join(otherDir,'events.jsonl'),line({...f.event,session_group:'lark:y',transcript_path:otherRollout}));const other=row();other.payload.rate_limits.secondary.used_percent=99;fs.writeFileSync(otherRollout,line(other));
  fs.utimesSync(f.rollout,100,100);fs.utimesSync(otherRollout,200,200);
  const reader=createSessionReader({env:f.env,open:async()=>({close:async()=>{}}),observeAll:async()=>new Map([['lark:x',identity],['lark:y',identity]])});
  assert.equal((await reader.readAccountUsage('codex')).fiveHour.usedPercentage,99);
  fs.utimesSync(f.rollout,300,300);assert.equal((await reader.readAccountUsage('codex')).fiveHour.usedPercentage,23);
 }finally{f.clean();}
});

test('observation file cache skips unchanged reads and notices atomic replacement', async t => {
  const { createSessionFileCache } = await import('../session-usage-reader.js');
  const f = fixture();
  t.after(f.clean);
  const cache = createSessionFileCache();
  let loads = 0;
  const read = () => cache.read(f.events, 'fixture', () => {
    loads++;
    return JSON.parse(fs.readFileSync(f.events));
  });
  assert.equal(read().run_id, 'run');
  cache.advance();
  assert.equal(read().run_id, 'run');
  assert.equal(loads, 1);
  const stat = fs.statSync(f.events);
  const replacement = f.events + '.new';
  fs.writeFileSync(replacement, line({ ...f.event, run_id: 'new' }));
  fs.utimesSync(replacement, stat.atime, stat.mtime);
  fs.renameSync(replacement, f.events);
  assert.equal(read().run_id, 'new');
  assert.equal(loads, 2);
});

test('Dashboard batch shares one process tree and still validates the target twice', async t => {
  const { createSessionFileCache } = await import('../session-usage-reader.js');
  const f = fixture();
  t.after(f.clean);
  let trees = 0, observations = 0;
  const reader = createSessionReader({
    env: f.env, open: async () => ({ close: async () => {} }),
    readProcessTree: async () => { trees++; return []; },
    observeAll: async ({ readProcessTree }) => {
      await readProcessTree();
      observations++;
      return new Map([['lark:x', observations === 1 ? identity : { ...identity, runId: 'replacement' }]]);
    },
  });
  const rows = await reader.readSessionStates(['lark:x'], { freshnessMs: 1000, fileCache: createSessionFileCache() });
  assert.equal(trees, 1);
  assert.equal(observations, 2);
  assert.equal(rows.get('lark:x').usage.reason, 'identity_changed');
});

const A = 'fixture00001', B = 'fixture00002';
const T = Date.parse('2026-10-22T01:00:00Z');
const expiry = 4102444800;
const quota = used_percentage => ({ seven_day: { used_percentage, resets_at: expiry } });

function claudeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'credential-claude-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ZYLOS_DIR: root }, now = T + 1000, activity = path.join(root, 'activity-monitor');
  const live = new Map();
  const reader = createSessionReader({ env, now: () => now, open: async () => ({ close: async () => {} }),
    observeAll: async () => live });
  const meta = id => {
    const file = path.join(root, '.zylos', 'credentials', id, 'meta.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ v: 1, id, runtime: 'claude', kind: 'api-key', rev: '0'.repeat(16),
      baseUrl: null, updatedAt: new Date(T).toISOString() }));
    return file;
  };
  function write(group, run, stamp, recordedAt, percent, mtime = now) {
    const dir = path.join(activity, 'session-groups', group);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'statusline.json');
    fs.writeFileSync(file, JSON.stringify({ session_id: run, cost: { total_api_duration_ms: 1 },
      rate_limits: percent === null ? null : quota(percent),
      zylos: { v: 1, runId: run, capturedAt: recordedAt, ...stamp } }));
    fs.utimesSync(file, mtime / 1000, mtime / 1000);
    return file;
  }
  const ready = (group, run, stamp) => live.set(group, { present: true, ready: true, runtime: 'claude',
    runId: run, sessionId: run, launchConfig: { runtime: 'claude', ...stamp } });
  const read = async (credential, samples) => {
    const { readRecordedAccountUsage } = await import('../recorded-account-usage.js');
    return readRecordedAccountUsage('claude', env, now, samples, credential === undefined ? undefined : { credential });
  };
  return { activity, meta, reader, read, ready, write };
}

test('Claude assigns live and stopped samples to their runs and uses only an empty credential bucket’s fallback', async t => {
  const f = claudeFixture(t);
  f.meta(A);
  f.meta(B);
  const write = (group, run, credential, delay, percent) => f.write(group, run, { credential }, T + delay, percent);
  const assertSnapshot = async (a, b) => {
    const { recorded } = await f.reader.readAccountUsageSnapshot('claude');
    for (const [id, expected] of [[A, a], [B, b], ['builtin', undefined]]) {
      assert.equal(recorded.get(id)?.value.seven_day.used_percentage, expected, id);
    }
    return recorded;
  };
  f.ready('g1', 'r1', { credential: A });
  f.ready('g2', 'r2', { credential: B });
  const g1 = write('g1', 'r1', A, 10, 11);
  write('g2', 'r2', B, 20, 22);
  const initial = await assertSnapshot(11, 22);
  assert.equal(initial.get(A).live, true);
  assert.equal(initial.get(B).live, true);
  const g3 = write('g3', 'r3', A, 30, 33);
  assert.equal((await assertSnapshot(33, 22)).get(A).live, false);
  f.ready('g4', 'new', { credential: B });
  write('g4', 'old', A, 40, 44);
  await assertSnapshot(44, 22);
  write('g4', 'new', B, 50, 55);
  await assertSnapshot(33, 55);
  fs.unlinkSync(g1);
  fs.unlinkSync(g3);
  const fallback = (id, at, percent) => fs.writeFileSync(path.join(f.activity, 'usage' + (id ? '.' + id : '') + '.json'),
    JSON.stringify({ lastCheck: new Date(at).toISOString(), weeklyAll: { percent, resets: expiry } }));
  fallback('', T + 100, 99);
  fallback(B, T + 100, 77);
  assert.equal(await f.read(A), null);
  fallback(A, T + 60, 66);
  assert.deepEqual(await f.read(A), { value: quota(66), recordedAt: T + 60, live: false });
  assert.equal((await f.read(B)).value.seven_day.used_percentage, 55);
  fallback(A, T - 1, 66);
  assert.equal(await f.read(A), null);
  fallback(A, T + 60, 66);
  write('g3', 'r3', A, 70, null);
  assert.equal(await f.read(A), null);
});

test('quota readers preserve old unstamped samples and reject unowned or pre-replacement evidence', async t => {
  const f = claudeFixture(t);
  const meta = f.meta(A);
  const live = credential => f.reader.readAccountUsage('claude', { credential });
  f.ready('one', 'r1', { credential: A });
  f.write('one', 'r1', { credential: A }, T - 1, 10);
  assert.equal(await f.read(A), null);
  assert.equal(await live(A), null);
  f.write('one', 'r1', { credential: A }, undefined, 20);
  assert.equal(await f.read(A), null);
  assert.equal(await live(A), null);
  f.write('one', 'r1', { credential: A }, T, 30);
  assert.deepEqual(await live(A), quota(30));
  assert.equal((await f.read(A)).recordedAt, T);
  fs.unlinkSync(meta);
  assert.equal(await live(A), null);
  assert.equal(await f.read(A), null);
  f.ready('two', 'r2', {});
  // No capturedAt: a builtin sample falls back to its file time, which is still strictly newer than T.
  f.write('two', 'r2', {}, undefined, 40, T + 500);
  assert.deepEqual(await live(), quota(40));
  assert.deepEqual((await f.read()).value, quota(40));
  assert.deepEqual((await f.read(undefined, [{ recordedAt: T, value: quota(45) }])).value, quota(40));
  const old = await f.read(undefined, [{ recordedAt: T + 1000, value: quota(45) }]);
  assert.deepEqual(old.value, quota(45));
  assert.equal(old.live, true);
  for (const [group, credential] of [['three', null], ['four', '../bad']]) {
    f.ready(group, group, { credential });
    f.write(group, group, { credential }, T + 1000, 99);
    assert.deepEqual(await live(), quota(40));
    assert.deepEqual((await f.read()).value, quota(40));
  }
});
