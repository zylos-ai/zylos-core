import fs from 'node:fs';
import path from 'node:path';
import { UNSUPPORTED } from '../contract.js';
import { runtimeExecutable } from '../session-command.js';
import { runModel } from '../run-model.js';
import { codexCredentialArgs } from './credentials.js';

const DREAM_DISABLED_FEATURE_ARGS = [
  '--disable', 'shell_tool', '--disable', 'unified_exec', '--disable', 'hooks',
  '--disable', 'apps', '--disable', 'multi_agent', '--disable', 'plugins',
];

async function listMcpServerNames(env, cwd, signal) {
  let output;
  try {
    output = await runModel(runtimeExecutable('codex', env),
      { args: [...DREAM_DISABLED_FEATURE_ARGS, 'mcp', 'list', '--json'], env },
      { cwd, timeout: 20_000, signal, outputLimit: 1024 * 1024, label: 'Codex MCP list' });
  } catch (error) {
    throw new Error('Codex MCP list query failed', { cause: error });
  }

  let servers;
  try {
    servers = JSON.parse(output);
  } catch {
    throw new Error('Codex MCP list query failed: invalid JSON');
  }
  if (!Array.isArray(servers)) throw new Error('Codex MCP list query failed: expected an array');
  const names = new Set();
  for (const server of servers) {
    const name = server?.name;
    if (typeof name !== 'string' || !name) {
      throw new Error('Codex MCP list query failed: invalid server name');
    }
    names.add(name);
  }
  return names;
}

export const dream = Object.freeze({
  decodeOutput: UNSUPPORTED,
  describeFailure({ stdout }) {
    // codex-rs/protocol/src/error.rs at rust-v0.180.0.
    const overflow = "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.";
    let reason;
    for (const line of stdout.split('\n')) {
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      const message = event?.type === 'turn.failed' ? event.error?.message
        : event?.type === 'error' ? event.message : undefined;
      if (message === overflow) return { reason: message, contextOverflow: true };
      if (typeof message === 'string' && message) reason = message;
    }
    return { reason };
  },
  decodeUsage(stdout, model) {
    if (!stdout.trim()) return null;
    const completed = stdout.trim().split('\n').map(line => JSON.parse(line)).at(-1);
    const usage = completed?.type === 'turn.completed' && completed.usage;
    if (!usage || typeof usage !== 'object') return null;
    const fields = ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens',
      'output_tokens', 'reasoning_output_tokens'];
    const projected = Object.fromEntries(fields.filter(key => Number.isSafeInteger(usage[key]) && usage[key] >= 0)
      .map(key => [key, usage[key]]));
    return [{ model, usage: projected }];
  },
  inspectToolAccess: UNSUPPORTED,
  defaultModel: 'gpt-6.1-terra',
  defaultEffort: 'medium',
  fallbackEfforts: UNSUPPORTED,
  normalizeModel: UNSUPPORTED,
  async prepare({ instructions, input, tools, cwd, env, server, serverEnv, schema, model, effort, signal, credential }) {
    const serverNames = await listMcpServerNames(env, cwd, signal);
    const answer = path.join(cwd, 'answer.json');
    const args = ['-a', 'never', ...codexCredentialArgs(credential), 'exec', '-m', model,
      ...(effort === undefined ? [] : ['-c', `model_reasoning_effort=${JSON.stringify(effort)}`]),
      '--sandbox', 'read-only', '--ignore-rules', '--skip-git-repo-check',
      '--ephemeral', ...DREAM_DISABLED_FEATURE_ARGS, '-c', 'web_search="disabled"',
      '-c', 'notify=[]', '-c', `developer_instructions=${JSON.stringify(instructions)}`,
      '--output-last-message', answer];
    if (schema) {
      const file = path.join(cwd, 'output-schema.json');
      fs.writeFileSync(file, JSON.stringify(schema), { mode: 0o600 });
      args.push('--output-schema', file);
    }
    if (serverNames.size > 0) {
      // Quoted TOML keys preserve names that Codex would split in a dotted CLI key.
      const disabled = [...serverNames].map(name => {
        const key = JSON.stringify(name).replaceAll('\x7f', '\\u007F');
        return `${key}={enabled=false}`;
      });
      args.push('-c', `mcp_servers={${disabled.join(',')}}`);
    }
    if (tools) {
      let name = 'dream';
      for (let suffix = 1; serverNames.has(name); suffix++) name = `dream-${suffix}`;
      const key = `mcp_servers.${name}`;
      args.push('-c', `${key}.command=${JSON.stringify(process.execPath)}`,
        '-c', `${key}.args=${JSON.stringify([server])}`,
        '-c', `${key}.default_tools_approval_mode="approve"`);
      for (const [envKey, value] of Object.entries(serverEnv)) {
        args.push('-c', `${key}.env.${envKey}=${JSON.stringify(value)}`);
      }
      args.push('-c', `${key}.enabled=true`);
    }
    // Large prompts exceed the OS per-argument limit. Write once and close stdin.
    return { args: [...args, '--json', '-'], env, stdin: input, answer,
      stdoutLinePrefix: '{"type":"turn.completed"',
      stdoutFailureLinePrefixes: ['{"type":"turn.failed"', '{"type":"error"'] };
  },
});
