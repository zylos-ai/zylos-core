# Upgrade Workflow

Component upgrades check the new release’s [minimum Core version](install.md#minimum-core-version). If a single-component upgrade preview reports incompatible Core metadata, resolve the reported reason before requesting installation approval. Batch previews report update availability without checking the downloaded manifests.

## Smart Merge

Upgrades use **smart merge**, a three-way merge strategy. Every file gets a definitive outcome:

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

### Merge Review (CLI Mode)

In CLI mode (`zylos upgrade`), the merge step reports how many files conflicted; the JSON `mergeConflicts` and the C4 `reply` list each conflict file with its backup path. There is no separate merge-review command: when a user asks to re-apply those local changes, follow the conversation-mode steps above.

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
- `items` — additional permissions requested by a Host upgrade
- `approvalRequired` — true when any of the added Host permissions are selectable
- `approvalDigest` — binds the downloaded Host package and the permission choices

**If already at latest version, inform user and stop.**

### Step 2: Analyze Changes, Compare Files, and Confirm

**All information must be presented BEFORE asking for confirmation.** No surprises after execution.

1. **Analyze changes**: Read `changelog` from JSON + fetch commit history via `gh api`. Synthesize a clear summary — don't just relay changelog text.
2. **Compare files**: Compare incoming version changes with the installed skill directory:
   - **New files**: list them
   - **Changed files**: show differences for user awareness
   - **Unchanged files**: skip
3. **Present everything** to user and ask for confirmation

Include the added permissions on the Host upgrade card. Label `hostDefault: true`
items **Enabled by default** and lock them. Label env, domain and route items
with `enforced: false` **Unrestricted on Host** and omit their checkboxes.
Identify sensitive actions, flag `*` as access to all public domains, and
preselect every selectable Dashboard item.

If the owner clears any checkbox, repeat the preview with one
`--decline <id>` per unchecked item. Use the new `approvalDigest` and pass the
same declines when applying the approved upgrade.

### Step 3: Execute CLI Upgrade

Confirm flow always uses a fresh download:

```bash
zylos upgrade <component> --yes --skip-eval --json
```

For a Host upgrade with permission choices, use the approved digest:

```bash
zylos upgrade <component> --yes --skip-eval --json --approve <approvalDigest> [--decline <id> ...]
```

Use the same source and version flags as in the preview. On
`approval_mismatch`, get a fresh preview and ask the owner to review it.

The CLI handles: stop service, backup, smart merge, npm install, manifest, cleanup.
The JSON output includes:
- `skill` field with updated hooks, config, and service info
- `mergeConflicts` — files where local was backed up (may be null)
- `mergedFiles` — files auto-merged via diff3 (may be null)
- `warnings` — present only when a step after a successful upgrade needs attention, such as a failed `pm2 save`

### Step 4: Verify Hooks and Service

The hook and recovery steps below apply to components that run on the host. For a component that runs in the sandbox, the CLI requests a sandbox upgrade instead, which runs as a separate transaction; check its progress with `zylos sandbox upgrade-status <component>`.

If recovery is blocked, the sandbox gateway keeps retrying. It raises an operational alert on the first failure for each component, whenever the error changes, and on the first failed retry at least 24 hours after the last attempt if the error persists. Successful recovery clears the alert state, and restarting the gateway starts the count again. See [system alert destinations](https://github.com/zylos-ai/zylos-core/blob/main/docs/status-notices.md#system-alert-destinations).

Before it backs up or replaces any files, the CLI runs the `lifecycle.hooks.pre-upgrade` script of the release being installed, read from its staged copy, if declared, reported as step 0 (`pre_upgrade_hook`). A hook first added in a release therefore runs when upgrading to that release. If the script is missing, escapes the skill directory, cannot start, or exits non-zero, the upgrade aborts with `failedStep: 0` and the CLI attempts to restart any service it stopped. Editing the installed SKILL.md does not fix a broken hook; upgrade to a release whose hook works.

When an upgrade fails after the code snapshot has been created, the CLI first stops the new service if the upgrade attempted to start it, then runs the `lifecycle.hooks.rollback` script of the release being installed, read from its staged copy, if declared, and then restores the old files and dependencies. The restore runs even when the hook fails. If that stop cannot be confirmed (PM2 still lists a process with the service name that is not `stopped`, or its process list cannot be read), the CLI runs neither the hook nor the restore. An unconfirmed stop (`stop_upgraded_service`), a missing, invalid, or failing hook (`rollback_hook`), or a failed restore (`restore_files`, `restore_dependencies`) is reported as a failed rollback step, and the CLI leaves service restart to the operator. In that case it also tries to keep the service stopped across a PM2 restart, reported as a separate `keep_service_stopped` step; if that fails, the CLI output and the C4 reply show its error, and the next `pm2 resurrect` may still start the old version. To recover by hand, fix the data first, or stop the service (or remove it with `pm2 delete`), check that `pm2 list` shows every other service you want to keep, then run `pm2 save --force`. After the declared hook and the applicable restore steps succeed, the CLI restarts a service that was online or errored before the upgrade; a failed restart is reported as `restart_service`.

The CLI executes the post-upgrade hook (if declared) and restarts the service (if it was online or errored before the upgrade; a stopped service stays stopped) automatically. If `pm2 save` fails after the new version is committed, the upgrade still succeeds and the result has a `warnings` entry, which the CLI output and the C4 reply show: run `pm2 save` so a PM2 restart starts the upgraded service rather than the previous definition.

Check the step results in the JSON output:

1. **Post-upgrade hook**: read the `post_upgrade_hook` step in the `steps` array. A `warning` means the hook did not complete successfully. Read `error` for the reason. With `ran: false`, first check the hook declaration in SKILL.md. With `ran: true`, Core attempted to start the hook, including cases where the process could not start. The warning lets the remaining steps run. Check the overall result and the later steps before reporting that the new version is installed. Tell the owner about the warning and check the component configuration against the hook. A migration may need to be applied manually. Older versions reported these problems as `skipped`, which now means no hook was declared.
2. **Service restart**: read the `start_service` step. If it failed, the upgrade failed and the CLI attempted rollback, so do not restart the service by hand yet; read `rollback.steps` first. If every rollback step succeeded, the previous version was restored and its service restart succeeded. Verify service health. If only `restart_service` failed, the previous version is restored, but the restart or the `pm2 save` after it failed: check `pm2 list`; if the service is online, run `pm2 save` and verify health; otherwise restore the service using the previous version's service definition, then verify its health and save the PM2 process list. If any other rollback step failed, the previous files or data may not be restored (when the stop could not be confirmed, the CLI ran neither the hook nor the file restore), and the CLI's `keep_service_stopped` attempt may itself have failed: check `pm2 list`, stop the service if it is running, follow the manual recovery above and fix the data, and only then start it.
3. Compare old and new SKILL.md config — if new required config items were added, collect them interactively.
4. **If `mergeConflicts` exists**: Review each conflict file. Read the backup (local version) and installed (new version), then re-apply local changes using Edit tool.
5. **Review managed Caddy routes**: On upgrade, only the existing port is preserved for each managed path. The host and all other route settings (path, `strip_prefix`, headers) come from the new version, so manual edits to those settings in managed blocks are overwritten. If the Caddy route result has `notice`, include its text in the user-facing report. It may say that an existing port could not be determined and the new default target was used, or that routes removed from the new manifest caused old managed blocks to be deleted. If Caddy is unavailable, the notice calls for manual removal of old blocks. Check the deployed route when that matters for access. Existing Host ports are also preserved across a switch to sandbox mode and back. See [Component sandbox](https://github.com/zylos-ai/zylos-core/blob/main/docs/component-sandbox.md) for components already in sandbox mode before this fix.

## Session Mode — Self-Upgrade (zylos-core)

### Standalone Dashboard prerequisite

Before helping a user upgrade from 0.9.x to 1.0 or later, check `zylos --version`
and `zylos list`. Zylos 1.0 includes Dashboard, so an installed standalone
`dashboard` component must first be uninstalled, keeping its data
(`zylos uninstall dashboard --yes`, never `--purge`), after the usual uninstall
confirmation; then continue the Core upgrade. Retained Dashboard data alone is not
an installed component. An older CLI's `--check` may not report this; if
`zylos upgrade --self --yes` stops with `DASHBOARD_STILL_INSTALLED`, nothing was
changed: uninstall it the same way and retry. Full steps:
[Standalone Dashboard](https://github.com/zylos-ai/zylos-core/blob/main/docs/self-upgrade-recovery.md#standalone-dashboard).

### Older source versions

When the instance being upgraded runs Core older than stable 0.9.3 (including
0.9.3 prereleases), first run `zylos upgrade --self --branch release/0.9.3`,
confirm `zylos --version` shows 0.9.3, then rerun the original upgrade command.
Stable 0.9.3 and later are supported sources. If the older updater rejects extra
tables or columns, keep complete backups and extension data while resolving it.
Details:
[Upgrading from 0.9.x](https://github.com/zylos-ai/zylos-core/blob/main/docs/self-upgrade-recovery.md#upgrading-from-09x).

### Core database schema extensions

The upgrade accepts and preserves tables and columns that users added to the
C4, scheduler and Dashboard databases; there is no schema-extension opt-in flag.
Show the user the reported database, table, and column names in the ordinary
upgrade review. If a planned new core name is occupied, or a declared table
deletion would remove user-added structure, the upgrade is blocked until the
operator resolves the conflict outside the upgrade. Unsupported schema versions,
an incomplete migration chain, SQLite integrity failures, missing or invalid
backups, and failed migration checks also block the upgrade.

Upgrade preflight and rehearsal reject a user-added ordinary `NOT NULL` column
without a usable default in a core table. Ordinary database open still succeeds;
writes to that table may fail with SQLite's `NOT NULL constraint failed` error,
naming the column. Repair by adding a usable default, allowing `NULL`, or moving
the data to a separate table.

The checks do not inspect indexes, triggers, or views (a core table rebuild can
lose user-created ones) or detect a same-count edit that changes row meaning. If
the user added such objects or relies on specific content, remind them to review
it after the upgrade.

### Step 1: Check + Download to Temp

```bash
zylos upgrade --self --check --json
```

If the user asked for a branch or a beta build, add the flag to the check
(`zylos upgrade --self --check --branch <b> --json`, or
`zylos upgrade --self --check --beta --json`) and keep the same `--branch <b>`
or `--beta` on every later command in this upgrade, Step 3 included. Without it,
Step 3 checks the stable channel again instead of installing the build the check
showed.

The CLI checks for updates and prepares analysis metadata. JSON output includes:
- `current`, `latest`, `hasUpdate` — version info. With `--branch`, `latest` is
  the version in the downloaded branch's `package.json` and `hasUpdate` is
  `true` whenever the branch check succeeds, even if the versions match (the
  check fails if the branch cannot be downloaded or its version cannot be read).
- `branch`, `latestCommit` — only with `--branch`: the branch name and the commit
  the downloaded branch was made from (`null` when it cannot be read)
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
  confirmation, then run `zylos upgrade --self --yes --json`, adding `--beta` if
  the check used it (Step 3; there are no changelog or template changes to review).
- no `pendingMigrations`: inform the user it is up to date and stop.

### Step 2: Analyze Changes, Compare Templates, and Confirm

**All information must be presented BEFORE asking for confirmation.** No surprises after execution.

1. **Analyze changes**: Read changelog from JSON + fetch commit history via `gh api`, synthesize change summary. After a `--branch` check, compare `v<current>` with the checked commit (`v<current>...<latestCommit>`, or `v<current>...<b>` when `latestCommit` is `null`), not with `v<latest>` (see [C4 mode Step 1](#step-1--user-requests))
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

Use the same `--branch <b>` or `--beta` as the Step 1 check, for example
`zylos upgrade --self --branch <b> --yes --json` or
`zylos upgrade --self --yes --beta --json`. With `--branch`, the fresh download
takes the branch's current commit, which can be newer than the check's
`latestCommit` if the branch moved.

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
2. Read the CLI's completion and restart result. Protected Core upgrade submits its own restart request; follow any reported recovery action without submitting another restart.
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
5. For Host, show the additional permissions using the card rules in
   [Step 2](#step-2-analyze-changes-compare-files-and-confirm).
6. Ask the owner to confirm the upgrade and their permission choices.

**You MUST analyze and explain what changed. Do NOT just show version numbers and ask to confirm.**

Example reply:
```
Upgrade telegram (Host) from 0.1.0 to 0.2.0?

Changes:
- Fixed dotenv path resolution that caused config loading failures
- Added admin CLI for managing groups and whitelist directly

File changes:
- New: hooks/pre-upgrade.js
- Updated: hooks/post-install.js, SKILL.md

Local changes: none

Additional permissions
- [x] Manage Telegram groups (sensitive)
- Group counts (enabled by default, locked)
- api.telegram.org (unrestricted on Host)

Actions: Confirm upgrade / Cancel
```

On plain-text channels, show the same upgrade details and number the selectable
permissions. Ask the owner to reply `upgrade telegram confirm` to accept the
choices as shown, or to explicitly confirm and name the permissions to decline.
Repeat the preview with those declines and use its digest and matching flags.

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

Reply "upgrade telegram confirm" to accept the shown choices, or explicitly
confirm the upgrade and name any permission you want to decline.
```

### Step 2 — User confirms

User: `upgrade telegram confirm`

1. For a Host upgrade with permission choices, run
   `zylos upgrade telegram --yes --skip-eval --json --approve <approvalDigest>`
   with all `--decline` values from the latest preview. For an upgrade with no
   permission choices, run `zylos upgrade telegram --yes --skip-eval --json`.
2. Check the `post_upgrade_hook` step. A `warning` lets the upgrade continue. Check the overall result, tell the owner about the warning, and investigate the hook and component configuration.
3. Verify the `start_service` step result — manually restart on failure
4. **If `mergeConflicts` in result**: Review and re-merge backed-up local changes
5. Reply with version change, merge summary, and any action results

If the upgrade failed, report the error and rollback status from JSON.

### Post-Upgrade Actions

After upgrade succeeds, verify CLI-executed steps from the JSON result:

1. **Post-upgrade hook**: check the `post_upgrade_hook` step. A `warning` lets the upgrade continue. Confirm the overall result, tell the owner about the warning, and investigate the hook and component configuration.
2. **Service**: check the `start_service` step result — manually restart on failure.
3. **Config**: If new config items added, inform user.
4. **Conflicts**: If `mergeConflicts` exists, review and re-merge.

Reply with version change, change summary, and any action results.

## C4 Mode — Self-Upgrade (zylos-core)

Same two-step pattern for upgrading zylos itself. **All information shown before confirmation.**

Before requesting upgrade confirmation, check and explain the
[standalone Dashboard prerequisite](#standalone-dashboard-prerequisite) (upgrades
from 0.9.x to 1.0 or later) and [older source versions](#older-source-versions)
(sources older than stable 0.9.3) when they apply; an older CLI's `--check` may not
mention them.

### Step 1 — User requests

User: `upgrade zylos`

Run `zylos upgrade --self --check --json`. For `upgrade zylos beta` add `--beta`;
for a branch (`upgrade zylos --branch <b>`) add `--branch <b>`. The CLI's `reply`
then asks for the matching confirmation, for example
`Reply "upgrade zylos --branch 'feat/x' confirm" to proceed.` or
`Reply "upgrade zylos beta confirm" to proceed.` Then:

1. **Analyze changes**: Read changelog + fetch commit history via `gh api repos/zylos-ai/zylos-core/compare/v<current>...v<latest> --jq '.commits[].commit.message'` (with proxy). Synthesize change summary. After a `--branch` check, `latest` is only the branch's version and a `v<latest>` tag may not exist or may not contain the branch's commits, so compare with the checked commit instead: `compare/v<current>...<latestCommit>`, or `compare/v<current>...<b>` when `latestCommit` is `null`.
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

This example is for the stable channel. After a `--branch` or `--beta` check,
end with the CLI's matching confirmation instead (`upgrade zylos --branch '<b>'
confirm` or `upgrade zylos beta confirm`).

If already at the latest version and `pendingMigrations` is present, reply with
the databases instead (no changelog or template analysis):

```
zylos-core is up to date (v0.1.0), but these databases need migration:
- comm-bridge/c4.db: 1 -> 3
- scheduler/scheduler.db: 1 -> 3

Services stop during the migration and restart afterwards.

Reply "upgrade zylos confirm" to proceed.
```

The CLI's own `reply` here only names the generic migration command, so this
confirmation comes from this guide: if the check used `--beta`, ask for
`upgrade zylos beta confirm` instead. After the confirmation, run
`zylos upgrade --self --yes --json` (add `--beta` if the check used it) and
continue with Step 2 below (there are no templates to deploy).

If already up to date and there is no `pendingMigrations`, reply:
`zylos-core is up to date (v0.1.0)`

### Step 2 — User confirms

User: `upgrade zylos confirm`

1. Run `zylos upgrade --self --yes --json`, with the same `--branch <b>` or
   `--beta` as the Step 1 check: `upgrade zylos --branch <b> confirm` runs
   `zylos upgrade --self --branch <b> --yes --json`, and `upgrade zylos beta confirm`
   runs `zylos upgrade --self --yes --beta --json`. If preflight or rehearsal reports
   an incompatibility, resolve it before retrying; no schema-extension flag bypasses it.
2. Deploy templates per user's decisions from Step 1 (new files: copy, changed: follow user choice, unchanged: skip)
3. **If `mergeConflicts` in result**: Review and re-merge backed-up local changes
4. Check the completion result as in [Session Mode Step 5](#step-5-review-conflicts--completion) items 2–4: the restart result (do not submit another restart), `dashboard.state`, `warnings` and `serviceWarnings`.
5. Reply with version change and change summary
