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
  return [
    ...chain.map(({ name, chainIndex, budget }) => command(name, {
      index: chainIndex,
      total,
      predecessor: chain[chainIndex - 1]?.name ?? null,
      budget,
      ...(chainIndex === total - 1 ? { produce: chain.map(shard => shard.name) } : {}),
    }, { kind: 'content', chainIndex, chainLength: total })),
    command(SIDE_EFFECT_NAMES.foreground, { total, predecessor: null }, { kind: 'side-effect' }),
    command(SIDE_EFFECT_NAMES.startPrompt, { total, predecessor: chain.at(-1)?.name ?? null }, {
      kind: 'side-effect', startPrompt: true, chainLength: total,
    }),
  ];
}
