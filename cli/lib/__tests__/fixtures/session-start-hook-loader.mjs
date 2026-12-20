const sideEffects = {
  'bootstrap-identity.js': 'export const isSubsession = () => false; export const readBootstrapIdentity = async () => ({});',
  'bootstrap-scope.js': 'export const bootstrapScope = async () => ({ dir: process.env.ZYLOS_DIR });',
  'session-start-prompt.js': "export const enqueueStartupPrompt = async () => ({ skipped: true, reason: 'fixture' });",
  'session-foreground.js': 'export const handleSessionForeground = async () => {};',
};

export function load(scripts, url, context, nextLoad) {
  if (!url.startsWith(scripts)) return nextLoad(url, context);
  const file = url.slice(scripts.length);
  if (Object.hasOwn(sideEffects, file)) {
    return { format: 'module', source: sideEffects[file], shortCircuit: true };
  }
  // Only shorten the fixed shard interval inside isolated tests, preserving all other behavior.
  if (file === 'shard-sequencer.js' && process.env.FIXTURE_LINK_MS) {
    const linkMs = Number(process.env.FIXTURE_LINK_MS);
    if (!Number.isSafeInteger(linkMs) || linkMs <= 0) throw new Error('Invalid fixture shard link interval');
    const loaded = nextLoad(url, context);
    const source = typeof loaded.source === 'string' ? loaded.source : new TextDecoder().decode(loaded.source);
    const declaration = /\bconst DEFAULT_T_LINK_MS = [\d_]+;/;
    if (!declaration.test(source)) throw new Error('Missing DEFAULT_T_LINK_MS declaration');
    return { ...loaded, source: source.replace(declaration, `const DEFAULT_T_LINK_MS = ${linkMs};`) };
  }
  if (file === 'shard-results.js' && process.argv.at(-1) === process.env.FIXTURE_STALL_BEFORE_OUTPUT) {
    const real = JSON.stringify(url + '?fixture-real');
    return { format: 'module', shortCircuit: true, source: `
      export * from ${real};
      import { consumeShardResult as consume } from ${real};
      import { setTimeout as sleep } from 'node:timers/promises';
      export async function consumeShardResult(options) {
        const result = await consume(options);
        await sleep(60_000);
        return result;
      }
    ` };
  }
  if (file !== 'shard-registry.js') return nextLoad(url, context);
  return { format: 'module', shortCircuit: true, source: `
    export * from ${JSON.stringify(url + '?fixture-real')};
    import { buildChain as realChain } from ${JSON.stringify(url + '?fixture-real')};
    import { appendFileSync } from 'node:fs';
    import { setTimeout as sleep } from 'node:timers/promises';
    export function buildChain({ zylosDir = process.env.ZYLOS_DIR } = {}) {
      const { chain, warnings } = realChain({ zylosDir });
      return { warnings, chain: chain.map(shard => ({ ...shard, async emit(payload, { signal }) {
        appendFileSync(process.env.FIXTURE_CALLS, shard.name + '\\n');
        if (shard.name === payload.blockShard) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, payload.blockMs);
        }
        if (shard.name === payload.delayShard) await sleep(payload.delayMs, null, { signal });
        if (shard.name === 'identity' && payload.identityDelay) await sleep(payload.identityDelay);
        if (shard.name === 'identity' && payload.lingeringEmitter) {
          setTimeout(() => {}, 45_000);
          await sleep(60_000, null, { signal });
        }
        if (payload.slow && shard.name === 'identity') await sleep(60_000, null, { signal });
        if (payload.slow && ['custom', 'references'].includes(shard.name)) {
          await sleep(2050, null, { signal });
        }
        return shard.name === 'fixture-0' ? '字'.repeat(900) : 'body for ' + shard.name;
      } })) };
    }
    export function resolveShard(name, options) {
      const { chain, warnings } = buildChain(options);
      if (['fg', 'start-prompt'].includes(name)) return { kind: 'side-effect', chain, warnings };
      const shard = chain.find(entry => entry.name === name);
      return shard ? { kind: 'content', shard, chain, warnings } : null;
    }
  ` };
}
