import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readCodexSampleForIdentity } from '../codex/rollout.js';
import { readRecordedAccountUsage } from '../../recorded-account-usage.js';

const identity={present:true,ready:true,runtime:'codex',runId:'run',sessionId:'session',createdAt:123,serverGeneration:'gen',tmuxSessionId:'$1',paneId:'%1'};
const row=(timestamp='2026-10-22T01:02:03.456Z',used=10)=>({timestamp,type:'event_msg',payload:{type:'token_count',info:{last_token_usage:{input_tokens:used},model_context_window:100},rate_limits:{primary:{window_minutes:10080,used_percent:71,resets_at:42},secondary:{window_minutes:300,used_percent:23,resets_at:43}}}});
const line=value=>JSON.stringify(value)+'\n';
function fixture(){const root=fs.mkdtempSync(path.join(os.tmpdir(),'session-runtime-usage-'));const dir=path.join(root,'activity-monitor/session-groups/lark:x');fs.mkdirSync(dir,{recursive:true});const rollout=path.join(root,'rollout.jsonl');const events=path.join(dir,'events.jsonl');const event={v:1,ts:100,event:'session_start',runtime:'codex',session_group:'lark:x',run_id:'run',session_id:'session',transcript_path:rollout};fs.writeFileSync(events,line(event));fs.writeFileSync(rollout,line(row()));return {root,dir,rollout,events,event,env:{ZYLOS_DIR:root},clean:()=>fs.rmSync(root,{recursive:true,force:true})};}

test('Codex uses exact F6 scope/run/session and last complete token_count with its own timestamp',()=>{
 const f=fixture();const read=()=>readCodexSampleForIdentity({sessionGroup:'lark:x',identity,env:f.env});
 try{
  const sampled=read();assert.deepEqual(sampled.sample.contextUsage,{used:10,ceiling:100});assert.equal(sampled.sample.capturedAt,Date.parse('2026-10-22T01:02:03.456Z'));
  assert.deepEqual(sampled.sample.rateLimits,{sevenDay:{usedPercentage:71,resetsAt:42},fiveHour:{usedPercentage:23,resetsAt:43}});
  fs.appendFileSync(f.rollout,JSON.stringify(row('2026-10-22T01:02:04.789Z',20)));assert.equal(read().sample.contextUsage.used,10);
  fs.appendFileSync(f.rollout,'\n');assert.equal(read().sample.contextUsage.used,20);
  fs.appendFileSync(f.events,line({...f.event,run_id:'other',transcript_path:'/not-used'})+line({...f.event,session_id:'other',transcript_path:'/not-used'})+line({...f.event,session_group:'lark:y',transcript_path:'/not-used'}));assert.equal(read().sample.contextUsage.used,20);
  for(const field of ['run_id','session_id','session_group','runtime']){fs.writeFileSync(f.events,line({...f.event,[field]:'wrong'}));assert.equal(read(),null,field);}
  fs.writeFileSync(f.events,JSON.stringify(f.event));assert.equal(read(),null,'incomplete event must not count');
  fs.writeFileSync(f.events,line({...f.event,transcript_path:'relative.jsonl'}));assert.equal(read(),null);
 }finally{f.clean();}
});

test('live samples bound tail reads and bind each token to its preceding model', t => {
  const f = fixture();
  t.after(f.clean);
  const padding = line({ type: 'other', text: 'x'.repeat(1024) }).repeat(1024);
  const quota = row('2026-10-22T01:02:03.456Z', 20);
  const context = row('2026-10-22T01:02:04.789Z', 30);
  delete context.payload.rate_limits;
  const turn = model => line({ type: 'turn_context', payload: { model } });
  fs.writeFileSync(f.events, padding + line(f.event));
  fs.writeFileSync(f.rollout, padding + turn('quota-model') + line(quota) +
    turn('context-model') + line(context) + turn('later-model') + 'bad json\n' + JSON.stringify(row()));
  const mtime = fs.statSync(f.rollout).mtimeMs;
  let bytes = 0;
  const readSync = fs.readSync;
  t.mock.method(fs, 'readSync', (...args) => {
    const read = readSync(...args);
    bytes += read;
    return read;
  });
  for (const [account, token, model, rateLimits] of [
    [false, context, 'context-model', null],
    [true, quota, 'quota-model', { sevenDay: { usedPercentage: 71, resetsAt: 42 }, fiveHour: { usedPercentage: 23, resetsAt: 43 } }],
  ]) {
    bytes = 0;
    assert.deepEqual(readCodexSampleForIdentity({ sessionGroup: 'lark:x', identity, env: f.env, account }), {
      sample: { identity: { runId: 'run', sessionId: 'session' }, capturedAt: Date.parse(token.timestamp), model,
        contextUsage: { used: token.payload.info.last_token_usage.input_tokens, ceiling: 100 }, rateLimits }, mtime,
    });
    assert.ok(bytes > 0 && bytes <= 128 * 1024, `read ${bytes} bytes`);
  }
});

