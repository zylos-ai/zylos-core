import { normalizeQuotaBuckets } from './usage.js';
import { HEALTH_NOTICE_RULES } from '../shared/health-notice-rules.js';

/**
 * Native tools whose start and end become activity steps, each with the arguments kept from its call. Names and
 * argument keys are those of the native CLI (1.5.25): its built-in tool set and argument schemas, and its own
 * transcript labels, which name a file tool's target from Path, AbsolutePath or TargetFile. Only what a step shows
 * is kept: the command, the file a tool acts on, or the search text.
 */
const fileTarget = args => {
  const file = [args.Path, args.AbsolutePath, args.TargetFile].find(value => typeof value === 'string' && value);
  return file ? { file_path: file } : {};
};
const ACTIVITY_TOOLS = Object.freeze({
  run_command: args => Object.fromEntries(['CommandLine', 'Cwd'].filter(key => Object.hasOwn(args, key)).map(key => [key, args[key]])),
  read_file: fileTarget,
  edit_file: fileTarget,
  write_file: fileTarget,
  search_web: args => typeof args.query === 'string' && args.query ? { query: args.query } : {},
});
export const ACTIVITY_MATCHER = `^(?:${Object.keys(ACTIVITY_TOOLS).join('|')})$`;

export function isActivityTool(tool) {
  return Object.hasOwn(ACTIVITY_TOOLS, tool);
}

function agyToolInput(tool, args) {
  if (!isActivityTool(tool) || !args || typeof args !== 'object' || Array.isArray(args)) return undefined;
  return ACTIVITY_TOOLS[tool](args);
}

const defined = object => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));

const statusLine = Object.freeze({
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
});

export const hookCapabilities = Object.freeze({
  hooks: Object.freeze({ toolInput: agyToolInput }),
  context: Object.freeze({ statusLine }),
  health: Object.freeze({ noticeRules: HEALTH_NOTICE_RULES }),
});
