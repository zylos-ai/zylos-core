import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDreamModel } from '../dream-model.js';
import { UNSUPPORTED } from '../../../../cli/lib/runtime/contract.js';
import { getRuntime } from '../../../../cli/lib/runtime/index.js';
import { dreamSettingUpdate } from '../../../../cli/lib/dream-settings.js';
import { evaluateConfigUpdate } from '../../../../cli/lib/config-store.js';

// Exercises the real launcher and adapter with a stand-in runtime. Run for
// launch configuration or memory server binding changes; skip for memory content changes.
test('a saved dream model and effort reach only their own runtime launch, and unset restores the default', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dream-model-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.zylos'));
  fs.writeFileSync(path.join(root, '.env'), 'ZYLOS_CLEAN_ENV=false\n');
  // A runtime stand-in that records its arguments and answers in the shape each adapter reads back.
  const log = path.join(root, 'argv.jsonl'), program = path.join(root, 'runtime-cli');
  fs.writeFileSync(program, `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2);
if (JSON.stringify(args.slice(-3)) === '["mcp","list","--json"]') {
  process.stdout.write('[]');
  return;
}
process.stdin.resume();
process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
  const answer = args.indexOf('--output-last-message');
  if (answer >= 0) fs.writeFileSync(args[answer + 1], 'ok');
  if (args.some((arg, index) => arg === '--output-format' && args[index + 1] === 'json')) {
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok' }));
    return;
  }
  process.stdout.write(args.includes('stream-json') ? JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'ok' } }) : 'ok');
});
`, { mode: 0o755 });
  const saved = Object.fromEntries(['CLAUDE_BIN', 'CODEX_BIN', 'AGY_BIN'].map(name => [name, process.env[name]]));
  t.after(() => { for (const [name, value] of Object.entries(saved)) value === undefined ? delete process.env[name] : process.env[name] = value; });
  for (const name of Object.keys(saved)) process.env[name] = program;

  // Antigravity without a Gemini API key copies the native subscription credentials into the dream home.
  for (const file of (await import('../../../../cli/lib/runtime/agy/hooks.js')).agyCredentialPaths()) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}');
  }
  const runtimes = Object.fromEntries(await Promise.all(['claude', 'codex', 'agy'].map(async id => [id, await getRuntime(id)])));
  async function launchArgs(config, options = {}) {
    fs.writeFileSync(path.join(root, '.zylos/config.json'), JSON.stringify(config));
    fs.rmSync(log, { force: true });
    const model = await createDreamModel(root, JSON.parse(fs.readFileSync(path.join(root, '.zylos/config.json'), 'utf8')));
    assert.equal(await model({ stage: 'stage1', instructions: 'System prompt', input: 'Dream input', ...options }), 'ok');
    const [args] = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    return args;
  }
  async function launch(config) {
    const args = await launchArgs(config);
    const after = flag => args[args.indexOf(flag) + 1];
    return { claude: () => [after('--model'), after('--effort')],
      codex: () => [after('-m'), args.find(arg => arg.startsWith('model_reasoning_effort='))],
      agy: () => [after('--model')] }[config.runtime]();
  }
  const save = (config, id, kind, value) => evaluateConfigUpdate(config, dreamSettingUpdate(runtimes[id], kind, value, { config })).config;
  const defaults = { claude: ['claude-sonnet-5-5', 'medium'], codex: ['gpt-6.1-terra', 'model_reasoning_effort="medium"'], agy: ['gemini-helium-medium'] };
  for (const id of Object.keys(runtimes)) assert.deepEqual(await launch({ runtime: id }), defaults[id]);

  let config = save({ runtime: 'claude' }, 'claude', 'model', ' claude-opus-5-5 ');
  config = save(config, 'claude', 'effort', 'high');
  config = save(config, 'codex', 'effort', 'xhigh');
  config = save(config, 'agy', 'model', 'Gemini 4 Hydrogen (High)');
  assert.deepEqual(await launch(config), ['claude-opus-5-5', 'high']);
  assert.deepEqual(await launch({ ...config, runtime: 'codex' }), ['gpt-6.1-terra', 'model_reasoning_effort="xhigh"']);
  assert.deepEqual(await launch({ ...config, runtime: 'agy' }), ['Gemini 4 Hydrogen (High)']);
  // An effort another runtime accepts, and an effort on an opaque model, are refused.
  assert.throws(() => dreamSettingUpdate(runtimes.claude, 'effort', 'ultra'), { code: 'invalid_effort' });
  assert.throws(() => dreamSettingUpdate(runtimes.agy, 'effort', 'medium', { config }), { code: 'invalid_effort' });

  config = save(config, 'agy', 'model', 'gemini-helium-high');
  assert.deepEqual(await launch({ ...config, runtime: 'agy' }), ['gemini-helium-high']);
  config = save(config, 'agy', 'effort', null);
  assert.deepEqual(await launch({ ...config, runtime: 'agy' }), defaults.agy);

  config = save(config, 'claude', 'model', null);
  assert.deepEqual(await launch(config), ['claude-sonnet-5-5', 'high']);
  config = save(config, 'claude', 'effort', null);
  assert.deepEqual(await launch(config), defaults.claude);
  assert.deepEqual(await launch({ ...config, runtime: 'codex' }), ['gpt-6.1-terra', 'model_reasoning_effort="xhigh"']);

  const token = 'a1'.repeat(16);
  const args = await launchArgs(config, { stage: 'stage2', tools: true, token });
  const { mcpServers } = JSON.parse(args[args.indexOf('--mcp-config') + 1]);
  assert.equal(mcpServers.dream.env.ZYLOS_MEMORY_DREAM_TOKEN, token);
});

