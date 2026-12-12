# Upgrade Workflow

## Smart Merge

Upgrades use **smart merge** — a three-way merge strategy that replaces the old preserve-or-overwrite approach. Every file gets a definitive outcome:

| Outcome | Condition | Action |
|---------|-----------|--------|
| **overwrite** | Local unmodified | New version applied directly |
| **keep** | Only local modified, new version unchanged | Local version preserved |
| **merged** | Both changed different sections | diff3 produces clean merge |
| **conflict** | Both changed same section, or no merge base | New version wins, local backed up |
| **added** | File is new in this version | Copied to installed dir |
| **deleted** | File removed in new version | Deleted from installed dir (user-added files preserved) |

### Conflict Handling

When a conflict occurs:
1. The **new version** is written to the installed location (ensures upgrade completeness)
2. The **local version** is backed up to `$ZYLOS_DIR/.backup/<timestamp>/conflicts/<skill>/<path>` for self-upgrade, or `<skillDir>/.backup/<timestamp>/conflicts/<path>` for component upgrade
3. The upgrade result includes `mergeConflicts` listing each conflict with its backup path

### Merge Review (Conversation Mode)

After upgrade, if `mergeConflicts` is non-empty, Claude should:

1. Read each conflict's backup file and the newly installed version
2. Understand what the local modification was trying to achieve
3. Re-apply the local changes intelligently using Edit tool
4. Verify the result (syntax check, import check if applicable)

This is where AI merge adds real value — Claude has full context, tools, and can verify.

### Merge Review (CLI Mode)

In CLI mode (`zylos upgrade`), conflicts are reported with backup paths. The user is prompted:
> "X files had local modifications that conflicted with the upgrade. Backups saved to /path/to/backup. Start a Claude session and run merge-review to re-apply your changes."

## Session Mode — Component Upgrade

