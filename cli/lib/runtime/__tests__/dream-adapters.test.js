import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { getRuntime } from '../index.js';
import { agyConfigurationPaths, agyCredentialPaths } from '../agy/hooks.js';
import { dreamSettings } from '../../dream-settings.js';
import { DREAM_RESULT_SCHEMAS, parseDreamResult } from '../../../../skills/zylos-memory/scripts/dream-results.js';

test('dream runtime adapters select their default model and medium effort with an isolated tool configuration', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dream-adapters-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const model = {
    claude: ['claude-sonnet-5-5', 'medium'],
    codex: ['gpt-6.1-terra', 'model_reasoning_effort="medium"'],
    agy: ['gemini-helium-medium'],
  };
  for (const [id, expected] of Object.entries(model)) {
    const runtime = await getRuntime(id);
    const cwd = path.join(root, id);
    fs.mkdirSync(cwd);
    const input = id === 'agy' ? 'Dream input\n'.repeat(14_000) + 'End of input' : 'Dream input';
    const options = { cwd, root, env: {}, server: '/private/memory-mcp-server.js',
      serverEnv: { ZYLOS_MEMORY_DREAM_ROOT: root }, instructions: 'System prompt', input, tools: true,
      schema: DREAM_RESULT_SCHEMAS.stage2 };
    if (id === 'codex') {
      options.env = {
        HOME: process.env.HOME,
        ZYLOS_DIR: process.env.ZYLOS_DIR,
        CODEX_BIN: fileURLToPath(new URL('./fixtures/dream-codex-mcp-list.sh', import.meta.url)),
        TEST_CODEX_MCP_LIST: JSON.stringify([
          { name: 'user.mcp', enabled: true },
          { name: 'user mcp', enabled: true },
          { name: 'dream', enabled: false },
        ]),
      };
    }
    if (id === 'agy') options.env = { GEMINI_API_KEY: 'fixture-key' };
    const { model: dreamModel, effort } = dreamSettings({}, runtime);
    options.model = dreamModel; options.effort = effort;
    const prepared = await runtime.dream.prepare(options);
    if (id !== 'agy') assert.equal(prepared.stdin, input);
    for (const arg of expected) assert.ok(prepared.args.includes(arg), id);
    switch (id) {
      case 'claude': {
        assert.equal(prepared.env.FORCE_PROMPT_CACHING_5M, '1');
        assert.ok(prepared.args.includes('--strict-mcp-config'));
        assert.equal(prepared.args[prepared.args.indexOf('--tools') + 1], '');
        assert.ok(prepared.args.includes('--mcp-config'));
        const extraction = await runtime.dream.prepare({ ...options, tools: false, schema: DREAM_RESULT_SCHEMAS.stage1 });
        assert.ok(!extraction.args.includes('--mcp-config'));
        for (const [call, stage] of [[extraction, 'stage1'], [prepared, 'stage2']]) {
          assert.equal(call.args[call.args.indexOf('--output-format') + 1], 'json');
          assert.deepEqual(JSON.parse(call.args[call.args.indexOf('--json-schema') + 1]), DREAM_RESULT_SCHEMAS[stage]);
        }
        const withoutSchema = await runtime.dream.prepare({ ...options, schema: undefined });
        assert.ok(!withoutSchema.args.includes('--json-schema'));
        assert.equal(withoutSchema.args[withoutSchema.args.indexOf('--output-format') + 1], 'json');
        break;
      }
      case 'codex':
        assert.ok(!prepared.args.includes('--ignore-user-config'));
        for (const flag of ['--ignore-rules', '--ephemeral']) assert.ok(prepared.args.includes(flag), flag);
        for (const [flag, value] of [
          ['-a', 'never'],
          ['-m', dreamModel],
          ['-c', `model_reasoning_effort=${JSON.stringify(effort)}`],
          ['--sandbox', 'read-only'],
          ['--disable', 'shell_tool'],
          ['--disable', 'unified_exec'],
          ['--disable', 'hooks'],
          ['--disable', 'apps'],
          ['--disable', 'multi_agent'],
          ['--disable', 'plugins'],
          ['-c', 'web_search="disabled"'],
          ['-c', 'notify=[]'],
          ['-c', 'developer_instructions="System prompt"'],
          ['-c', 'mcp_servers={"user.mcp"={enabled=false},"user mcp"={enabled=false},"dream"={enabled=false}}'],
          ['-c', 'mcp_servers.dream-1.default_tools_approval_mode="approve"'],
          ['--output-last-message', prepared.answer],
          ['--output-schema', path.join(cwd, 'output-schema.json')],
        ]) {
          assert.ok(prepared.args.some((arg, index) => arg === flag && prepared.args[index + 1] === value),
            `Missing Codex dream argument: ${flag} ${value}`);
        }
        assert.deepEqual(prepared.args.slice(-4), ['-c', 'mcp_servers.dream-1.enabled=true', '--json', '-']);
        assert.equal(prepared.stdoutLinePrefix, '{"type":"turn.completed"');
        assert.ok(!prepared.args.some(arg => arg.startsWith('mcp_servers.dream.command=')));
        break;
      case 'agy': {
        assert.equal(prepared.args[prepared.args.indexOf('--model') + 1], 'gemini-helium-medium');
        for (const [model, effort, expectedId] of [
          ['gemini-helium', 'high', 'gemini-helium-high'],
          ['gemini-pro-orchestrator', null, 'gemini-pro-orchestrator'],
          ['custom-high', null, 'custom-high'],
        ]) {
          const call = await runtime.dream.prepare({ ...options, model, effort });
          assert.equal(call.args[call.args.indexOf('--model') + 1], expectedId);
        }
        const config = agyConfigurationPaths(prepared.env.HOME);
        const hooks = JSON.parse(fs.readFileSync(config.hooks, 'utf8'));
        assert.equal(hooks.dreaming.PreToolUse[0].matcher, '.*');
        assert.ok(prepared.args.includes('--sandbox'));
        assert.equal(prepared.args[prepared.args.indexOf('--output-format') + 1], 'stream-json');
        assert.deepEqual(prepared.args.slice(-4), ['--input-format', 'stream-json', '-p', '']);
        assert.equal(prepared.stdin.split('\n').length, 2);
        assert.deepEqual(JSON.parse(prepared.stdin), { event: 'user', message: { role: 'user', content: input } });
        const settings = call => JSON.parse(call.args[call.args.indexOf('--settings') + 1]);
        assert.deepEqual(settings(prepared).permissions, { allow: ['mcp(dream/*)'] });
        assert.equal(settings(prepared).userDataCollectionForceDisabled, undefined);
        assert.equal(settings(prepared).modelProvider, 'gemini');
        const extraction = await runtime.dream.prepare({ ...options, tools: false });
        assert.equal(settings(extraction).permissions, undefined);
        assert.deepEqual(JSON.parse(fs.readFileSync(config.mcp, 'utf8')), { mcpServers: {} });
        assert.ok(prepared.args.includes('--json-schema'));
        const stdout = name => fs.readFileSync(new URL(`./fixtures/agy-dream-stream-${name}.ndjson`, import.meta.url), 'utf8');
        assert.deepEqual(JSON.parse(runtime.dream.decodeOutput(stdout('success'))), {
          codeword: 'PELICAN-77', steps: ['<model text redacted>'],
        });
        assert.throws(() => runtime.dream.decodeOutput(stdout('error')), /successful dream model result/);
        assert.equal(prepared.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
        break;
      }
    }
  }
});

