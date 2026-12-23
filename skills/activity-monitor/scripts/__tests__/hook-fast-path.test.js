import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { healthEvents, healthPayload, registeredCommands, statusPayload, toolEvents, toolPayload } from './fixtures/registered-hook-commands.js';

const head = fileURLToPath(new URL('../../../../', import.meta.url));
const baseline = process.env.HOOK_BASELINE_CHECKOUT && path.resolve(process.env.HOOK_BASELINE_CHECKOUT);
const preload = fileURLToPath(new URL('./fixtures/hook-process-preload.js', import.meta.url));
const now = 1700000000000;
const mainPid = process.pid;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const adapter = /\/cli\/lib\/runtime\/[^/]+\/(?:index|hooks)\.js$/;

async function fixture(t, checkout, { runtime = 'claude', classification = 'main' } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-path-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, 'zylos');
  const legacy = classification === 'legacy';
  const monitor = path.join(root, 'activity-monitor');
  const run = legacy ? monitor : path.join(monitor, 'session-groups', 'fixture');
  const trace = path.join(home, 'trace');
  const env = {
    PATH: path.dirname(process.execPath) + path.delimiter + process.env.PATH,
    HOME: home, TZ: 'UTC', ZYLOS_DIR: root, ZYLOS_PACKAGE_ROOT: checkout,
    ZYLOS_MODEL_CONFIG: JSON.stringify({ runtime }),
    ...(!legacy && { ZYLOS_RUN_ID: 'run-1', ZYLOS_SESSION_GROUP: 'fixture' }),
    NODE_OPTIONS: `--import=${JSON.stringify(preload)}`, HOOK_FIXTURE_TRACE: trace,
  };
  const processes = { trigger: [runtime, 101, 501], 101: ['launcher', 102, 502], 102: ['tmux', 1, 503] };
  if (classification === 'transcript') processes.trigger[0] = 'unknown-native';
  fs.mkdirSync(run, { recursive: true });
  fs.mkdirSync(path.join(root, '.claude'));
  fs.symlinkSync(path.join(checkout, 'skills'), path.join(root, '.claude', 'skills'), 'dir');
  if (['main', 'wrapper', 'child', 'transcript'].includes(classification)) {
    const panePid = { main: mainPid, wrapper: 101, child: 102, transcript: 102 }[classification];
    const paneStart = { main: '501', wrapper: '502', child: '503', transcript: '503' }[classification];
    fs.writeFileSync(path.join(run, 'pane-process.json'), JSON.stringify({ v: 1, runId: 'run-1', runtime, panePid, paneStart }));
  }
  env.HOOK_FIXTURE_PROCESSES = JSON.stringify(processes);
  const commands = await registeredCommands(checkout, root, home, runtime);
  const outputs = [];
  async function invoke(command, payload, { clock = now, stdout = '', hot = true, stderr = '' } = {}) {
    fs.writeFileSync(trace, '');
    const result = await new Promise((resolve, reject) => {
      const child = execFile('/bin/sh', ['-c', command], {
        env: { ...env, HOOK_FIXTURE_TIME: String(clock) }, timeout: 15000,
      }, (error, actualOut, actualErr) => error ? reject(error) : resolve([actualOut, actualErr]));
      child.stdin.on('error', reject);
      child.stdin.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    });
    assert.deepEqual(result, [stdout, stderr]);
    const loaded = fs.readFileSync(trace, 'utf8').trim().split('\n');
    assert.ok(loaded.some(file => file.endsWith('/hook-entry.js') || file.endsWith('/agy-hooks.js') || file.endsWith('/context-monitor.js')), 'registered entry must be traced');
    if (checkout === head && hot) assert.deepEqual(loaded.filter(file => adapter.test(file)), [], 'hot path loaded a full adapter');
    if (classification === 'transcript') assert.ok(loaded.some(file => adapter.test(file)), 'exercise transcript discovery');
    outputs.push(...result);
  }
  return { commands, invoke, monitor, run, outputs };
}