For requests to change the automatic upgrade setting, follow
[Automatic Upgrades](../SKILL.md#automatic-upgrades).

When user asks to upgrade a component:

**If component is not installed, inform user and suggest using add instead.**

### Step 1: Check + Download to Temp

```bash
zylos upgrade <component> --check --json
```

The CLI checks for updates and prepares analysis metadata. JSON output includes:
- `current`, `latest`, `hasUpdate` — version info
- `changelog` — filtered changelog text
- `localChanges` — local modifications detected against manifest

**If already at latest version, inform user and stop.**

### Step 2: Analyze Changes, Compare Files, and Confirm

**All information must be presented BEFORE asking for confirmation.** No surprises after execution.

1. **Analyze changes**: Read `changelog` from JSON + fetch commit history via `gh api`. Synthesize a clear summary — don't just relay changelog text.
2. **Compare files**: Compare incoming version changes with the installed skill directory:
   - **New files**: list them
   - **Changed files**: show differences for user awareness
   - **Unchanged files**: skip
3. **Present everything** to user and ask for confirmation

### Step 3: Execute CLI Upgrade

Confirm flow always uses a fresh download:

```bash
zylos upgrade <component> --yes --skip-eval --json
```

The CLI handles: stop service, backup, smart merge, npm install, manifest, cleanup.
The JSON output includes:
- `skill` field with updated hooks, config, and service info
- `mergeConflicts` — files where local was backed up (may be null)
- `mergedFiles` — files auto-merged via diff3 (may be null)
- `warnings` — present only when a step after a successful upgrade needs attention, such as a failed `pm2 save`

### Step 4: Verify Hooks and Service

After stopping the service in step 1 and before taking the code snapshot in step 2, the CLI runs the installed version's `lifecycle.hooks.pre-upgrade` script, if declared. It is still reported as step 0 (`pre_upgrade_hook`). If PM2 reports the service is still online after a failed stop, step 1 fails and the hook does not run. If the script is missing, escapes the skill directory, cannot start, or exits non-zero, the upgrade aborts with `failedStep: 0`. The CLI attempts to restart any service it stopped and has not begun backing up or replacing the installed files. A broken declaration blocks future upgrades until the script or declaration in the installed SKILL.md is fixed.

When an upgrade fails after the code snapshot has been created, the CLI restores the old files and dependencies before running the old version's `lifecycle.hooks.rollback` script, if declared. The service stays stopped during the hook. If the upgrade attempted to start the new service, the CLI stops it first. If that stop fails, the CLI checks PM2 and proceeds with the hook only if the service is absent or no longer online. A failed restore, an unconfirmed stop, or a missing, invalid, or failing hook is recorded as a failed `rollback_hook` result, and the CLI leaves service restart to the operator. Because the old version's data may not have been restored, the CLI then keeps the service stopped across a PM2 restart: it stops the service again, runs `pm2 save` once so PM2's saved startup list `dump.pm2` records it as stopped, and reads `dump.pm2` back. When `dump.pm2` holds no other service (for example, the failed start removed the only PM2 service), it runs `pm2 save --force` instead, because plain `pm2 save` skips an empty process list and would leave the old entry in place. `pm2 save` first copies the previous list to `dump.pm2.bak`, which `pm2 resurrect` reads only when `dump.pm2` is unreadable; that fallback may still start the old version. This is reported as a `keep_service_stopped` result; if it fails, the CLI output and the C4 reply show its error, and the saved startup list may still start the old version on the next `pm2 resurrect`. To recover by hand, fix the data first, or stop the service (or remove it with `pm2 delete`), check that `pm2 list` shows every other service you want to keep, then run `pm2 save --force`. After a successful hook, the CLI restarts a service that was running before the upgrade, recreating it from the restored `ecosystem.config.cjs` the same way step 8 does, and runs `pm2 save`.

The hooks receive no additional arguments or environment variables. Components decide which data to back up, how to back it up, and how to restore it. The rollback hook first takes effect when upgrading **from** a version that declares it.

The CLI executes the post-upgrade hook (if declared) and restarts the service (if it was online or errored before the upgrade; a stopped service stays stopped) automatically. When the component has an `ecosystem.config.cjs`, step 8 (`start_service`) removes the PM2 process with `pm2 delete` and starts it again from that file, so a changed `script`, `cwd` or `args` takes effect; if PM2 then lists no process with the service name (for example, the file does not define it), the step fails and the upgrade rolls back. Without that file, it runs `pm2 restart`. The CLI runs `pm2 save` only after the new baseline is committed. If that save fails, the upgrade still succeeds and the result has a `warnings` entry, which the CLI output and the C4 reply show: run `pm2 save` so a PM2 restart starts the upgraded service rather than the previous definition.

Check the step results in the JSON output:

1. **Post-upgrade hook**: read the `post_upgrade_hook` step in the `steps` array. If it reports failure, investigate — the upgrade itself succeeded but the hook's config migration may need manual attention.
2. **Service restart**: read the `start_service` step. If it failed, manually restart with `pm2 restart <service-name>` and verify health.
3. Compare old and new SKILL.md config — if new required config items were added, collect them interactively.
4. **If `mergeConflicts` exists**: Review each conflict file. Read the backup (local version) and installed (new version), then re-apply local changes using Edit tool.
5. **Review managed Caddy routes**: On upgrade, only the existing port is preserved for each managed path. The host and all other route settings (path, `strip_prefix`, headers) come from the new version, so manual edits to those settings in managed blocks are overwritten. If the Caddy route result has `notice`, include its text in the user-facing report. It may say that an existing port could not be determined and the new default target was used, or that routes removed from the new manifest caused old managed blocks to be deleted. If Caddy is unavailable, the notice calls for manual removal of old blocks. Check the deployed route when that matters for access.

## Session Mode — Self-Upgrade (zylos-core)

### Standalone Dashboard prerequisite

Before helping a user upgrade from 0.9.x to 1.0, check `zylos --version` and
`zylos list`. If the standalone `dashboard` component is installed, explain that
Zylos 1.0 includes Dashboard and it must first be uninstalled with
`zylos uninstall dashboard --yes`. This keeps its data; do not add `--purge`.
Follow the component uninstall confirmation workflow before executing it, then
continue the requested Core upgrade. Retained Dashboard data alone is not an
installed standalone component.

Do not rely on an older CLI's `--check` to report this prerequisite. If the
standalone component is still installed, `zylos upgrade --self --yes` stops before
changing the installed package or data with `DASHBOARD_STILL_INSTALLED`:
"Uninstall standalone Dashboard before upgrading." Its `next` is
"Run zylos uninstall dashboard --yes while retaining its data before retrying the upgrade."

### Core database schema extensions

Self-upgrade first reads the schema versions of the C4,
scheduler, and owner-managed Dashboard databases. If all applicable versions match the target
release, it skips database preflight, rehearsal copies, migrations,
and upgrade structure/integrity checks. It still stops services, then creates
and verifies a format 3 snapshot of C4, scheduler and Dashboard before installation
(a missing Dashboard database has a missing entry). Formats 1 and 2 remain readable
with their historical Web Console entries. Protected mode retains code recovery;
on same-version failure it leaves the live databases in place and retains the
verified snapshots for manual database recovery. Backup-only mode requires
manual recovery.
If any database is older or missing, the full database path below applies. A
version newer than the target is rejected before service stop.

On the migration path, the upgrade accepts and reports additional tables and
columns, copies them into the verified database snapshots, and preserves them
through declared migration steps starting at schema version 1→2. The released
legacy 0→1 step has no per-step change checks; its result must satisfy the v1
required schema. There is no schema-extension opt-in flag.
Show the user the reported database, table, and column names in the ordinary
upgrade review. If a planned new core name is occupied, or a declared table
deletion would remove user-added structure, the upgrade is blocked until the
operator resolves the conflict outside the upgrade. Unsupported schema versions,
an incomplete migration chain, SQLite integrity failures, missing or invalid
backups, and failed applicable per-step or final checks also block the upgrade.
Declared steps also verify retained column type, `NOT NULL`, default,
primary-key position, and generated/hidden metadata. Intentional core column
definition changes must be declared with `alterColumns`. Upgrade preflight and
rehearsal reject a user-added ordinary `NOT NULL` column without a usable
default in a core table. Ordinary database open still succeeds; writes to that
table may fail with SQLite's `NOT NULL constraint failed` error, naming the
column. Repair by adding a usable default, allowing `NULL`, or moving the data
to a separate table. These checks cover table and column names, retained
column metadata, and row counts.
They do not inspect indexes, triggers, or views, and a core table rebuild can
lose user-created indexes or triggers. A same-count edit can change row meaning
without being detected, so review dependent objects and relevant content.

When migration is needed, protected self-upgrades rehearse
the target migration chain on isolated SQLite backup copies after the existing
service stop and before installation. A failed rehearsal restores services to
their original state through pre-install recovery. A passed rehearsal is only an
early warning check. While services remain stopped, the updater takes and
verifies the authoritative snapshots and reruns the full
checks and migrations against the actual databases. Each database's chain is
atomic. If a later database fails, protected recovery restores all three from
the verified snapshots and compensates protected code. Backup-only mode
requires manual recovery. The downloaded target must include rehearsal code on
this path or rehearsal fails after service stop and pre-install recovery restores
the original service state; this applies to `--branch` targets that point at older
releases. Rehearsal copies live under
private `.backup/db/.rehearsal` (0700). Normal exit or worker timeout removes
it. The next upgrade checks and removes that directory and legacy
`.rehearsal-*` copies after stopping services and before rehearsal; a symlink,
non-directory, or wrong-owner entry blocks cleanup. Formal snapshot groups are unaffected.

An installed older updater runs preflight before the target release is installed.
It may reject extra tables or columns and cannot use the new release's rules.
For supported source versions and recovery boundaries, see
[Self-upgrade and recovery](https://github.com/zylos-ai/zylos-core/blob/main/docs/self-upgrade-recovery.md).
Sources older than stable 0.9.3 first use
`zylos upgrade --self --branch release/0.9.3` to reach the fixed 0.9.3 bridge,
run `zylos --version` to verify Core 0.9.3, then rerun the original upgrade command.
Stable 0.9.3 and later sources, including 0.9.4 and 0.9.5, are supported; 0.9.3
prereleases are not. Retain complete backups and extension data when handling an
old updater's rejection.

### Step 1: Check + Download to Temp

```bash
zylos upgrade --self --check --json
```

The CLI checks for updates and prepares analysis metadata. JSON output includes:
- `current`, `latest`, `hasUpdate` — version info
- `changelog` — filtered changelog text
- `localChanges` — local modifications to core skills
- `pendingMigrations` — only when `hasUpdate` is `false` and live databases are
  older than the installed code: one entry per database (`source`,
  `fromVersion`, `toVersion`). The check exits non-zero if the database probe
  itself fails.

**If already at latest version:**
- `pendingMigrations` present: no new release, but these databases still need
  migrating. Tell the user which databases (`source`, `fromVersion` →
  `toVersion`) and that services stop during the migration, ask for
  confirmation, then run `zylos upgrade --self --yes --json` (Step 3; there are
  no changelog or template changes to review).
- no `pendingMigrations`: inform the user it is up to date and stop.

### Step 2: Analyze Changes, Compare Templates, and Confirm

**All information must be presented BEFORE asking for confirmation.** No surprises after execution.

1. **Analyze changes**: Read changelog from JSON + fetch commit history via `gh api`, synthesize change summary
2. **Analyze templates**: Compare template changes with local files:
   - **New files** (not in local): list them, explain what they add
   - **Changed files** (local exists but differs from new template): show differences, let user decide (use new version / keep current)
   - **Unchanged files** (local matches new template): skip
3. **Present everything** to user: version change, change summary, template changes, user decisions needed
4. Get user confirmation (including their choices for changed files)

### Step 3: Execute Self-Upgrade

After user confirms (with full knowledge of all changes). Confirm flow always uses a fresh download:

```bash
zylos upgrade --self --yes --json
```

If preflight or rehearsal rejects an incompatibility, investigate the reported
database and object before retrying. Review extension details with the user as
part of the ordinary upgrade approval.

The CLI handles: backup, npm install -g from downloaded package, smart merge Core Skills, sync CLAUDE.md, sync settings hooks, restart PM2 services, verify.

JSON output includes:
- `mergeConflicts` — core skill files where local was backed up
- `mergedFiles` — core skill files auto-merged via diff3
- `migrationHints` — hook changes auto-applied to settings.json

### Step 4: Deploy Templates

Deploy templates according to the decisions made in Step 2:
- New files: copy from the newly installed package's template directory
- Changed files: follow user's choice (overwrite or keep)
- Unchanged files: skip

### Step 5: Review Conflicts + Completion

1. **If `mergeConflicts` exists**: Review each conflict. Read backup and installed versions, re-apply local changes.
2. Read the CLI's completion and restart result. Protected Core upgrade submits its own restart request; follow any reported recovery action without submitting another restart. The command submits `restart_all` in every mode. An empty group-run snapshot returns `done_empty`. The router handles 0.x baseline sessions separately.
3. If `dashboard.state` is `degraded`, diagnose and repair Dashboard using `dashboard.errors` and `next`, then report what you fixed. A restore failure requires fixing its reported cause and restarting the service; other setup failures may require `zylos init` as directed by `next`. If `completion.dashboard` (and `dashboard.state`) is `stopped`, Dashboard was already stopped before the upgrade and remains stopped intentionally; no repair or `zylos init` is needed.
4. Read `warnings` in the result JSON. After the upgrade completes, carry out every entry starting with `Agent action required:`, then report what you did and the result. Each `serviceWarnings` entry names a service that is not online after the upgrade (for example one that had exited on an older database): restart it with `pm2 restart <name>`, confirm it is online, and report it.

## C4 Mode — Component Upgrade

For requests to change the automatic upgrade setting, follow
[Automatic Upgrades](../SKILL.md#automatic-upgrades).

**Upgrades ALWAYS use two-step confirmation. NEVER skip step 1 and go directly to step 2.**
**Even if the user says "帮我升级", "please upgrade", or any variation — always do step 1 first.**

### Step 1 — User requests upgrade

User: `upgrade telegram`

Run `zylos upgrade telegram --check --json`, parse the JSON output, then actively analyze what changed:

1. Read the `changelog` field from JSON output (if present)
2. Fetch commit history: `gh api repos/zylos-ai/zylos-<component>/compare/v<current>...v<latest> --jq '.commits[].commit.message'` (with proxy)
3. Synthesize a clear change summary from both sources — explain what changed and why, don't just copy changelog text
4. Compare incoming changes with installed skill directory — note new, changed files

Reply with ALL of the following:
1. Version change: `<name>: <current> -> <latest>`
2. Change summary: your synthesized analysis of what changed (using changelog + commits)
3. File changes: new files, changed files
4. Local changes: show if any, or "none"
5. Confirm instruction

**You MUST analyze and explain what changed. Do NOT just show version numbers and ask to confirm.**

Example reply:
```
telegram: 0.1.0 -> 0.2.0

Changes:
- Fixed dotenv path resolution that caused config loading failures
- Added admin CLI for managing groups and whitelist directly

File changes:
- New: hooks/pre-upgrade.js
- Updated: hooks/post-install.js, SKILL.md

Local changes: none

Reply "upgrade telegram confirm" to proceed.
```

If there are local modifications, show them with Claude's analysis:
```
telegram: 0.1.0 -> 0.2.0

Changelog:
- Fixed dotenv path issue

WARNING: Local modifications detected:
  M src/bot.js
  A custom-plugin.js

Smart merge will handle these automatically:
  src/bot.js: both sides changed — will attempt diff3 merge, backup if conflict
  custom-plugin.js: user-added file — will be preserved

Reply "upgrade telegram confirm" to proceed.
```

### Step 2 — User confirms

User: `upgrade telegram confirm`

1. Run `zylos upgrade telegram --yes --skip-eval --json`
2. Verify the `post_upgrade_hook` step result — investigate on failure
3. Verify the `start_service` step result — manually restart on failure
4. **If `mergeConflicts` in result**: Review and re-merge backed-up local changes
5. Reply with version change, merge summary, and any action results

If the upgrade failed, report the error and rollback status from JSON.

### Post-Upgrade Actions

After upgrade succeeds, verify CLI-executed steps from the JSON result:

1. **Post-upgrade hook**: check the `post_upgrade_hook` step result — investigate on failure.
2. **Service**: check the `start_service` step result — manually restart on failure.
3. **Config**: If new config items added, inform user.
4. **Conflicts**: If `mergeConflicts` exists, review and re-merge.

Reply with version change, change summary, and any action results.

## C4 Mode — Self-Upgrade (zylos-core)

Same two-step pattern for upgrading zylos itself. **All information shown before confirmation.**

For a 0.9.x → 1.0 upgrade, check and explain the
[standalone Dashboard prerequisite](#standalone-dashboard-prerequisite) before
requesting upgrade confirmation; an older CLI's `--check` may not mention it.

### Step 1 — User requests

User: `upgrade zylos`

Run `zylos upgrade --self --check --json`. Then:

1. **Analyze changes**: Read changelog + fetch commit history via `gh api repos/zylos-ai/zylos-core/compare/v<current>...v<latest> --jq '.commits[].commit.message'` (with proxy). Synthesize change summary.
2. **Analyze templates**: Compare template changes with local files. Categorize as new / changed / unchanged.
3. **Reply with ALL information**:

```
zylos-core: 0.1.0 -> 0.2.0

Changes:
- Smart merge replaces preserve strategy for upgrades
- Three-way merge with diff3, automatic conflict backup

Template changes:
- New: memory/identity.md, memory/state.md
- Updated: CLAUDE.md, .claude/settings.json

Local skill modifications:
  M activity-monitor/scripts/heartbeat.js

Smart merge will handle modifications automatically.

Reply "upgrade zylos confirm" to proceed.
```

If already at the latest version and `pendingMigrations` is present, reply with
the databases instead (no changelog or template analysis):

```
zylos-core is up to date (v0.1.0), but these databases need migration:
- comm-bridge/c4.db: 1 -> 3
- scheduler/scheduler.db: 1 -> 3

Services stop during the migration and restart afterwards.

Reply "upgrade zylos confirm" to proceed.
```

After "upgrade zylos confirm", run `zylos upgrade --self --yes --json` and
continue with Step 2 below (there are no templates to deploy).

If already up to date and there is no `pendingMigrations`, reply:
`zylos-core is up to date (v0.1.0)`

### Step 2 — User confirms

User: `upgrade zylos confirm`

1. Run `zylos upgrade --self --yes --json`. If preflight or rehearsal reports
   an incompatibility, resolve it before retrying; no schema-extension flag bypasses it.
2. Deploy templates per user's decisions from Step 1 (new files: copy, changed: follow user choice, unchanged: skip)
3. **If `mergeConflicts` in result**: Review and re-merge backed-up local changes
4. Read the CLI completion and restart result; protected Core upgrade submits its own restart request. Follow its reported recovery action without submitting another restart. The command submits `restart_all` in every mode. An empty group-run snapshot returns `done_empty`. The router handles 0.x baseline sessions separately.
5. If `dashboard.state` is `degraded`, diagnose and repair Dashboard using `dashboard.errors` and `next`, then report what you fixed. A restore failure requires fixing its reported cause and restarting the service; other setup failures may require `zylos init` as directed by `next`. If `completion.dashboard` (and `dashboard.state`) is `stopped`, Dashboard was already stopped before the upgrade and remains stopped intentionally; no repair or `zylos init` is needed.
6. Read `warnings` in the result JSON. After the upgrade completes, carry out every entry starting with `Agent action required:`, then report what you did and the result. Each `serviceWarnings` entry names a service that is not online after the upgrade (for example one that had exited on an older database): restart it with `pm2 restart <name>`, confirm it is online, and report it.
7. Reply with version change and change summary