test('Antigravity dreaming isolates both subscription credentials from the live home', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-dream-home-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'source');
  const cwd = path.join(root, 'scratch');
  fs.mkdirSync(cwd);
  const source = agyCredentialPaths(home);
  for (const [index, file] of source.entries()) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `fixture-${index}`);
  }
  const { dream } = await getRuntime('agy');
  const prepared = dream.prepare({ cwd, env: { HOME: home }, model: dream.defaultModel,
    instructions: 'System prompt', input: 'Dream input' });
  const settings = JSON.parse(prepared.args[prepared.args.indexOf('--settings') + 1]);
  assert.equal(Object.hasOwn(settings, 'modelProvider'), false);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(agyConfigurationPaths(prepared.env.HOME).settings, 'utf8')), 'modelProvider'), false);
  for (const [index, copy] of agyCredentialPaths(prepared.env.HOME).entries()) {
    assert.notEqual(copy, source[index]);
    assert.equal(fs.statSync(copy).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(copy, 'utf8'), `fixture-${index}`);
    fs.writeFileSync(copy, 'refreshed');
    assert.equal(fs.readFileSync(source[index], 'utf8'), `fixture-${index}`);
  }
});

test('Claude decodes successful dream output for validation and rejects CLI errors', async () => {
  const runtime = await getRuntime('claude');
  const { decodeOutput } = runtime.dream;
  const stdout = name => fs.readFileSync(new URL(`./fixtures/claude-dream-${name}.json`, import.meta.url), 'utf8');
  const success = stdout('success');
  const groups = [{ group: 'origin', ids: [42] }];
  assert.deepEqual(parseDreamResult('stage1', decodeOutput(success), groups), {
    groups: [{ group: 'origin', summary: 'The deployment passed its smoke check.', items: [] }],
  });
  const plain = JSON.parse(success);
  delete plain.structured_output;
  assert.equal(decodeOutput(JSON.stringify(plain)), plain.result);
  assert.throws(() => decodeOutput(stdout('error')), error => error.constructor === Error);
});

