import { loadCoreModule } from '../../activity-monitor/scripts/core-modules.js';

const { runDirFromEnv } = await loadCoreModule('session-group-paths.js');
const { getRuntime, DEFAULT_RUNTIME } = await loadCoreModule('runtime/index.js');

let runtime;
try { runtime = JSON.parse(process.env.ZYLOS_MODEL_CONFIG || '{}')?.runtime; } catch { /* Fall back to instance config. */ }
if (!runtime) {
  const { readZylosConfigStrict } = await loadCoreModule('config.js');
  const config = readZylosConfigStrict();
  runtime = config.state === 'ok' ? config.config.runtime : null;
}
const { context } = await getRuntime(runtime || DEFAULT_RUNTIME);
const sample = context.readUsageSample(runDirFromEnv());
const runId = process.env.ZYLOS_RUN_ID;
const value = !sample.error && (!runId || sample.identity.runId === runId) ? sample.value : null;
const { usedPercent = null, usedTokens = null, contextWindow = null, model = null } = context.usageFacts(value);

console.log(JSON.stringify({
  modelWindowUsedPercent: usedPercent,
  modelWindowRemainingPercent: usedPercent === null ? null : Math.max(0, 100 - usedPercent),
  inputTokens: usedTokens,
  modelWindowTokens: contextWindow,
  model,
}));
