import { UNSUPPORTED } from '../contract.js';

export const dream = Object.freeze({
  decodeOutput(stdout) {
    const output = JSON.parse(stdout);
    if (output?.type !== 'result' || output.subtype !== 'success' || output.is_error !== false) {
      throw new Error('Claude did not return a successful dream model result');
    }
    if (output.structured_output !== undefined) return JSON.stringify(output.structured_output);
    if (typeof output.result === 'string') return output.result;
    throw new Error('Claude did not return dream model output');
  },
  inspectToolAccess: UNSUPPORTED,
  defaultModel: 'claude-sonnet-5-5',
  defaultEffort: 'medium',
  fallbackEfforts: UNSUPPORTED,
  normalizeModel: UNSUPPORTED,
  prepare({ instructions, input, tools, env, server, serverEnv, schema, model, effort }) {
    const childEnv = { ...env, DISABLE_AUTOUPDATER: '1', FORCE_PROMPT_CACHING_5M: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
    const args = ['--print', '--model', model, '--effort', effort,
      '--setting-sources', '', '--system-prompt', instructions, '--no-session-persistence',
      '--tools', '', '--strict-mcp-config', '--output-format', 'json'];
    if (schema) args.push('--json-schema', JSON.stringify(schema));
    if (tools) {
      const mcpServers = { dream: { command: process.execPath, args: [server], env: serverEnv } };
      args.push('--mcp-config', JSON.stringify({ mcpServers }), '--allowedTools',
        'mcp__dream__read_memory,mcp__dream__grep_memory,mcp__dream__glob_memory,mcp__dream__edit_memory');
    }
    return { args, env: childEnv, stdin: input };
  },
});