test('Antigravity restricts memory tools and their descriptions to memory mode', () => {
  const guard = fileURLToPath(new URL('../agy/dream-tool-guard.js', import.meta.url));
  const useMemory = (server, tool) => ({ name: 'call_mcp_tool', args: { ServerName: server, ToolName: tool } });
  const descriptions = '/private/home/.gemini/antigravity-cli/mcp/dream';
  const decide = (toolCall, memory) => JSON.parse(execFileSync(process.execPath, [guard, ...(memory ? ['memory', descriptions] : [])], {
    input: JSON.stringify({ toolCall }), encoding: 'utf8', timeout: 2000,
  })).decision;

  assert.equal(decide({ name: 'finish' }, false), 'allow');
  assert.equal(decide({ name: 'finish' }, true), 'allow');
  assert.equal(decide(useMemory('dream', 'edit_memory'), true), 'allow');
  assert.equal(decide(useMemory('dream', 'edit_memory'), false), 'deny');
  assert.equal(decide(useMemory('other', 'edit_memory'), true), 'deny');
  assert.equal(decide(useMemory('dream', 'other'), true), 'deny');
  const readFile = file => ({ name: 'read_file', args: { Path: file } });
  assert.equal(decide(readFile(`${descriptions}/edit_memory.json`), true), 'allow');
  assert.equal(decide(readFile(`${descriptions}/edit_memory.json`), false), 'deny');
  assert.equal(decide(readFile(`${descriptions}/other.json`), true), 'deny');
  assert.equal(decide(readFile(`${descriptions}/../edit_memory.json`), true), 'deny');
  assert.equal(decide({ name: 'write_file' }, true), 'deny');
  assert.equal(decide({ name: 'run_command' }, true), 'deny');
});

test('Antigravity reads only its current memory conversation’s spilled step output', t => {
  const guard = fileURLToPath(new URL('../agy/dream-tool-guard.js', import.meta.url));
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dream-output-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const brain = path.join(root, 'home', '.gemini', 'antigravity-cli', 'brain');
  const conversationId = 'f96e64e8-de70-450b-b56e-ba6242f99faf';
  const otherId = '7f1cb815-f1aa-43b4-bb58-93a1c07c814f';
  const artifactDirectoryPath = path.join(brain, conversationId);
  const steps = directory => path.join(directory, '.system_generated', 'steps');
  const stepOutput = (directory, step) => path.join(steps(directory), step, 'output.txt');
  const output = stepOutput(artifactDirectoryPath, '12');
  const otherOutput = stepOutput(path.join(brain, otherId), '12');
  const linkedOutput = stepOutput(artifactDirectoryPath, '13');
  for (const file of [output, otherOutput, linkedOutput]) fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const file of [output, otherOutput]) fs.writeFileSync(file, 'result');
  fs.symlinkSync(otherOutput, linkedOutput);
  fs.symlinkSync(path.dirname(otherOutput), path.dirname(stepOutput(artifactDirectoryPath, '14')));

  const decide = (file, { memory = true, artifact = artifactDirectoryPath } = {}) => {
    const toolCall = { name: 'read_file', args: { Path: file, StartLine: 1, EndLine: 2 } };
    const args = memory ? [guard, 'memory', path.join(root, 'descriptions'), brain] : [guard];
    return JSON.parse(execFileSync(process.execPath, args, {
      input: JSON.stringify({ conversationId, artifactDirectoryPath: artifact, toolCall }),
      encoding: 'utf8', timeout: 2000,
    })).decision;
  };

  assert.equal(decide(output), 'allow');
  assert.equal(decide(output, { memory: false }), 'deny');
  assert.equal(decide(otherOutput, { artifact: path.join(brain, otherId) }), 'deny');
  assert.equal(decide(steps(artifactDirectoryPath)), 'deny');
  assert.equal(decide(`${path.dirname(output)}/../12/output.txt`), 'deny');
  assert.equal(decide(linkedOutput), 'deny');
  assert.equal(decide(stepOutput(artifactDirectoryPath, '14')), 'deny');
});
