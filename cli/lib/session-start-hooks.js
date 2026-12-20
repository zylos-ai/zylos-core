import { buildChain, SIDE_EFFECT_NAMES } from '../../skills/activity-monitor/scripts/shard-registry.js';
import { shardBackstopMs } from '../../skills/activity-monitor/scripts/startup-clock.js';

export function sessionStartHookCommands(base, zylosDir) {
  const { chain } = buildChain({ zylosDir });
  const total = chain.length;
  const command = (name, slot, timing) => ({
    command: [base, ...(slot ? ['--slot', Buffer.from(JSON.stringify(slot)).toString('base64url')] : []),
      '--shard', name].join(' '),
    backstopMs: shardBackstopMs(timing),
  });
  const names = chain.map(({ name }) => name);
  return [
    ...chain.map(({ name, chainIndex, budget }) => {
      const tail = chainIndex === total - 1;
      const before = chainIndex >= total - 2 ? chainIndex : Math.min(chainIndex, 2);
      const predecessors = chainIndex === total - 2 && chainIndex > 2
        ? names.slice(2, chainIndex)
        : names.slice(Math.max(0, before - 1), before);
      return command(name, {
        index: chainIndex, total, predecessors, before, budget,
        ...(tail ? { produce: names } : {}),
      }, { kind: 'content', before, chainLength: total });
    }),
    command(SIDE_EFFECT_NAMES.foreground, { total, predecessor: null }, { kind: 'side-effect' }),
    command(SIDE_EFFECT_NAMES.startPrompt, { total, predecessor: chain.at(-1)?.name ?? null }, {
      kind: 'side-effect', startPrompt: true, chainLength: total,
    }),
  ];
}
