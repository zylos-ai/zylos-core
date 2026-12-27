import { UNSUPPORTED } from '../contract.js';

function parseResult(stdout) {
  const output = JSON.parse(stdout);
  if (output?.type !== 'result' || output.subtype !== 'success' || output.is_error !== false) {
    throw new Error('Claude did not return a successful dream model result');
  }
  return output;
}

function projectUsage(usage) {
  const fields = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];
  const projected = Object.fromEntries(fields.filter(key => Number.isSafeInteger(usage[key]) && usage[key] >= 0)
    .map(key => [key, usage[key]]));
  if (usage.cache_creation && typeof usage.cache_creation === 'object') {
    const ttlFields = ['ephemeral_5m_input_tokens', 'ephemeral_1h_input_tokens'];
    const ttl = Object.fromEntries(ttlFields.filter(key =>
      Number.isSafeInteger(usage.cache_creation[key]) && usage.cache_creation[key] >= 0)
      .map(key => [key, usage.cache_creation[key]]));
    if (Object.keys(ttl).length) projected.cache_creation = ttl;
  }
  if (['standard', 'fast'].includes(usage.speed)) projected.speed = usage.speed;
  if (['standard', 'priority', 'fast'].includes(usage.service_tier)) projected.service_tier = usage.service_tier;
  return projected;
}

export const dream = Object.freeze({
  describeFailure({ stdout }) {
    let result;
    try { result = JSON.parse(stdout); } catch { return {}; }
    if (result?.is_error !== true) return {};
    return {
      reason: typeof result.result === 'string' ? result.result : undefined,
      contextOverflow: result.api_error === 'prompt_too_long' ||
        (result.terminal_reason === 'prompt_too_long' && result.api_error_status === 400),
    };
  },
  decodeOutput(stdout) {
    const output = parseResult(stdout);
    if (output.structured_output !== undefined) return JSON.stringify(output.structured_output);
    if (typeof output.result === 'string') return output.result;
    throw new Error('Claude did not return dream model output');
  },
  decodeUsage(stdout, model) {
    const { usage, modelUsage } = parseResult(stdout);
    const models = Object.entries(modelUsage || {});
    if (models.length) return models.map(([id, value]) => ({
      model: id,
      usage: projectUsage({
        input_tokens: value.inputTokens,
        output_tokens: value.outputTokens,
        cache_read_input_tokens: value.cacheReadInputTokens,
        cache_creation_input_tokens: value.cacheCreationInputTokens,
        cache_creation: {
          ephemeral_5m_input_tokens: value.cacheCreationEphemeral5mInputTokens,
          ephemeral_1h_input_tokens: value.cacheCreationEphemeral1hInputTokens,
        },
        speed: usage?.speed,
        service_tier: usage?.service_tier,
      }),
    }));
    return usage && typeof usage === 'object' ? [{ model, usage: projectUsage(usage) }] : null;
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
