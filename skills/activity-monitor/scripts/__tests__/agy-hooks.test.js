import { getRuntime } from '../../../../cli/lib/runtime/index.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { handleAgyHook, runAgySessionStart } from '../agy-hooks.js';
import { SessionActivity } from '../session-activity.js';
import { collectHealthHook } from '../hook-health.js';
import { HealthStore } from '../health-store.js';
import { AGY_SESSION_START_BUDGET_MS, hooks } from '../../../../cli/lib/runtime/agy/hooks.js';
import { buildKickPrompt } from '../../../../cli/lib/runtime/kick-prompt.js';

const agyHookHealth = (await getRuntime('agy')).health.hookHealth;
const maxMessageBytes = 47 * 1024;
const clearReminder = '\nMessages in RECENT CONVERSATIONS that you have already replied to are finished: do not reply to them again.\n';

test('the inlined SessionStart process deadline matches the adapter budget', () => {
  const source = fs.readFileSync(new URL('../agy-hooks.js', import.meta.url), 'utf8');
  const deadline = source.match(/\bconst deadline\s*=\s*main\s*\?\s*setTimeout\([^]*?},\s*process\.argv\[2\]\s*===\s*['"]SessionStart['"]\s*\?\s*(\d[\d_]*)\s*:/);
  assert.ok(deadline, 'Expected an inlined SessionStart timeout in the process deadline timer');
  assert.equal(Number(deadline[1].replaceAll('_', '')), AGY_SESSION_START_BUDGET_MS);
});

function injectedMessages(event, result) {
  return JSON.parse(hooks.output({ event, result })).injectSteps.map(step => step.systemMessage.systemMessage);
}

function assertMessageLimit(messages) {
  const sizes = messages.map(message => Buffer.byteLength(message));
  assert.ok(sizes.every(size => size <= maxMessageBytes),
    `Expected each systemMessage to fit in ${maxMessageBytes} bytes, got ${sizes.join(', ')}`);
}

function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'agy-hooks-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dir=path.join(root,'activity-monitor/session-groups/origin');fs.mkdirSync(dir,{recursive:true});
  const env={ZYLOS_DIR:root,ZYLOS_RUN_ID:'run',ZYLOS_MODEL_CONFIG:'{"runtime":"agy"}'};
  return {root,dir,env};
}
test('SessionStart returns JSON injection and consumes only the run clear marker',async t=>{
  const {dir,env}=fixture(t);fs.writeFileSync(path.join(dir,'agy-session-source'),JSON.stringify({runId:'run',source:'clear'}));
  let source;
  const result=await handleAgyHook({conversationId:'session',lastUserInput:'System startup trigger, not a user message. Continue with startup context.'}, {env,eventName:'SessionStart',activity:()=>null,health:()=>null,
    instructions:()=> 'full tail rules\n',orchestrate:async (payload,{writeSync})=>{
      source=payload.source;const buffer=Buffer.from('RECENT CONVERSATIONS\nOUT: already answered');writeSync(1,buffer,0,buffer.length);
    }});
  assert.equal(source,'clear');assert.equal(fs.existsSync(path.join(dir,'agy-session-source')),false);
  assert.deepEqual(injectedMessages('SessionStart', result), [
    'full tail rules\n', 'RECENT CONVERSATIONS\nOUT: already answered' + clearReminder,
  ]);
});

test('SessionStart splits large injection by shard, newline and UTF-8 character', async t => {
  const { dir, env } = fixture(t);
  fs.writeFileSync(path.join(dir, 'agy-session-source'), JSON.stringify({ runId: 'run', source: 'clear' }));
  const header = '=== ZYLOS STARTUP CONTEXT [1/2] long ===\n';
  const fullLine = 'x'.repeat(maxMessageBytes - 1) + '\n';
  const longLine = '\u{1F680}'.repeat(maxMessageBytes / 4 + 1);
  const secondHeader = '=== ZYLOS STARTUP CONTEXT [2/2] last ===\n';
  const finalShard = secondHeader + 'z'.repeat(maxMessageBytes - Buffer.byteLength(secondHeader) - 1) + '\n';
  const rules = 'full tail rules\n';
  const chain = [
    { name: 'long', chainIndex: 0, emit: () => fullLine + longLine },
    { name: 'last', chainIndex: 1, emit: () => finalShard.slice(secondHeader.length, -1) },
  ];
  const result = await handleAgyHook({ conversationId: 'session', lastUserInput: buildKickPrompt() }, {
    eventName: 'SessionStart', env, activity: () => null, health: () => null, instructions: () => rules,
    orchestrate: (payload, output) => runAgySessionStart(payload, {
      ...output, chainBuilder: () => ({ chain }), foreground: () => {}, ready: () => {},
    }),
  });
  const messages = injectedMessages('SessionStart', result);
  assertMessageLimit(messages);
  assert.deepEqual(Buffer.from(messages.join('')), Buffer.from(rules + header + fullLine + longLine + '\n' + finalShard + clearReminder));
  assert.equal(messages[0], rules);
  assert.equal(messages[1], header);
  assert.equal(messages[2], fullLine);
  assert.ok(messages.includes(finalShard));
  assert.ok(messages.at(-1).endsWith(clearReminder));
});

test('the next main PreInvocation splits pending rules only once after a custom hook stop', async t => {
  const { env } = fixture(t);
  const prefix = 'full tail rules\n';
  const tail = '\u{1F680}' + 'y'.repeat(1024);
  const line = 'x'.repeat(maxMessageBytes - 1) + tail;
  const rules = prefix + line;
  const send = (eventName, payload, conversationId = 'session') => handleAgyHook({ conversationId, ...payload }, {
    eventName, env, activity: () => null, health: () => null, instructions: () => rules,
    orchestrate: async () => {},
  });
  await send('SessionStart', { lastUserInput: buildKickPrompt() });
  await send('Stop', { terminationReason: 'TERMINAL_CUSTOM_HOOK' });
  assert.equal(hooks.output({ event: 'PreInvocation', result: await send('PreInvocation', { invocationNum: 0 }, 'child') }), '{}');
  const messages = injectedMessages('PreInvocation', await send('PreInvocation', { invocationNum: 0 }));
  assertMessageLimit(messages);
  assert.deepEqual(messages, [prefix, 'x'.repeat(maxMessageBytes - 1), tail]);
  assert.deepEqual(Buffer.from(messages.join('')), Buffer.from(rules));
  assert.equal(hooks.output({ event: 'PreInvocation', result: await send('PreInvocation', { invocationNum: 0 }) }), '{}');
});
test('ERROR stops retain identity and schedule a retry without pausing health',async t=>{
  const {root,env}=fixture(t),now=10000;
  const native={conversationId:'session',terminationReason:'ERROR',error:'sensitive native text'};
  const event=await collectHealthHook(hooks.normalize(native,'Stop'),{zylosDir:root,env,nowMs:now,pid:123});
  assert.equal(event.runtime,'agy');assert.equal(event.error,'server_error');
  const store=new HealthStore({runtime:'agy',zylosDir:root,now:()=>now});
  const result=store.consume(event,{hookHealth:agyHookHealth,runId:'run',identity:{runtime:'agy',session_id:'session',claude_pid:123}});
  assert.equal(result.status,'processed');assert.equal(store.read().health,'ok');
  assert.equal(store.read().failure_retry.dueAt,now+30000);
  assert.equal(JSON.stringify(store.read()).includes('sensitive native text'),false);
});
test('busy hooks survive quiet tools and fully-idle stops debounce queued turns',t=>{
  const {dir}=fixture(t),activity=new SessionActivity({runDir:dir,runId:'run',sessionId:'session',runtime:'agy',startedAt:100});
  t.after(()=>activity.close());
  const row=(event,ts)=>({event,ts,runtime:'agy',run_id:'run',session_id:'session'});
  activity.consume([row('prompt',200)]);assert.equal(activity.read(10000).state,'busy');
  activity.consume([row('stop',11000)]);assert.equal(activity.read(11240).state,'busy');
  activity.consume([row('prompt',11250)]);assert.equal(activity.read(13000).state,'busy');
  activity.consume([row('stop',14000)]);assert.equal(activity.read(14500).state,'idle');
});

test('startup emits every declared shard before publishing readiness',async t=>{
  const {env}=fixture(t), chunks=[];let readyOutput;
  const chain=['identity','custom','component'].map((name,chainIndex)=>({name,chainIndex,emit:async()=>name+' marker'}));
  await runAgySessionStart({session_id:'session',source:'startup'}, {env,chainBuilder:()=>({chain}),foreground:()=>{},ready:()=>{readyOutput=Buffer.concat(chunks).toString('utf8');},
    stdout:{fd:1},writeSync:(_fd,buffer,offset,length)=>{chunks.push(Buffer.from(buffer.subarray(offset,offset+length)));return length;}});
  assert.match(readyOutput,/\[2\/3\] custom/);assert.match(readyOutput,/component marker/);
  assert.ok(readyOutput.indexOf('identity marker')<readyOutput.indexOf('custom marker'));
});
