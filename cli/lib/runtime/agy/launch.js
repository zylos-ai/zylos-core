import { buildInstructionFor } from '../shared/instruction-paths.js';
import { instructions } from './instructions.js';
import { launchEnvironment } from '../session-command.js';
import { ZYLOS_DIR } from '../../config.js';
import { agyApiKey, providerSettings, syncAgyConfig } from './hooks.js';
import { buildKickPrompt } from '../kick-prompt.js';
import { UNSUPPORTED } from '../contract.js';

export const env = Object.freeze({
  fromDotenv: Object.freeze([]),
  fromDotenvOrProcess: Object.freeze(['GEMINI_API_KEY', 'HTTPS_PROXY']),
  fixed: Object.freeze({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }),
});
export const helpProbe = 'override';
export const promptPlacement = 'kick';
export const efforts = UNSUPPORTED;
export const overrideHelpFlags = UNSUPPORTED;

export function buildArgs(_config, { root, bypassPermissions = true }) {
  const args = [];
  if (bypassPermissions) args.push('--dangerously-skip-permissions');
  args.push('--settings', JSON.stringify(providerSettings({ trustedWorkspaces: [root] }, agyApiKey(root))), '-i', buildKickPrompt());
  return args;
}

export async function prepare(options = {}) {
  const root = options.root || ZYLOS_DIR;
  const sessionEnv = launchEnvironment(root, options.env || process.env, { runtimeEnv: env });
  syncAgyConfig({ zylosDir: root, home: sessionEnv.HOME, apiKey: sessionEnv.GEMINI_API_KEY ?? '' });
  buildInstructionFor(instructions, { zylosDir: root });
}
