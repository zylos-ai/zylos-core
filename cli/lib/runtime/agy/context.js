import path from 'node:path';
import { readJsonSample } from '../../session-usage-reader.js';
import { UNSUPPORTED } from '../contract.js';
import { modelConfig, observedModelId, splitModel } from './models.js';
import { normalizeQuotaBuckets } from './usage.js';

const positive = value => Number.isFinite(value) && value > 0 ? value : null;
const defined = object => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));

export const context = Object.freeze({
  readUsageSample: ({ dir }) => readJsonSample(path.join(dir, 'statusline.json'), 'usage'),
  usageSampleExpires: false,
  usageFacts: value => ({
    model: value?.model?.id ?? value?.model,
    contextWindow: positive(value?.context_window?.context_window_size),
    usedPercent: value?.context_window?.used_percentage,
    usedTokens: null,
    effort: value?.model?.effort,
    version: value?.version ?? value?.cliVersion,
  }),
  contextWindowFor: () => null,
  readModelWindows: UNSUPPORTED,
  thresholdKeys: Object.freeze({
    key: model => splitModel(observedModelId(model)).model,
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
        context_window: window && defined({ context_window_size: window.context_window_size, used_percentage: window.used_percentage }),
        version: version ?? cliVersion,
        agent_state,
        task_count,
        subagents: Array.isArray(subagents) ? subagents.map(agent => defined({ status: agent?.status })) : undefined,
        quota: normalizeQuotaBuckets(sample.quota),
      });
    },
  }),
});
