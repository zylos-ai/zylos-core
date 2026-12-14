# Session-start context for components

Declare new session-start hooks in SKILL.md using the
[component hook contract](https://github.com/zylos-ai/zylos-core/blob/main/docs/component-hooks.md). The execution
environment follows the component's sandbox profile.

Keep startup context fast and local:

1. **Core waits 5.5 seconds for each emitter.** This fixed limit includes loading
   its module. A declaration has no time-budget field and cannot extend it.
2. **A slow emitter affects the whole startup chain.** It can delay the first
   message, and later context or the startup prompt can pass it when their waits
   expire. Putting a slow loader in a shard does not make startup asynchronous.
3. **Fetch in the background; emit from a local cache.** Refresh through the
   component's service, scheduled work, or a session-end refresh. The emitter
   should only read a small local file and return immediately. If the cache is
   missing or stale, return an explicit instruction instead of waiting silently.

This reference applies to Zylos Core 1.1.0 and later.
Claude, Codex and Antigravity use the same five core shards: identity, custom,
references, c4-conversations and onboarding, so the first component shard is
position 6.
A shard is startup context, not a place to perform network setup, authentication,
package installation, or a large remote rules fetch.

## Declare a shard

Install the emitter with your component under
`~/zylos/.claude/skills/<component>/`. Declare up to four shards in the
component's `SKILL.md` frontmatter.

```yaml
c4:
  session_start_shards:
    - name: example-rules
      order: 10
      entry: emit-start-context.mjs
      budget: { maxChars: 10000, maxTokens: 2200 }
```

`entry` is a regular source file relative to the component root. Core
rejects traversal, symbolic links in the path, and entries under
`node_modules`. The script reads a versioned SessionStart JSON packet from
stdin and returns one JSON object with `version: 1` and a `text` string.
See [Component hooks](https://github.com/zylos-ai/zylos-core/blob/main/docs/component-hooks.md) for the full contract.

| Field | Meaning |
| --- | --- |
| `name` | Unique, 1–32 characters, matching `[a-z0-9][a-z0-9_-]{0,31}`. Core names, `fg`, and `start-prompt` are reserved. |
| `order` | Integer at least 10. Component shards sort by this number, then by name. It is an ordering key, not a wait in seconds or a chain position. |
| `independent` | Optional boolean, default `false`. `true` declares that this shard's text never depends on an earlier shard having run, so Core may compute it while the shard still waits for its predecessor. Output order, the wait itself, the emitter budget and approval checks are unchanged. Use it only for an emitter that reads its own local state; leave it off if the emitter waits for, or reads anything written by, an earlier shard. Any non-boolean value is treated as `false` with a declaration warning. |
| `budget` | Optional output limits; defaults are 10,000 characters and 2,200 estimated tokens. Choose positive integer values at or below both defaults. Larger values are clamped, not a way to increase the caps. This field controls output size, not time. |

Core still reads legacy declarations in `~/zylos/.zylos/shards.d/<name>.json`
(or the equivalent beneath `ZYLOS_DIR`) from older components, and the owner
must approve each legacy emitter before it runs. Do not use them for new
shards. Their format is in
[Component hooks](https://github.com/zylos-ai/zylos-core/blob/main/docs/component-hooks.md#legacy-shardsd-declarations).

Place the emitter in the component's canonical skill source directory.
Invalid declarations are skipped. A `SKILL.md` declaration wins over a legacy
declaration with the same name. When two installed components declare the same
name in `SKILL.md`, the alphabetically first component wins. After synchronization,
check that the generated runtime hooks (`.claude/settings.json` for Claude,
`.codex/hooks.json` for Codex, beneath `ZYLOS_DIR`) contain `--shard <name>`;
if absent, the declaration was not accepted. The synchronizer (including
`--dry-run`) does not print declaration warnings. For rejection reasons, inspect
the session-start hook's stderr rather than the sync command's output.

Output limits include the section header and any notices. Oversize output is
trimmed to fit both limits, with a path to the full spilled section. Token counts
are estimates, not the runtime's exact tokenizer. Keep context comfortably below
the caps; the budget is not a target size.

## Install, update, and remove

Core reads declarations directly from the installed `SKILL.md` and synchronizes
runtime hooks after component install, upgrade, rollback, and uninstall. The
next session start picks up the new chain. Approval changes also take effect
at the next session start. For compatibility with older Core versions, a
component that still writes a legacy declaration should manage only its own
file. After a successful upgrade, Core removes only that component's legacy
shard declarations superseded by a same-name shard in the new `SKILL.md`.
Unreplaced declarations remain, and failed or rolled-back upgrades skip this
cleanup. Core removes legacy shard declarations and approvals during uninstall.

When switching from a legacy SessionStart hook to a shard, the component must
remove its own legacy command in `post-upgrade` from **both** runtime files:
`.claude/settings.json` and `.codex/hooks.json` beneath `ZYLOS_DIR`, regardless
of which runtime is active. Match only the exact command the component installed;
keep unrelated commands, matcher groups, group metadata, and other events.
For example, this idempotent component-owned migration leaves missing files
alone, writes only changed files, and fails on unreadable or invalid JSON:

```js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = process.env.ZYLOS_DIR || path.join(os.homedir(), 'zylos');
// Use the exact command this component previously installed, including quoting.
const legacyCommand = `node "${path.join(root, '.claude/skills/example/legacy-start-hook.js')}"`;

for (const relative of ['.claude/settings.json', '.codex/hooks.json']) {
  const file = path.join(root, relative);
  if (!fs.existsSync(file)) continue;
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(config.hooks?.SessionStart)) continue;
  let changed = false;
  config.hooks.SessionStart = config.hooks.SessionStart.map(group => {
    if (!Array.isArray(group?.hooks)) return group;
    const hooks = group.hooks.filter(hook =>
      !(hook?.type === 'command' && hook.command === legacyCommand));
    if (hooks.length === group.hooks.length) return group;
    changed = true;
    return { ...group, hooks };
  });
  if (changed) fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
}
```

Replace the example command with the component's actual historical command.
If the runtimes used different commands, match each file's exact old command
separately; do not broaden the match to a path substring or an entire group.
Run hook synchronization **after** this cleanup and the declaration update.

Use the **actual installed Core package path**, not a guessed copy beneath
`.claude/skills`. For example, replace both absolute paths here with the intended
installation:

```sh
ZYLOS_DIR=/absolute/path/to/zylos node /absolute/path/to/installed-core/cli/lib/sync-settings-hooks.js --dry-run
ZYLOS_DIR=/absolute/path/to/zylos node /absolute/path/to/installed-core/cli/lib/sync-settings-hooks.js
```

`sync-settings-hooks.js` delegates to `sync-runtime-hooks.js`. The exported
`syncRuntimeHooks({ zylosDir })` is the file-writing API for Claude settings and
Codex hooks/config; `syncHooks` alone only reconciles an in-memory Claude object.
After changed settings and outside `--dry-run`, the CLI also calls
`enqueueRestartIfNeeded`, which can submit `restart_all` to the supervisor in
every mode. **This can restart the agent**, including when a component
lifecycle hook invokes this CLI. Calling the exported file-writing API directly
does not perform that restart step. Codex loads changed hooks on a new launch.
Integrate synchronization with your component lifecycle; limit direct runtime
hook edits to the component-owned legacy-command migration above.

Synchronization generates the named shard commands and preserves component
and user hooks outside the ordered chain on both runtimes. Core does not remove
a component's legacy hook. Old declarations containing `claimHooks` remain valid
if otherwise well formed: Core ignores that obsolete field and records a warning
that it no longer has any effect and the component must remove its own old hook.
The warning appears on session-start hook stderr, as described above. Removing
a declaration does not recreate its old legacy hook; restore one explicitly only if that is
the intended component behavior.

Check lifecycle output and the generated runtime hooks for `--shard <name>`;
inspect session-start hook stderr for declaration rejection reasons. Core treats
post-install/post-upgrade/pre-uninstall hook failures as nonfatal to the component
operation, so an apparently successful add/upgrade/remove is not proof that the
shard change or synchronization succeeded.

## Understand the startup clock

Each content shard first waits a bounded time for the shard before it, then
gets its own 5.5-second emitter budget. A shard declared `independent: true`
starts its emitter (including its approval checks) before that wait instead,
holds the text, and writes it only after the wait, in the same position; its
5.5-second budget still counts from the emitter's start. By default the first component shard
can wait up to 5 seconds before its own budget starts if its predecessor is
absent.
Timing details are in
[Component hooks](https://github.com/zylos-ai/zylos-core/blob/main/docs/component-hooks.md#session-start-timing).

If the predecessor is not ready, the header reports the actual elapsed wait:

```text
predecessor "onboarding" not ready after 5000ms, continued
```

Core then continues without that predecessor. Waits are bounded, so a slow shard
can be overtaken; do not rely on ordering after a timeout.

The startup prompt waits a bounded time for the last shard, so a slow
component can delay prompt dispatch or still be missing when the prompt
proceeds.

## A timeout stops waiting, not the loader

When an asynchronous emitter exceeds the fixed budget, Core injects a visible
failure section instead of its late result. For example:

```text
=== ROLE-EXPERIMENT UNAVAILABLE ===
session-start shard "role-experiment" timed out: role-experiment timed out after 5500ms
=== END ROLE-EXPERIMENT UNAVAILABLE ===
```

The timeout races a promise; it does not abort a request, cancel a timer, or kill
a subprocess. Referenced work left behind can keep the hook process alive, with
its completion flag (which later shards wait for) still absent. Synchronous blocking JavaScript can also
delay the timeout callback. A synchronously blocking emitter is not interrupted
by this timeout; its returned value can win the race after the nominal budget.
This is a fixed await budget, not CPU preemption.

## Read a local cache

Store the cache in the component data directory, not in disposable installed
code. Let the background refresher replace it atomically after a successful
fetch. Decide the freshness policy in the component; Core does not refresh it.
For example, this emitter accepts a five-minute cache and otherwise gives the
agent a clear next step:

```js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = process.env.ZYLOS_DIR || path.join(os.homedir(), 'zylos');
const cache = path.join(root, 'components', 'example', 'startup-context.json');
const refresh = path.join(root, '.claude', 'skills', 'example', 'refresh-start-context.mjs');
const unavailable = `Rules cache is missing or stale. Run node ${JSON.stringify(refresh)} before using these rules.`;

function startupText() {
  try {
    const { updatedAt, text } = JSON.parse(fs.readFileSync(cache, 'utf8'));
    const age = Date.now() - updatedAt;
    if (!Number.isFinite(updatedAt) || age < 0 || age > 300_000 || typeof text !== 'string') {
      return unavailable;
    }
    return text;
  } catch {
    return unavailable;
  }
}

// Core sends the SessionStart packet on stdin; this example does not need its fields.
fs.readFileSync(0, 'utf8');
process.stdout.write(JSON.stringify({ version: 1, text: startupText() }));
```

The example component must implement `refresh-start-context.mjs`; document its
actual refresh command in the component's own instructions.
Keep cache reads small and bounded. Do not fall back to fetching the remote
source inside the emitter: a missing cache should be obvious context, not another
slow startup attempt.

Over-budget shard notices appear immediately after the numbered header, before
the retained body. They state the amount displayed and require reading the full
copy at its spill path first. No separate system notification is sent.
