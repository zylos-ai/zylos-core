import { loadCoreModule } from '../../activity-monitor/scripts/core-modules.js';

const { runDirFromEnv } = await loadCoreModule('session-group-paths.js');
const { context } = await loadCoreModule('runtime/claude/context.js');
const sample = context.readUsageSample(runDirFromEnv());
const runId = process.env.ZYLOS_RUN_ID;
const value = !sample.error && (!runId || sample.identity.runId === runId) ? sample.value : null;
const { usedPercent, usedTokens, contextWindow } = context.usageFacts(value);

console.log(JSON.stringify({
  modelWindowUsedPercent: usedPercent,
  modelWindowRemainingPercent: usedPercent === null ? null : Math.max(0, 100 - usedPercent),
  inputTokens: usedTokens,
  outputTokens: value?.context_window?.total_output_tokens ?? null,
  modelWindowTokens: contextWindow,
  sessionCostUsd: value?.cost?.total_cost_usd ?? null,
  model: value?.model?.display_name ?? value?.model?.id ?? null,
}));