test('reports tool stats when the runtime does not support inspecting tool access', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dream-stats-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const program = path.join(root, 'runtime-cli');
  fs.writeFileSync(path.join(root, '.env'), `ZYLOS_TMUX_ENV=CLAUDE_BIN\nCLAUDE_BIN=${JSON.stringify(program)}\n`);
  fs.writeFileSync(program, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const { mcpServers } = JSON.parse(args[args.indexOf('--mcp-config') + 1]);
fs.writeFileSync(mcpServers.dream.env.ZYLOS_MEMORY_DREAM_TOOL_STATS, '12\\n');
process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok' }));
`, { mode: 0o755 });

  const errors = t.mock.method(console, 'error', () => {});
  const reports = [];
  const model = await createDreamModel(root, { runtime: 'claude' });
  assert.equal(await model({
    stage: 'stage2', instructions: 'System prompt', input: 'Dream input', tools: true,
    reportToolStats: stats => reports.push(stats),
  }), 'ok');
  assert.deepEqual(reports, [{ toolCalls: 1, toolResultBytes: 12, maxToolResultBytes: 12 }]);
  assert.deepEqual(errors.mock.calls.map(call => call.arguments), []);
  assert.equal((await getRuntime('claude')).dream.inspectToolAccess, UNSUPPORTED);
});

test('Codex dreaming records CLI usage before reading the independent answer file', async t => {
  const { legacyRunDir, RUN_FILES } = await import('../../../../cli/lib/session-group-paths.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dream-call-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const program = path.join(root, 'runtime-cli');
  const missing = path.join(root, 'missing-answer');
  fs.writeFileSync(path.join(root, '.env'), `ZYLOS_TMUX_ENV=CODEX_BIN\nCODEX_BIN=${JSON.stringify(program)}\n`);
  fs.writeFileSync(program, `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2);
if (args.slice(-3).join(' ') === 'mcp list --json') { process.stdout.write('[]'); return; }
process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write('{"type":"item.completed","text":"' + 'x'.repeat(100000) + '"}\\n');
  process.stdout.write('{"type":"turn.completed","usage":{"input_tokens":100,"output_tokens":5}}');
  if (!fs.existsSync(${JSON.stringify(missing)})) fs.writeFileSync(args[args.indexOf('--output-last-message') + 1], 'actual answer');
});
`, { mode: 0o755 });
  const model = await createDreamModel(root, { runtime: 'codex' });
  const invoke = () => model({ stage: 'stage1', instructions: 'fixture', input: 'fixture' });
  const log = path.join(legacyRunDir({ ZYLOS_DIR: root }), RUN_FILES.MODEL_CALLS);
  const entries = () => fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(await invoke(), 'actual answer');
  assert.equal(entries().length, 1);
  assert.deepEqual(entries()[0].entries[0].usage, { input_tokens: 100, output_tokens: 5 });
  fs.writeFileSync(missing, '');
  await assert.rejects(invoke(), { code: 'ENOENT' });
  assert.equal(entries().length, 2);
  fs.unlinkSync(missing);
  fs.renameSync(log, log + '.old');
  fs.mkdirSync(log);
  assert.equal(await invoke(), 'actual answer');
});

test('dream launcher classifies runtime failures and exposes only a redacted diagnostic', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dream-failure-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const executable = path.join(root, 'fixture-cli');
  const secret = 'fixture-private-value';
  const headerValue = 'fixture-header-value';
  fs.writeFileSync(path.join(root, '.env'), [
    'ZYLOS_CLEAN_ENV=false',
    'ZYLOS_TMUX_ENV=CLAUDE_BIN,CODEX_BIN,AGY_BIN,FIXTURE_SECRET,GEMINI_API_KEY,ANTHROPIC_CUSTOM_HEADERS',
    ...['CLAUDE_BIN', 'CODEX_BIN', 'AGY_BIN'].map(key => `${key}=${executable}`),
    `FIXTURE_SECRET=${secret}`, 'GEMINI_API_KEY=fixture-gemini-key',
    `ANTHROPIC_CUSTOM_HEADERS=cf-access-client-secret: ${headerValue}`,
  ].join('\n'));
  const codex = "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.";
  const fixtures = [
    ['claude', { type: 'result', subtype: 'success', is_error: true, api_error: 'prompt_too_long',
      terminal_reason: 'blocking_limit', result: 'Prompt is too long' }, 1, true, /Prompt is too long/],
    ['claude', { type: 'result', subtype: 'success', is_error: true, api_error_status: 400,
      terminal_reason: 'prompt_too_long', result: `too long ${secret} Bearer pretend-bearer ${headerValue} ` + 'x'.repeat(600),
      padding: 'y'.repeat(20 * 1024) }, 1, true, /too long \[redacted\] \[redacted\] \[redacted\]/],
    ['codex', { type: 'turn.failed', error: { message: codex } }, 1, true, /Codex ran out of room/],
    ['codex', { type: 'error', message: 'Network unavailable' }, 1, false, /Network unavailable/],
    ['agy', { event: 'result', result: { status: 'ERROR', error: 'Runtime refused the input' } }, 0, false, /Runtime refused the input/],
  ];
  for (const [runtime, output, exit, overflow, match] of fixtures) {
    fs.writeFileSync(executable, `#!${process.execPath}
      const args = process.argv.slice(2);
      if (args.slice(-3).join(' ') === 'mcp list --json') { process.stdout.write('[]'); return; }
      process.stdin.resume();
      process.stdin.on('end', () => {
        process.stdout.write(${JSON.stringify(JSON.stringify(output))});
        process.exitCode = ${exit};
      });
    `, { mode: 0o755 });
    const model = await createDreamModel(root, { runtime });
    await assert.rejects(model({ stage: 'stage2', instructions: 'Fixture system', input: 'Fixture input' }), failure => {
      assert.equal(failure.contextOverflow, overflow, runtime + ' ' + failure.message);
      assert.match(failure.message, match);
      if (exit) assert.match(failure.message, /^Dream model exited with 1: /);
      assert.ok(failure.message.length <= 500);
      assert.doesNotMatch(failure.message, /fixture-private-value|pretend-bearer|fixture-header-value/);
      assert.equal(Object.hasOwn(failure, 'stdout'), false);
      assert.equal(Object.hasOwn(failure, 'stderrTail'), false);
      return true;
    });
  }
});

test('dreaming prepares with the loaded credential and refuses unavailable credentials', async () => {
  const credential = { id: 'fixture' };
  const env = { FIXTURE: 'selected' };
  let available = true;
  let calls = 0;
  const modules = {
    'runtime/index.js': { getRuntime: async () => ({
      launch: {}, identity: { findExecutable: () => 'fixture' },
      dream: { prepare(options) {
        assert.equal(options.credential, credential);
        assert.equal(options.env, env);
        return { env };
      } },
    }) },
    'runtime/session-command.js': {
      backgroundCredential() {
        if (!available) throw new Error('Credential unavailable');
        return credential;
      },
      launchEnvironment(_root, _env, options) {
        assert.equal(options.credential, credential);
        return env;
      },
    },
    'dream-settings.js': { dreamSettings: () => ({ model: 'test' }) },
    'model-call-usage.js': { recordCallUsage() {} },
    'runtime/run-model.js': { async runModel(_command, invocation) {
      calls++;
      assert.equal(invocation.env, env);
      return 'answer';
    } },
  };
  const create = () => createDreamModel(process.env.ZYLOS_DIR, { runtime: 'fixture' }, { loadCore: async name => modules[name] });
  const model = await create();
  assert.equal(await model({ stage: 'stage1', instructions: '', input: '' }), 'answer');
  available = false;
  await assert.rejects(create(), /Credential unavailable/);
  assert.equal(calls, 1);
});
