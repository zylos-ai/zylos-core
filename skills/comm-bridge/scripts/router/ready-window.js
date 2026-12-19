/**
 * The router's READY window for a launch: how long after this run's
 * SessionStart its hooks can still publish READY. Computed when it is needed
 * from the current chain, so components installed since the router started
 * count. A runtime that runs the whole chain in one hook process declares that
 * budget in its adapter (`hooks.sessionStartBudgetMs`).
 */
import { buildChain, defaultZylosDir } from '../../../activity-monitor/scripts/shard-registry.js';
import { tLinkMs } from '../../../activity-monitor/scripts/shard-sequencer.js';
import { readyWindowMs } from '../../../activity-monitor/scripts/startup-clock.js';

export async function readyWindowForRuntime(runtime, { env = process.env, findRuntime, chainBuilder = buildChain } = {}) {
  const budget = runtime ? (await findRuntime(runtime))?.hooks?.sessionStartBudgetMs : null;
  const { chain } = chainBuilder({ zylosDir: defaultZylosDir(env) });
  return readyWindowMs(chain.length, { wholeChainBudgetMs: budget, linkMs: tLinkMs(env) });
}
