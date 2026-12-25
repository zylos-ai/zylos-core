import { INFER_DEFAULT_QUOTA } from '../../public/js/wb/api-key-permissions.js';
import { ProviderError } from './capability-provider.js';

const WINDOW_MS = 60_000;

function rateLimited(retryAfter) {
  const error = new ProviderError('rate_limited');
  error.retryAfter = retryAfter;
  return error;
}

export function createInferLimiter({ now = Date.now } = {}) {
  const state = new Map();

  function removeIdle(key, entry, cutoff) {
    const last = entry.stamps.at(-1);
    if (entry.inFlight === 0 && (last === undefined || last <= cutoff)) state.delete(key);
  }

  return {
    acquire(caller) {
      const time = now();
      const cutoff = time - WINDOW_MS;
      for (const [key, entry] of state) removeIdle(key, entry, cutoff);

      const key = caller.principalId;
      const limits = caller.inferQuota ?? INFER_DEFAULT_QUOTA;
      const entry = state.get(key) ?? { stamps: [], inFlight: 0 };
      entry.stamps = entry.stamps.filter(stamp => stamp > cutoff);
      if (entry.stamps.length >= limits.rpm) {
        const expires = entry.stamps[entry.stamps.length - limits.rpm] + WINDOW_MS;
        throw rateLimited(Math.max(1, Math.ceil((expires - time) / 1000)));
      }
      if (entry.inFlight >= limits.concurrency) throw rateLimited(1);

      entry.stamps.push(time);
      entry.inFlight++;
      state.set(key, entry);
      let released = false;
      return {
        release() {
          if (released) return;
          released = true;
          entry.inFlight--;
          removeIdle(key, entry, now() - WINDOW_MS);
        },
      };
    },
    size: () => state.size,
  };
}