function exactFile(dir, name, expected, outputs) {
  const raw = fs.readFileSync(path.join(dir, name), 'utf8');
  assert.equal(raw, expected, name);
  outputs.push(name, raw);
}

function activity(runtime, event, extra = {}, legacy = false) {
  return {
    v: 1, ts: now, event, runtime, session_group: legacy ? null : 'fixture',
    run_id: legacy ? null : 'run-1', session_id: 'session-1', ...extra,
  };
}

const tool = { tool: 'Read', tool_use_id: 'tool-1' };
const selectedTool = { ...tool, tool_input: { file_path: '/fixture.txt' } };
const jsonl = value => JSON.stringify(value) + '\n';
const testOptions = { skip: process.platform !== 'linux' };

function scenario(name, options, check) {
  test(name, testOptions, async t => {
    const verify = async checkout => {
      const f = await fixture(t, checkout, options);
      await check(f);
      return f.outputs;
    };
    const current = await verify(head);
    if (baseline) assert.deepEqual(current, await verify(baseline));
  });
}

scenario('registered tool hooks write each expected main-process activity entry', {}, async f => {
  const expected = [];
  for (const [event, normalized] of Object.entries(toolEvents)) {
    const payload = { ...toolPayload, hook_event_name: event };
    if (event === 'PostToolUse') delete payload.tool_input;
    if (event === 'PostToolUseFailure') payload.tool_input = 'malformed tool argument';
    await f.invoke(f.commands.activity[event], payload);
    expected.push(activity('claude', normalized, event === 'PreToolUse' ? selectedTool : tool));
    exactFile(f.run, 'events.jsonl', expected.map(jsonl).join(''), f.outputs);
  }
  await f.invoke(f.commands.activity.PreToolUse, '{malformed json');
  exactFile(f.run, 'events.jsonl', expected.map(jsonl).join(''), f.outputs);
});

scenario('unknown process classification logs once and permits activity', { classification: 'unknown' }, async f => {
  await f.invoke(f.commands.activity.PreToolUse, { ...toolPayload, hook_event_name: 'PreToolUse' });
  exactFile(f.run, 'events.jsonl', jsonl(activity('claude', 'pre_tool', selectedTool)), f.outputs);
  exactFile(f.monitor, 'hook-activity-errors.log',
    `${new Date(now).toISOString()} hook-entry: main process undetermined, hook allowed reason=record_missing pid=${mainPid} runtime=claude hook=hook-activity.js session_group="fixture" run_id="run-1"\n`, f.outputs);
});

scenario('child tool hook writes nothing', { classification: 'child' }, async f => {
  await f.invoke(f.commands.activity.PreToolUse, { ...toolPayload, hook_event_name: 'PreToolUse' });
  assert.deepEqual(fs.readdirSync(f.run), ['pane-process.json']);
  assert.deepEqual(fs.readdirSync(f.monitor), ['session-groups']);
});

for (const classification of ['child', 'transcript']) {
  scenario(`child SessionStart records one cost entry through ${classification === 'child' ? 'process name' : 'transcript marker'}`,
    { classification }, async f => {
      const transcript_path = '/fixture/.claude/projects/session.jsonl';
      await f.invoke(f.commands.activity.SessionStart,
        { session_id: 'session-1', hook_event_name: 'SessionStart', transcript_path }, { hot: classification === 'child' });
      assert.deepEqual(fs.readdirSync(f.run).sort(), ['child-sessions.jsonl', 'pane-process.json']);
      exactFile(f.run, 'child-sessions.jsonl', jsonl({
        v: 1, ts: now, runtime: 'claude', session_group: 'fixture', run_id: 'run-1', session_id: 'session-1', transcript_path,
      }), f.outputs);
    });
}

for (const classification of ['legacy', 'wrapper']) {
  scenario(`registered Codex hook accepts the ${classification === 'legacy' ? 'legacy' : 'managed'} wrapper`, { runtime: 'codex', classification }, async f => {
    await f.invoke(f.commands.activity.PreToolUse, { ...toolPayload, hook_event_name: 'PreToolUse' });
    exactFile(f.run, 'events.jsonl', jsonl(activity('codex', 'pre_tool', selectedTool, classification === 'legacy')), f.outputs);
  });
}

