# SessionStart shard production plan

This proposal tracks #2125. Implementation follows agreement on the hook
that owns production, the deadlines, and the missing-section output.

## Hook ordering and production

Use the final **content** hook as the producer. It resolves the chain and
sweeps the existing per-user flag directory once. It computes content in
chain order and atomically publishes each result in the existing session
directory. Each earlier content hook consumes its own fresh result and waits
for its predecessor's exit flag. The producer emits the final section after
that section's predecessor exits. Record the generated position, chain length
and predecessor in each hook's arguments so consumers can start immediately,
including when the producer never publishes a file. Keep the predecessor
flags tied to actual hook exit.

The issue proposes using the first content hook as the producer. On Claude,
the runtime injects output when a hook exits. Holding that hook open until all
sections are computed gates the entire chain on the final section. Publishing
its exit flag early can invert injection order. The final content hook can
publish earlier sections as they become ready while preserving exit order.
Keeping production under the first hook would require an independently
bounded worker that can outlive that hook. Prefer the final content hook
because each computation stays within one runtime-managed hook process.
Verify overlapping hook execution and output order through the actual
runtime entry points.

## Deadlines and output

- Start each emitter with a fresh monotonic deadline and abort signal. Keep
  the existing 5,500 ms emitter cap and the existing component-hook
  sub-deadlines. Also bound each result by its slot cutoff, derived from
  its chain index, the current wait ladder and the emit cap. Use the
  remaining time when a preceding section consumes part of that window.
  Keep a bounded producer backstop and size the runtime hook deadline to
  allow the final slot to flush. An individual timeout advances the producer
  to the next section.
- Give consumers the current predecessor-wait cutoff and the slot's later
  result cutoff within a single wait. A missing predecessor adds the existing
  wait note and follows the existing fail-open behavior. Reuse the current
  header, formatter, per-shard character and token budgets, and spill writer.
  Compose the final text with the actual predecessor wait note so the note
  still counts toward the same budget. Keep readers independent of the
  registry, emitters, memory and C4 modules.
- If the producer dies or runs late, consume any complete fresh result that
  arrived in time. At a slot cutoff with no usable result, print the normal
  numbered timeout section ending in that shard's UNAVAILABLE message and
  write the exit flag. The consumer never runs an emitter. A result arriving
  after its cutoff is discarded. Reuse existing freshness rules and validate
  that a previous trigger's results cannot satisfy a later trigger.

The foreground and start-prompt hooks retain their existing work and
start-prompt retains its tail wait, fail-open deadline, and READY publication.
Codex keeps its configured hook order and output behavior. AGY keeps its
existing whole-chain hook.

## Verification

- Run the focused regression suite on Agent Runner. Exercise exit and
  injection order, exact budgets and spill bytes, emitter timeout, and
  slow or killed producers. Verify that the new regression assertions for
  changed behavior fail on the same main revision used for the comparison.
- Compare actual startup runs in an isolated runtime with the same instance
  state and mock model setup. Use three rounds at one CPU with eight
  concurrent sessions and one session at eight CPUs. Report READY failures,
  median and maximum time to READY, and maximum SessionStart-to-READY time.
- Compare injected bytes from the same state after excluding timing-dependent
  notes.
