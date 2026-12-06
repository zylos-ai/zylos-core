import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { hooks, syncAgyConfig, agyConfigurationPaths } from '../cli/lib/runtime/agy/hooks.js';
import { handleHookActivity } from '../skills/activity-monitor/scripts/hook-activity.js';
import { CoreLogImporter } from '../skills/dashboard/src/lib/core-log-importer.js';
import { Store } from '../skills/dashboard/src/lib/store.js';
import { buildSteps } from '../skills/dashboard/src/lib/chat/activity.js';

const samples = new URL('../cli/lib/runtime/__tests__/samples/agy/hooks/', import.meta.url);
const recorded = name => JSON.parse(fs.readFileSync(new URL(`${name}.json`, samples), 'utf8'));
const withTool = (native, name, args, id = native.toolCall.id) => ({ ...native, toolCall: { id, name, args } });

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tool-activity-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const zylosDir = path.join(home, 'zylos');
  fs.mkdirSync(zylosDir);
  return { home, zylosDir, env: { ZYLOS_DIR: zylosDir, ZYLOS_RUN_ID: 'run', ZYLOS_SESSION_GROUP: 'activity',
    ZYLOS_MODEL_CONFIG: '{"runtime":"agy"}' } };
}

test('Antigravity records exactly the tool calls its activity hooks select', t => {
  const f = fixture(t);
  syncAgyConfig({ zylosDir: f.zylosDir, home: f.home, apiKey: 'fixture-key' });
  const config = JSON.parse(fs.readFileSync(agyConfigurationPaths(f.home).hooks, 'utf8')).zylos;
  const matcher = event => new RegExp(config[event].find(group => group.hooks[0].command.endsWith(`agy-hooks.js' ${event}`)).matcher);
  const pre = recorded('pre-tool-use');
  for (const name of ['run_command', 'read_file', 'edit_file', 'write_file', 'search_web',
    'ask_question', 'manage_task', 'invoke_subagent', 'call_mcp_tool', 'finish']) {
    for (const event of ['PreToolUse', 'PostToolUse']) {
      const record = hooks.normalize(withTool({ ...pre, hookEventName: event }, name, {}), event);
      assert.equal(record !== null, matcher(event).test(name), `${event} ${name}`);
      if (record) assert.equal(record.tool_name, name);
    }
  }
});

test('an Antigravity tool call becomes one readable step that ends with its outcome, never showing its content', async t => {
  const f = fixture(t);
  const store = new Store(':memory:');
  t.after(() => store.close());
  const importer = new CoreLogImporter({ store, zylosDir: f.zylosDir, redactor: {} });
  const pre = recorded('pre-tool-use'), post = recorded('post-tool-use-nonzero-exit');
  const calls = [
    ['run_command', post.toolCall.args, ''],
    ['read_file', { Path: path.join(f.zylosDir, '.claude/skills/comm-bridge/SKILL.md'), StartLine: 1 }, ''],
    ['edit_file', { TargetFile: path.join(f.zylosDir, 'workspace/app/src/main.js'), ReplacementContent: 'private edit' }, 'exit status 1'],
    ['write_file', { TargetFile: '/srv/notes/plan.md', CodeContent: 'private text', Overwrite: true }, ''],
    ['search_web', { query: 'node test runner', domain: 'nodejs.org' }, ''],
  ];
  const events = [];
  for (const [index, [name, args, error]] of calls.entries()) {
    const id = `call-${index}`;
    for (const [native, event, offset] of [[pre, 'PreToolUse', 0], [{ ...post, error }, 'PostToolUse', 1]]) {
      const normalized = hooks.normalize(withTool(native, name, args, id), event);
      const record = await handleHookActivity(normalized, { env: f.env, nowMs: Date.UTC(2026, 0, 1) + index * 10_000 + offset * 1000 });
      assert.ok(!JSON.stringify(record).includes('private'), `${name} record`);
      const { event: row } = await importer.normalize(JSON.stringify(record), 'events:activity', `${id}-${event}`);
      events.push({ type: row.event_type, at: Date.parse(row.timestamp), runtime: row.runtime, session: row.session_id,
        run: row.run_id, summary: row.summary, meta: row.metadata });
    }
  }
  const { steps } = buildSteps(events, { now: Date.UTC(2026, 0, 1, 0, 5) });
  assert.deepEqual(steps.map(({ label, status }) => ({ label, status })), [
    { label: { key: 'runCommand' }, status: 'done' },
    { label: { key: 'skill', arg: 'comm-bridge' }, status: 'done' },
    { label: { key: 'edit', arg: 'app/src/main.js' }, status: 'failed' },
    { label: { key: 'write', arg: 'plan.md' }, status: 'done' },
    { label: { key: 'search', arg: '"node test runner"' }, status: 'done' },
  ]);
  assert.ok(!JSON.stringify(events).includes('private'));
});
