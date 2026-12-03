import { buildInstructionFor } from '../shared/instruction-paths.js';
import { instructions } from './instructions.js';
import { ZYLOS_DIR } from '../../config.js';
import { syncAgyConfig } from './hooks.js';
import { buildKickPrompt } from '../kick-prompt.js';
import { UNSUPPORTED } from '../contract.js';

import { agyEnvironment, providerSettings } from './config.js';

export { env } from './config.js';
export const helpProbe = 'override';
export const promptPlacement = 'kick';
export const efforts = UNSUPPORTED;
export const overrideHelpFlags = UNSUPPORTED;

export function buildArgs(_config, { root, env = agyEnvironment(root), bypassPermissions = true }) {
  const args = [];
  if (bypassPermissions) args.push('--dangerously-skip-permissions');
  args.push('--settings', JSON.stringify(providerSettings({ trustedWorkspaces: [root] }, env)), '-i', buildKickPrompt());
  return args;
}

export async function prepare(options = {}) {
  const root = options.root || ZYLOS_DIR;
  const sessionEnv = agyEnvironment(root, options.env);
  syncAgyConfig({ zylosDir: root, home: sessionEnv.HOME, env: sessionEnv });
  buildInstructionFor(instructions, { zylosDir: root });
}
