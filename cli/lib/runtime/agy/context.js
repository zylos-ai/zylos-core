import { modelEntry } from '../../model-catalog.js';
import path from 'node:path';
import { compareSemver, parseSemver } from '../../semver.js';
import { readJsonSample } from '../../session-usage-reader.js';
import { UNSUPPORTED } from '../contract.js';
import { modelConfig, observedModelId, splitModel } from './models.js';
import { decodeOrchestrator, orchestratorPreset } from './orchestrator.js';
import { normalizeQuotaBuckets } from './usage.js';

const standardModelId = model => splitModel(observedModelId(model)).model;
const positive = value => Number.isFinite(value) && value > 0 ? value : null;
const defined = object => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
const compactionPercentVersion = parseSemver('1.5.30');

function compactionTriggerTokens(value) {
  const version = parseSemver(value?.version ?? value?.cliVersion);
  if (!version || compareSemver(version, compactionPercentVersion) < 0) return null;

  const { context_window_size: window, total_input_tokens: tokens, used_percentage: percent } = value?.context_window ?? {};
  const contextWindow = positive(window);
  if (contextWindow === null || positive(tokens) === null || positive(percent) === null || percent > 100) return null;
  return Math.min(contextWindow, tokens * 100 / percent);
}

export const context = Object.freeze({
  readUsageSample: ({ dir, fileCache }) => readJsonSample(path.join(dir, 'statusline.json'), 'usage', fileCache),
  usageSampleExpires: false,
  usageFacts(value) {
    const { context_window_size: window, total_input_tokens: tokens, used_percentage: percent } = value?.context_window ?? {};
    const contextWindow = positive(window);
    const usedTokens = Number.isFinite(tokens) && tokens >= 0 ? tokens : null;
    return {
      model: value?.model?.id ?? value?.model,
      contextWindow,
      usedPercent: contextWindow !== null && usedTokens !== null ? usedTokens * 100 / contextWindow : percent,
      usedTokens,
      effort: value?.model?.effort,
      version: value?.version ?? value?.cliVersion,
    };
  },
  exactUsageWindow: false,
  compactionTriggerTokens,
  contextWindowFor: model => {
    try {
      if (decodeOrchestrator(model)) return modelEntry('agy', orchestratorPreset)?.contextWindow ?? null;
    } catch {
      return null;
    }
    return modelEntry('agy', standardModelId(model))?.contextWindow ?? null;
  },
  readModelWindows: UNSUPPORTED,
  thresholdKeys: Object.freeze({
    key(model) {
      try {
        if (decodeOrchestrator(model)) return orchestratorPreset;
      } catch {
        // Keep the ordinary key for malformed model strings.
      }
      return standardModelId(model);
    },
    alias: () => null,
    isAlias: () => false,
  }),
  readDefaultModel: ({ zylosDir }) => modelConfig.read(zylosDir).model,
  statusLine: Object.freeze({
    normalize(sample) {
      const { context_window: window, model, version, cliVersion, agent_state, task_count, subagents } = sample;
      return defined({
        session_id: sample.conversation_id ?? sample.conversationId ?? sample.session_id,
        model: typeof model === 'string' ? model : model && defined({ id: model.id, effort: model.effort }),
        context_window: window && defined({
          context_window_size: window.context_window_size,
          total_input_tokens: window.total_input_tokens,
          used_percentage: window.used_percentage,
        }),
        version: version ?? cliVersion,
        agent_state,
        task_count,
        subagents: Array.isArray(subagents) ? subagents.map(agent => defined({ status: agent?.status })) : undefined,
        quota: normalizeQuotaBuckets(sample.quota),
      });
    },
  }),
});
