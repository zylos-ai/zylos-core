/**
 * Exit guard for work that must not be cut in half by a process backstop.
 *
 * A session-start hook process ends through a fixed backstop timer that calls
 * process.exit. Work registered here (the readiness publication: startup
 * control row, then the ready file) lets that backstop defer its exit for a
 * short, bounded grace until the work settles. Kept dependency-free so every
 * hook process can import it without loading the publishing code.
 */

const inFlight = new Set();

export function trackExitCritical(promise) {
  inFlight.add(promise);
  const release = () => { inFlight.delete(promise); };
  promise.then(release, release);
  return promise;
}

/** A promise that settles when all tracked work settles, or null when idle. */
export function exitCriticalInFlight() {
  return inFlight.size ? Promise.allSettled([...inFlight]) : null;
}
