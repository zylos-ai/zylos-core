import { buildInstructionFor } from '../shared/instruction-paths.js';
import { instructions } from './instructions.js';
import { launchEnvironment } from '../session-command.js';
import { ZYLOS_DIR } from '../../config.js';
import { agyApiKey, syncAgyConfig } from './hooks.js';
import { buildKickPrompt } from '../kick-prompt.js';
import { efforts as variantEfforts, env, modelConfig, modelId, noEffort, settingsArgs } from './models.js';

import { decodeOrchestrator, orchestratorPreset, orchestratorSettings } from './orchestrator.js';

export { env };
export const helpProbe = 'override';
export const promptPlacement = 'kick';
export const efforts = Object.freeze([...variantEfforts, noEffort]);
export const overrideHelpFlags = Object.freeze(['--model']);

export function buildArgs(config, ctx) {
  const { root, env: sessionEnv, command, bypassPermissions = true } = ctx;
  const args = [];
  if (bypassPermissions) args.push('--dangerously-skip-permissions');
  const selected = config?.mode === 'override' ? config
    : Object.hasOwn(ctx, 'defaultModel') ? ctx.defaultModel : modelConfig.read(root);
  const choices = decodeOrchestrator(selected.model);
  const model = choices ? orchestratorPreset : selected.model && modelId(selected.model, selected.effort);
  const queryEnv = command ? { ...sessionEnv, AGY_BIN: command } : sessionEnv;
  const orchestrator = choices ? orchestratorSettings(choices, { root, env: queryEnv }) : undefined;
  if (model) args.push('--model', model);
  args.push(...settingsArgs(root, sessionEnv ? sessionEnv.GEMINI_API_KEY : agyApiKey(root), { orchestrator }), '-i', buildKickPrompt());
  return args;
}

export async function prepare(options = {}) {
  const root = options.root || ZYLOS_DIR;
  const sessionEnv = launchEnvironment(root, options.env || process.env, { runtimeEnv: env });
  syncAgyConfig({ zylosDir: root, home: sessionEnv.HOME, apiKey: sessionEnv.GEMINI_API_KEY ?? '' });
  buildInstructionFor(instructions, { zylosDir: root });
}