scenario('the same registered statusLine sample refreshes capturedAt and stays readable', {}, async f => {
  for (const clock of [now, now + 1000]) {
    await f.invoke(f.commands.statusLine, statusPayload, { clock });
    exactFile(f.run, 'statusline.json', JSON.stringify({
      ...statusPayload, zylos: { v: 1, runId: 'run-1', sessionGroup: 'fixture', capturedAt: clock },
    }), f.outputs);
  }
});

scenario('registered AGY hooks write native statusLine and reuse activity handling', { runtime: 'agy' }, async f => {
  await f.invoke(f.commands.statusLine, { conversationId: 'session-1', model: 'fixture' },
    { hot: true });
  exactFile(f.run, 'statusline.json', JSON.stringify({
    session_id: 'session-1', model: 'fixture', quota: {},
    zylos: { v: 1, runId: 'run-1', sessionGroup: 'fixture', capturedAt: now },
  }), f.outputs);
  await f.invoke(f.commands.activity.PreToolUse, {
    conversationId: 'session-1',
    toolCall: { name: 'read_file', id: 'tool-1', args: { Path: '/fixture.txt', extra: 'discard' } },
  }, { hot: false, stdout: '{"decision":"allow"}\n' });
  exactFile(f.run, 'events.jsonl', jsonl(activity('agy', 'pre_tool', { ...selectedTool, tool: 'read_file' })), f.outputs);
});

test('each registered health hook writes its event and wakes the local monitor', testOptions, async t => {
  async function verify(checkout) {
    const f = await fixture(t, checkout);
    const messages = [];
    const wakes = new EventEmitter();
    const server = net.createServer(socket => {
      let message = '';
      socket.setEncoding('utf8').on('data', data => { message += data; });
      socket.on('end', () => {
        messages.push(message);
        wakes.emit('message');
      });
    });
    t.after(() => server.close());
    server.listen(path.join(f.monitor, 'am.sock'));
    await once(server, 'listening');
    const expected = [];
    for (const [event, normalized] of Object.entries(healthEvents)) {
      await Promise.all([
        once(wakes, 'message', { signal: AbortSignal.timeout(15000) }),
        f.invoke(f.commands.health[event], healthPayload(event)),
      ]);
      expected.push({
        v: 1, session_group: 'fixture', run_id: 'run-1', schema_version: 1, event_id: '<uuid>', source: 'hook',
        runtime: 'claude', type: 'runtime_health', session_id: 'session-1', prompt_id: 'prompt-1',
        event: normalized, error: event === 'StopFailure' ? 'rate_limit' : null,
        received_at: now, ts: now, claude_pid: mainPid,
        ...(event === 'StopFailure' && { notice_match: { sourceId: 11, kind: 'quota' } }),
      });
      const raw = fs.readFileSync(path.join(f.run, 'events.jsonl'), 'utf8');
      assert.ok(raw.endsWith('\n'));
      // Normalize only the generated event_id, after verifying its format.
      const stable = raw.trimEnd().split('\n').map(line => {
        const record = JSON.parse(line);
        assert.match(record.event_id, uuid);
        return line.replace(`"event_id":"${record.event_id}"`, '"event_id":"<uuid>"') + '\n';
      }).join('');
      assert.equal(stable, expected.map(jsonl).join(''));
      assert.equal(messages.length, expected.length);
      const wake = JSON.parse(messages.at(-1));
      assert.match(wake.requestId, uuid);
      const stableWake = messages.at(-1).replace(`"requestId":"${wake.requestId}"`, '"requestId":"<uuid>"');
      assert.equal(stableWake, jsonl({ version: 1, type: 'health_events_ready', requestId: '<uuid>' }));
      f.outputs.push(stable, stableWake);
    }
    return f.outputs;
  }
  const current = await verify(head);
  if (baseline) assert.deepEqual(current, await verify(baseline));
});