test('live account sampling searches past newer records and joins a model across blocks', t => {
  const f = fixture();
  t.after(f.clean);
  const model = '\u96ea'.repeat(100 * 1024);
  const padding = line({ type: 'other', text: 'x'.repeat(1024) }).repeat(200);
  const withoutQuota = row();
  delete withoutQuota.payload.rate_limits;
  fs.writeFileSync(f.events, line({ ...f.event, transcript_path: '/not-used' }) + line(f.event) +
    padding + line({ ...f.event, run_id: 'other', transcript_path: '/not-used' }) +
    JSON.stringify({ ...f.event, transcript_path: '/not-used' }));
  fs.writeFileSync(f.rollout, line({ type: 'other' }) + line({ type: 'turn_context', payload: { model } }) + padding +
    line(row()) + padding + line(withoutQuota).repeat(4));
  const read = () => readCodexSampleForIdentity({ sessionGroup: 'lark:x', identity, env: f.env, account: true });
  const result = read();
  assert.equal(result.sample.model === model, true);
  assert.equal(result.sample.contextUsage.used, 10);
  assert.equal(result.mtime, fs.statSync(f.rollout).mtimeMs);
  fs.writeFileSync(f.rollout, line(withoutQuota));
  assert.equal(read(), null);
});

test('a live sample is discarded if its open file changes during the tail read', t => {
  const f = fixture();
  t.after(f.clean);
  const readSync = fs.readSync;
  let changed = false;
  t.mock.method(fs, 'readSync', (...args) => {
    const read = readSync(...args);
    if (!changed) {
      fs.appendFileSync(f.events, 'new data\n');
      changed = true;
    }
    return read;
  });
  assert.equal(readCodexSampleForIdentity({ sessionGroup: 'lark:x', identity, env: f.env }), null);
  assert.equal(changed, true);
});

test('recorded Codex account usage follows changes to a group\'s events log and to its latest rollout', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'recorded-codex-usage-'));
  const env = { ZYLOS_DIR: root }, now = Date.parse('2026-10-22T02:00:00Z');
  const quota = { primary: { window_minutes: 10080, used_percent: 40, resets_at: 4102444800 } };
  const token = (timestamp, used_percent) => line({ timestamp, type: 'event_msg', payload: { type: 'token_count',
    rate_limits: { primary: { ...quota.primary, used_percent } } } });
  const group = (name) => { const dir = path.join(root, 'activity-monitor/session-groups', name); fs.mkdirSync(dir, { recursive: true }); return path.join(dir, 'events.jsonl'); };
  const start = (name, run, ts, transcript_path) => line({ v: 1, ts, event: 'session_start', runtime: 'codex',
    session_group: name, run_id: run, session_id: run, transcript_path });
  const read = async () => (await readRecordedAccountUsage('codex', env, now))?.recordedAt;
  try {
    const rolloutA = path.join(root, 'a.jsonl'), rolloutB1 = path.join(root, 'b1.jsonl'), rolloutB2 = path.join(root, 'b2.jsonl');
    fs.writeFileSync(rolloutA, token('2026-10-22T01:00:00Z', 40));
    fs.writeFileSync(rolloutB1, token('2026-10-22T00:30:00Z', 30));
    fs.writeFileSync(group('lark:a'), start('lark:a', 'a', 100, rolloutA));
    const eventsB = group('lark:b');
    fs.writeFileSync(eventsB, start('lark:b', 'b1', 100, rolloutB1));
    assert.equal(await read(), Date.parse('2026-10-22T01:00:00Z'));
    assert.equal(await read(), Date.parse('2026-10-22T01:00:00Z'));

    fs.writeFileSync(rolloutB2, token('2026-10-22T01:10:00Z', 50));
    fs.appendFileSync(eventsB, start('lark:b', 'b2', 200, rolloutB2));
    assert.equal(await read(), Date.parse('2026-10-22T01:10:00Z'), 'a new run in events.jsonl must be read');

    fs.appendFileSync(rolloutB2, token('2026-10-22T01:20:00Z', 55));
    const latest = await readRecordedAccountUsage('codex', env, now);
    assert.equal(latest.recordedAt, Date.parse('2026-10-22T01:20:00Z'), 'a new quota update in the latest rollout must be read');
    assert.equal(latest.value.sevenDay.usedPercentage, 55);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('recorded Codex chooses token evidence per credential within a group', async t => {
  const f = fixture();
  t.after(f.clean);
  const now = Date.parse('2026-10-22T02:00:00Z');
  const a = 'fixture00001', b = 'fixture00002';
  for (const id of [a, b]) {
    const dir = path.join(f.root, '.zylos', 'credentials', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ v: 1, id, runtime: 'codex',
      kind: 'api-key', baseUrl: null, rev: '0'.repeat(16), updatedAt: now - 3600000 }));
  }
  fs.writeFileSync(f.events, '');
  function append(n, credential, percent) {
    const transcript_path = path.join(f.root, 'rollout-' + n + '.jsonl');
    const sample = row('2026-10-22T01:02:0' + n + '.000Z');
    if (percent === null) delete sample.payload.rate_limits;
    else sample.payload.rate_limits.primary = { window_minutes: 10080, used_percent: percent, resets_at: 4102444800 };
    fs.writeFileSync(transcript_path, percent === undefined ? '' : line(sample));
    fs.appendFileSync(f.events, line({ ...f.event, ts: n, run_id: 'r' + n, session_id: 'r' + n, credential, transcript_path }));
  }
  async function check(expectedA, expectedB) {
    for (const [credential, percent] of [[a, expectedA], [b, expectedB], ['builtin', undefined]]) {
      const result = await readRecordedAccountUsage('codex', f.env, now, [], { credential });
      assert.equal(result?.value?.sevenDay.usedPercentage, percent);
    }
  }
  append(1, a, 11);
  append(2, b, 22);
  await check(11, 22);
  append(3, a, null);
  await check(undefined, 22);
  append(4, b, undefined);
  await check(undefined, 22);
});
