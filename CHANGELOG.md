# Changelog

All notable changes to zylos-core will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Upgrade notes
- Switching a component to Sandbox now pauses matching scheduled script tasks that run the component's code directly on the host. Review the tasks listed in the CLI or Dashboard preview before approving. Paused tasks stay paused, including after switching back to Host, until you resume or replace them. While one of them is running, the switch is refused; retry after it finishes. [#2270](https://github.com/zylos-ai/zylos-core/issues/2270)

### Added
- Components can declare periodic jobs under `schedules:` in `SKILL.md`. Core creates, updates and removes the scheduled tasks with the component's install, upgrade and uninstall, and each run follows the component's current mode: on the host in Host mode, inside its service in Sandbox mode. Install, upgrade and Sandbox switch previews list them. A failed run is recorded in the task history with its reason and does not wake the agent. See the component sandbox design (`docs/component-sandbox.md`, section 3.8). [#2270](https://github.com/zylos-ai/zylos-core/issues/2270)

## [1.4.0-beta.2] - 2027-01-02

This beta adds credential management for multiple accounts per engine, improves session and component lifecycle handling, and refines Dashboard performance and mobile usability. It also fixes the known beta.1 issues and several upgrade and sandbox edge cases.

### Upgrade notes
- Run `zylos upgrade --self --version 1.4.0-beta.2` (or `zylos upgrade --self --beta`). In Docker, run it inside the container.
- Operational alerts are now off by default. This includes automatic component upgrade results, sandbox startup diagnostics, session hosting changes, memory dreaming summaries and warnings, component API key changes, and system health alerts for memory pressure, high disk usage, and PM2 service errors. To enable delivery to your configured alert destination, run `zylos config set ops_alerts true`. [Status notices](docs/status-notices.md)
- Component sandbox extra mounts can no longer include `~/zylos/.env`, `~/zylos/.zylos` (which stores saved credentials) even read-only, runtime engine login directories, or a directory that contains one of them. After upgrading, components with such a mount fail to start. Remove the mount in Dashboard sandbox settings, save, and restart the component. If a component previously had such a mount, rotate the affected credentials.
- **Schemas and dependencies.** C4 is upgraded from schema 9 to 11, which adds records of sessions that are starting and a table for the credentials that session groups choose for themselves. Dashboard is upgraded from schema 34 to 35, which builds a new index once, taking about two seconds per million events in testing; the database file grew by about 10%. Scheduler schema 4 and npm dependencies are unchanged.
- Instances that add no engine credentials keep working as before on each engine's own login (`builtin`). Nothing needs to be done after upgrading.
- If engine settings already set a credential, for example `env` entries in `~/.claude/settings.json` for Claude, adding a credential for that engine, replacing it, making it the default or choosing it for a session group is refused until those settings are removed.
- On a Dashboard managing several machines, a machine that runs an older Dashboard shows its credentials card as failed to load until that machine is upgraded.

### Added
- In multi-session mode, group details in Dashboard now have a Stop action for every group except Origin. It does not work yet for groups on another managed machine.
- Engine credentials: save several credentials for each engine (API keys, Claude setup tokens and third-party tokens, and Codex or Antigravity subscription logins), choose a default for each engine, and let a session group use its own. Manage them with `zylos credential` and `zylos group credential`, or in Dashboard under Settings → AI settings, which also supports subscription sign-in. A change that affects running session groups lists them and asks for confirmation, then restarts only those groups. Health, quota and quota alerts are tracked for each credential, so a signed-out or rate-limited credential holds back only the sessions that use it. See [Engine credentials](docs/c4-public-cli.md#engine-credentials).
  Known limitations:
  - A session that is still starting when a key is replaced or the default changes may start with the previous credential. Restart it to use the new one.
  - A session that keeps running after its credential is replaced can write the old login back or cause the new credential to be marked as signed out. Restart sessions still running on the old login, and sign in again if the old login was restored.
  - During an incomplete install, choosing `f` (start fresh) still removes `.zylos`, including saved credentials, without a separate warning. Session groups that use those credentials must be changed or have their credentials reset before they can start.
  - Antigravity subscription logins rely on an undocumented file-storage setting of the Antigravity CLI. Checking an Antigravity login needs network access: during an outage, Antigravity sessions wait for their next retry and background tasks fail.
  - Restarting Dashboard during a subscription sign-in interrupts it. Start the sign-in again.
  - The full address of a Codex credential appears in Codex's process arguments and can be seen locally with `ps`.
  - After a key is replaced, quota and quota alerts can still reflect the previous account while sessions started with it are running. After those sessions stop, the displayed quota can still retain the previous reading until a new reading arrives or the quota window resets.
  - The Workbench attention banner reflects each engine's default credential. A group whose own credential fails shows the failure on the group itself.
- Owners receive a summary when messages have been waiting to be delivered for more than 25 minutes by default. Owners also receive a notice when the sandbox for an installed chat channel component fails to start.

### Changed
- Changing a group's runtime or model while its session is starting is now refused with a request to retry, instead of saving a change that the starting session might miss.
- `zylos init` treats a directory as a fresh install when its skills directory, `components.json`, `AGENTS.md` and `CLAUDE.md` are all absent, while preserving existing credentials, configuration and memory. If `.zylos`, skills and `components.json` are absent but `CLAUDE.md` or `AGENTS.md` exists, init treats the install as incomplete and asks whether to continue or start fresh (with `--yes`, it does not ask).
- `zylos upgrade <component> --branch <branch> --check` now detects new commits even when the version is unchanged. If the branch cannot be downloaded, `--branch` checks, including `--self`, report the failure instead of a result. The upgrade command suggested by `--self` checks keeps `--branch` or `--beta`.
- Sandbox mode switches skip an unnecessary restart when the component already runs in the requested mode.
- Antigravity sessions now start in Default mode.
- Repeated failed Origin starts now count toward the existing repeated-start alert, as continuation starts already did. See [Status notices](docs/status-notices.md).
- Session and delivery alerts explain how messages are affected and when the owner needs to act.
- Component commands start faster.
- When Core cannot confirm that a message reached a session, it normally waits five minutes, then alerts the owner only if the message has a reply address and got no reply. Set `ops_alerts` to `true` to be alerted in the other cases too. [#2526](https://github.com/zylos-ai/zylos-core/issues/2526)
- The agent investigates system health issues and tells you when they affect a feature you use. Component upgrade reminders are shown when the verified owner next sends a message.

### Fixed

- Broken component command declarations are isolated per component, so an invalid `SKILL.md` no longer blocks unrelated commands or component operations. [#2423](https://github.com/zylos-ai/zylos-core/issues/2423)
- The Dashboard Components page now reads live service status, so after a restart, a mode switch or a stop from the CLI it no longer shows the previous state for up to a minute.
- Dashboard now logs unexpected HTTP failures with the request path and error so generic failures can be diagnosed.
- The Components page switcher stays within the viewport on phone screens.
- Sandboxed components that start before the sandbox gateway now wait for it for up to 5 seconds instead of failing and sending a false alert.
- If the sandbox gateway starts while a component is still starting, it now checks the component's sandbox profile when the component registers, and refuses it if the profile has changed or been disabled.
- `zylos init` no longer ends with a `TypeError` when Antigravity is not signed in. [#2502](https://github.com/zylos-ai/zylos-core/issues/2502)
- When Codex reports that the selected model is unavailable or retired, the conversation now receives a notice asking to check or switch the model. [#2514](https://github.com/zylos-ai/zylos-core/issues/2514)
- When a sandbox component's service does not start after an upgrade, the sandbox gateway now stops retrying once the restart has kept failing for 10 minutes, attempts to stop the service and notify the owner; Core and component upgrades can be retried once its restart record is cleared. This does not release an instance that is already blocked by such a restart. While upgrades are blocked, `zylos upgrade --self` names the blocking component and what it is waiting for. See the component sandbox design (`docs/component-sandbox.md`, section 3.4). [#2426](https://github.com/zylos-ai/zylos-core/issues/2426)
- Repeated startup failures with the same error no longer flood the owner with sandbox alerts. A successful sandbox startup resets the alert cooldown. [#2439](https://github.com/zylos-ai/zylos-core/issues/2439)
- Host component upgrades now reject a new version whose `SKILL.md` declares `bin` as something other than a mapping. The installed files stay at the current version.
- Changing the default runtime or default model now also restarts sessions that were still starting at the time, once they are ready, so they pick up the change. `zylos runtime <name>` waits for them by default.
- Host installs and upgrades accept component sources that fail Sandbox staging checks, and terminal install previews show a permission summary instead of raw JSON (`--json` still outputs JSON). Host upgrades now refuse a new version whose `SKILL.md` links outside the package instead of silently dropping the link (#1733). [#2424](https://github.com/zylos-ai/zylos-core/issues/2424)
- Host component upgrades now report a post-upgrade hook that failed or could not start: the upgrade still completes without rolling back, the step is reported as a warning, and automatic upgrades tell the agent instead of reporting a plain success. Manual upgrades show the same warning in their output and reply.
- Weekly memory tidy now archives decision pages marked `archived` when
  they are more than 30 days old.
- `zylos upgrade --self` and `zylos upgrade --self --check` no longer list files in component skills as Core local modifications.
- Memory dreaming no longer skips existing project and decision pages whose filenames don't follow the current naming rule (such as `plan-1.2.md`); new pages must still follow it. The warning for a page header that could not be repaired now says what is wrong.
- On phone-width screens, Dashboard's conversation header shows restricted states such as Authentication required in the warning color instead of grey, as on desktop.
- When Core saves `zylos component setup` values to `.env`, an empty value no longer clears an existing key, and empty values are not written. [#2425](https://github.com/zylos-ai/zylos-core/issues/2425)
- Dashboard now keeps SQLite's query planner statistics up to date, checking after startup and every hour, so long-running instances with a large event history read less data each time the workbench refreshes.
- Dashboard workbench refreshes read less event data when groups are busy.
- In multi-session mode, you can now open Agent-started Dashboard conversations and find them in My conversations before the first ordinary message. After upgrading, previously hidden conversations containing only internal messages also appear in the list.

## [1.4.0-beta.1] - 2026-12-29

First beta of 1.4.0, on top of 1.3.3. On hosts that can run bubblewrap,
service components with a `sandbox` section install into the component sandbox
by default once the owner approves the permissions they request (see Changed
for the conditions), installed Host components can move into the
sandbox and back, and component commands run through `zylos component exec`
in the component's current mode. Dashboard has a new look. Short-name installs
work for all official components when the online registry cannot be reached.

### Upgrade notes

- Run `zylos upgrade --self --version 1.4.0-beta.1` (or
  `zylos upgrade --self --beta`). In Docker, run it inside the container.
- **Behaviour changes.** Read Changed before upgrading, in particular the
  sandbox default for new service component installs and command routing
  through `zylos component exec`, and the service environment entry under
  Fixed if you rely on a proxy set only in your shell. Components that are
  already installed keep their current mode after the upgrade.
- **Known issues in this beta.** One component with a missing or invalid
  `SKILL.md` makes every component command and every install, upgrade and
  uninstall fail until it is removed (#2423). An interactive `zylos add` that
  installs on the Host can reject packages it used to accept and prints the
  raw preview (#2424). `zylos component setup` with an empty value replaces
  the existing `.env` value with an empty one (#2425); to keep an existing
  value, leave the key out instead of passing an empty value.
- **Schemas and dependencies.** C4 schema 9, Dashboard schema 34 and scheduler
  schema 4 are unchanged. npm dependencies are unchanged.

### Added

- Component sandbox approval: installing a component into the sandbox shows each permission it requests for the owner to approve, either by answering the terminal prompt or with `zylos add <component> --approve <digest>` using the preview's digest (`--decline <item>` leaves an item out). See [Component sandbox](docs/component-sandbox.md).
- Installed Host components can be moved into the sandbox with approval (`zylos sandbox enable <component>`, then `--approve <digest>`, or from the Dashboard) and moved back with `zylos sandbox disable <component>`. After lark or feishu (new versions) switches mode, its bot identity keeps working, but a personal user login (`lark-cli auth login`) is not carried over: log in again in a mode where you have not logged in before.
- `zylos component exec <component> -- <command>` runs a component's command in the component's current mode, from `~/zylos/workspace/share/<component>/`. `zylos component setup <component>` reruns a component's configuration and post-install hooks in its current mode.
- Components can require a minimum Core version (`engines.zylos` in `SKILL.md`). From this release, Core refuses to install or upgrade a component that requires a newer Core or declares a malformed value; Core 1.3.3 and earlier ignore the field.
- A sandboxed component keeps its HOME (for example a CLI login) between runs when its `SKILL.md` declares `persistent_home: true` in the `sandbox` section; by default HOME is cleared when the sandbox exits. The owner can change this per component in the Dashboard. See [Component sandbox](docs/component-sandbox.md).

### Changed

- Agent sessions route commands declared by installed components through `zylos component exec`. In Host mode, direct invocations now resolve relative paths from `~/zylos/workspace/share/<component>/`.
- If two components provide the same command name, upgrade both together. During a mixed-version upgrade or rollback, a component without a declaration can have its direct calls routed to the other component. Once both declare the name, direct calls print the choices. Scripts and scheduled jobs whose PATH finds that entry must use `zylos component exec <component> -- <command>` to select a provider.
- The entry applies through PATH. A full path to a component file or globally installed command can bypass it.
- Dashboard has a new look: the top bar, colours, buttons and switches change on every page, and the Overview and Conversations pages are redesigned. The Overview adds Groups, Cost today and System cards, today's hourly cost and a line showing when it last updated; run mode and account quota moved to the Host status panel. Other pages keep their layout and control sizes for now, but their text sizes change too.
- On hosts that can run bubblewrap, a service component whose `SKILL.md` has a `sandbox` section now installs into the sandbox by default, unless it must run on the Host (see [Component sandbox](docs/component-sandbox.md) for the conditions). `zylos add` then shows the permission preview and waits for approval instead of installing directly. `--yes` accepts the permissions checked by default, and `--host` installs on the Host.
- Automatic upgrades of Host components pause with `approval_required` when the new version requests Dashboard permissions that need the owner's approval. Upgrade the component manually to review and approve them.
- A Core upgrade is refused with `COMPONENT_OPERATION_IN_PROGRESS` while a component mode switch or sandbox upgrade is unfinished, and mode switches are refused while Core is upgrading.
- When Core saves values from `zylos component setup` or installation to `.env`, they now replace keys that already exist. Keys left out keep their values.

### Fixed

- Custom web route ports are preserved when a component switches back from sandbox to Host mode. Components already in sandbox mode before this fix still use the default ports when switched back and need to be configured again (see [Component sandbox](docs/component-sandbox.md)).
- Sandboxed components can receive public web requests on a custom port; see [Component sandbox](docs/component-sandbox.md) for when this applies.
- Component services recreated during upgrades and sandbox transitions keep their existing environment and no longer pick up variables set only in the shell running the upgrade. To keep using a proxy, configure it in `.env` for sandboxed components and Host components that read `.env`. For other Host components, use the component's own proxy settings.
  Services keep values they already inherited. To clear unwanted values, run `pm2 kill` followed by `zylos start` from a clean shell.
- Uninstalling a component with public web access no longer warns that sandbox web routes could not be reloaded when the sandbox gateway was idle.
- On macOS, host components can use granted Dashboard capabilities such as inference and speech, and writing component permissions no longer fails with `ENOENT`.
- Dashboard: on phones, a run at either end of the Scheduled tasks timeline is
  no longer cut off. On the Conversations page, buttons that were still 30 px,
  such as those in the group details and the images and files panels on
  desktop, now use the page's 36 px size.
- Weekly memory tidy can now condense oversized pages whose header is followed
  directly by a section heading. It also shortens very long headers while
  keeping the title, Status, and Updated.
- Dashboard: line charts with a second unit no longer draw the end-of-line
  value labels over the right-hand axis, and on phones the left axis title no
  longer overlaps its ticks. Charts over time with more than one unit can
  leave out an axis title that only repeats the unit shown on each tick.
- `zylos add <short name>` finds every official component when the online
  registry cannot be reached (before, only browser, lark and telegram were
  bundled). An unknown short name is reported as not found, also with
  `--branch`, with a hint to use the full GitHub repository name.

## [1.3.3] - 2026-12-28

Patch release on top of 1.3.2. In multi-session mode, a new Dashboard
conversation can choose its AI engine, model and effort before its first
message. Host and sandbox components can open streaming speech-to-text
WebSockets over `dashboard.sock`. Memory dreaming processes a large backlog in
parts, stops retrying calls that hit a recognized context overflow, and picks
up rule and identity review candidates from interrupted rounds. Core-launched
Claude sessions no longer update Claude Code on their own, and a blocked
sandbox component upgrade no longer alerts the owner on every retry. Dashboard
line charts spread end labels that collide, and rows of metric tiles stay two
per row in narrow messages. This release contains the 1.3.3-beta.1 changes and
three further PRs.

### Upgrade notes

- Run `zylos upgrade --self`. In Docker, run it inside the container.
- **Claude Code auto-updates (#2348, #2349).** Core-launched Claude sessions
  now run with `DISABLE_AUTOUPDATER=1`, which overrides a value set in the
  parent environment or an allowlisted `.env` entry. Running sessions pick it
  up when they restart. Core requests a session restart after the upgrade; if
  it reports that a manual restart is required, restart the session to pick up
  the setting. Upgrade Claude Code explicitly, for example with the
  `upgrade-claude` skill or `claude update`.
- **Dream review material (#2350, #2364).** A round now saves its review
  material at
  `activity-monitor/memory-dreaming/reviews/<date>-<uuid>/rule-review.json`
  instead of the daily record directory; the queued review and the alert for
  a failed enqueue point there. Only rounds that run under 1.3.3 (or
  1.3.3-beta.1) are recovered: rounds that ran under 1.3.2 are not.
- **Launch configuration permissions (#2369).** Choosing the AI configuration
  of a new conversation needs multi-session mode. An API key that sends
  `launchConfig` needs `groups.settings` in addition to `conversations.send`.
- **Schemas and dependencies.** C4 schema 9, Dashboard schema 34 and scheduler
  schema 4 are unchanged. npm dependencies are unchanged.

### Added

- **AI configuration for a new conversation (#2368, #2369, #2372).** In
  multi-session mode, a Dashboard draft shows the AI configuration button
  beside Send. The chosen engine, model and effort are saved as the
  conversation's overrides together with its first message, so its first run
  already uses them. Choosing only an engine uses that engine's current
  default model and effort. Nothing is saved until the first send; until then,
  reloading or closing the draft forgets the choice. If the choice can no
  longer be used when the message is sent, the message is not sent and the
  text is kept. API callers pass `launchConfig` on a draft's first send; see
  `skills/dashboard/docs/api.md`.

### Changed

- **Claude Code auto-updates (#2348, #2349).** Core-launched Claude sessions
  run with `DISABLE_AUTOUPDATER=1`; see Upgrade notes.
- **AI configuration summary (#2372).** The summary says whether a
  conversation follows the global default or has an override.

### Fixed

- **Blocked sandbox upgrade alerts (#2355, #2373).** While a sandbox component
  upgrade's recovery is blocked, the gateway keeps retrying but alerts the
  owner only on the first failure, when the error changes, and about once a
  day while the same error persists. Restarting the gateway starts over. See
  `skills/component-management/references/upgrade.md`.
- **Unconfirmed first send in a draft (#2369).** When the result of a draft's
  first send was unknown and the message turns out not to have been stored,
  the draft now accepts a new send instead of staying pending.
- **Streaming speech-to-text over component sockets (#2365, #2367).** Host and
  sandbox components with `stt.use` can now open the streaming speech-to-text
  WebSocket over `dashboard.sock`, authenticated by its stream ticket. A
  sandboxed component needs `stt.use` granted in its sandbox profile. See
  `skills/dashboard/docs/api.md`.
- **Dreaming second stage on a large backlog (#2347, #2351).** The second stage
  sends a large backlog in parts instead of one call, and splits a part that
  hits a recognized context overflow (Claude Code and Codex); a single record
  that still overflows is skipped with a warning. A call that still fails after
  its retries stops the remaining parts and the weekly steps; parts committed
  earlier keep their coverage. Each part repeats the memory indexes and rules,
  so a split backlog uses more input tokens. See `docs/memory-dreaming.md`.
- **No retries on a context overflow (#2361, #2362).** Extraction, the weekly
  tidy review and page condensing no longer retry a call that failed with a
  recognized context overflow (Claude Code and Codex). Other failures are
  still retried.
- **Pending review candidates (#2350, #2364).** A round saves its rule
  candidates and the types that triggered identity review before it advances
  coverage. The next round to reach the review step picks up pending
  candidates from interrupted rounds, including same-day retries, and retries
  a failed enqueue. An interrupted or uncertain enqueue can still submit the
  same review twice.
- **Dashboard line chart end labels (#2356, #2360).** End-of-line value
  labels that would overlap are spread apart, with a thin leader in the
  series colour to the line's end point.
- **Metric tiles on narrow messages (#2353, #2354).** When the message content
  container is 560 px wide or less, a columns row that holds only metric tiles
  keeps two columns instead of stacking every tile. Other rows still collapse
  to one column.

### Documentation

- `docs/memory-dreaming.md` lists which dreaming calls are retried, adds the
  10-minute limit of the weekly global rules review, and says that review
  makes at most one call per round (#2357, #2358).

## [1.3.3-beta.1] - 2026-12-27

First beta of 1.3.3, on top of 1.3.2. Host and sandbox components can open
streaming speech-to-text WebSockets over `dashboard.sock`. Memory dreaming
processes a large backlog in parts and splits a part that hits a recognized
context overflow (Claude Code and Codex). Rule and identity review candidates
from interrupted rounds are picked up by a later round. Core-launched Claude
sessions no longer update Claude Code on their own. Dashboard line charts
spread end labels that collide, and rows of metric tiles stay two per row in
narrow messages.

### Upgrade notes

- Run `zylos upgrade --self --version 1.3.3-beta.1`. `zylos upgrade --self
  --beta` instead picks the newest release, prereleases included, within the
  installed major version, so it moves to later betas as they are tagged. In
  Docker, run it inside the container.
- **Claude Code auto-updates (#2348, #2349).** Core-launched Claude sessions
  now run with `DISABLE_AUTOUPDATER=1`, which overrides a value set in the
  parent environment or an allowlisted `.env` entry. Running sessions pick it
  up when they restart. Core requests a session restart after the upgrade; if
  it reports that a manual restart is required, restart the session to pick up
  the setting. Upgrade Claude Code explicitly, for example with the
  `upgrade-claude` skill or `claude update`.
- **Dream review material (#2350, #2364).** A round now saves its review
  material at
  `activity-monitor/memory-dreaming/reviews/<date>-<uuid>/rule-review.json`
  instead of the daily record directory; the queued review and the alert for
  a failed enqueue point there. Recovery of pending candidates starts with
  rounds that run under 1.3.3-beta.1: rounds that ran under 1.3.2 are not
  recovered.
- **Schemas and dependencies.** C4 schema 9, Dashboard schema 34 and scheduler
  schema 4 are unchanged. npm dependencies are unchanged.

### Changed

- **Claude Code auto-updates (#2348, #2349).** Core-launched Claude sessions
  run with `DISABLE_AUTOUPDATER=1`; see Upgrade notes.

### Fixed

- **Streaming speech-to-text over component sockets (#2365, #2367).** Host and
  sandbox components with `stt.use` can now open the streaming speech-to-text
  WebSocket over `dashboard.sock`, authenticated by its stream ticket. A
  sandboxed component needs `stt.use` granted in its sandbox profile. See
  `skills/dashboard/docs/api.md`.
- **Dreaming second stage on a large backlog (#2347, #2351).** The second stage
  sends a large backlog in parts instead of one call, and splits a part that
  hits a recognized context overflow (Claude Code and Codex); a single record
  that still overflows is skipped with a warning. A call that still fails after
  its retries stops the remaining parts and the weekly steps; parts committed
  earlier keep their coverage. Each part repeats the memory indexes and rules,
  so a split backlog uses more input tokens. See `docs/memory-dreaming.md`.
- **No retries on a context overflow (#2361, #2362).** Extraction, the weekly
  tidy review and page condensing no longer retry a call that failed with a
  recognized context overflow (Claude Code and Codex). Other failures are
  still retried.
- **Pending review candidates (#2350, #2364).** A round saves its rule
  candidates and the types that triggered identity review before it advances
  coverage. The next round to reach the review step picks up pending
  candidates from interrupted rounds, including same-day retries, and retries
  a failed enqueue. An interrupted or uncertain enqueue can still submit the
  same review twice.
- **Dashboard line chart end labels (#2356, #2360).** End-of-line value
  labels that would overlap are spread apart, with a thin leader in the
  series colour to the line's end point.
- **Metric tiles on narrow messages (#2353, #2354).** When the message content
  container is 560 px wide or less, a columns row that holds only metric tiles
  keeps two columns instead of stacking every tile. Other rows still collapse
  to one column.

### Documentation

- `docs/memory-dreaming.md` lists which dreaming calls are retried, adds the
  10-minute limit of the weekly global rules review, and says that review
  makes at most one call per round (#2357, #2358).

## [1.3.2] - 2026-12-27

Patch release on top of 1.3.1. Automatic memory dreaming now runs at 08:00
by default, can be switched off from the Dashboard or `zylos config`, and
catches up missed weekly steps. The daily memory snapshot, scheduled
separately, now catches up later the same day when its 03:00 hour is missed.
GitHub downloads no longer fail on slow connections because of a fixed
60-second limit. Core-managed Codex launches raise the project
instruction budget from 32 to 64 KiB, and a sandboxed component can be
installed again after it was uninstalled.

### Upgrade notes

- Run `zylos upgrade --self`. In Docker, run it inside the container.
- **Slow connections (#2325, #2327).** The download fix takes effect with the
  1.3.2 CLI. The upgrade to 1.3.2 itself still runs the 1.3.1 download code,
  which stops each GitHub download after 60 seconds. If the upgrade fails
  that way, use another network or pass `--upstream-config` with a faster
  mirror.
- **Dream time (#2333, #2335).** An instance that has not set
  `memory_dream_hour` moves its automatic dream from 02:00 to 08:00 in the
  workspace time zone. A saved `memory_dream_hour` is kept. An automatic
  dream that already ran on the upgrade day does not run automatically again
  that day; `zylos dream` can still retry a failed or interrupted round.
  With the default 08:00, a round runs after the 03:00 daily memory
  snapshot, so its memory changes are first committed by the next successful
  snapshot, usually the next day's.
- **First weekly steps after upgrade (#2333, #2335).** 1.3.2 records the
  weekly rules review and page tidy separately and starts with no completion
  dates, so both are due in the first round that reaches the weekly stage.
  That round can fall on a day other than `memory_tidy_weekday`, and it can
  repeat steps that already ran under 1.3.1 in the same week.
- **Codex project document budget (#2339, #2340).** Core-managed Codex
  launches pass `-c project_doc_max_bytes=65536`, which takes precedence over
  `project_doc_max_bytes` in user and project `config.toml` files. A larger
  custom value is reduced to 64 KiB and a smaller one is raised to 64 KiB.
- **Schemas.** C4 schema 9, Dashboard schema 34 and scheduler schema 4 are
  unchanged.

### Added

- **Automatic dreaming switch (#2333, #2335, #2336).** `memory_dream_enabled`
  (default `true`) turns automatic daily dreaming and its weekly steps on or
  off. Set it with `zylos config set memory_dream_enabled true|false` or with
  the new switch on the Dashboard **Memory dreaming** card under Settings >
  AI settings, which asks for confirmation. While it is off, a running round
  finishes, daily memory snapshots continue, `zylos dream` still works, and
  the Dashboard memory backlog card marks no group as late. When it is turned
  back on, the next round processes the eligible backlog together in one diary
  under the same midnight cutoff, which can use more model tokens after a long
  pause. `GET /api/instance` reports `dream_enabled`, and
  `PUT /api/instance/defaults` accepts `kind: "dream-enabled"` with a boolean
  `enabled`.

### Changed

- **Dream schedule and input (#2333, #2335).** Automatic dreaming defaults to
  08:00. For each group, a round reads the not yet summarized conversation
  (delivered incoming messages and outgoing replies) in ID order and stops
  before the first message stamped at or after local midnight of the run
  date. Later messages in that group wait for a later round, even if one of
  them has an older timestamp. The weekly global
  rules review and page tidy record their completion separately: if either has
  not completed since the latest configured `memory_tidy_weekday`, it runs in
  the next round that reaches the weekly stage, instead of only on that
  weekday. The daily memory snapshot runs at the first scheduler tick at or
  after 03:00 on the same day, instead of only during the 03:00 hour; as
  before, a failed snapshot is not retried until the next day.
- **Memory backlog alert (#2333, #2336).** A group on the Dashboard memory
  backlog card is late more than one hour after the scheduled start of the
  round that should read its oldest pending message, instead of after 24
  hours. The Dashboard computes that time from the schedule, so the rule also
  applies when the supervisor is offline or the round is deferred. If the time
  zone or Dream hour cannot be read, or the schedule cannot be computed, the
  24-hour rule still applies.
- **Codex project instructions (#2339, #2340).** For Core-managed launches,
  the combined budget for the project instruction files Codex discovers rises
  from Codex's 32 KiB default to 64 KiB. At launch, Core logs a warning when
  the Zylos root `AGENTS.md` alone is larger than 64 KiB, and Codex still
  starts. The warning checks only that file's size; other project documents
  Codex reads first count against the same budget and can use it up without
  a warning.
- **Handoff guidance (#2337, #2338).** The Claude, Codex and Antigravity system
  instructions say when to write the scope handoff: when the system asks for
  one, when a commitment or decision must survive an unexpected session end,
  or when a listed item is finished, and not after every step.

### Fixed

- **GitHub downloads on slow connections (#2325, #2327).** Core, component and
  Caddy downloads from GitHub are no longer killed after a fixed 60 seconds
  (120 seconds for Caddy) while data is still arriving. A download now stops
  when the transfer stays below 1 KiB/s for 60 seconds, when it cannot connect
  within 30 seconds, or after 30 minutes in total per download attempt,
  including redirects. A timeout produces a sanitized message without URLs or
  curl output: it names the stall, connect or 30-minute reason when known, and
  is generic otherwise.
- **Reinstalling a sandboxed component (#2334, #2341).** After uninstall left
  the component's sandbox profile behind, an approved `zylos add --sandbox`
  of the same component failed with `EEXIST`. The install now replaces that
  profile with the one from the approved preview, with default grants and
  `autoUpgrade` off. If the install fails before the code is published and
  the attempt still owns the profile it wrote, it restores the saved bytes of
  the previous profile, or removes the new profile when no previous profile
  could be read safely. The saved copy is checked for file safety only; its
  JSON is not parsed.

### Known limitations

- On a slow link, `zylos upgrade` and component installs can run for several
  minutes, up to the 30-minute cap; with a GitHub token, the token fallback
  after a failed public download can double that. The Dashboard **component**
  upgrade preview still stops after its own 120 seconds and can leave the
  download it started running in the background, along with its temporary
  directory (#2329). Git-source component fetches keep their 60-second limit.
  (#2327)
- Two concurrent failed installs of the same sandboxed component can leave one
  attempt's default profile, which the next approved install replaces. (#2341)

### Internal

- Move the sandbox reinstall integration tests to `test/`, and adjust one
  test's fixture and description. (#2334, #2344)

## [1.3.1] - 2026-12-26

Patch release on top of 1.3.0. Dashboard runs routine SQLite WAL checkpoints
off its main thread and no longer replays its whole event history at startup
when there is no session snapshot to restore; both could block its requests
for seconds. The components page shows how long an online service has run.

### Upgrade notes

- Run `zylos upgrade --self`. In Docker, run it inside the container.
- **better-sqlite3 12.11.1 (#2314).** Core and the comm-bridge skill move from
  better-sqlite3 12.6.2 to 12.11.1, which bundles SQLite 3.53.2. It is a
  native module: npm installs its prebuilt binary for the instance's Node.js
  version and platform, and builds it from source if that fails, which needs
  a supported Python 3 version, make and a C/C++ toolchain. If neither works,
  the upgrade fails.
- **Schemas.** C4 schema 9, Dashboard schema 34 and scheduler schema 4 are
  unchanged.

### Changed

- **Dashboard WAL checkpoints in a worker (#2314).** With SQLite 3.51.3 or
  newer, Dashboard checkpoints its database from a separate worker, normally
  every five seconds and with backoff after failures, instead of inside a
  write on the main thread, so a routine checkpoint no longer holds up HTTP
  requests; other slow writes can still do so (#2315). With older SQLite the
  worker stays off and SQLite's default automatic checkpoint (1,000 frames)
  is used. The main thread turns automatic checkpoints back on after three
  failed or timed-out worker runs in a row, while the WAL has a high backlog,
  or when the WAL reaches four times its 64 MiB high watermark without
  shrinking, until the condition clears. While the worker is on, Dashboard
  logs a warning when the WAL file stays above 256 MiB for 60 seconds, free
  disk space drops below 1 GiB, or pending frames see no backfill progress
  for five minutes.
  `/api/health` adds a `checkpoint` field for callers that receive health
  details, also when the worker is off. See
  `skills/dashboard/docs/modules/db-maintenance.md`.

### Fixed

- **Dashboard startup without a snapshot (#2263, #2324).** When startup cannot
  restore a matching Origin snapshot, Dashboard skips replaying the retained
  event history, which could block it for several seconds. It moves its
  cursor to the newest stored event and builds state from the events that
  arrive after it. A failed restore leaves no partial state. With a restored
  snapshot, events after the snapshot's cursor are still replayed.
- **Component running time (#2302, #2303).** The components page shows how
  long an online service has run when its start time is valid, instead of
  "None". A missing or invalid start time still shows "None".

### Known limitations

- In a synthetic sustained-write benchmark, Dashboard's longest single write
  stall was longer than on main before #2314: 3.3–4.2 s against 1.8–3.2 s.
  With a full Dashboard importing core logs, the longest stall was 2.0 s on
  both. The longest stalls came from ordinary main-thread writes slowed by
  disk writeback and from a main-thread checkpoint while automatic
  checkpoints were turned back on. Moving writes off the main thread is
  tracked in #2315. (#2314)

### Internal

- Stabilize the TTL fallback case of the session release integration test
  when a clock second boundary falls inside its setup. (#2305, #2307)

## [1.3.0] - 2026-12-25

Minor release on top of 1.2.2. Inference now selects a provider and a model
instead of a profile, and Core can run it on every installed runtime that
supports inference and is not confirmed signed out, not only the default one.
This changes the inference API and withdraws the profile-based inference API of
1.2.2. The project changes this API in a minor version because it shipped only
in 1.2.2. Graceful group stops survive new work, whole restarts can leave
eligible idle session groups stopped until their next message, rerunning a
runtime switch repairs sessions still on another runtime, and `.env` writes
keep values that contain `$`. Dashboard warns in the group editor when the
default model is not offered and splits the usage page's Other cost by caller.
This release contains the 1.3.0-beta.1 changes; nothing changed after that
beta.

### Upgrade notes

- Run `zylos upgrade --self`. In Docker, run it inside the container.
- **Breaking: inference API (#2310).** The profile-based inference API of
  1.2.2 is withdrawn: do not build new callers on it. Discovery returns
  `infer.providers` instead of `infer.profiles`, and a request selects
  `provider` and `model`:
  - Built-in runtime inference: `profile: "runtime"` with a bare model ID
    becomes `provider: "core"` with `model: "<runtime>/<model ID>"`, for
    example `claude/<model ID>`.
  - External provider: `profile: "<profile name>"` becomes
    `provider: "<component name>"` with `model: "<profile name>"`.
  - `effort`: send one of the model's listed `efforts` when the list is not
    empty, and omit it when the list is empty.

  Requests that contain `profile` return 400 `invalid_request`. An unknown
  provider, runtime or model returns 404 `model_not_found`, and a Core model
  ID without the `<runtime>/` prefix returns 400. Upgrade every caller
  together with Core, including Desk v0.4.2, which still sends `profile`.
  Provider components need no change: Core still sends the selected model ID
  as `profile` to the provider's `POST /v1/infer`, as in 1.2.2.
- **Inference on every available runtime (#2310).** In 1.2.2 the built-in
  `runtime` profile used only the default runtime. Now the `core` provider
  lists the selectable catalog models (not deprecated and supported by the
  installed CLI) of every installed runtime that supports inference, unless a
  local check confirms that the runtime is signed out (an inconclusive check
  keeps its models listed). A caller holding `infer.use` can select any of
  them, and each request runs on the owner's account for that runtime.
  Per-caller quotas still apply, and the instance-wide limit
  `infer_runtime_concurrency` (default 2) is shared by all runtimes.
- **Whole restarts and idle groups (#2286).** In multi-session mode, a whole
  restart for an upgrade (a Core upgrade, a runtime CLI upgrade through
  `upgrade-claude`, `restart-claude`, or a runtime hook change that needs new
  sessions) does not relaunch a non-Origin session group when all of these
  hold: it had been idle for at least `session_evict_min_idle_seconds`
  (5 minutes by default) before the upgrade check, it acknowledged the check in
  time, and it was still idle, with no unfinished turn or new activity, when it
  stopped. It starts again on its next message. Origin, groups with queued
  messages or active subagents, and groups marked `--evict-exempt` or
  `--ttl-exempt` are relaunched as before.
- **Schemas and dependencies.** C4 schema 9, Dashboard schema 34 and scheduler
  schema 4 are unchanged. npm dependencies are unchanged.

### Added

- The usage page's "Including Other $X" line folds open to the cost of each
  caller in the selected period: each component's inference, memory dreaming,
  conversation naming, inference without a component name, any other named
  caller, and unlabeled usage. The line folds open only when there is at least
  one item, and the items add up to the Other total (#2289).
- The group configuration editor warns when the group follows its runtime's
  default model and the live catalog no longer offers it, and points to AI
  settings. The model warnings in the editor and on the AI settings page are
  reworded to match (#2288).

### Changed

- **Breaking:** Inference discovery returns `infer.providers`, and requests
  select `provider` and `model`. Core model IDs use `<runtime>/<model ID>` and
  can select any available runtime; discovery reports each runtime's
  availability. Requests containing `profile` return 400, and an unknown
  provider or model returns 404 `model_not_found`. An `infer.use` grant
  permits selection of all available runtime accounts (#2310).
- Whole restarts in multi-session mode no longer relaunch eligible idle
  non-Origin session groups; they start again on their next message (#2286).

### Fixed

- Graceful group stops from the CLI and Dashboard survive work delivered before
  the release fence, including the message that started the group's first
  turn. When the CLI times out, it now says that the original run's exit could
  not be confirmed (#2189).
- Rerunning `zylos runtime <current runtime>` restarts ready sessions that
  follow the default runtime but are still running another runtime, after the
  same `--yes` confirmation as a switch (#2238).
- Writing a runtime setting to `.env` keeps a value containing `$` literal and
  updates every `KEY=` line of that key. The sandbox environment file for
  components now round-trips every value when neighbouring lines interact, or
  fails with `INVALID_SANDBOX_ENV` when the set cannot be written losslessly
  (#2280).

## [1.3.0-beta.1] - 2026-12-25

First beta of 1.3.0, on top of 1.2.2. Inference now selects a provider and a
model instead of a profile, and Core can run it on every installed runtime that
supports inference and is not confirmed signed out, not only the default one. This changes the inference API
and withdraws the profile-based inference API of 1.2.2. The project changes
this API in a minor version because it shipped only in 1.2.2. Graceful group
stops survive new work, whole restarts can leave eligible idle session groups
stopped until their next message, rerunning a runtime switch repairs sessions
still on another runtime, and `.env` writes keep values that contain `$`.
Dashboard warns in the group editor when the default model is not offered and
splits the usage page's Other cost by caller.

### Upgrade notes

- Run `zylos upgrade --self --version 1.3.0-beta.1` (or
  `zylos upgrade --self --beta`). In Docker, run it inside the container.
- **Breaking: inference API (#2310).** The profile-based inference API of
  1.2.2 is withdrawn: do not build new callers on it. Discovery returns
  `infer.providers` instead of `infer.profiles`, and a request selects
  `provider` and `model`:
  - Built-in runtime inference: `profile: "runtime"` with a bare model ID
    becomes `provider: "core"` with `model: "<runtime>/<model ID>"`, for
    example `claude/<model ID>`.
  - External provider: `profile: "<profile name>"` becomes
    `provider: "<component name>"` with `model: "<profile name>"`.
  - `effort`: send one of the model's listed `efforts` when the list is not
    empty, and omit it when the list is empty.

  Requests that contain `profile` return 400 `invalid_request`. An unknown
  provider, runtime or model returns 404 `model_not_found`, and a Core model
  ID without the `<runtime>/` prefix returns 400. Upgrade every caller
  together with Core, including Desk v0.4.2, which still sends `profile`.
  Provider components need no change: Core still sends the selected model ID
  as `profile` to the provider's `POST /v1/infer`, as in 1.2.2.
- **Inference on every available runtime (#2310).** In 1.2.2 the built-in
  `runtime` profile used only the default runtime. Now the `core` provider
  lists the selectable catalog models (not deprecated and supported by the
  installed CLI) of every installed runtime that supports inference, unless a
  local check confirms that the runtime is signed out (an inconclusive check
  keeps its models listed). A caller holding `infer.use` can select any of
  them, and each request runs on the owner's account for that runtime.
  Per-caller quotas still apply, and the instance-wide limit
  `infer_runtime_concurrency` (default 2) is shared by all runtimes.
- **Whole restarts and idle groups (#2286).** In multi-session mode, a whole
  restart for an upgrade (a Core upgrade, a runtime CLI upgrade through
  `upgrade-claude`, `restart-claude`, or a runtime hook change that needs new
  sessions) does not relaunch a non-Origin session group when all of these
  hold: it had been idle for at least `session_evict_min_idle_seconds`
  (5 minutes by default) before the upgrade check, it acknowledged the check in
  time, and it was still idle, with no unfinished turn or new activity, when it
  stopped. It starts again on its next message. Origin, groups with queued
  messages or active subagents, and groups marked `--evict-exempt` or
  `--ttl-exempt` are relaunched as before.
- **Schemas and dependencies.** C4 schema 9, Dashboard schema 34 and scheduler
  schema 4 are unchanged. npm dependencies are unchanged.

### Added

- The usage page's "Including Other $X" line folds open to the cost of each
  caller in the selected period: each component's inference, memory dreaming,
  conversation naming, inference without a component name, any other named
  caller, and unlabeled usage. The line folds open only when there is at least
  one item, and the items add up to the Other total (#2289).
- The group configuration editor warns when the group follows its runtime's
  default model and the live catalog no longer offers it, and points to AI
  settings. The model warnings in the editor and on the AI settings page are
  reworded to match (#2288).

### Changed

- **Breaking:** Inference discovery returns `infer.providers`, and requests
  select `provider` and `model`. Core model IDs use `<runtime>/<model ID>` and
  can select any available runtime; discovery reports each runtime's
  availability. Requests containing `profile` return 400, and an unknown
  provider or model returns 404 `model_not_found`. An `infer.use` grant
  permits selection of all available runtime accounts (#2310).
- Whole restarts in multi-session mode no longer relaunch eligible idle
  non-Origin session groups; they start again on their next message (#2286).

### Fixed

- Graceful group stops from the CLI and Dashboard survive work delivered before
  the release fence, including the message that started the group's first
  turn. When the CLI times out, it now says that the original run's exit could
  not be confirmed (#2189).
- Rerunning `zylos runtime <current runtime>` restarts ready sessions that
  follow the default runtime but are still running another runtime, after the
  same `--yes` confirmation as a switch (#2238).
- Writing a runtime setting to `.env` keeps a value containing `$` literal and
  updates every `KEY=` line of that key. The sandbox environment file for
  components now round-trips every value when neighbouring lines interact, or
  fails with `INVALID_SANDBOX_ENV` when the set cannot be written losslessly
  (#2280).

## [1.2.2] - 2026-12-24

Patch release on top of 1.2.1. Sandboxed components can call one-shot
inference through registered providers or the instance's own runtime, and
speech requests can pick a provider. Core ships a model catalog that refreshes
daily and drives Dashboard model, effort and price choices. Dashboard uses less
CPU, counts model usage outside sessions under Other, and warns when a saved
or running model is not the expected one. Runtime and model changes are
refused while a Core upgrade is in progress. This release includes the
1.2.2-beta.1 to beta.3 changes and four further fixes.

### Upgrade notes

- Run `zylos upgrade --self`. In Docker, run it inside the container.
- **Dashboard database migration 33 → 34 (#2229).** During the Core upgrade,
  before Dashboard starts, the migration adds the `runtime_event_hourly` and
  `usage_series_revision` tables and an index on
  `runtime_events(event_type, event_seq)`, then backfills hourly tool-use and
  rotation counts from the retained runtime events in the same transaction.
  Dashboard 1.2.1 refuses a schema 34 database: to return to 1.2.1, restore
  the pre-upgrade Dashboard database together with the 1.2.1 installation.
  C4 schema 9 and scheduler schema 4 are unchanged. npm dependencies are
  unchanged.
- **Runtime inference uses the owner's runtime account (#2277).** Inference is
  new in this release and needs the `infer.use` grant. Every caller with that
  grant (components and API keys) also gets a built-in `runtime` profile when
  the default runtime supports inference and its CLI is installed. The runtime
  CLI uses the instance owner's configured credentials, so these requests count
  toward that account's usage, and it runs outside Core's component sandbox.
  Tools and MCP are disabled and each request starts in a fresh temporary
  directory. Per-caller quotas still apply, and by default the instance allows
  up to 2 runtime requests at a time; change that with
  `zylos config set infer_runtime_concurrency <N>` or restore it with
  `zylos config unset infer_runtime_concurrency`. There is no separate switch
  for the runtime profile: `zylos component access <name> revoke infer.use`
  removes all inference for that component.
- **External profiles named `runtime` (#2277).** When the built-in profile is
  available, it takes the name `runtime`, and an external provider profile
  with that name is listed as unavailable (`name_conflict`). Rename such a
  profile and update its callers.
- **Runtime credentials (#2277).** Runtime inference does not load the
  session's custom environment additions; the CLI gets the base environment
  plus the variables its runtime adapter declares. If the runtime cannot
  authenticate without those additions, requests can fail with
  `provider_error`.
- **Model catalog refresh (#2192).** The supervisor checks
  `https://zylos.ai/models.json` daily from 01:00 in the instance time zone and
  catches up later the same day if 01:00 was missed. A failed refresh is
  recorded and not retried that day. Core uses the cached catalog only when it
  passes validation and its revision is higher than the bundled snapshot;
  otherwise it uses the catalog bundled with this release.
- **Saved model prices (#2192).** Existing saved price tables are not
  migrated. The next save of Settings → Model pricing omits only rows that are
  identical to the current built-in price, including the long-context tariff
  and Fast multiplier. A saved row whose built-in price has changed since stays
  as an override; use its restore button and save to make it follow built-in
  prices again.
- **Antigravity dream settings (#2246).** A saved combined dream model ID such
  as `gemini-helium-medium` is read as model plus effort when the catalog knows
  both. Custom IDs stay as typed.
- **Antigravity relay validation (#2227).** When the launch environment
  provides a non-empty `GOOGLE_GEMINI_BASE_URL`, the API-key probe requests
  `/v1beta/models` under that base URL instead of Google's endpoint. A base URL
  that is not HTTPS, carries credentials, a query or a fragment, or cannot be
  parsed reports an uncertain result without sending a request.
- **Runtime and model changes during a Core upgrade (#2236).** While a Core
  upgrade is installing or waiting for sessions to restart, runtime switches,
  runtime CLI upgrades, `zylos group runtime|model set` and `reset`,
  `zylos config set` of `runtime` or a runtime's default model key, Dashboard
  model and effort changes, group starts that name a runtime, model or effort,
  and `zylos init` with a different runtime are refused with
  `UPGRADE_IN_PROGRESS` (HTTP 409 in the Dashboard API) and change nothing;
  retry after the upgrade finishes. If the upgrade state cannot be read, they
  are refused with `UPGRADE_STATE_UNREADABLE` (HTTP 503). If an upgrade
  starts after a change was saved or after the runtime CLI was updated, the
  command reports this; restart the affected sessions after the upgrade
  finishes. Ordinary group starts are unaffected.

### Added

- **Component inference (#2223).** Sandboxed components can discover
  inference profiles and make one-shot requests through registered providers
  with the `infer.use` grant. Core enforces request size, deadline and quota:
  30 requests per rolling minute and 2 concurrent requests per caller by
  default; API keys always use the default. A component can ask for more with
  `quota: { rpm, concurrency }` on its `infer.use` entry in SKILL.md (RPM 1–600,
  concurrency 1–8). The owner approves it with
  `zylos component access <name> grant infer.use --rpm <n> --concurrency <n>`
  or in the component sandbox drawer, which shows the quota in force and the
  quota requested and can restore the default. Install, upgrade and
  `zylos component access <name> show` report a request above the current
  quota. External provider components must be installed on the host:
  install them without `--sandbox`. (#2225, #2252, #2275)
- **Built-in `runtime` inference profile (#2277).** Discovery lists it first
  with the default runtime's catalog models, their efforts and vision support;
  a request names a listed model and, when the model has efforts, an effort.
  The runtime profile ignores `max_tokens`. With `response_format: "json"`,
  Core parses the returned text as JSON, so the prompt must still ask for
  JSON; text that does not parse returns `output_not_json`, and the usage
  already recorded still counts under Other. A full instance returns 429 with
  `Retry-After: 1` before charging the caller's rolling quota.
- **Speech provider selection (#2219).** Speech requests can name a provider
  for batch STT, batch and streaming TTS and STT WebSocket sessions; discovery
  lists the available providers per capability. The first installed provider
  stays the default.
- **Model catalog (#2192).** Dashboard model choices and prices, Antigravity
  model rows and Claude and Antigravity context windows come from one catalog,
  refreshed daily with a validated cache and a bundled fallback. Effort is
  resolved per model, and new selections are checked for deprecated models and
  minimum runtime versions. Saved group overrides and manual model IDs are
  kept.
- **Stop a session group (#2189).** In multi-session mode, `zylos group stop`
  stops the current run of a non-Origin group and reports success only after
  that run has exited and freed its slot; pending messages can start a new run
  afterwards. Without `--interrupt`, the stop waits for the current turn to
  end; the regular release check can defer it, and a message delivered before
  the stop takes effect cancels it. With `--interrupt`, the current turn is
  interrupted and its reply can be lost. Dashboard can submit the same stop
  request asynchronously through its group actions API.
- **Model warnings in Dashboard (#2235, #2245).** Dashboard warns when a
  running session's adapter observes a different model or effort than its
  saved override or saved default, and the group configuration editor and AI
  engine settings warn when the live catalog no longer offers a saved model,
  keeping the saved selection. A running session that follows its runtime's
  default shows as pending restart after the saved default changes.
- **Usage outside sessions (#2257).** Dashboard records model usage from
  dreaming, group naming and runtime inference calls and attributes it to
  Other. Runtime inference usage is counted once the CLI exits successfully and
  reports valid usage; a request that fails, times out or is cancelled while
  the CLI runs can leave the totals lower than actual usage.

### Changed

- Dashboard reuses session observations and group snapshots, keeps hourly
  usage summaries instead of recounting raw events, and shares one scheduler
  for usage collectors, which lowers idle CPU. (#2229)
- Activity, statusLine and health hooks load a small runtime entry instead of
  the full runtime adapters. (#2261)
- Saving Settings → Model pricing stores only rows that differ from the
  built-in prices, so the rest follow catalog and Core updates. A changed
  built-in row gets a restore button. (#2192)
- Antigravity dream settings store model and effort separately, like the main
  session settings. The Antigravity dream card offers Retry when the model
  catalog fails to load. (#2246)

### Fixed

- Antigravity API-key validation uses the Gemini base URL from the runtime
  launch environment, and Antigravity sessions read
  `GOOGLE_GEMINI_BASE_URL` directly from `.env`. (#2227, #2230)
- Asking a service command for `--help` no longer starts, stops or restarts
  services; help is handled before command dispatch. (#2234)
- Dashboard renders quoted channel messages instead of showing raw markup in
  the conversation preview and timeline. (#2208)
- The Dashboard dream card no longer offers efforts the selected model does
  not support. (#2246)
- The component sandbox drawer and the API key settings page show names for
  the speech and inference grants instead of raw i18n keys. (#2256, #2275)
- A runtime switch made while a Core upgrade was restarting sessions could
  report success while running sessions stayed on the previous runtime. Such
  changes are now refused until the upgrade finishes, and a change saved just
  before an upgrade starts is reported as needing a session restart. (#2236)

### Known limitations

- `zylos group stop` without `--interrupt` can time out while a group is on
  its first turn after a message started it. Use `--interrupt` in that case.
  (#2189)

### Internal

- The component upgrade docs now say that Core runs the `pre-upgrade` and
  `rollback` hooks of the release being installed, that the rollback hook runs
  before the old files are restored, and how to recover after a failed
  rollback. (#2271)
- Development only: `dev-llm` test images with pinned Claude Code and Codex
  CLIs. Nothing changes for installed instances. (#2265)

## [1.2.2-beta.3] - 2026-12-24

Third beta of 1.2.2, on top of 1.2.2-beta.2. Sandboxed components can now run
one-shot inference on the instance's default runtime (Claude, Codex or
Antigravity) without installing a provider, and the owner can approve a
component's requested inference quota in the Dashboard.

### Upgrade notes

- Run `zylos upgrade --self --version 1.2.2-beta.3` (or
  `zylos upgrade --self --beta`). In Docker, run it inside the container.
- **Runtime inference uses the owner's runtime account (#2277).** After the
  upgrade, every caller that already holds `infer.use` (components and API
  keys) also gets a built-in `runtime` profile when the default runtime
  supports inference and its CLI is installed. The runtime CLI uses the
  instance owner's configured credentials, so these requests count toward
  that account's usage, and it runs outside Core's component sandbox. Tools
  and MCP are disabled and each request starts in a fresh temporary directory.
  Per-caller quotas still apply, and by default the instance allows up to 2
  runtime requests at a time; change that with
  `zylos config set infer_runtime_concurrency <N>` or restore it with
  `zylos config unset infer_runtime_concurrency`. There is no separate switch
  for the runtime profile: `zylos component access <name> revoke infer.use`
  removes all inference for that component.
- **External profiles named `runtime` (#2277).** When the built-in profile is
  available, it takes the name `runtime`, and an external provider profile
  with that name is listed as unavailable (`name_conflict`). Requests for
  `runtime` then need a `model` and fail with 400 `invalid_request` without
  one. Rename such a profile and update its callers.
- **Runtime credentials (#2277).** Runtime inference does not load the
  session's custom environment additions; the CLI gets the base environment
  plus the variables its runtime adapter declares. If the runtime cannot
  authenticate without those additions, requests can fail with
  `provider_error`.
- **Schemas and dependencies.** C4 schema 9, Dashboard schema 34 and
  scheduler schema 4 are unchanged. npm dependencies are unchanged.

### Added

- Built-in `runtime` inference profile. Discovery lists it first with the
  default runtime's catalog models, their efforts and vision support; a
  request names a listed model and, when the model has efforts, an effort.
  The runtime profile ignores `max_tokens`. The instance-wide runtime
  concurrency limit is set with `infer_runtime_concurrency` (default 2); a
  full instance returns 429 with `Retry-After: 1` before charging the caller's
  rolling quota. (#2277)
- The component sandbox drawer shows the inference quota in force (default or
  approved) and the quota the component requests. When the requested RPM or
  concurrency is above the quota in force, the owner can approve the request;
  an approved quota can be restored to the default. The change takes effect
  on save and writes the same grant as `zylos component access <name> grant
  infer.use --rpm <n> --concurrency <n>`. (#2275)

### Changed

- Inference profiles no longer carry a latency label. Providers may omit it
  (other profile fields are ignored) and discovery no longer returns it; Core
  still reports each request's measured `latency_ms`. (#2274)

### Fixed

- The API key settings page shows a name for the inference permission group
  instead of a raw i18n key. (#2275)

## [1.2.2-beta.2] - 2026-12-24

Second beta of 1.2.2, on top of 1.2.2-beta.1. Core now ships a model catalog
that refreshes daily and drives model, effort and price choices; Dashboard uses
less CPU and warns when a running model differs from its saved setting;
sandboxed components gain one-shot inference and per-request speech provider
selection; and `zylos group stop` can stop a session group.

### Upgrade notes

- Run `zylos upgrade --self --version 1.2.2-beta.2` (or
  `zylos upgrade --self --beta`). In Docker, run it inside the container.
- **Dashboard database migration 33 → 34 (#2229).** During the Core upgrade,
  before Dashboard starts, the migration adds the `runtime_event_hourly` and
  `usage_series_revision` tables and an index on
  `runtime_events(event_type, event_seq)`, then backfills hourly tool-use and
  rotation counts from the retained runtime events in the same transaction.
  Dashboard itself only checks the schema and refuses an unmigrated database. A Dashboard older than this release refuses a schema 34
  database: to return to 1.2.2-beta.1, restore the pre-upgrade Dashboard
  database together with that installation. C4 schema 9 and scheduler schema 4
  are unchanged. npm dependencies are unchanged.
- **Model catalog refresh (#2192).** The supervisor checks
  `https://zylos.ai/models.json` daily from 01:00 in the instance time zone and
  catches up later the same day if 01:00 was missed. A failed refresh is
  recorded and not retried that day. Core uses the cached catalog only when it
  passes validation and its revision is higher than the bundled snapshot;
  otherwise it uses the catalog bundled with this release.
- **Saved model prices (#2192).** Existing saved price tables are not
  migrated. The next save of Settings → Model pricing omits only rows that are
  identical to the current built-in price, including the long-context tariff and
  Fast multiplier. A saved row whose built-in price has changed since stays as
  an override; use its restore button and save to make it follow built-in
  prices again.
- **Antigravity dream settings (#2246).** A saved combined dream model ID such
  as `gemini-helium-medium` is read as model plus effort when the catalog knows
  both. Custom IDs stay as typed.

### Added

- **Stop a session group (#2189).** In multi-session mode, `zylos group stop`
  stops the current run of a non-Origin group and reports success only after
  that run has exited and freed its slot; pending messages can start a new run
  afterwards. Use `--interrupt` to stop during a turn. Dashboard can submit the
  same stop request asynchronously through its group actions API.
- Bundled model catalog. Dashboard model choices and prices, Antigravity model
  rows and Claude and Antigravity context windows come from one catalog; effort
  is resolved per model, and new selections are checked for deprecated models
  and minimum runtime versions. Saved group overrides and manual model IDs are
  kept. (#2192)
- Daily model catalog refresh with a validated cache and bundled fallback. (#2192)
- Inference capability for sandboxed components: the `infer.use` grant,
  profile discovery and one-shot inference through registered providers, with
  Core-enforced request size, deadline and quota. Each caller gets 30 requests
  per rolling minute and 2 concurrent requests by default; API keys always use
  the default. A component can ask for more with `quota: { rpm, concurrency }`
  on its `infer.use` entry in SKILL.md (RPM 1–600, concurrency 1–8); it applies
  after the owner runs `zylos component access <name> grant infer.use --rpm <n>
  --concurrency <n>`. Install, upgrade and `zylos component access <name> show`
  report a request above the current quota. (#2223)
- Speech requests can name a provider for batch STT, batch and streaming TTS
  and STT WebSocket sessions; discovery lists the available providers per
  capability. The first installed provider stays the default. (#2219)
- Dashboard warns when a running session's adapter observes a different model
  or effort than its saved explicit override, while that override still matches
  the launch configuration. An override changed during the run still shows as
  pending restart. (#2235)
- The group configuration editor checks a saved model and effort against the
  live catalog and warns when the catalog no longer offers them, keeping the
  saved selection. The runtime options API adds this read-only check. (#2235)
- Dashboard records model usage from dreaming and group naming calls and
  attributes it to Other. (#2257)

### Changed

- Dashboard reuses session observations and group snapshots, keeps hourly
  usage summaries instead of recounting raw events, and shares one scheduler
  for usage collectors, which lowers idle CPU. (#2229)
- Activity, statusLine and health hooks load a small runtime entry instead of
  the full runtime adapters. (#2261)
- Saving Settings → Model pricing stores only rows that differ from the
  built-in prices, so the rest follow catalog and Core updates. A changed
  built-in row gets a restore button. (#2192)
- Antigravity dream settings store model and effort separately, like the main
  session settings. The Antigravity dream card offers Retry when the model
  catalog fails to load. (#2246)
- Development only: `dev-llm` test images with pinned Claude Code and Codex
  CLIs. Nothing changes for installed instances. (#2265)

### Fixed

- Antigravity sessions and API-key validation read `GOOGLE_GEMINI_BASE_URL` directly from `.env`. (#2230)
- Asking a service command for `--help` no longer starts, stops or restarts
  services; help is handled before command dispatch. (#2234)
- Dashboard renders quoted channel messages instead of showing raw markup in
  the conversation preview and timeline. (#2208)
- The Dashboard dream card no longer offers efforts the selected model does
  not support. (#2246)
- The component sandbox drawer shows titles for the speech and inference
  grants instead of raw i18n keys. (#2256)

## [1.2.2-beta.1] - 2026-12-23

First beta of 1.2.2, on top of 1.2.1. Antigravity API-key validation now
checks the key against the Gemini endpoint the runtime actually uses.

### Upgrade notes

- Run `zylos upgrade --self --version 1.2.2-beta.1` (or
  `zylos upgrade --self --beta`). In Docker, run it inside the container.
- **Antigravity relay validation (#2227).** When the launch environment
  provides a non-empty `GOOGLE_GEMINI_BASE_URL`, the API-key probe requests
  `/v1beta/models` under that base URL instead of Google's endpoint. A base
  URL that is not HTTPS, carries credentials, a query or a fragment, or cannot be
  parsed now reports an uncertain result without sending a request.
- **Schemas and dependencies.** C4 schema 9, Dashboard schema 33 and
  scheduler schema 4 are unchanged. npm dependencies are unchanged.

### Fixed

- Antigravity API-key validation uses the Gemini base URL from the runtime launch environment. (#2227)

## [1.2.1] - 2026-12-22

This release adds Claude Opus 5.6 and Sonnet 5.6 to the Dashboard and lets
operators interrupt sessions during conversation deletion. It also fixes
fresh installs, public route reloads and Dashboard message rendering.

### Upgrade notes

- Run `zylos upgrade --self`. In Docker, run it inside the container.
- **Recovery after a failed first init (#2214).** Versions 1.0.0 through 1.2.0
  are affected only when the first `zylos init` uses an HTTPS upstream profile.
  Upgrading leaves an already failed installation directory as it is. Start
  with a fresh installation directory, or remove the `.zylos/`, `skills/`
  and `components.json` created by the failed run before rerunning `zylos init`.
- **Dashboard route after a fresh install of 1.0.0–1.2.0 (#2187, #2195).**
  Upgrading does not add the missing public Dashboard route. If
  `/dashboard/` returns 404 through the public port, run `zylos init` once
  more. It adds the route and restarts the Core services, including Caddy,
  without rotating the Dashboard password or changing other configuration.
- **Caddy route updates (#2178).** When Caddy is online, automated route
  updates use `caddy reload` to reload gracefully in the same process.
  If the reload fails, Core restores the previous Caddyfile and reports an
  error without restarting Caddy through PM2. If Caddy is offline, Core
  still uses PM2 to start it. After manual Caddyfile edits, validate the file
  and use `caddy reload` to apply it to a running Caddy.
- **Conversation deletion clients (#2193).** To interrupt a running session,
  send `interrupt: true` with the confirmed deletion and repeat it on every
  retry. The CLI accepts `zylos group delete --interrupt`. The default
  deletion still waits for the current turn to finish.
- **Schemas and dependencies.** C4 schema 9, Dashboard schema 33 and
  scheduler schema 4 are unchanged. npm dependencies are unchanged.

### Added

- **Claude Opus 5.6 and Sonnet 5.6 (#2202).** The Dashboard model picker now
  offers both models. Context reporting recognizes their 1M-token windows,
  and Dashboard usage reporting includes their pricing.
- **Interruptible conversation deletion (#2193, #2198).** Dashboard users can
  choose to interrupt the session when confirming a deletion or interrupt it
  while a deletion is already waiting. This stops the current turn and
  cancels pending messages through the confirmed cutoff. Messages arriving
  after that cutoff are kept.

### Changed

- **Public route updates (#2178).** Automated route changes reload a running
  Caddy in place without restarting its process.

### Fixed

- **Fresh init with a remote upstream profile (#2207, #2214).** A downloaded
  upstream cache no longer makes a fresh install look incomplete. Init
  creates the runtime instructions and applies the fresh-install session mode.
- **Dashboard route on fresh init (#2195).** Init writes the Dashboard Caddy
  route before starting services so Caddy can serve it on the first start.
- **Dashboard Markdown (#2212).** Chat lines and quoted replies that look like
  Markdown link reference definitions remain visible. Memory pages keep such
  lines visible too, and component changelogs still resolve reference links.
- **Deletion after a session stops (#2185).** Cleanup can settle usage for
  missing transcripts rather than leaving the deletion pending indefinitely.

### Internal

- Stabilize group deletion tests with fixed clocks (#2196) and atomic writes
  in the deletion monitor fixture (#2210). Prevent startup and crash-recovery
  tests from reading partially written fixtures (#2051).

## [1.2.0] - 2026-12-21

This minor release adds speech providers and Dashboard dictation and read-aloud,
scoped device pairing, structured metric and diff blocks, chart series filters,
and explicit idle-TTL exemptions. It also improves session startup reliability
and channel delivery.

### Upgrade notes

- Run `zylos upgrade --self`. In Docker, run it inside the container.
- **C4 database migration 8 → 9 (#2048).** C4 migrates `comm-bridge/c4.db` to
  schema 9, adding `ttl_exempt` to `slot_occupancy` and `run_endings` with a
  default of 0. To return to 1.1.4 after migration, restore the pre-upgrade C4
  database together with the 1.1.4 installation. Dashboard schema 33 and
  scheduler schema 4 are unchanged. npm dependencies are unchanged.
- **Sandbox upstream proxy configuration (#2121).** The sandbox gateway reads
  `HTTPS_PROXY` for CONNECT and `HTTP_PROXY` for plain HTTP. Instances that
  used `PROXY` must configure `HTTPS_PROXY` for CONNECT and `HTTP_PROXY` if
  plain HTTP forwarding via a proxy is also needed. The gateway no longer
  reads `PROXY`.
- **SessionStart shard interval (#2143).** The `ZYLOS_SHARD_T_LINK_MS` environment
  variable has been removed. Startup shards use a fixed 1,000 ms link interval.

### Added

- **Speech providers (#2157, #2161, #2167, #2173).** Host components can declare
  and register speech-to-text and text-to-speech providers. Core exposes
  capability discovery, batch transcription and synthesis, WebSocket STT and
  streaming TTS, with batch emulation for providers without native streaming.
  The respective `stt.use` and `tts.use` permissions govern access. Streaming
  synthesis also accepts WAV data with an unknown declared length.
- **Dashboard speech (#2172).** With a configured speech provider, the composer
  supports microphone dictation with interim feedback and committed draft text.
  Agent replies can be read aloud, one at a time.
- **Dashboard device pairing (#2138).** Owners can approve or deny a device's
  requested permissions from Settings > Account using its pairing code or link.
  Approval can grant a subset of permissions. Scoped conversation write
  permissions support authorized external clients.
- **Metric and read-only diff blocks (#2158, #2159, #2169).** Structured C4
  messages support validated metric tiles with previous values, changes and
  optional assessments, and file diffs with inline or side-by-side rendering.
  Narrow cards use inline diffs.
- **Conversation chart filters (#2154).** Dashboard readers can select which
  data series are visible.
- **Idle TTL exemption for a started group (#2048).** `zylos group start --group
  <group> --ttl-exempt` keeps the group's run from being reclaimed by idle TTL.
  The mark follows the held slot across a qualifying restart and is dropped
  when the slot is released, reclaimed, deleted or expires. Capacity eviction,
  memory-pressure reclaim and voluntary release still apply. The exemption is
  independent of `--evict-exempt`. Use `zylos group ttl-exempt clear --group
  <group>` to clear it while the session keeps running.

### Changed

- **Antigravity models (#2152).** The catalog follows the Antigravity CLI 1.6.1
  model IDs and labels, including Gemini Neon, Carbon, Helium, Hydrogen and
  Claude 5.5. Dreaming and conversation naming default to Helium.
- **Session launch concurrency (#2130).** Router admission limits concurrent
  launches based on available CPU, including container CPU quotas, to reduce
  contention during bursts of session starts.
- **SessionStart context (#2126, #2143).** Startup context shards are computed
  once per session and published in order, with bounded waits and fallback
  handling for hooks that fail or time out.
- **Structured channel delivery (#2170, #2171).** Core projects structured C4
  envelopes according to the destination channel's declared content capability,
  delivering fallback text when needed while retaining the original envelope
  in C4. The content protocol and channel guidance document this behavior.
- **C4 model validation (#2166).** Model validation loads on demand, reducing
  startup work for C4 commands that do not need it.

### Fixed

- **Session startup (#2046).** Slow startup hooks get deadlines based on the
  shard chain, and READY publication finishes even if a hook reaches its
  deadline. The router wakes immediately on READY to deliver the first prompt
  and waits for the startup hook's own window before relaunching a slow session.
- **Retry contention (#2047).** Failed group starts now retry with up to 25%
  jitter on their backoff. With the one-hour cap applied before jitter, the
  longest delay is about 75 minutes.
- **Stop notices (#2116, #2117).** Interrupt actions send notices to ready idle
  sessions as well as busy ones. Notices are recorded as prioritized inbound
  messages so a replacement session can receive them after startup. A pending
  notice alone does not start a session.
- **Claude hook timeouts (#2119).** Generated hook timeouts use seconds, as
  required by Claude Code.
- **Dashboard unread counts (#2124).** Mine badges, unread dividers and browser
  title counts reflect replies to each conversation's own Dashboard address,
  including Origin in either session mode.
- **Dashboard Mine previews (#2128).** Preview sender attribution uses the
  message's actual channel, including hosted conversations.
- **Observer process identity (#2165).** Handle `ESRCH` when a process exits
  during identity inspection.
- **Runtime assembler (#2149).** Guard main-module detection when the runtime
  assembler is imported rather than executed directly.

### Internal

- Improve test isolation and reliability for package crash, Dashboard SQLite,
  socket and timezone fixtures, run-ending slot exemptions, and PM2 cleanup
  (#2114, #2122, #2146, #2142, #2163).

## [1.1.4] - 2026-12-18

Patch release on top of 1.1.3. The interrupt action can stop a running conversation,
send a stop notice, and cancel pending messages. This release includes the beta.1
changes and fixes the stop notice that could stall queued input in Claude Code.

### Upgrade notes

- Run `zylos upgrade --self`. In Docker, run it inside the container.
- **C4 database migration 7 → 8.** C4 migrates `comm-bridge/c4.db` from schema 7 to 8.
  It adds the `queue_cancel_cutoffs` and `queue_cancel_requests` tables and the
  `control_queue.escape_input_followed` column. To return to 1.1.3 after migration,
  restore the pre-upgrade C4 database with the 1.1.3 installation. Dashboard remains
  at schema 33 and scheduler at schema 4. npm dependencies carry over from 1.1.3.
- **Hook approval rollback (#2104).** On the first eligible hook run, Core
  migrates a matching version 1 approval record to version 2. Core 1.1.3
  reads only version 1 records, so after rolling back to 1.1.3, restore the
  pre-upgrade hook approval records or have the owner approve the affected
  hooks again. Until then, 1.1.3 treats the migrated hooks as unapproved.
- **Interrupt run IDs (#2088, #2094).** The main and sandbox interrupt routes and
  Origin bind Escape to the session Core currently observes, even if the supplied
  `runId` is stale or omitted. Callers that relied on `TARGET_REQUIRED` should
  check `interrupt.status`.
- **Upstream proxy DNS for sandboxed components (#2103, #2105).** The owner can
  manually enable **Let the upstream proxy resolve domains** in the component's
  sandbox settings on the Dashboard Components page. It defaults to off and
  requires a configured upstream proxy. It applies to domains named explicitly
  in the component's allowlist, including named wildcard patterns. For those
  names, the proxy resolves the destination and Core cannot verify the address
  the proxy connects to. Use trusted domains.

### Added

- **Stop and cancel queued messages (#2088, #2094).** `actions/interrupt` accepts
  `cancelQueued:true` with a UUID `requestId` and an optional one-line `notice`
  of 1–500 characters. Core retains cancellation results for at least 24 hours
  for idempotent retries. The response includes `cancel:{cutoffId,count,cancelled,replayed}`
  and `interrupt:{status,reason,controlId}`. Cancelled entries identify external,
  internal, or system messages. The caller handles sender notifications. The same
  transaction expires pending failure-retry **Continue** controls in scope.
  In single-session mode, an Origin request covers all groups. Dashboard chat
  shows cancelled messages.
- **Stop notices (#2088, #2094).** When a turn is running, Core queues one standalone
  notice after Escape and binds it to that run and runtime session. The notice
  expires if either changes. Notice delivery requires a running session. Core
  prefixes custom notice text with `[System note]` when it starts without `[`.
- **GPT-6.3 Astra in Dashboard (#2108, #2109).** The Codex model picker offers
  reasoning effort from low through max, and usage estimates include standard
  and Fast prices.

### Changed

- **Startup context order.** Identity and references lead, and scope
  conversations and onboarding come last. Custom moves from `[2/N]` to
  `[3/N]`. Claude no longer guarantees the relative order of component
  shards.

- **Escape deduplication (#2088, #2094).** Every interrupt requests Escape for the
  current session. Repeated requests within five seconds reuse the same Escape
  until Core pastes fresh input into that session.
- **Component hook approvals (#2104).** At runtime, Core checks the approved
  scope and the hook declaration digest for version 2 records. Source edits
  alone leave the approval valid. Inspection and approval still use the full
  digest, which includes the source tree for script hooks. Startup shards use
  a shared deadline for their hooks.

### Fixed

- **Stop notices stalled queued input in Claude Code (#2100).** In beta.1 the next
  queued message after a mid-turn stop could wait about 20 minutes. Core now
  attempts to deliver the notice about one second after Escape, ahead of queued
  input, even while the session reports busy. It checks the original target and
  input readiness. Delivering the notice preserves Escape deduplication until
  Core pastes fresh input.
- **Dashboard listener preflight (#2085).** The upgrade check defaults to port
  3470 when the Dashboard has no port configured.
- **PM2 registration during lifecycle starts (#2087).** Core strips inherited
  PM2 registration fields when starting managed services through lifecycle paths.
- **Host channel sender cleanup (#2102).** C4 cleans up host channel senders on
  termination.

### Known limitations

- The `cancelled` list can omit messages that were being delivered at the time of
  the stop and were cancelled later.
- Background agents or commands may continue after the main turn becomes idle.
  Stop notices are sent only for an active turn.
- Stop notice timing has not been verified against live Claude Code, Codex,
  or Antigravity sessions. Live Codex Escape behavior also remains unverified.

### Internal

- The [Dashboard API reference](skills/dashboard/docs/api.md) documents interrupt
  requests, stop notices, and cancellation results (#2094, #2100).
- Added platform feature and bug issue forms (#2099) and tightened temporary
  directory isolation for Core tests (#2107).

## [1.1.4-beta.1] - 2026-12-17

First beta of 1.1.4, on top of 1.1.3. The interrupt action can now stop a conversation: it presses Escape
in the current session, tells a busy agent once that its current task was stopped, and can cancel
the messages still waiting in that conversation's queue (#2088).

### Upgrade notes
- Run `zylos upgrade --self --version 1.1.4-beta.1` (or `zylos upgrade --self --beta`). In Docker,
  run it inside the container.
- **C4 database migration 7 → 8.** C4 migrates `comm-bridge/c4.db` from schema v7 to v8. It adds
  two tables, `queue_cancel_cutoffs` and `queue_cancel_requests`, and the column
  `control_queue.escape_input_followed`. To return to 1.1.3 after migration, restore the
  pre-upgrade C4 database together with the 1.1.3 installation. Dashboard 33 and scheduler 4 are
  unchanged. npm dependencies are the same as 1.1.3.
- **Interrupt without a run ID now succeeds.** `POST /api/groups/:id/actions/interrupt` (main and
  sandbox paths, and Origin) no longer returns `TARGET_REQUIRED` when `runId` is omitted. Core
  binds Escape to the session it currently observes. A stale `runId` no longer causes a rejection.
  Callers that relied on the old rejection should check `interrupt.status` instead.

### Added
- **Stop and cancel queued messages (#2088, #2094).** `actions/interrupt` accepts
  `cancelQueued:true` with a UUID `requestId` (results kept at least 24 hours for idempotent
  retries) and an optional one-line `notice` of 1–500 characters (`400 INVALID_NOTICE` otherwise).
  The response adds `cancel:{cutoffId,count,cancelled,replayed}` and
  `interrupt:{status,reason,controlId}`. Each `cancelled` item carries `type`: `external`,
  `internal` or `system`. Core does not notify the people whose messages were cancelled; the caller
  decides. The same transaction expires pending failure-retry `Continue` controls in scope. In
  single-session mode the Origin request covers every group.
- **Stop notice.** When a turn is running, Core queues one standalone notice after Escape, bound
  to the same run and runtime session, and drops it if either changes before delivery. Idle or
  absent sessions get no notice and are never started. Caller text not starting with `[` gets a
  `[System note] ` prefix at delivery.
- Dashboard chat delivery state shows cancelled messages.

### Changed
- **Escape.** Every interrupt sends Escape to the current session. Repeated requests within 5
  seconds reuse the same Escape until Core has pasted new input into that session.

### Known limitations
- Messages being delivered at the moment of the stop that are cancelled later are not listed in
  `cancelled`.
- Background agents or commands may still run after the main turn is idle; no notice is sent then.
- Escape behaviour has not yet been verified against a live Codex session.

### Internal
- Docs: the `actions/interrupt` section of the Dashboard API reference describes stop, queue
  cancellation, the notice and the cancelled list (#2094).

## [1.1.3] - 2026-12-17

Patch release on top of 1.1.2. The Dashboard lists sandbox network errors next to denied
requests, and the pre-upgrade check names a Dashboard process that holds the port without a PM2
registration. Components started from the Dashboard no longer overwrite its PM2 registration,
AGY replies recorded only in the transcript no longer trigger no-response reminders, and Codex
sessions get two opt-in settings: inheriting Codex's own Apps settings, and launching without the
permission bypass.

### Upgrade notes
- Run `zylos upgrade --self`. In Docker, run it inside the container.
- No database migration: the schemas stay at Dashboard 33, C4 7 and scheduler 4. npm
  dependencies are the same as 1.1.2.
- **Codex permission setting source (#2093).** `CODEX_BYPASS_PERMISSIONS` is now read from the
  instance `.env` first, even when the value there is blank; the process environment is used only
  when `.env` does not have the key. Before, the project config writer preferred the process
  environment. If the two disagree, check them before upgrading. With
  `CODEX_BYPASS_PERMISSIONS=false`, new native Codex sessions start without
  `--dangerously-bypass-approvals-and-sandbox`, and approval and sandbox policy come from Codex's
  own settings. On existing installations, sync project settings (`node
  cli/lib/sync-settings-hooks.js` from the Core package directory), relaunch affected sessions and
  verify the effective approval and sandbox settings, as the
  [Codex runtime guide](docs/runtime/codex.md) describes. Running sessions keep their flags until
  they are relaunched, and explicit operator settings and resumed threads can keep earlier
  permissions.
- **Untracked Dashboard listener (#2054).** On Linux, the pre-install check of the upgrade (it
  runs on the 1.1.2 → 1.1.3 upgrade too) looks for a process that holds the configured Dashboard
  port, runs the registered Dashboard script as a child of this instance's PM2 daemon, and is
  missing from PM2's process list. When it can verify that process and its socket, the upgrade
  stops before installing files and reports the PID with recovery steps, in this order: run
  `pm2 stop zylos-dashboard`; verify and stop the old listener and any other untracked Dashboard
  listener on the port, and confirm the port is free; run `pm2 delete zylos-dashboard` and start
  it again from the ecosystem config; confirm that the PID PM2 lists owns the port; then retry.
  Stopping only the reported PID can leave a replacement listener and block the upgrade again.
  When the process cannot be identified, the existing check that managed services are stopped
  still applies.

### Added
- **Sandbox network errors in Dashboard (#2080).** Under Denied requests, a read-only list shows
  the DNS failures for allowed domains that the sandbox gateway records (#2059): component,
  domain, resolver error code, count, and first and last seen in the instance time zone. Rows
  have no grant action. The list uses `GET /api/sandbox/network-errors`, with the same owner and
  admin access as denied requests; missing or unreadable diagnostics show an empty list.
- **Codex Apps opt-in (#2090).** With `CODEX_APPS_MODE=inherit`, new Codex sessions no longer pass
  `-c features.apps=false`, so Codex decides which apps are available. Unset, blank, `off` and
  any other value keep apps off. The setting applies to all Codex session groups on the
  instance; the memory dream worker always keeps Apps disabled. See the
  [Codex runtime guide](docs/runtime/codex.md) for approval limits over IM.

### Fixed
- **PM2 registration overwritten during component start (#2053, #2058).** When the Dashboard,
  running under PM2, started a component through the ecosystem config, the component inherited
  the Dashboard's PM2 registration fields. Core now removes those fields before the start and
  keeps deployment settings such as `PM2_HOME` and `TZ`, so the caller keeps its own PM2 ID, name
  and PID.
- **False no-response reminders on AGY (#2081, #2086).** Completed AGY transcript steps with
  text, thinking or tool calls count as response evidence for the activity monitor, so a
  text-only reply no longer triggers a no-response nudge. A later reply with text also clears the
  Dashboard's no-response marker; the Dashboard records a sanitized summary of it. Transcript
  writes do not move the activity or quiet-turn clocks.
- **Codex permission opt-out ignored at launch (#2092, #2093).** Native Codex launches added
  `--dangerously-bypass-approvals-and-sandbox` even with `CODEX_BYPASS_PERMISSIONS=false`. They
  now omit it for an explicit lowercase `false`; unset, blank and other values keep the
  unattended default.

### Internal
- Docs: new [Codex runtime guide](docs/runtime/codex.md), linked from both READMEs (#2090, #2093).
- Tests: a Linux integration test drives a private PM2 daemon through the ecosystem restart path
  in the default suite (#2058).

## [1.1.2] - 2026-12-16

Patch release on top of 1.1.1. Dreaming can now update all four identity sections, with owner
approval required for Who I Am and Principles. The daily upgrade check goes through the configured
GitHub upstream and reports failures and skipped components. AGY sessions measure usage against
the physical context window, and sandbox DNS failures are recorded as network diagnostics instead
of denials.

### Upgrade notes
- Run `zylos upgrade --self`. In Docker, run it inside the container.
- No database migration: the schemas stay at Dashboard 33, C4 7 and scheduler 4. npm
  dependencies are the same as 1.1.1.
- **AGY context rotation (#2070).** When a usage sample has a valid physical window and input
  token count, AGY rotation percentages are measured against the physical model window. Saved
  percentages keep their values, so the same percentage now means more tokens: for Gemini 4 Neon
  a 35% threshold moves from about 179K to about 367K tokens. On AGY 1.5.30 and later, Core also
  estimates the auto-compaction point from the sample, and a threshold past that point can warn
  (for a Gemini 4 Neon sample, thresholds above about 48.8%).
- **Custom Orchestrator threshold (#2073).** Custom Orchestrator configurations now use the
  Orchestrator (Neon) preset's rotation threshold. Check the value in Settings if you use a
  custom Orchestrator.
- **Sandbox DNS history (#2059).** At startup the sandbox gateway tries to move old DNS-failure
  rows from `denied.json` to the new `network-errors.json`, with error code `UNKNOWN` and their
  counts and times kept. If the diagnostics file cannot be read or written, the old rows stay
  and the move is tried again on the next start. Real denials stay where they are.

### Added
- **Sandbox network diagnostics (#2059).** `zylos sandbox network-errors` lists DNS failures for
  allowed domains, with the resolver's error code. Showing them in the Dashboard is planned
  separately.

### Changed
- **Identity sections in dreaming (#2057).** The identity template has four sections in a fixed
  order: Who I Am, Principles, Communication Style, and Personality & Behavioral Traits. Dreaming
  replaces or inserts one whole section at a time and keeps the rest of the file byte for byte,
  including extra sections in existing files. Changes to Who I Am and Principles are sent to the
  owner and written only after explicit approval, even in automatic mode.
- **Daily upgrade check (#2074, #2078).** The daily and Dashboard-triggered checks look up release
  tags through the configured GitHub upstream, using the GitHub API when none is configured. Tag
  installs from other Git hosts are now checked too, with the usual reminder and auto-upgrade
  rules. A successful lookup that finds no tags, or only prerelease tags, is recorded as no stable
  version rather than a failure. The result file lists skipped components with a reason, and a
  failed run reports how many checks succeeded, failed and were skipped.
- **AGY context usage (#2070).** Usage is measured against the physical model window whenever the
  sample has a valid window and input token count; samples without them keep AGY's own
  percentage. The auto-compaction estimate needs AGY 1.5.30 or later and is capped at the
  physical window.
- **Shared Neon threshold in Settings (#2073).** Dashboard shows, loads and saves the shared
  threshold for a custom Orchestrator and notes that it is shared with the Neon preset.

### Fixed
- **Personality updates during dreaming (#2055, #2057).** Personality candidates are written
  instead of being skipped. Correction evidence stays pending until a verified write or an
  explicit rejection.
- **Sandbox DNS failures shown as denials (#2059).** A host DNS outage no longer fills the
  Dashboard's denied requests with fixed, ungrantable entries for allowed domains. These requests
  still get a 502, and a corrupt or unreadable diagnostics file does not stop the gateway.
- **AGY startup context truncated (#2072).** Hook injection is split into system messages of at
  most 47 KiB each, so long startup context and the one-time rules reinjection arrive complete.
- **Session pool memory in containers (#2075).** With a cgroup memory limit, the session pool uses
  the container's own memory use, so low host memory no longer shrinks the pool or triggers
  session reclaim.

### Internal
- Docs: shorter `comm-bridge` and `dashboard` skill descriptions, and `create-skill` asks for
  descriptions of about 400 bytes or less (#2079).

## [1.1.1] - 2026-12-15

Patch release on top of 1.1.0. Dashboard conversation naming now runs in lightweight runtime
processes. Claude context rotation is measured against the full model window. Owners can grant
more sandbox requests from a denial record, and the Dashboard shows a reload prompt on phones
when startup fails.

### Upgrade notes
- Run `zylos upgrade --self`. In Docker, run it inside the container.
- No database migration: the schemas stay at Dashboard 33, C4 7 and scheduler 4. npm
  dependencies are the same as 1.1.0.
- **Claude context rotation (#2028).** The rotation percentage for Claude sessions is now input
  tokens divided by the full model window. The 20% and 75% defaults are unchanged. If you set a
  custom threshold, check it in Settings: Dashboard now warns when it is above the point where
  Claude Code compacts on its own.

### Added
- **Hosted session notices by exact source group (#2024).** A component can be granted the right
  to send notices on behalf of one existing hosted source group. The grant stops applying when
  the source is detached or deleted.
- **More grants from sandbox denial records (#2031).** Owners can grant own-channel control
  notices and automatic upgrades from a denial record. An automatic-upgrade grant needs an
  explicit acknowledgement. Other host RPC requests stay fixed, with a reason shown.
- **Display names in the session hosting list (#2019).** `GET /api/session-hosts` returns display
  names for the source, target and initiator, or `null` when none is saved.

### Changed
- **Dashboard conversation naming (#2027).** First-reply naming and batch naming run through each
  runtime's adapter in a short-lived process, with the adapter's naming default model (Claude
  `claude-sonnet-5-5`, Codex `gpt-6.1-terra`, Antigravity `Gemini 4 Hydrogen (Medium)`). Batch
  naming covers up to 20 unnamed conversations active in the past three days and shows
  completion counts. `skills/dashboard/scripts/conversation-name.js` is removed.
- **Claude context rotation and usage display (#2028).** See the upgrade note above. Dashboard,
  CLI, check-context and the status line label the unit; missing token data shows as unknown and
  never triggers rotation.
- **Dashboard sandbox denials (#2021).** Clearer outcome and reason text in English and Chinese,
  collapsible details, and the grant dialog shows the component, action, scope and activation.

### Fixed
- **Component update badges (#2016).** The Dashboard no longer offers an update when the saved
  target is equal to or older than the installed version.
- **Sandbox npm staging and gateway 429s (#2034).** Staged npm installs open at most 4
  connections, below the sandbox gateway limit of 8, for fresh installs and upgrades.
- **Leftover legacy session shards (#2039).** After a component upgrade commits, Core removes
  that component's legacy `shards.d` entries that the new `SKILL.md` replaces with
  `session_start_shards`.
- **Dashboard startup failures on phones (#2045).** When startup fails, the Dashboard shows a
  localized alert with a Reload button instead of a blank page.

### Internal
- CI runs the default Node test suite on pull requests in four shards (#2032).
- Test reliability and cost: wait for the detached host upgrade before fixture cleanup (#2037);
  smaller Dashboard object API fixture (#2041).
- Docs: version scope of the `c4:` unknown-key and shard reference notes (#2029).

## [1.1.0] - 2026-12-14

First stable 1.1.0 release. It contains everything from 1.1.0-beta.1 through 1.1.0-beta.6, plus
the changes below. The Dashboard now recovers on its own when its background work stalls.
Components that allow automatic upgrades are upgraded during the daily check. Components can
ship their session-start rules in their package. Runtime credentials can be passed on standard
input.

### Upgrade notes
- Run `zylos upgrade --self`. In Docker, run it inside the container.
- **Upgrading from 1.0.x:** also read the upgrade notes for [1.1.0-beta.1](#110-beta1---2026-12-09) through
  [1.1.0-beta.6](#110-beta6---2026-12-13) below.
  They cover the Dashboard schema migration (32 to 33), owner-only file permissions (#1966),
  host component restarts (#1932), sandbox profile repair (#1939) and the steps to take before
  rolling back.
- Since 1.1.0-beta.6, the database schemas are Dashboard 33 and C4 7. The package uses the
  same npm dependencies as beta.6.

### Added
- **Automatic component upgrades in the daily check (#1992).** If a component allows automatic
  upgrades and a newer stable version exists, the daily check now starts the upgrade instead of
  only sending a reminder. The owner and the agent are told when it finishes. If the same version
  is still available an hour after the upgrade was accepted, the owner gets one reminder; Core
  does not retry on its own. Core's own updates still only produce a reminder.
- **Session-start rules from component packages (#1995).** A component can declare up to four
  session-start scripts (`session_start_shards` in its `SKILL.md` frontmatter), each with its own
  order and output budget. Core registers them when the component is installed, upgraded or
  removed, and changes take effect at the next session start. With sandboxing enabled, each
  script needs owner approval. A sandbox upgrade that declares scripts needs owner approval, and
  approvals for unchanged scripts carry over. See [the component lifecycle hooks guide](docs/component-hooks.md).
- **Runtime credentials from standard input (#2012).** `zylos runtime` accepts
  `--save-apikey-stdin` and `--save-setup-token-stdin`, so an API key or Claude setup token can
  be piped in instead of typed on the command line. Input is limited to 64 KiB, surrounding
  whitespace is trimmed, and values with control characters are rejected.

### Fixed
- **Dashboard stalls (#1982, #2017).** The Dashboard watches for stalled background work. After a
  60-second stall it saves a private report and restarts itself so PM2 can bring it back, at
  most three times an hour. On macOS it also runs a periodic wake-up to avoid the stall. Its
  temporary files are removed through Core's shared owned-tree deletion. The watchdog state appears
  in authorized health details; public health checks are unchanged.
- **Owner notice timeouts (#1988).** When sending an owner notice times out, the result is now
  reported as unknown (`OWNER_NOTICE_SEND_UNKNOWN`, HTTP 502 from the sandbox gateway) instead of
  a failure. Core no longer sends a second copy to the Dashboard Origin conversation in that
  case. Callers should not retry automatically. A definite failure still falls back to Origin.

### Documentation
- The runtime switch guide asks for API keys and setup tokens through a one-time Pages form
  instead of chat, and saves them with the new standard-input options (#2006, #2013).
- Built-in skill docs are rewritten for the agent reading them and aligned with Core's agent
  rules (#1993, #2003, #2007–#2011).
- Session handoffs are written only to the scoped handoff file; restart and upgrade steps no
  longer send them to the void channel (#2004).
- Documented that inbound messages wait in the queue while the runtime is unavailable (#2005)
  and what counts as a same-origin cookie write (#1997).

### Internal
- The development image installs bubblewrap (#1999). Test setup fixes for small containers and
  the packaged CLI layout (#1985, #1991).

## [1.1.0-beta.6] - 2026-12-13

Host components gain the same identity, Dashboard access, owner notices and upgrade requests as
sandboxed components. External channels can send file attachments with `c4-send.js --attach`.
Inbound messages now wait in the queue while a runtime is unavailable or signed out, and session
delivery failures back off instead of using up retries. Local sockets and installation data
become owner-only.

### Upgrade notes
- Beta prerelease: run `zylos upgrade --self --beta` (or `--version 1.1.0-beta.6`). In Docker, run
  it inside the container.
- The Dashboard database migrates from schema 32 to 33. The migration adds the nullable column
  `api_keys.last_component` and can be replayed safely (#1940). The C4 database schema is
  unchanged (v7).
- **Owner-only permissions (#1966).** Init and self-upgrade remove group and other access from
  the installation root (default `~/zylos`, at most 0700), `.env` and
  `components/dashboard/dashboard.db` (at most 0600). Core socket directories become 0700. This
  can affect installations shared with other users. Rolling back the version does not restore
  the old modes. Before upgrading, record each path's mode and any ACLs if you need to revert.
  To revert, stop the services, restore the previous Core, then restore each recorded mode with
  `chmod` (not recursively) and restart the services. `zylos doctor` reports the installation
  root and database permissions.
- **Host component upgrades (#1932).** Core regenerates the PM2 configuration and restarts
  previously online managed services. Full access needs Linux, `ss` from iproute2 and a restart
  with the updated configuration. A host component still running without `--disable-sigusr1`
  receives HTTP 403 on full-access requests. Restart that component from the regenerated
  configuration.
- **Component sandbox profiles (#1939).** The upgrade removes unsupported, duplicate or
  ineffective grants from component sandbox profiles. Core keeps a profile it cannot repair
  unchanged and sends the owner a notice naming the file and the next step.
- **Before rolling back (#1932).** For earlier 1.1.0 betas, revoke full access and remove grants
  those versions do not recognize, including every `"channel":"*"` entry. Older betas reject
  these profiles and affected components may fail to start. For 1.0.5, remove `groups.counts`
  from custom API keys in Settings before downgrading so the keys keep working.

### Added
- **Component Dashboard access (#1932).** Owners can grant selected Dashboard actions across all
  channels from Components or `zylos component access`, inspect recent use and revoke access.
  Grant task and memory writes individually. Removing a component clears its grants even when
  you keep its data. A local program that can impersonate the component process can use its
  grants (#1945, #1961).
- **Host component identity and entry points.** Core's PM2 configuration gives every host
  component process its component name (#1919). Host components can then:
  - read Dashboard data over their own socket, limited to their grants and their own channel
    (#1920);
  - notify the owner with the shared `c4-owner-notice.js` command, which also works in the
    sandbox (#1873, #1963);
  - request their own upgrade with the shared `upgrade-request.js` command, which also works in
    the sandbox and applies the component's auto-upgrade permission (#1923).
- **API key changes by components.** When a host component generates, rotates or rescopes an
  API key, Core records the component and notifies the owner. Settings shows "Created or modified
  by component <name>" under the key. Notices never include the secret (#1940).
- **File attachments on external channels.** `c4-send.js <channel> <endpoint> --attach <absolute
  path>` sends up to 10 files with optional text from stdin. Every file is checked before anything
  is sent, and an invalid file stops the whole message. Dashboard conversations also accept
  `--attach`. The one-line `[MEDIA:]` form still works and prints a hint (#1897, #1913, #1926).
- **Component requests for instance settings.** Components can request a time zone or public
  address change. The owner approves or declines each request, and Core keeps an audit record.
  Dashboard links use the recorded public address (#1957).
- **Partial sandbox upgrade approval.** Owners can decline individual new permission requests
  and continue the component upgrade using `zylos sandbox upgrade-approve <name> <opId>` with
  repeatable `--decline <id>` options (#1943).
- **Sandboxed component capabilities.**
  - Add a `c4-control.js` client in the sandbox. The caller chooses whether the agent
    acknowledges the control (#1886).
  - `c4-db.js` lets a sandboxed component look up its own C4 namespace (#1894).
  - Add an optional own-channel `groups.control` grant (off by default) for restart, chop-chop
    and interrupt (#1888).
  - Add an optional `groups.counts` grant for aggregate counts. `schedules.read` now includes
    scheduled task history (#1878).
  - In single-session mode, sandboxed components can read Origin metrics (#1915).
  - Caddy serves the web routes a component declares in `SKILL.md` once the owner authorizes
    them. Revoking a route also closes its open HTTP and WebSocket connections (#1967).
  - A component can request all public domains with `sandbox.domains: ["*"]`. Owners can keep
    the previous domain grants with `--decline 'domain:*'` (#1978).
- **Helper program paths.** `zylos config set tool_path_pm2|tmux|git|npm|ps <absolute path>`
  chooses which helper programs Core uses, including during self-upgrade. Doctor reports invalid
  component command links (#1964).
- **Time zone picker.** The Dashboard time zone field lists the host's zone table, grouped by
  region. You can search it by zone name, country code or city (#1956).

### Changed
- **Dashboard permissions (#1932):** Custom keys can use `groups.counts` for aggregate session
  counts. Keys with `groups.read` retain counts access. Live Dashboard streams now filter events by
  permission. A custom key with only `instance.read` no longer receives session count events. Add
  `groups.counts` for count updates, `fleet.read` for Fleet updates, and `usage.read` for usage
  updates. Dashboard conversation writes require a browser administrator session or an admin API
  key. Dashboard ignores the retired `conversations.write` in saved custom scopes. Keys with no
  recognized permissions appear as “No permissions”. Component streams open with
  `instance.read` or `groups.counts` (#1945).
- **Inbound messages wait in the queue.** While a runtime is unavailable or fails sign-in, inbound
  messages stay queued instead of failing. Each channel conversation receives at most one queue
  notice every ten minutes. The owner gets one backlog alert per outage (#1937, #1944).
- **Session delivery backoff.** Delivery failures before the paste step no longer use up retries.
  Core retries each conversation after 60, 300, 1500 and then 3600 seconds, and notifies the owner
  once after the second consecutive failure (#1948).
- **Host component sends.** `c4-send.js` checks a host component's sends against its own channel.
  In 1.1.0, sends to other channels are logged but not refused. Core refuses a component identity
  it cannot resolve (#1921).
- **Sandbox upgrade notices.** Approval requests go to the agent, which confirms with the owner.
  If the agent cannot be reached, the owner receives a summary (#1870). The owner and the agent are
  notified when a sandboxed component upgrade fails or an interrupted upgrade rolls back (#1965,
  #1969). In single-session mode, sandbox control notices go to Origin (#1955).
- **Alert target suggestion.** When no alert target is set, Zylos recommends the owner's current
  private chat. Declining keeps alerts in Dashboard Origin (#1949).
- **Sandbox permissions in the Dashboard.** The console explains what each permission includes
  and excludes, shows separate confirmations for reads and controls, and shows more context in the
  denied-request dialog (#1895). The `groups.read` description now states that it includes
  message excerpts (#1918).
- **Sandbox mounts.** Core rejects extra mounts that overlap protected Core paths, and writable
  mounts that overlap the instance directory or the installed Core package. The sandbox root is
  read-only once mounting finishes. The Dashboard drawer shows validation errors (#1954, #1962).
- **Docker image.** The image is now based on Node.js 24.24.0 and installs the current glibc
  security update and `ss` (iproute2). A separate `dev` build target adds a C compiler for test
  runners and is not meant for deployment (#1914, #1928).
- **Documentation.** The Observer guide states that Live views show the terminal without
  redaction (#1872). The skill docs no longer say attachment blocks are unsupported (#1903). In the
  CLI help, `doctor --check` appears directly under `doctor` (#1960).

### Fixed
- Sandbox start failure and upgrade alerts now go to the configured `alert_target` instead of
  always going to Origin (#1899).
- A running sandboxed command or service now returns its real exit status (#1896).
- On Claude Code versions that report a 200K window for a model listed as 1M, the measured window
  now sets the default rotation threshold. Sessions no longer rotate in a loop (#1904).
- Antigravity delivery recovers when the CLI shows its feedback survey in place of the input box
  (#1931).
- Copying, backup and rollback keep relative symlinks relative. Rollback succeeds when the skill
  directory has top-level symlinks (#1933, #1936).
- Dream memory coverage no longer advances when memory tool calls were denied (#1950).
- `zylos shell` removes socket directories left behind by killed shells (#1971).
- Sandboxed component upgrades recognize both current and legacy PM2 runner argument layouts
  (#1976).
- Hourly Dashboard data cleanup works in small batches and no longer blocks the Dashboard for long
  periods on busy disks (#1887).
- Dashboard and Core read a component's `sandbox.public_web` routes the same way (#1892).

### Deprecated
- The OpenMax keys `openmax-groups` and `openmax-metrics` will retire in a future release. This
  version keeps both keys. The removal version is still undecided.

## [1.1.0-beta.5] - 2026-12-09

### Fixed
- **Sandbox staging npm config mounts**: Use distinct npm user and global config paths to prevent npm from rejecting the duplicate config path during sandbox staging (#1867).

### Changed
- **Sandbox Dashboard readiness route**: Expose `GET /api/health/ready` through the sandbox gateway under the existing default `instance.read` grant, forwarding Dashboard's 200/503 readiness payload unchanged (#1868).

## [1.1.0-beta.4] - 2026-12-09

### Changed
- **On-demand `sandbox-gateway` lifecycle**: Start `sandbox-gateway` only when sandboxed components or staged sandbox installs require it, protect staged installs with a kernel-held shared lock, and reclaim the idle gateway cleanly across PM2, service commands, and upgrades (#1861).
- **Dashboard on-demand `sandbox-gateway` integration**: Load the bundled Core's sandbox gateway lifecycle lazily in Dashboard, start the gateway before applying enabled profiles or required reloads, accept idle disabled saves/reloads, and reclaim the gateway when disabling the last sandboxed component (#1862).

## [1.1.0-beta.3] - 2026-12-09

### Fixed
- **Sandbox toggle replaces online component PM2 service**: Automatically replace and save an online component's PM2 registration from the Core ecosystem after `zylos sandbox enable` or `disable` succeeds, while leaving stopped/unregistered services and `auto-upgrade` toggles unchanged (#1859).

## [1.1.0-beta.2] - 2026-12-09

### Fixed
- **Core self-upgrade starts `sandbox-gateway`**: Start `sandbox-gateway` during `zylos upgrade --self` when it was not previously registered in PM2 (such as upgrading from `1.0.x`), while preserving an intentionally stopped `sandbox-gateway` state on subsequent upgrades (#1857).

## [1.1.0-beta.1] - 2026-12-09

First beta of the component sandbox release. Core introduces the bubblewrap component sandbox
runtime, host gateway, Dashboard sandbox control plane and channel-scoped internal API, staged
sandboxed installs and transactional upgrades, unified component session/send hooks, and native
Node proxy egress. Also includes global custom Orchestrator defaults, unified session follow-global
configuration, upgrade backup/rollback hardening, and runtime reliability fixes.

### Upgrade notes
- Beta prerelease: run `zylos upgrade --self --beta` (or `--version 1.1.0-beta.1`). In Docker, run
  it inside the container. The runtime image and database schemas are unchanged.
- Minimum Node.js version is raised from `>=20.20.0` to `>=22.21.0` for native Node proxy support
  in sandboxed components (#1854).
- `sandbox-gateway` is added as a Core PM2 service in `templates/pm2/ecosystem.config.cjs` (#1843,
  #1855).

### Added
- **Component sandbox runtime foundation and host gateway.** Adds Linux bubblewrap sandbox probing,
  profile validation, process identity records, the `sandbox-gateway` PM2 service with live policy
  reload and connection budgets, and host CLI controls (#1837, #1843).
- **Dashboard sandbox control plane and channel-scoped internal channel.** Adds owner-password-only
  `/api/sandbox/*` routes and Components page sandbox UI (#1840), plus a host-only Unix socket
  (`~/zylos/sandbox/dashboard-internal.sock`) serving channel-scoped `instance.read`, `groups.read`,
  `schedules.read`, and `stream.read` to sandboxed components (#1846).
- **Sandboxed component wiring, staged installs, and transactional upgrades.** Wires assigned
  components through the Core sandbox runner and channel-bound C4 gateway RPCs (#1844), stages
  sandboxed component installs with transactional upgrades and rollback (#1848), runs target
  pre-upgrade and rollback lifecycle hooks (#1850), and supports native Node proxy and public
  sandbox egress (#1854).
- **Unified component session and send hooks.** Unifies component startup and `BeforeSend` hook
  approvals and execution across host and sandboxed components (#1845).
- **Global custom Orchestrator default model.** Dashboard global defaults support custom
  Antigravity Orchestrator Planner/Executor presets (#1834).
- **Dashboard slow request correlation.** Correlates Dashboard slow request logs with Fleet request
  IDs (#1827).

### Changed
- **Unified session follow-global configuration.** Aligns follow-global default config across Core
  storage and Dashboard group settings (#1835).
- **Filtered PM2 environment for host components.** Strips sensitive inherited runtime and token
  environment variables from host-run component PM2 processes (#1847).
- **Antigravity queued message delivery.** Defaults Antigravity queued messages to immediate
  delivery (#1836).

### Fixed
- **Component upgrade rollback PM2 persistence.** Recreates component services from ecosystem on
  upgrade/rollback and persists stopped state across `pm2 resurrect` when a rollback hook fails
  (#1822).
- **Core self-upgrade backup retention and disk preflight.** Fixes backup retention pruning and
  migration disk space preflight checks for Core self-upgrades (#1842).
- **Runtime help and Claude cold-start version checks.** Reads runtime `--help` from both stdout
  and stderr (#1832) and retries Claude cold-start version check timeouts (#1849).
- **Pre-release Core regressions.** Registers `sandbox-gateway` in Dashboard `CORE_SERVICES`,
  migrates remaining product file/tree cleanups to `unlink` / `removeOwnedTree`, and avoids extra
  config reads in `setSessionModelConfig` without a restart callback (#1855).

## [1.0.5] - 2026-12-08

Antigravity gains a bundled Dashboard model catalog, custom per-session Orchestrator model
selection, and observed context-window rotation defaults with API pricing. Dashboard renders
external inbound messages cleanly in previews and history, and configured group starts can set
runtime, model, effort and eviction exemption together.

### Upgrade notes
- Run `zylos upgrade --self`. In Docker, run it inside the container. The runtime image is unchanged.
- C4 migrates `comm-bridge/c4.db` from schema v6 to v7 to persist capacity-eviction exemption on
  `run_endings` (#1825). Existing rows default to non-exempt. To return to 1.0.4 after migration,
  restore the pre-upgrade C4 database together with the 1.0.4 installation.

### Added
- **Antigravity bundled model catalog and pricing.** Dashboard serves the Antigravity model catalog
  bundled with the Core adapter (#1819) and prices Antigravity usage using official API rates (#1815).
- **Custom Antigravity Orchestrator session models.** Dashboard group settings let each conversation
  choose Planner and Executor models and reasoning effort independently, validated against the
  account's advertised variants (#1820).
- **Configured group starts and eviction exemption.** Synchronous `zylos group start` and the
  asynchronous Dashboard start action accept optional runtime, model and effort, committing overrides
  and the start marker atomically, and persist capacity-eviction exemption until slot acquisition (#1825).

### Changed
- **External inbound message previews and display.** Dashboard conversation, message and quote
  previews reuse C4's `previewMessage` (#1824), and the Dashboard message API projects readable
  external inbound display text on the server with an expandable raw view (#1826).

### Fixed
- **Antigravity initial rotation defaults.** Context-window rotation defaults use observed model
  windows from first selection, including custom Orchestrator presets (#1815).
- **Dashboard runtime adapter contract.** Claude and Codex adapters explicitly declare unsupported
  model-catalog capabilities (`loadForSave`, `sessionModel`), and shared callers guard against
  `UNSUPPORTED` (#1828).

## [1.0.4] - 2026-12-07

Dashboard can install and configure Antigravity, show its usage and conversation history, and
display readable activity as it works. Runtime and component upgrades handle service restarts
and failures more consistently.

### Upgrade notes
- Run `zylos upgrade --self`. In Docker, run it inside the container. The runtime image is unchanged.
- Dashboard migrates its database from schema 31 to 32 to store Antigravity usage (#1809).
  To return to 1.0.3 after migration, restore the pre-upgrade Dashboard database together with
  the 1.0.3 installation.

### Added
- **Antigravity in Dashboard.** Install the CLI from Settings (#1805), choose a model and effort
  (#1806), and see subscription quota pools, the CLI version and context usage (#1807).
  Dashboard also shows transcript usage, billing and conversation history (#1809), and names
  file, search and command operations in live activity (#1808).
- **Runtime upgrades.** The CLI restarts sessions using the runtime being upgraded (#1801).
  Dashboard uses the same Core upgrade path (#1800).
- **Component lifecycle hooks.** Upgrades run the installed component's pre-upgrade hook (#1788).
  Upgrade and rollback hooks run after the relevant service has stopped (#1803).
- **Component installation.** The CLI can display a component's next steps after installation (#1200).
- **Hosted channel history.** The hosting Dashboard conversation displays hosted channel
  messages as read-only history (#1795, #1798).
- **Credential handoff guidance.** Agent instructions direct credential exchange through
  a one-time handoff (#1793).

### Changed
- **Uninstall retains data by default.** Only `--purge` requests data removal (#1785).

### Fixed
- **Component upgrades restart an errored service.** A service PM2 had marked errored before
  upgrade is restarted after upgrade and on rollback. A service the user stopped stays stopped (#1790).
- **Claude context percentage** uses the reported context token counts (#1794).
- **Conversation history** checks that a trailing reply route matches the record's trusted route
  before reusing it (#1786).
- **Codex rate limits** are detected from the latest turn on screen (#1791).
- **Model service errors** are distinguished from an agent that has stopped responding (#1802).

## [1.0.3] - 2026-12-05

A patch release. System health alerts move from a daily agent check to Dashboard, and Dashboard reads
group configuration and live Codex usage with less work.

### Upgrade notes
- `zylos upgrade --self`, on Docker from inside the container. No database schema or configuration
  migration. The Docker image is unchanged and is not republished.
- The retired `health-check` skill is moved to a timestamped folder under `~/zylos/.backup/` during
  upgrade finalization; the upgrade output names the folder once. A failed move only warns.

### Changed
- **System health alerts in Dashboard** (#1787). Dashboard's collectors replace Activity Monitor's daily
  health-check prompt and alert Origin for sustained memory pressure, disk usage above 90% and a PM2
  service entering `errored`. Each issue is reported once until 30 minutes of normal samples. The host
  panel shows swap usage. `zylos config set health_check_enabled false` still turns alerting off.
  Dashboard must be running to send these alerts.
- **Dashboard Schedule** (#1784) marks each task as a script or prompt task with an icon and shows
  command previews in the monospace font.

### Fixed
- **Dashboard group configuration** (#1782) is read in process through Core's config handler and a
  read-only store instead of starting `zylos group` CLI processes for each read.
- **Live Codex usage** (#1783) is read backwards from the end of the session log in 64 KiB blocks
  instead of reading the whole file.

## [1.0.2] - 2026-12-04

A patch release. Fixes nightly memory dreaming failures, adds Google subscription login for
Antigravity, and makes the Dashboard lighter on routine polling.

### Upgrade notes
- `zylos upgrade --self`, on Docker from inside the container. No database schema or configuration
  migration. The Docker image is unchanged and is not republished.

### Added
- **Antigravity: Google subscription login** (#1774). Interactive `zylos init` offers a Gemini API key
  or Google subscription login. A configured `GEMINI_API_KEY` still takes precedence; instances
  without one use the CLI's own Google login. See `docs/runtime/antigravity.md`.
- **`zylos dream`** (#1775) runs today's memory dreaming round on demand. It skips when a round is
  running or today's round has succeeded, and moves a failed or interrupted round aside before retrying.
- **`zylos group evict-exempt clear --group <group>`** (#1776) restores a running group's eligibility
  for capacity eviction while keeping the session running.
- **Dashboard: Check sign-in** (#1778). Settings shows State unknown for engines without a health
  record instead of Signed in; Check sign-in probes them through the runtime's existing sign-in check.

### Fixed
- **Nightly dreaming extraction** (#1771). The first stage may only return the groups in its batch, and
  a validation retry names every missing and extra group, so batches no longer fail on wrong or
  duplicated group names.
- **Dashboard responsiveness** (#1777, #1779). The schedule list's 24-hour preview is reused for up to
  60 seconds and the all-groups usage summary for up to five minutes. Group snapshot evidence, usage,
  cost and schedule previews are read on two worker threads with read-only database connections, so
  routine polling no longer blocks the server for seconds. A read that times out returns the existing
  `503 unavailable` response.

## [1.0.1] - 2026-12-03

A patch release. The Docker image becomes a runtime environment: Zylos is installed into one
persistent home volume on first start and upgraded from inside the container. Also fixes
Dashboard initialization and `zylos init` on older databases.

### Upgrade notes
- Non-Docker instances: `zylos upgrade --self`. No database schema or configuration migration.
- **Docker: new layout, start on a fresh volume** (#1766). The image now provides only Node.js 24.23.0,
  PM2 and system tools; one named volume mounted at `/home/zylos` holds Zylos, Claude Code,
  credentials, settings, workspace data and the saved PM2 process list. Existing Docker deployments
  (the 1.0.0 image's two-volume layout, or older) have no migration path to this image. See
  `docs/docker.md`.
- **`CLAUDE_BYPASS_PERMISSIONS` is no longer used** and was removed from the templates and
  `docker-compose.yml` (#1759). Only the old Docker startup step read it; a value left in `.env` is
  ignored. `CODEX_BYPASS_PERMISSIONS` is unchanged.

### Changed
- **Docker image is a persistent runtime environment** (#1766, replacing the 1.0.0 entrypoint and the
  interim fixes in #1759 and #1760). On an empty volume the container runs the bundled installer for
  the latest stable release (Compose `CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY` are used only for
  this first setup); later starts and recreations only restore the saved PM2 services, with no
  re-initialization and no extra agent session. Upgrade with `zylos upgrade --self` inside the container;
  the installed version survives recreation. Dashboard listens on `0.0.0.0` in new volumes so the
  published port 3470 works.
- **Docker image publishing** (#1766): only the `latest` tag, published from the highest stable release
  tag and only when the Dockerfile, container startup script or host installer changed since the
  previous stable release. Version tags (`1.0.1`, `1.0`) and `main` are no longer published.
- **Dashboard: annotation wording** (#1762). Chinese text uses 标注 for the feature and 说明 for the
  owner's note, matching the App.
- **Dashboard no longer imports routine delivery events** (#1764): the router's Enter/input-check and
  periodic-retry events and the supervisor's `reclaim_cancelled` are skipped; deliveries and failures
  are still imported. Existing rows age out with the usual seven-day retention.
- **Dashboard instance avatars are stored as WebP** (#1758), at most 256×256, falling back to the
  uploaded format if conversion is unavailable.

### Fixed
- **`zylos init` on older databases** (#1763). On a complete installation whose databases are older
  than the installed Core, `zylos init` first runs the protected same-version self-upgrade
  (`zylos upgrade --self --version <installed>`), then continues. A failed upgrade stops init with its
  diagnostics and a nonzero exit; current or absent databases, fresh installs and an upgrade already in
  progress are unaffected.
- **Dashboard database initialization** (#1765). A new Dashboard database is built in one transaction,
  so an interrupted first start leaves it empty and the next start builds it again. Upgrade admission
  decides the first Dashboard takeover from the instance's own files, not only from the installed
  package.
- **Dashboard: unread AI replies show in full** (#1755). Replies that are unread when a conversation
  opens are no longer folded to 12 lines; they fold the next time the conversation is opened.
- **Installer**: a failed lookup of the latest release now reports "Could not resolve latest release"
  and exits nonzero instead of stopping silently (#1766).

### Removed
- Retired 0.x compatibility code paths in Core (#1761): old settings and hook migrations, the
  standalone SessionStart prompt entry and legacy socket request formats. Upgrades from 0.9.3 or later
  are unaffected.

### Documentation
- `docs/docker.md` rewritten for the new image (#1766): Compose and Docker Run, first-time
  authentication, outbound proxy, upgrade and image updates; `docs/pm2-log-rotation.md` updated
  for it.
- Corrected install, permission, service-command and delete-confirmation texts (#1757): the
  unsupported-OS hint in `install.sh`, `zylos stop`/`restart` help (core services only), the tmux
  note in the README, 0.9.6 in `docs/self-upgrade-recovery.md`, and the Dashboard delete confirmation.

## [1.0.0] - 2026-12-01

Zylos 1.0 is the first stable release of the multi-session line. This section
describes what changes for an instance upgrading from 0.9.6.

### Highlights
- **One agent, one session per conversation**: on channels that support session groups, every private chat, group and forum topic, and every Dashboard conversation, runs in its own session group, so conversations no longer queue behind each other or share one context. All groups share the same identity, memory and skills; Origin is the system session that receives alerts, scheduled work without a conversation and internal messages. Single-session mode remains available (`zylos session-mode`).
- **Dashboard is part of Core**: the observability Dashboard ships inside zylos-core (PM2 `zylos-dashboard`, default port 3470) and is also a conversation channel with a fixed Origin conversation. It replaces Web Console.
- **Sessions start on demand and are reclaimed when idle**: a session group starts when a message arrives and is reclaimed after an idle period (55 minutes by default) or when capacity or memory runs short, after it has checked for work still waiting.
- **Memory works per conversation and overnight**: each session group keeps its own handoff for unfinished work, and a nightly Memory Dream process updates shared project and decision pages, the diary and behaviour corrections instead of interactive Memory Sync.
- **Per-conversation runtime and model, hosting and internal messages**: any session group can run another runtime or model (`zylos group`), one group can take over another's messages (`zylos host`), and groups can message each other through C4 `internal` addresses.

### Upgrade prerequisite

**Zylos 1.0 accepts upgrades from Core 0.9.3 or later.**
- **0.9.4, 0.9.5 or 0.9.6**: `zylos upgrade --self` stays within the installed major version and does not offer 1.0. Run `zylos upgrade --self --version 1.0.0`.
- **0.9.3**: `zylos upgrade --self` selects the newest release, so it upgrades to 1.0.
- **0.9.2 or older**: run `zylos upgrade --self --branch release/0.9.3` (the old CLI must support `--self --branch`, available since 0.1.6), check that `zylos --version` reports 0.9.3, then upgrade as above. A direct upgrade from these versions is refused with `UPGRADE_SOURCE_TOO_OLD`; an old CLI may only reach that refusal when npm installs the 1.0 package, after its own upgrade steps have started, so follow the next steps in the error.
- **tmux 3.2a or later**: 1.0 is tested with tmux 3.2a through 3.8. The installer installs tmux only when it is missing and does not upgrade an older version, so check `tmux -V` on older hosts first.
- **Standalone Dashboard component**: if it is installed, run `zylos uninstall dashboard --yes` first. Its data is retained and taken over by the Dashboard in Core. Otherwise the upgrade stops before changing anything and reports `DASHBOARD_STILL_INSTALLED` ("Uninstall standalone Dashboard before upgrading.").

### Upgrade notes
- **The instance becomes multi-session**: an instance upgraded from 0.9.x has no saved `session_mode` and is switched to multi-session automatically after the upgrade. Before that first switch completes, Core starts no new sessions, and health checks, upgrade checks, daily upgrades and usage alerts wait; pending input waits until the 0.9.x session exits and then goes to Origin. To stay single-session, wait until `zylos session-mode status` shows `Session mode: multi` and `Transition: none`, then run `zylos session-mode switch single`.
- **Old sessions are closed by the system**: the message router closes the sessions started by 0.9.x. Do not run `restart-claude` or restart them manually. An idle old Claude session can receive `/exit` once it is idle, even while the upgrade is still running, and is stopped if it has not exited within 60 seconds; a busy Claude session and a Codex session are stopped once the upgrade has finished. If the router cannot confirm that the upgrade finished, it starts stopping old sessions 5 minutes after it started and retries until they are gone. The reply in which the old session reports the finished upgrade may therefore not be sent.
- **The first upgrade prints JSON**: a 0.9.4–0.9.6 `zylos upgrade --self --version 1.0.0` does not pass its output preference to the 1.0 upgrade entry, so once that entry runs, the result is printed as one JSON line. Later upgrades print versions or `Error:` / `Next:` on separate lines, and `--json` keeps the single result object.
- **Memory files move**: user instructions move from `~/zylos/ZYLOS.md` to `~/zylos/memory/ZYLOS.md`. `memory/state.md` is carried into Origin's handoff and archived; memory inboxes are archived to `memory/archive/inbox/`.
- **Project and decision records now use an index and one page per item**: after upgrading, new project progress and decisions are recorded only in `memory/reference/projects/` and `memory/reference/decisions/`. The old `projects.md` and `decisions.md` are no longer updated. A one-time background worker moves projects that are still in progress into the new directories, then moves both old files intact into `memory/reference/legacy/`; nothing is deleted. Old decisions are not rebuilt; the agent searches `legacy/` when it needs them. No action is needed.
- **Web Console removed**: browser conversations now use Dashboard and its Origin conversation. Upgrade cleanup removes this instance's Web Console PM2 record, moves its old skill directory into `.backup`, removes recognized generated Caddy `/console` routes and `.env` password lines, and renames `WEB_CONSOLE_MAX_UPLOAD_MB` to `DASHBOARD_MAX_UPLOAD_MB`. Customized routes and unrecognized environment entries are left for manual handling. Historical conversations and media are preserved. `--web-password` and the `ZYLOS_WEB_PASSWORD` init input have been removed; use `zylos dashboard reset-password`.
- **Web Console history limitations**: old attachments in Dashboard's external history show filenames only; old Web Console groups remain read-only and pending replies cannot continue through that removed channel. Use an IM channel or `zylos attach` if Dashboard is unavailable.
- **Dashboard sign-in**: Dashboard always requires sign-in; an `auth.enabled` value left in the standalone Dashboard `config.json` is ignored. If you do not know the password, including one generated automatically during the upgrade, run `zylos dashboard reset-password`, which prints a new one.
- **Fleet**: a 1.0 Dashboard shows machines still running Core 0.9.x as "Version unsupported". Upgrade every 0.9.x machine in a Fleet.
- **Scheduler**: success now means C4 received the delivery, not that the agent finished the work. Tasks left running by 0.9.x are migrated once to successful deliveries; periodic tasks resume their cadence, and `done` remains a no-op for old callers.
- **Direct npm installation on initialized machines**: use `zylos upgrade --self` for normal upgrades, not `npm install -g`. Direct npm installation does not run the upgrade checks or migrations. If you already installed 1.0 directly with npm, run `zylos init` to finish service, dependency and data initialization, then confirm `zylos status` shows `scheduler`, `c4-dispatcher`, `activity-monitor` and `zylos-dashboard` online, open the Dashboard URL printed by init (default local check: `curl --fail --location http://127.0.0.1:3470/`), and run `sqlite3 -readonly "${ZYLOS_DIR:-$HOME/zylos}/scheduler/scheduler.db" 'PRAGMA user_version;'` (requires SQLite CLI), which must print `4`. See [upgrade recovery checks](README.md#upgrading-an-existing-installation).
- **Component authors**: shard declarations no longer claim or remove legacy SessionStart hooks. The `claimHooks` field is ignored with a warning without disabling the shard. Components migrating to shards must remove their own old hooks from both Claude and Codex settings in `post-upgrade`, then synchronize hooks.

### Added
- **Session groups**: each DM, group, forum topic and Dashboard conversation is its own session group with its own runtime session, context and handoff. Channel components map their endpoints to groups; components without that support keep one group per channel. Origin handles alerts, scheduled work without a conversation and internal messages.
- **Session mode**: `zylos session-mode switch <single|multi> [--json]` and `zylos session-mode status [--json]`. Single mode runs only Origin, started on demand and reclaimed after the idle timeout. A switch preserves Origin and memory; other groups stop after in-flight deliveries settle (an answer in progress can be interrupted) and queued messages stay available after the switch.
- **Choose the session mode at install time**: `zylos init --session-mode single|multi` (also accepted by the install script) installs a new instance directly in the chosen mode; without the flag new installs are multi-session. The value is stored before services start and does not run a mode switch. On an already installed instance with a saved mode the flag only confirms it; a different mode exits with `INIT_SESSION_MODE_MISMATCH` before any change and points to `zylos session-mode switch <mode>`. On an upgraded instance without a saved `session_mode`, `--session-mode single` saves `single` before services start so the instance stays single-session (refused with `INIT_SESSION_MODE_SWITCH_IN_PROGRESS` while a mode switch is running). An invalid value fails with `INIT_SESSION_MODE_INVALID`.
- **Per-group runtime and model**: `zylos group runtime|model get|set|reset --group <group>`, `zylos group overrides` (groups that differ from the instance default), `zylos group start --group <group> [--evict-exempt]` (the exemption only keeps the group from being evicted to free a slot; idle reclaim and memory-pressure reclaim still apply) and `zylos group delete <group>`. A confirmed runtime or model change restarts affected running sessions; offline groups use the saved configuration at their next start.
- **Session hosting**: `zylos host attach <source> --to <target>`, `detach`, `list`, `allow <channel>` and `disallow <channel>` let one group take over another group's incoming, internal and scheduled messages and reply to its addresses until detached. See [session hosting](docs/session-hosting.md).
- **Internal messages**: session groups can message each other through C4 `internal` addresses; Dashboard's Origin conversation shows them.
- **Session lifecycle**: groups start on demand and are reclaimed after an idle period (`session_hot_ttl_seconds` / `ZYLOS_SESSION_HOT_TTL_SECONDS`, default 55 minutes, 5–1440 minutes), when another group needs a capacity slot, or under memory pressure. Every reclaim, eviction and upgrade restart first sends the session a check: work still waiting on an external event, such as PR CI or another person's reply, gets a one-time scheduled wake-up and a handoff. Idle reclaim waits up to 5 minutes for the answer; eviction and upgrade restarts wait up to 60 seconds, and new activity during an eviction wait cancels it. Sessions can also ask to be released at a natural stopping point (`supervisor-request.js request-release`).
- **Memory Dream**: a nightly process, independent of live sessions, reads delivered conversations and updates shared project and decision pages, behaviour corrections, thinking patterns and the dated diary; candidate rules are sent to Origin for review. It runs at 02:00 by default (`memory_dream_hour`), with a weekly tidy (`memory_tidy_weekday`, default Sunday). `zylos config unset memory_dream_model|memory_dream_effort` restores the current runtime's default model and effort.
- **Dashboard in Core**: overview and Fleet, group detail and timeline, schedules, memory browser and editor, usage and costs, terminal observer, AI engine settings, the instance time zone, components and skills, conversation search and attachments, and an installable phone web app with wake notifications. `zylos dashboard reset-password` prints a new password.
- **Dashboard conversations**: Dashboard is also a conversation channel. Start your own conversations from the Dashboard (each one is its own session group), and the agent replies in place, or the agent opens one itself. Replies can carry structured content - charts, choice cards and forms you answer directly on the page - plus image and file attachments in both directions. Each conversation shows whether the agent is processing or has background subagents, with elapsed time and a link to the group timeline. A remote-access switch ("Allow remote access to conversations and terminal", `chat.allowRemote`) decides whether conversations and the terminal observer can also be used through API-key access, for example from another instance's Dashboard; it is off by default.
- **Quote and annotate in Dashboard conversations**: in your own conversations, quote one whole message - swipe it left on a touch screen (any width) or with two fingers on a trackpad, or use the 引用 button that appears beside its time when the mouse is over it. The quote shows above the input (click it to jump to the message, × to remove it); a quote alone cannot be sent. Sent messages show the quoted message at the top of their bubble; clicking it loads earlier history until the original appears and highlights it, and a quote whose original is gone reads 原消息不可用. Select text in a message to annotate it with an optional comment (up to 20 per message); the annotations are sent as plain text after your own words, in a fixed numbered format you can preview before sending. The unsent text, quote and annotations survive a page reload or a switch to another conversation in the same tab, are cleared once the message is stored, and stay read-only while a send's outcome is being checked, so a retry sends exactly the same message.
- **Origin conversation**: the first row of "My conversations" is a fixed conversation with Origin (address `dashboard origin`), shown in both session modes even before it has messages. You can talk to Origin there directly, also in single mode (other conversations stay read-only in single). It shows every message recorded under Origin with its channel: Origin's replies, system alerts, and internal messages between Origin and other sessions. Its header shows the working state, says "Running a scheduled task" when the latest message handed to Origin came from a scheduled task, and in multi mode shows "Asleep" when Origin is not running (a message wakes it, and the first reply takes a little longer). It cannot be renamed or deleted.
- **Alert target**: system alerts go to `alert_target`; when it is not set, is `default`, cannot be parsed, or its channel fails to send, they go to the Origin conversation. `zylos config set alert_target default` records that you want alerts there and stops the agent from asking again. `zylos config unset alert_target` removes the setting; the agent runs it when the instance changes owner, so alerts no longer go to the previous owner.
- **Dashboard API keys can have a custom scope**: any non-empty set of permissions (instance status, settings and operations; session group read, control and settings; usage; memory list, content and writes; schedules; conversations; terminal; Fleet status), each covering a fixed set of routes; routes outside the list, including new ones, stay closed to custom keys, and key management, the remote access switch, Fleet machine registration, deletion and the Fleet proxy are never available to them. Settings creates keys with read, admin or custom permissions grouped by asset, lists a custom key's permissions under its badge and can change any active key's permissions (「修改权限」); the API adds `PATCH /api/keys/:name` and the CLI `api-key.js set-scope <name> <scope>`, and `generate` accepts the same scope form. A key's scope is read on every request, so a change applies to existing tokens on their next request.
- **Dashboard model prices**: Dashboard offers the Codex models GPT-6.2-Sol, GPT-6.2-Astra and GPT-6.1 Terra (reasoning effort low through ultra) and prices them by default: Sol 2 / 0.10 cached / 10 output / 2.5 cache write per million tokens, Astra 8 / 0.40 / 40 / 10, Terra 1 / 0.05 / 5 / 1.25, Fast (priority) at twice those rates, and long-context pricing above 272K input tokens like the other GPT-6 models. Saved custom price tables keep their rows and receive the new defaults.
- **Cost of runtimes zylos starts itself**: the usage page shows "Including Other $X" (Chinese: 「其中「其他」$X」) under the instance-wide total, also when it is $0. Other is the cost of Claude or Codex runtimes that zylos commands start themselves (upgrade evaluation, doctor repair, init and login checks), which run without a session group.
- **Antigravity runtime**: `zylos runtime agy` and `zylos init --runtime agy` (with `GEMINI_API_KEY`). See [Antigravity](docs/runtime/antigravity.md). `zylos auth <name>` authenticates a prepared runtime (Codex: `--device-code`).
- **Claude Bearer credentials**: `zylos init --auth-token` stores `ANTHROPIC_AUTH_TOKEN` for relays that expect a Bearer token, and the credential is checked against the endpoint's model list (an inconclusive check, such as a network error or a 404, still saves it with a warning).
- **Components from Git and local paths**: `zylos add <git-url>` (HTTPS, `git@host:path` or `ssh://`, with `--branch` or `--beta`), `zylos upgrade <directory|archive>` for a component installed from a local source, and `zylos upgrade --all --yes --json` for one JSON result.
- **Scheduler script tasks**: `cli.js add --command '<shell>'` runs a shell command on schedule and wakes the agent only when it fails or times out.
- **System notification language**: `zylos config set language <zh|en>` (also a Dashboard setting) chooses the language of system notices; `zylos config unset language` restores the legacy wording; the agent may set the language again at a later session start once it can infer the owner's usual language.
- **Claude failure continuation**: a Claude turn that fails with a transient error is continued with bounded retries. See [Claude failure continuation](docs/claude-failure-continuation.md).
- **`zylos status --json`**: reports `readAt` as an ISO UTC string, runtime health and public health (`null` when missing), `sessionMode` as the configured value (`null` without `session_mode`, `"unreadable"` when it cannot be read) and `view` (`single` or `multi`).
- **PM2 log rotation for all services and components**: `zylos init` and `zylos upgrade --self` make sure the PM2 module `pm2-logrotate` is present in the current PM2 home, so the PM2 logs of every service and component are rotated (default `max_size=10M` checked every 30 seconds, `retain=7`, `compress=true`, plus a daily rotation at midnight). A module that is already installed keeps all of its settings. When the module cannot be installed (no network, npm or PM2 failure, or a step exceeding its timeout), init and upgrade still succeed and print one warning with the command to install it later. Log files already over 10 MB are compressed into an archive next to them and then truncated. See [PM2 log rotation](docs/pm2-log-rotation.md).
- **Docker publishes the Dashboard port**: the container exposes 3470 (`DASHBOARD_PORT` on the host, default 3470) instead of the Web Console port, Dashboard listens on all interfaces inside the container unless you set `host` yourself, and the startup message shows the Dashboard address and how to set its password. `zylos doctor` lists the Dashboard address.

### Changed
- **Only the upgrade migrates databases**: commands and services that open `c4.db`, `scheduler.db` or the Dashboard database only check its schema. When the file is older than the installed code they stop with `SCHEMA_UPGRADE_REQUIRED` (the message names the database, its version and the supported version, and says to run `zylos upgrade --self`) without migrating it. A missing or empty database is still created at the current version. On the first Dashboard takeover, an old standalone Dashboard database is migrated before the service starts; if that fails, the copy taken during the upgrade is restored and Dashboard is reported degraded. When Core is already at the latest version but a database is older, `zylos upgrade --self` lists the databases, asks for confirmation (skipped with `--yes`; with `--json` and no `--yes` it only reports `pendingMigrations` with `requiresConfirmation`) and runs the normal protected upgrade with the installed package as its target; `zylos upgrade --self --check` reports the same pending databases instead of "up to date". The scheduler CLI's help, unknown commands and argument errors no longer open or create `scheduler.db`.
- **Upgrade and restart commands restart every session**: Core upgrades, `upgrade-claude` after a successful install, and `restart-claude` restart all session groups, each after its check for waiting work (up to 60 seconds).
- **Memory layout**: Claude and Codex instructions and reference navigation use the project and decision indexes; Memory Dream archives completed or abandoned projects untouched for about a month and decision topics whose decisions have all been superseded, and revisited items return from the archive. Each session group keeps its own handoff and may have its own `rules.md`. Onboarding uses the `.zylos/onboarding-pending` marker instead of `memory/state.md`, and new installations no longer include the two old record templates. Indexes above 16 KiB produce a memory-status warning.
- **Owner channel rule**: the system instructions name Dashboard as the owner channel and tell the agent to clear the alert target when the owner changes.
- **Claude session environment**: Claude sessions default to a 1-hour main prompt cache and a 5-minute subagent prompt cache; nonempty `CLAUDE_CODE_PROMPT_CACHE_TTL` and `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL` values in `.env` override each default independently. They also start with `CLAUDE_CODE_HARBOR_KITE=0`, turning off Claude Code's built-in cross-session messaging (Zylos uses C4), which saves about 646 input tokens per session and removes the startup warning shown when the home directory is group-writable; `.env` and the parent environment cannot override it. Other runtimes do not receive these variables.
- **Component upgrades use release tags only**: `zylos upgrade <component>` selects the newest GitHub release tag (prereleases need `--beta`), also for components installed from a branch. A repository without a matching tag is skipped by `--all` and reported as an error for a single component, and a release archive that cannot be downloaded fails the upgrade before any file changes; neither falls back to `main` any more. To follow a branch, pass `--branch` explicitly. Components installed from a local path keep their behavior.
- **Codex default model**: use `gpt-6.2-sol` instead of `gpt-6.1-sol` when no project model is configured. Explicit model selections, providers and reasoning effort are preserved; projects already configured with `gpt-6.1-sol` or another model are not migrated and can switch in Dashboard.
- **Switching to Codex checks hook trust**: when `zylos runtime codex` (also used by Dashboard) finds that Codex hook trust does not validate, it runs the trust step once and continues the switch if that succeeds. If the rebuild fails, the switch is rejected with `RUNTIME_SETUP_INCOMPLETE` before the configured runtime changes, and the CLI, the Dashboard result and the Dashboard log show the validation reason and the rebuild error.
- **Child runtimes no longer act through zylos hooks**: Claude or Codex runtimes started inside a session (an upgrade evaluation, an agent's `claude -p` or `codex exec`, including Codex in a Claude pane and Claude in a Codex pane) no longer deliver a startup prompt into the session, auto-confirm their permission prompts in the session pane or show up as the session's activity in Dashboard. Every installed hook and the statusLine run through one entry that lets only the pane main process reach the target, recorded at launch in `pane-process.json`. When the process cannot be classified the hook runs as before and one line goes to `hook-activity-errors.log`, which the supervisor rotates like its event logs (over 10 MB, rotated copies kept 7 days). Dashboard counts a child runtime's tokens under its own runtime. `main-process-check.js` reports, read-only, how a session is classified.
- **Dashboard (for users of the standalone Dashboard component)**: Dashboard ships inside Core and shows the Core version instead of a version of its own. It always requires sign-in (the `auth.enabled` setting is removed), and time zone settings and service restarts follow the same access rules as the other admin routes. No API key, admin included, can create an admin key, change a key to or from admin, rotate an admin key or switch remote access; these need the local password session (403 `local_cookie_required`). It runs one default-runtime switch or runtime CLI upgrade at a time: another one gets HTTP 409 `operation_in_progress`, and Settings says which one is running. Settings is grouped by who it affects: Account, General (this browser), This machine, Other machines, AI settings and Model pricing. The session cookie is SameSite=Lax, so an installed phone web app or a link from another app keeps the login. Fleet marks a machine unreachable only after its reads have kept failing for 30 seconds, keeping its last state meanwhile. On phones, text fields and dropdowns are 16 px so focusing one no longer zooms the page.

### Removed
- **Web Console**: replaced by Dashboard (see Upgrade notes).
- **Interactive Memory Sync**: the context-threshold, early and backlog Sync runs, `sync_threshold` and `ZYLOS_SYNC_THRESHOLD` are replaced by the nightly Memory Dream.

### Fixed
- **The install script reports a failed `zylos init`**: `install.sh` exited with 0 even when the `zylos init` it runs failed or only partly completed; it now exits with init's code (`1` failed, `2` partially completed), so scripts that check the installer's exit status see the failure.
- **An upgrade after an interrupted npm install no longer fails with `ENOTEMPTY`**: when the self-upgrade is killed while npm replaces the package, recovery now removes the copy npm moved aside (`.zylos-XXXXXXXX` next to the package directory) once it proves the copy is identical to the original package saved by the same upgrade; anything else stays in place with a warning naming the path. The upgrade recovery guide also shows how to recover with `node ~/zylos/.zylos/upgrade/bootstrap.cjs --root ~/zylos --once` when the `zylos` command is missing (#1304).
- **Interrupted upgrade recovery safeguards**: `zylos recovery resume` is the recommended recovery entry, with the file-only status command kept for diagnosis. The legacy recovery path shares child-process execution and post-recovery validation with upgrade admission, rejects incomplete cleanup, and preserves failure codes, reasons and next actions in startup and resume output.
- **Scheduler deliveries finish on confirmed receipt** (including committed notification failures), without agent `done` calls or one-hour work timeouts. Unconfirmed receipts older than 180 seconds fail without resending and periodic tasks resume. Dashboard shows delivery rate and excludes historical timeouts from delivery failures.
- **Scheduler `update --at` and `--in`** postpone only the next run of recurring and interval tasks while preserving their cadence and timezone, instead of turning them into one-time tasks.

## [0.9.6] - 2026-11-11

### Upgrade prerequisite

**The 0.9.6 target-owned upgrade requires Core 0.9.3 or later.** On an older
instance, run `zylos upgrade --self --branch release/0.9.3` and then
`zylos --version`; continue to the target release only after it reports 0.9.3.
Skip this bridge operation when already on 0.9.3, 0.9.4 or 0.9.5. No database
schema migration is required for this release.

### Fixed
- **Claude auth probe with a relay**: the auth probe and the Claude session now take the same variables from `~/zylos/.env` (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`) without a `runtime-env.manifest` line. A relay configured with `ANTHROPIC_AUTH_TOKEN` no longer leaves health at `auth_failed` while the session works. Credentials in `.env` are always passed and pre-approved; a subscription login is used only when `.env` has none. `.env` is read with dotenv rules, so `export KEY=value` and `KEY=value # note` give the expected value, and saves rewrite such lines instead of adding duplicates. (#1130, #1131)
- **Relay traffic setting**: `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` is set when Claude uses a relay or the saved credential is an API key or Bearer token, and removed for a setup token or subscription login on the official API. `zylos init` and `zylos runtime claude --save-*` recompute it after each save. A login that keeps a saved relay prints the command to go direct. (#1135, #1131)
- **No Claude credential writes to `~/.claude/settings.json`**: Claude credentials, the base URL and the relay setting are saved only to `~/zylos/.env`. Existing values in `settings.json` are left as they are; after a save, zylos warns (key names only) when `settings.json` would override a saved value. (#1131)
- **Message left in the input box**: the periodic Enter keeps the deadline of an earlier stuck message instead of restarting it for each new one, and the default interval is now 5 s (`C4_PERIODIC_ENTER_INTERVAL_MS`, previously 60 s). When Claude's two empty-input checks disagree, delivery sends one more Enter and re-checks instead of re-pasting, which could duplicate the message. (#795, #1072)
- **Codex `CODEX_HOME`**: Codex authentication and base URL configuration are read from `CODEX_HOME` when it is set, and from `~/.codex` otherwise. (#1149)
- **Daily memory commit**: a failed run is recorded for the day and retried the next day instead of on every tick, so failed adds of very large files no longer fill the disk with temporary pack files. Files over 50 MB are left out of the commit and listed in the log; a path that git reports twice is listed once. (#1102, #1146, #1151)
- **Upgrade and rollback with unavailable external services**: PM2 services that are not in the ecosystem file and cannot restart are reported as service warnings instead of failing the upgrade or rollback verification. Ecosystem services must still come online. (#970, #1143)
- **Interrupt notices are not pause orders**: the Claude system instructions now say that Claude Code's "STOP ... wait for the user" interrupt text only cancels that one call, must not be recorded in memory as a pause, and does not stop later messages or scheduled tasks. (#987)

### Upgrade notice
- Values already in `~/.claude/settings.json` are not migrated or removed. Claude Code applies its `env` block over the environment zylos passes, so a stale key there still wins; the warning above names it.

## [0.9.5] - 2026-11-03

### Upgrade prerequisite

**The 0.9.5 target-owned upgrade requires Core 0.9.3 or later.** On an older
instance, run `zylos upgrade --self --branch release/0.9.3` and then
`zylos --version`; continue to the target release only after it reports 0.9.3.
Skip this bridge operation when already on 0.9.3 or 0.9.4. No database schema
migration is required for this release.

### Added
- **Time-based conversation fetch**: `c4-fetch --since <duration|datetime>` selects conversations from a relative window (`30m`, `6h`, `1d`) or an absolute UTC time (an explicit `Z`/`±HH:MM` offset is honored). Output matches `--begin/--end`, and the header shows the resolved start time and the id range found. No schema change. (#955)

### Fixed
- **Upgrade recovery of real protected transactions**: the recovery bootstrap now validates the descriptor that the protected install actually writes, including its runner, maintenance and finalizer files, instead of requiring hashes that production never recorded. Early and verified terminal transactions keep the existing stable recovery entry. (#957)
- **Interrupted upgrades past the compensation cutoff**: status, startup and `bootstrap.cjs --once` agree on `UPGRADE_MANUAL_COMPLETION_REQUIRED` and point to the [manual forward repair guide](docs/self-upgrade-recovery.md#manual-forward-repair-after-the-cutoff). They offer no automatic resume command, and `--once` no longer runs the recovery controller or stops services an operator has already restored. The fixed status entry (`bootstrap.cjs --status`) now reports `recovery_required` and exits 1 for such transactions, ambiguous attribution, malformed discovery material and controller diagnostics. (#957)
- **Custom PM2 services after upgrade**: skills services that are not in the target ecosystem file are restarted from their existing PM2 records after the saved name, script and skills-directory checks, instead of being silently left stopped. Records are never deleted or recreated, and an ecosystem file that fails to load stops the restart before any PM2 action. (#957)
- **Codex hooks sync**: `sync-settings-hooks` also refreshes `.codex/hooks.json` when only the hook set has drifted (for example a component adding a SessionStart shard), and reports that the new hooks take effect at the next Codex session start. (#916)
- **Installer without a terminal**: `install.sh` checks for a usable terminal by opening `/dev/tty` instead of testing that it exists, so installs over `ssh -T`, cloud-init, CI or cron skip the consent prompt and run `zylos init` non-interactively instead of aborting. (#917)
- **`zylos init` with a missing home directory**: the home directory is created before Claude terms are pre-accepted, so init no longer fails with `ENOENT` in fresh containers or new homes. (#918)
- **Web console dependencies**: multer 2.5.0, express 4.22.3 / body-parser 1.20.9 and qs 6.16.2 resolve the high-severity multer and body-parser and the medium-severity qs denial-of-service advisories. (#953)

### Upgrade notice
- The #957 recovery changes take effect with the bootstrap deployed by this package; they do not repair a bootstrap already deployed by an earlier release. Hosts that were manually recovered earlier need no further action.

## [0.9.4] - 2026-11-02

### Upgrade prerequisite

**The 0.9.4 target-owned upgrade requires Core 0.9.3 or later.** On an older
instance, run `zylos upgrade --self --branch release/0.9.3` and then
`zylos --version`; continue to the target release only after it reports 0.9.3.
The bridge branch remains fixed on v0.9.3. Skip this bridge operation when
already on 0.9.3. The old CLI must understand `--branch`; very old CLIs require
operator handling and version verification. Target-side schema probing blocks
0.9.1/0.9.2 direct jumps before service stop, but cannot promise an early block
for every older worker that never executes target code before installation.

### Changed
- **Receiver option manifest**: `c4-receive` reads accepted argument names and value consumption from its adjacent `c4-receive-options.json`, allowing components to inspect the same argument list. (#944)
- **Root Node test coverage**: the root Node test runner now includes the comm-bridge and scheduler test suites. (#942)
- **Core upgrade version selection**: automatic self-upgrades and checks, including `--beta`, stay within the installed major version and do not advertise newer majors. Use `zylos upgrade --self --version 1.0.0` to explicitly select an exact `v1.0.0` release tag, including a different major or an explicit prerelease. `--version` refuses downgrades, skips an already installed version, and cannot be combined with `--branch` or `--beta`. `--check --version` only checks version constraints and tag existence; the target package's upgrade entry decides whether it accepts the installed starting version. (#937, #939)
- **Forward-compatible message intake**: `c4-receive` ignores unknown options and their following non-`--` value, reporting only the option name on stderr while preserving message delivery and JSON stdout for components that adopt newer CLI options first. (#940)
- **Codex default model**: use `gpt-6.1-sol` instead of `gpt-5.6-sol` when no project model is configured. Explicit model selections, providers and reasoning effort are preserved; projects already pinned to an older model are not migrated. (#937)
- **Stable installation channels**: the README manual install now takes an explicit stable release tag (`#vX.Y.Z`) instead of installing development `main`. The Docker `latest` image tag moves only for the highest stable release; prerelease tags and patches to an older release line no longer move it, and `docs/docker.md` explains the `latest`, `main` and version tags. (#948)
- **README**: the "Built by" badge and section now refer to OpenMax. (#949)

### Added

- **Target-owned upgrade execution and recovery:** the target package validates the 0.9.3-or-later handoff and runs the existing protected backup, stop, install, configuration, restart and verification steps. It preserves the original global package/bin links, core skill dependencies and three-database snapshots for compensation before shared configuration publication. Future upgrades remain owned by their respective target packages. (#938)
- **Explicit compensation cutoff:** after data preparation and offline verification, the target durably closes compensation before shared settings are published. Later failures retain the target state and require documented operator forward repair; unconfirmed process exit, ambiguous ownership or damaged materials also retain maintenance. This does not promise rollback at every stage or automatic macOS crash takeover. See the [recovery guide](docs/self-upgrade-recovery.md#manual-forward-repair-after-the-cutoff) for verification, successful closure and queued runtime-restart handling. (#938)

### Fixed
- **`zylos doctor --check`**: now only diagnoses, as its help text says. It lists problems with their hints and exits 1 when any remain, without starting the automatic Claude repair step; the diagnostic authentication probe still runs. `--json` was already diagnosis-only and is unchanged. (#946)

## [0.9.3] - 2026-10-30

### Changed
- **Target-owned self-upgrades**: `zylos upgrade --self` now only resolves the requested Core release, downloads it, and checks that the package is complete and includes its own upgrade entry (`cli/lib/upgrade-entry.js`). It then shows the version change, local Core skill modifications and the filtered changelog, asks for confirmation (`--yes` skips the prompt), and hands the upgrade to the downloaded package. The target package owns backup, service, database, installation, finalization and recovery work; its output and exit status pass through unchanged. Declining the prompt prints `Upgrade cancelled.` and exits successfully without changing the deployment. Core self-upgrade accepts only `--mode merge`. (#910)
- **Recovery before upgrade and at startup**: before checking for updates, and when a runtime starts, Zylos looks for unfinished upgrade transactions, including history without an active marker. It runs only the transaction's frozen `runner.cjs`, after verifying the recorded hashes of the frozen recovery files, in a separate process, and confirms a clean terminal state afterwards. Live, ambiguous, changed or incomplete recovery states refuse a new upgrade. Automatic resume is available only on supported Linux hosts; elsewhere the status entry reports that manual recovery is required. If an unfinished transaction remains after the startup attempt, Claude and Codex still start with the recovery prompt, as in 0.9.2. (#910, #922)
- **Failure output**: self-upgrade failures print `Error: <reason>` to stderr, plus `Next: <command>` when a recovery step is needed. With `--json`, a single JSON result is printed; only recovery refusals set `recovery_required: true`. (#910)
- **Stable daily checks**: the unattended daily availability check ignores prerelease tags. Explicit `--beta` checks remain available. (#910)

### Fixed
- **Source-checkout installs**: `npm install` / `npm ci` inside a zylos-core checkout no longer runs the postinstall sync into the live `~/zylos` deployment; real global installs still sync. (#847)
- **Legacy postinstall skip**: only `ZYLOS_SKIP_POSTINSTALL=1` activates the legacy skip path (skills and bootstrap skipped, settings still synchronized); other values no longer do. The 0.9.3 package adds no minimum-source installation gate, so 0.9.2 can upgrade to it with its existing upgrader. (#910)
- **Package contents**: tests and fixtures are excluded from the npm package and the GitHub source archive, so they no longer reach user machines. (#886)

### Upgrade notice
- **0.9.3 is the bridge to later releases.** Releases after 0.9.3 carry their own upgrade and recovery code and accept upgrades only from 0.9.3 or later, so upgrade to 0.9.3 first. Once a later release is the latest one, hosts on 0.9.1/0.9.2 reach 0.9.3 with `zylos upgrade --self --branch release/0.9.3` (a fixed branch on the v0.9.3 commit; `--branch v0.9.3` does not work without a GitHub token because it is a tag). No database schema migration is required for this release.

## [0.9.2] - 2026-10-22

### Added
- **Structured Claude runtime health and first-failure replies**: supported Claude Code hooks feed sanitized evidence into the existing activity-monitor event stream. The monitor persists health, a terminal-event replay marker, and a pending reply in one atomic per-runtime file. An eligible failure freezes the latest inbound conversation in `running` or `delivered` with a reply endpoint; this is a latest-row policy, not proof that one prompt belongs to that message. Billing, authentication, model, service and unknown errors receive factual replies, while only rate-limit and authentication failures directly establish persistent unhealthy states. (#835)
- **Configurable bilingual status notices and quota details**: first-failure and unavailable-intake replies use shared Chinese/English templates with configurable copy and time zone. Verified exhausted five-hour/seven-day quota windows can provide an estimated reset time; a bounded 750 ms first-reply wait and later notice enrichment support late status-line snapshots. Missing or unverified quota data retains neutral wording, and a reset estimate does not automatically clear health or replay rejected work. (#835)

### Changed
- **Notice delivery and intake accounting**: rejected unhealthy input is recorded as `failed`, including suppressed and no-reply input; the dispatcher records actual submission as `delivered`. First-failure and inbound notices share the existing 600-second cooldown per channel, normalized conversation/thread, health and reason. Uncertain sends retain their reservation until expiry, with no automatic first-reply resend. Attempts are recorded in a size-bounded diagnostic log. C4 schema remains version 1, with no new health or delivery tables. (#835)
- **Hook registration and portable identity checks**: settings synchronization registers health hooks for stable Claude Code versions at or above 2.1.78, including later major versions, without rewriting settings on every launch. Evidence is scoped to the managed tmux pane's Claude PID and session ID; parent-process checks use procfs or `ps` on Linux and `ps` on macOS. Reuse of the same PID and session is an accepted identity limit. (#835)

### Fixed
- **Codex default model**: use `gpt-5.6-sol` instead of `gpt-5.5` when no project model is configured. Preserve explicit model selections, providers and reasoning effort; existing projects pinned to `gpt-5.5` are not automatically migrated. (#838)
- **Failures after recovery**: a later failure in the same process/session is recognized after recovery, including across monitor restarts. Persisted terminal-event times reject replay, and a recovery timestamp rejects already-written failures that arrive late. Equal timestamps and backward clock steps can still suppress an event under the accepted time-ordering contract. (#835)
- **SessionStart and monitor resilience**: remove the Linux-only process-start requirement that blocked macOS foreground tracking, and handle closed router connections without crashing the monitor on `EPIPE`. Missing health files start from `ok`; invalid files are quarantined with a warning. (#835)

### Upgrade notice
- **Released 0.9.1 databases require no new schema migration.** Hosts that installed an earlier experimental PR835 revision may instead have C4 schema 2; this release rejects that newer schema rather than silently downgrading or deleting data. Preserve backups and handle those experimental installations separately. After independently changing the Claude CLI version, synchronize hooks before starting the next session. See [runtime status notices](docs/status-notices.md) for behavior and compatibility limits. (#835)

## [0.9.1] - 2026-10-14

### Upgrade notice

**If the installed updater is the released 0.9.0 (installed before #831) and the host uses protected upgrades, make the Node executable and `npm-cli.js` unwritable by group and others before you start** (for example `chmod g-w,o-w "$(readlink -f "$(command -v node)")" "$(readlink -f "$(command -v npm)")"`). That updater still runs its own owner and permission checks, so a group-writable Node or `npm-cli.js` (mode 775, the default in some images) can make the upgrade fail after services have stopped. If that happens, check the upgrade result and `zylos recovery status`, and follow the [recovery guide](docs/self-upgrade-recovery.md) only when recovery is reported as required. Backup-only upgrades and hosts already running an updater that includes #831 do not need this step. The original modes can be restored after the upgrade; later upgrades no longer check them (#831). Upgrades from versions without SQLite upgrade protection still need the manual database backup described in the 0.9.0 notice.

### Changed
- **Same-version self-upgrades retain database backups**: the updater reads the three SQLite schema versions before service stop. When all match the target release, it skips rehearsal, migration, and upgrade schema checks. After stopping services it snapshots and verifies all three databases before installation, including in backup-only mode. An older or missing database takes the full rehearsal and migration path; a newer database version is rejected. (#828)
- **Self-upgrade accepts local database extensions and validates future migration steps**: additional tables and columns in the C4, scheduler, and web-console databases are accepted and reported when migration is needed; `--allow-schema-extensions` is removed. The released legacy 0→1 transition has no change declaration or per-step collision, structure, or row-count checks; its result must satisfy the required v1 schema. Starting with 1→2, each migration must declare table and column changes and permitted row-count changes. These steps reject occupied new core names, undeclared loss of existing table or column names, and undeclared row-count changes. When a migration is needed, the target chain is rehearsed on isolated SQLite backup copies before services stop. The stopped-service migration and verified snapshots remain authoritative. Each database's chain is atomic; protected recovery compensates all three databases and protected code if a later database fails. Runtime checks cannot prove that an `UPDATE` preserved the meaning of every value. Historical source-layout samples and content assertions are a manual merge and release test gate until CI exists. An older installed updater still runs its own strict preflight before installing this release, so a first upgrade blocked by extra tables needs verified backup, row accounting, and an operator-approved temporary relocation plan. See [First adoption](docs/self-upgrade-recovery.md#first-adoption). (#828)
- **Schema and rehearsal review boundaries**: declared steps check table and column names, row counts, and retained column metadata; `alterColumns` declares intentional core definition changes. Upgrade preflight and rehearsal reject a user-added ordinary `NOT NULL` core-table column without a usable default. Ordinary database open permits it for repair, although a write to that table may fail. Indexes, triggers, views, and same-count semantic row edits are outside these checks; a rebuilt core table can lose user-created indexes or triggers. When migration is needed, targets lacking rehearsal code, including older releases selected with `--branch`, are rejected before service stop. With matching database versions, an older target runs its own finalizer after the verified backup; an earlier protected finalizer may run its stricter database checks and compensate if they fail. Private rehearsal copies use `.backup/db/.rehearsal`; the next upgrade removes this and legacy `.rehearsal-*` copies after checking that each is a real directory rather than a symbolic link, before stopping services. (#828)
- **Persistent services and skills default to standard components**: both system instruction templates now tell the agent that when developing a persistent service or skill for the Zylos host, it defaults to implementing and packaging it as a standard Zylos component (zylos-component-template), for user requests and its own plans, choosing this workflow without asking; installation goes through the Zylos CLI under the existing approval rules. The agent does not hand-edit the Zylos-managed PM2 ecosystem file, which may be regenerated. Work deployed elsewhere is exempt; core generation and component lifecycle operations remain allowed. The create-skill pointer now notes that the guide covers skill content while the component workflow covers packaging and installation. (#822)

### Fixed
- **Self-upgrade no longer rejects files or directories for owner or permission bits**: protected upgrades and recovery stop requiring the Node executable, `npm-cli.js`, `flock`, recovery directories and materials, the controller guard, stable upgrade discovery files, the database availability entry, rehearsal directories, and deployment metadata to be owned by the current user or root, or to be unwritable by group or others. A group-writable Node (mode 775, the default in some images) previously failed the first upgrade after services had stopped. Symbolic-link, file-type, realpath, hash, and journal/ecosystem consistency checks are unchanged, and newly created directories and files remain 700 and 600. Protected upgrades now resolve Node, `flock`, and `npm-cli.js` before stopping services and install with the `npm-cli.js` found then; `npm-cli.js` only needs to resolve to a readable regular file. Backup-only upgrades skip this preflight and keep using `npm`. (#830, #831)
- **Component Caddy routes preserve deployed ports on upgrade**: for each managed path, use the existing Caddyfile port while taking all other route settings from the new component. Only the port is preserved: the host, path, `strip_prefix`, and headers come from the new version, so manual edits to those settings in managed blocks are overwritten on upgrade. Missing or ambiguous ports fall back to new defaults with a visible notice; a missing Caddyfile on first install requires no port warning. When the new version removes HTTP routes, upgrade removes the component's old managed route blocks. Unpaired component markers fail before install, upgrade, or uninstall changes anything; repeated complete blocks are consolidated or removed without accumulating blank lines. Route parsing, generation, and removal errors remain non-fatal to the upgrade route step. (#805)
- **Dependency security updates**: web-console `multer` 2.3.0 → 2.4.0 (GHSA-3pph-fpjx-jg34) and `proxy-addr` 2.0.7 → 2.0.8 via express (GHSA-jqcg-44mw-7w3h); dev-only `brace-expansion` 1.1.18 → 1.1.21 and 2.1.4 → 2.1.7 (GHSA-qhr7-859c-m2p7, GHSA-6j4f-fj2g-mc7p, GHSA-q2hr-2g5m-vwhr); scoped override pins `argparse` ^2 for js-yaml 3 under jest's coverage tooling, removing dev-only `sprintf-js` (GHSA-hp3w-g68c-fv3c, no patched release).
- **PM2 health snapshot execution and version notices**: run the sanitized snapshot when invoked through a symbolic link, and accept a PM2 version-mismatch notice before the JSON response without exposing raw process output. Follow-up to #793.

## [0.9.0] - 2026-10-12

### Upgrade notice

**Before your first upgrade to 0.9.0 from a version without SQLite upgrade protection (#803, #817), manually back up all three core databases.** The older updater cannot automatically perform this new preinstall backup step. Before starting the upgrade, ask the Agent to:

- Pause all writers to `comm-bridge/c4.db`, `scheduler/scheduler.db`, and `web-console/web-console.db` under the Zylos data directory, and back them up to a separate directory outside package installation and temporary cleanup.
- Use the SQLite backup API to preserve committed WAL data, or make a complete offline backup only after confirming all database users have stopped. Do not copy only the `.db` files if committed data may still be in WAL files. Record originally absent databases as missing instead of creating them.
- Verify that each backup is readable, record the original Zylos version and backup location, and continue the upgrade only after all three backup results have been verified. Keep writes paused between backup and upgrade. **If any backup or verification fails, do not start the upgrade.**

See [First adoption](docs/self-upgrade-recovery.md#first-adoption) for the backup and recovery boundary. This is an explicit pre-upgrade instruction, not an automatic backup step added to an already installed older updater.


### Added
- **Protected self-upgrades with SQLite snapshots and recovery**: snapshot the three core databases with committed WAL data before installation, verify snapshot integrity, and retain the latest successful snapshot group. Protected upgrades isolate managed database writers and can compensate declared core skill directories, the PM2 ecosystem, and databases after an observed installation or finalization failure. Durable recovery state supports Linux crash resume; macOS supports compensation by the original process after observed failures, with manual recovery required after interruption or ambiguous ownership. First adoption still runs the older updater, so the manual backup notice above applies. (#803, #817)
- **Explicit database migration chains**: each core database registers its 0→1 migration. Upgrade preflight validates compatibility and the migration path before stopping services; the installed worker migrates while ordinary database owners remain blocked and publishes READY only after all three databases reach their targets. Each database's complete chain commits atomically, but there is no cross-database transaction. (#817)

### Fixed
- **Protected-upgrade cleanup and recovery boundaries**: successful upgrades remove the transaction's code copies after service verification and confirmed installer/finalizer exit, while retaining database snapshots, logs and recovery evidence. Failed cleanup can be retried without rolling back post-READY writes; restored and pre-install-aborted transactions retain their code copies. Daily database guards use the explicit active transaction, preparation failures restore originally online services, and PM2 save remains suppressed during an active transaction. Global npm CLI/dependencies are not fully downgraded by compensation; external SQLite writers are outside managed isolation. (#817)
- **Optional usage-monitor dependency loading**: load SQLite inside the guarded usage query so a missing dependency does not prevent the activity-monitor entrypoint from loading when usage checks are disabled; a dependency or query failure skips that optional check. (#817)
- **Codex managed launch isolation**: use `--no-daemon` for fresh and existing tmux launches when the installed Codex CLI advertises it, avoiding shared-daemon feature conflicts that can stop startup at an interactive recovery picker. Resolve and probe one absolute executable for launch and hook trust; older supported CLIs without the option retain their previous arguments, while a failed capability probe reports a startup error. Existing permission flags and SessionStart behavior are preserved. (#815, #816)

### Removed
- **Unused macOS native recovery helper**: remove the superseded binary, C source, checksum, documentation, build script and protocol test; protected recovery uses the existing Node-based implementation. (#817)

## [0.8.3] - 2026-10-08

### Fixed
- **Codex unattended permissions lost on resume**: Zylos now persists missing `approval_policy = "never"` and `sandbox_mode = "danger-full-access"` defaults in the trusted project Codex config (init, runtime setup, sync, self-upgrade and every launch), so a backend reconnect that resumes a thread by ID alone keeps unattended permissions instead of dropping the original bypass flag. User-defined project permissions (legacy keys, named profiles, workspace options) are preserved, with a warning when they may restrict unattended resume; disabling bypass removes only unchanged Zylos-inserted defaults. Ownership is tracked by a TOML comment. Malformed project TOML is rejected rather than overwritten; writes are atomic and new files use mode 0600. Affects Codex-runtime instances only. (#811)
- **tmux read-only observers blocking input**: all core key sends use `-c zylos-no-client` on tmux ≥ 3.4, preventing attached read-only clients from rejecting Enter or Escape on tmux ≥ 3.7. Older or unknown versions retain the existing argv; unknown detection logs once. Doctor reports the detected version and selected path, and dispatcher failures retain tmux stderr/status without logging command arguments. (#809)

### Removed
- **Periodic primary heartbeats**: remove the HealthEngine's 30-minute `primary` probe, its enable/interval/timestamp state, and C4's idle-primary auto-ack path. AM v3 (#545) removed the config gate but unintentionally retained periodic dispatch with an enabled default; this removal completes that intent without a replacement switch. Pending-result handling, recovery, post-restart and legacy down-state probes, rate-limit cooldown, user-message recovery, API-error fast scanning, and confirmed-active busy auto-ack for non-recovery phases remain unchanged. (#807)

## [0.8.2] - 2026-09-29

### Added
- **Optional bracketed terminal paste**: set `C4_BRACKETED_PASTE_ENABLED=1` to use `tmux paste-buffer -p`; default paste behavior remains unchanged. Delivery continues to target the configured tmux session by name. (#799)
- **Bounded periodic Enter**: default-on recovery supplements Enter after 5 seconds by default (60 seconds at the original 0.8.2 release), with up to three cumulative attempts per eligible paste. Set `C4_PERIODIC_ENTER_ENABLED=0` to disable. It runs serially with delivery, without idle, health, input-content or runtime-identity gates; runtime restarts do not invalidate the budget. Blind-key dialog/draft effects are accepted operating boundaries for agent-dedicated terminals, not a submission acknowledgement or a confirmed root-cause fix. (#795, #799)
- **Delivery diagnostics**: metadata events for paste, Enter and detector decisions, plus opt-in private visible-pane captures with a fixed capacity and no evidence overwrite. (#799)

### Fixed
- **Reduce Claude Code paste wrapping for long C4 messages**: deliveries now spill to a file when the sanitized text exceeds 800 UTF-16 code units, in addition to the existing 2,048-byte threshold. This avoids the observed long-input wrapping trigger on affected Claude Code installations; wrapping behavior depends on runtime version and feature gating. The complete message and reply route are preserved. Exceptionally long installation paths combined with long reply routes can still make the pointer notice exceed 800 characters. `sanitizeMessage` moved to `c4-utils.js` and remains re-exported by the dispatcher. (#801)

## [0.8.1] - 2026-09-09

### Added
- **Upstream token trust from the deployment environment**: `ZYLOS_UPSTREAM_TRUST_HOSTS` supplies the GitHub token trust for the current process as a comma-separated list of exact hosts (`host[:port]`; listing a host is the consent), or the reserved value `none` to disable token forwarding to custom hosts for the process (official GitHub hosts keep their existing authentication). Trust precedence is environment > saved `upstreams.json` `trust` > default (no forwarding); the variable is process-scoped and never persisted, `zylos upstream set/clear` still preserve the saved trust, an empty or invalid value fails explicitly, and `zylos upstream status` reports `trustSelectedBy`. The default runtime manifest inherits the variable so agent sessions see the same trust as the supervisor. Closes the #776 gap where trust could only be edited in the settings file. (#781, #786)

## [0.8.0] - 2026-09-09

### Security
- **Dependency updates for Dependabot alerts**: web-console runtime deps `multer` 2.1.1 → 2.3.0 (GHSA-72gw-mp4g-v24j, GHSA-3p4h-7m6x-2hcm), `body-parser` 1.20.4 → 1.20.8 (GHSA-v422-hmwv-36x6), `express` ^4.18.2 → ^4.22.2 with a `qs` ^6.16.0 override (GHSA-x5fp-wj9c-mxmx, GHSA-4mjr-xmp4-gh2g; Express 4.x still pins an older `qs`); root dev-only lockfile bumps `brace-expansion` 1.1.18 / 2.1.4, `browserslist` 4.28.9, `@babel/core` 7.29.7. `npm audit` reports 0 vulnerabilities in both lockfiles; no API changes.

### Added
- **GitHub upstream profiles**: select a local file, HTTPS URL or `direct` with the single `--upstream-config` option or `ZYLOS_UPSTREAM_CONFIG` environment variable; endpoints combine official defaults with the selected profile, with no local endpoint override layer, and `direct` always uses official endpoints while retaining independent local token trust; CLI and environment source overrides remain process-scoped even during init; only explicit `zylos upstream set/clear` changes the saved source, preserving independent trust and cache. Three endpoint builders cover API, raw files, archives and Caddy releases. Remote snapshots refresh after 24 hours, remain fixed through an operation and rollback, and preserve a valid same-source cache on automatic refresh failure. `zylos upstream status --resolved` is read-only; `zylos upstream refresh` checks immediately. Custom hosts require local consent and an allowlist to receive GitHub tokens. An editable official-endpoint template is provided; private endpoints remain deployment-owned, with no built-in regional preset. (#776)

### Fixed
- **npm mirror environment in new agent sessions**: the default runtime manifest inherits deployment-provided upstream source, registry and better-sqlite3 binary-host variables. Existing customized manifests remain intact; setup guidance describes adding the declarations and persisting the supervisor environment. Runtime integration preflight probes the effective npm registry instead of requiring the official host. (#776)

## [0.7.1] - 2026-08-18

### Added
- **Structured scheduler CLI output**: `scheduler cli.js list --json` emits a JSON array of full task rows (untruncated `id`, `type`, `status`, `last_error`, `reply_channel`, `reply_endpoint`, `next_run_at`, ...), and `--reply-channel <ch>` filters rows in both human and JSON modes. Human output is unchanged by default. Gives components a supported machine-readable interface to the scheduler ledger instead of parsing human tables or reading the DB. (#761)

### Fixed
- **Actionable error for Codex CLI versions without `currentHash`**: on Codex CLI ≤ 0.128.0, `hooks/list` does not report `currentHash` (field added in 0.129.0), so the hook trust gate found zero trustable hooks and failed with an opaque `empty_trust_snapshot` error. The trust helper now counts candidate hooks and missing hashes, and the gate reports a clear `missing_current_hash` error naming the detected Codex version and the minimum supported one (0.129.0+, 0.146+ recommended). Behavior stays fail-closed: no hash-less trust downgrade. (#752)

## [0.7.0] - 2026-08-14

### Added
- **Official component file delivery**: `zylos add <name>[@<version>] --file <tar.gz>` installs an official (registry) component from a local tarball, fully offline. The tarball is transport only — the persisted `source` keeps the `github-release` identity, so `zylos upgrade` works unchanged. Verification is mandatory and fail-closed: `--sha256 <hex>` verifies the archive before any unpacking (mismatch leaves no residue), or `--trust-file` explicitly skips verification and is recorded (and flagged by `zylos list`) as unverified. Name/version consistency between the command, the archive metadata, and the offline registry is enforced fail-closed. Delivery details are recorded in `components.json` under audit-only `deliveredVia`. (#707, #751)
- **Web console as default owner channel**: the built-in web console is now treated as the default owner channel, giving every install an owner communication path with no external platform setup. (#740)
- **Search engine isolation by default**: the generated Caddyfile now sends `X-Robots-Tag: noindex` on all responses by default, keeping agent-hosted pages out of search indexes unless explicitly opted in. (#744)

### Fixed
- **Duplicate early Memory Sync triggers**: context-monitor now persists Memory Sync request state durably and gates re-triggering behind three checks — cooldown, in-flight TTL (30 min), and threshold clearance — so monitor restarts no longer re-fire a sync that is already requested or running. Applies to both the Claude statusLine path and the Codex polling path; legacy state files are migrated on first read. Port of #628 by Daniel. (#756, #628)
- **C4 truncation notice made imperative**: the truncated-message notice now instructs agents to read the spilled file, preventing decisions based on partial message content. (#750)
- **System-template hash pins**: test pins updated for template changes missed by #742. (#749, #755)
- **Post-upgrade hook double-run**: eliminated the double execution of post-upgrade hooks and the redundant manual-restart instruction. (#738)

### Changed
- **Codex kick prompt is now a stateless internal startup sentinel**: the synthetic first message that fires `SessionStart` no longer reads as a human `hello` — it is now the constant one-liner "System startup trigger, not a user message. Continue with startup context.", which self-identifies as non-human (removing the route-misattribution hazard tracked in #745 at its source) and reads coherently across fresh starts, restarts, context rotations, and runtime switches. Codex-only. (#743, #757)
- **Date-verification rule in system template**: outbound weekday/date pairings and date arithmetic must be verified with the `date` command; added to Critical Reminders in the system instruction template. (#742)

### Security
- **js-yaml upgraded to 4.3.1 / 3.15.1** (GHSA-5p4m-2wfm-xmqj, HIGH — quadratic CPU in `!!omap` resolution): direct dependency bumped to 4.3.1; the dev transitive `@istanbuljs/load-nyc-config → js-yaml` forced to 3.15.1 via npm `overrides`. Contributed by @anupamme. (#753)

## [0.6.0] - 2026-07-14

### Added
- **Split-layer instruction architecture**: `ZYLOS.md` (runtime-agnostic core) + runtime-specific addon (`CLAUDE.md` / `AGENTS.md`) replace the monolithic generated instruction file. Assembler hooks in `settings.json` rebuild the output file on every session start. (#722, #723)
- **Template content redraft**: ZYLOS.md template rewritten for the split-layer architecture with restructured behavioral rules, memory system documentation, and communication guidelines. (#726)
- **Instruction migration tool** (`zylos migrate-instructions`): classifies existing instruction files as A (byte-identical to known template), B (template + separable edits), or C (cannot auto-separate). Conservation verification ensures no user content is lost. SHA-256 verified backup before any mutation. A3 hook normalization reconciles assembler settings. (#722 P2, #728)
- **Upgrade-path auto-migration**: `zylos upgrade --self` (step 7) automatically migrates A-class machines during upgrade. C-class machines receive a migration prompt written to `custom-hooks/session-start/90-migration-prompt.md` for agent-guided migration on next startup. Shared engine (`executeMigrationApply`) guarantees backup-first execution for both paths. Instruction format version marker (`.zylos/instruction-format-version`) tracks migration state; future format versions are protected by early-return gates in both engine and CLI. (#729, #732)
- **Auto-trigger pending migration on session start**: `session-start-prompt.js` now detects when a C-class migration prompt exists and sends a migration-specific prompt that instructs the agent to execute the migration immediately, rather than the generic startup prompt. The migration prompt file is cleaned up on success and retained on failure for automatic retry. (#736)
- **Session-start shard injection**: monolithic session-start orchestrator replaced by an ordered shard chain — each shard runs as an independent hook process, with a flag-chain mechanism ensuring deterministic injection order. Component shards register via `shards.d/*.json` declarations. (#686, #698, #651, #668)
- **Custom session-start injection**: operator-placed `.md` files in `~/zylos/custom-hooks/session-start/` are injected at every session start (chain position 2, after identity). Filename-ordered (conf.d style), no registration needed. (#703, #719, #721)
- **Local component installation**: `zylos add --from <path>` installs components from a local directory while preserving the GitHub upgrade path. (#700)
- **C4 void channel**: first-class internal message channel for system-generated messages (scheduler events, health checks) that don't originate from an external platform. (#689, #690)
- **Memory content rules**: sync-time audit enforcement for `state.md` and `references.md` — structural validation, size budgets, and classification rules checked during Memory Sync. (#697, #702, #704)

### Fixed
- **Content filtering API error detection**: activity monitor now detects "API Error: 400 Output blocked by content filtering policy" and triggers automatic session restart. Widened the `APIError:` regex to also match `API Error:` (with space) and added a dedicated content filtering pattern. (#737)
- **C-class migration prompt includes system template path**: the migration prompt now passes the installed `claude-system.md` path so the agent can read the actual system template and accurately separate system-managed content from user additions. Empty user content is accepted for C-class migrations where the old file contains no customizations. (#735)
- **Session-start emits full original messages**: the c4-conversations shard now injects full original message content instead of compressed preview+pointer form. Messages are packed whole-message newest-first into the shard budget; only a lone message exceeding the entire budget falls back to preview. (#724, #725)
- **Self-upgrade conflict backup preservation**: conflict backups are no longer silently deleted after a successful upgrade; identical-content conflicts are short-circuited without generating backup noise. (#717, #718)
- **Manifest generation from authoritative source**: upgrade manifests are now generated from the package source directory, not destination-dir scans that could include stale or user-modified files. (#715, #716)
- **Spill-file path collision**: `truncateForDelivery` now uses unique directory names per message to prevent concurrent spill-file overwrites. (#713, #714)
- **Duplicate public API requests**: removed same-round duplicate unauthenticated GitHub API requests in the no-token fallback path. (#705, #711)
- **Prefer authenticated GitHub API**: all GitHub API requests now prefer authenticated mode when a token is available, reducing rate-limit exposure. (#699)
- **Comm-bridge full message storage**: inbound messages are stored in full in `c4.db`; the `reply-via` routing directive is stripped from the stored content. (#618)
- **Web console session-handoff messages hidden**: internal session-handoff messages no longer appear in the web console UI. (#687)
- **Claude hooks generated at runtime**: hook commands are now generated dynamically instead of being hardcoded, eliminating path-quoting mismatches across platforms. (#682, #678, #679, #684)
- **Codex native SessionStart hook**: Codex bootstrap migrated from a custom mechanism to the native SessionStart hook with a kick message to trigger it. (#675, #681)
- **Memory Sync checkpoint threshold**: lowered from 30 to 15 unsummarized conversations as the single source of truth. (#674)
- **Session-start context format**: unified format across memory and C4 shards; failures and null summaries are now surfaced instead of silently swallowed. (#671)
- **PM2 dump persistence**: `pm2 save` is now called after component upgrade restarts to ensure the updated process list survives reboots. (#669)
- **Rate limit detection**: broadened detection patterns and reset-time parsing to handle additional rate-limit response formats. (#666, #667)
- **Opus[1m] model backfill guard**: prevents incompatible `new_session_threshold` values from being applied during model backfill. (#662)

### Changed
- **⚠️ BEHAVIOR CHANGE — `zylos upgrade --all` exit code**: non-JSON mode now exits **1** when any component check fails, matching the `--json` contract (previously it printed warnings and exited 0). Shell scripts and CI that relied on exit 0 despite failed component checks must be updated (the standard `|| true` idiom opts out). (#706)
- **Session-start orchestrator consolidated**: all session-start hooks consolidated into a single orchestrator with per-shard hooks replacing the previous per-section approach. (#651, #668)

## [0.5.3] - 2026-06-17

### Added
- **Default to opus[1m] model**: new installs default to `opus[1m]` model and pair Claude new-session threshold with model backfill. (#638)
- **Web console image and file upload**: web console now supports image and file upload with in-browser display. (#629, #636)
- **Local runtime integration-test harness**: Docker-based integration test runner with env-injected scenarios for runtime auth, post-init, and service-health validation. (#645, #646)
- **Real-smoke and service-health integration scenarios**: opt-in live credential smoke tests for Claude and Codex runtimes, plus `better-sqlite3` per-skill isolation validation. (#647, #650)

### Fixed
- **Tmux clean PATH node resolution**: `buildCleanEnv()` now prepends `dirname(process.execPath)` into the tmux clean PATH, and the tmux launcher command uses the absolute node binary path instead of bare `node`. Fixes `ERR_DLOPEN_FAILED` when PM2 strips nvm from PATH. (#445, #653)
- **Runtime auth tristate**: `checkAuth()` unified into an explicit tristate (`authenticated` / `unauthenticated` / `uncertain`) with `--no-validate` flag, replacing ambiguous exit-code-based detection. (#640, #641, #642)
- **GitHub API rate limiting**: `zylos add` and `zylos upgrade` now auto-retry GitHub API calls on rate limiting (HTTP 403/429) with exponential backoff. (#633)

### Changed
- **Memory file budgets**: zylos-memory core file budgets raised to 16KB. (#623)

## [0.5.2] - 2026-06-02

### Fixed
- **Codex config merge**: `writeCodexConfig()` now merges with existing configuration instead of overwriting it. Uses `smol-toml` for TOML parsing with four ownership semantics: always-overwrite, backfill, conditional, and exact-replacement. Adds managed defaults for `model`, `model_reasoning_effort` (backfill), and `fast_mode` (always-overwrite). (#606)
- **C4 status notification dedup**: repeated status notices are now throttled with a cooldown mechanism persisted to SQLite, preventing notification flooding across service restarts. (#599, #604)
- **Caddy route configuration**: graceful fallback to manual configuration guidance when Caddy API is unavailable, instead of throwing an error. (#602)

## [0.5.1] - 2026-05-25

### Changed
- **Activity Monitor user-facing messages**: translated runtime-facing status and route messages to English for consistency. (#591)

### Fixed
- **Component upgrade post-upgrade hooks**: component upgrades now run `lifecycle.hooks.post-upgrade` inside the CLI upgrade pipeline before service restart, while preserving `--json` output as a single parseable JSON object. Hook stdout/stderr are captured into bounded step metadata, replayed only in human output mode, and hook failures remain non-fatal with diagnostics. Hook path validation now rejects both lexical escapes and symlink escapes outside the component directory. (#589)
- **Web console dependencies**: updated `qs` to 6.15.2 via npm overrides to address CVE-2026-8723 / GHSA-q8mj-m7cp-5q26, and updated `ws` to 8.21.0 to clear the current web-console npm audit report.

## [0.5.0] - 2026-05-14

### Added
- **Tmux-launcher clean env**: agent sessions launch in a minimal, allowlisted environment instead of inheriting the full parent process env. Controlled by `ZYLOS_CLEAN_ENV` (default: `true`); set to `false` to fall back to compat mode. Includes `runtime-env.manifest` for declarative env var injection. (#576)
- **Component configure hooks**: components can declare `lifecycle.hooks.configure` in SKILL.md to receive config values via stdin JSON during installation, replacing manual `.env` injection for supported components (#578)
- **Health check toggle**: 24h health check can be disabled via `zylos config set health_check_enabled false` (default: on) (#586)
- **Tool watchdog**: detects Claude web tool-use hangs and hardens tool event recovery (#500)

### Changed
- **Activity Monitor v3 — modular architecture**: extracted MonitorOrchestrator, HealthEngine, Guardian, MessageRouter, ToolPipeline, ProcSampler, and UsageMonitor into standalone modules with full unit test coverage. No behavioral changes to external APIs. (#545)

### Fixed
- **PATH deduplication**: prevent PATH bloat across tmux session restarts (#499)
- **Codex /exit treated as lifecycle control**: C4 dispatcher correctly handles Codex exit commands (#517)
- **Caddy route prefix forwarding**: stripped route prefix now forwarded to upstream (#521)
- **npm install timeout**: increased timeout and added progress indicator for slow networks (#522)
- **Claude default model**: settings model defaults to Opus 4.6 on fresh installs (#567)
- **Web console timezone**: respects TZ config for timestamp display (#568)
- **Upgrade: activity monitor env verification**: verifies AM environment via `pm2 jlist` after restart (#570)
- **Session handoff routing**: handoff summaries routed to internal web-console channel only (#571)
- **Upgrade: post-install from new package**: self-upgrade runs post-install steps from the newly installed package (#572)
- **Upgrade: symlinked skills rollback**: hardened rollback for symlinked skill directories (#577)
- **Activity monitor: image dimension errors**: detects and handles image dimension limit errors from API (#579)

### Upgrade Notes
- **⚠️ Upgrading from v0.4.13 or earlier**: you must stop the activity monitor before upgrading, then restart it after. Run: `pm2 stop activity-monitor`, then `zylos upgrade --self -y`, then `pm2 start activity-monitor`. Upgrading without stopping AM first will fail with `failed to verify activity-monitor PM2 env after restart`.
- Clean env is now the default. If your setup relies on inherited environment variables, set `ZYLOS_CLEAN_ENV=false` in `~/zylos/.env` or add needed variables to `~/zylos/.zylos/runtime-env.manifest`.
- **⚠️ Upgrading from v0.4.13 or earlier**: the `runtime-env.manifest` file will not be created automatically (the deploy logic runs from the old version which lacks it). After upgrading, copy the template manually: `cp $(npm root -g)/zylos/templates/runtime-env.manifest.example ~/zylos/.zylos/runtime-env.manifest`. Without this file, the agent session will lack `TZ` and any other manifest-declared variables.

## [0.4.13] - 2026-04-12

### Fixed
- **C4 dispatcher: Claude input-box fallback detection**: when running under the Claude runtime, the cursor-only input-box probe can misreport `has_content` due to a known tmux cursor-Y quirk with wrapped input. `checkInputBox()` now falls back to a text-window parser (`checkClaudeFallbackInputBox`) that reads the 10 characters to the right of the prompt marker to disambiguate. The Codex runtime path is unchanged (cursor-only). (#493)

### Changed
- **C4 send retry reduced from 5 to 2**: repeated send retries past 2 attempts almost always indicated a stuck input state rather than a transient failure, so the outer `MAX_RETRIES` budget has been cut to fail faster and surface real delivery problems sooner. (#493)

## [0.4.12] - 2026-04-08

> **⚠️ UPGRADE STRONGLY RECOMMENDED for all instances.** This release hardens temporary directory handling across all upgrade paths. Previous versions could fail silently or leave orphaned temp directories when the system tmpdir was not writable, and the `--temp-dir` flag created a fragile cross-step state that risked accidental directory deletion.

### Changed
- **`--temp-dir` flag removed**: the two-step upgrade flow (`--check` → `--yes --temp-dir <path>`) has been simplified. `--check` now performs preview analysis only and cleans up its temp artifacts automatically; the confirm step always performs a fresh download instead of reusing check-phase artifacts. Passing `--temp-dir` now exits immediately with an error. The `tempDir` field has been removed from `--check --json` output. (#487)

### Fixed
- **Fallback to `~/tmp` when system tmpdir is not writable**: all code paths that create temporary directories — archive download, self-upgrade backup, `copyTree` self-copy, and `diff3` merge workspace — now probe the system tmpdir for write access first. If unavailable (e.g. containerized or restricted environments), they fall back to `~/tmp` (created automatically). (#488, #489, #490)
- **`cleanupTemp()` path safety validation**: temporary directory cleanup now verifies the target path is under an allowed temp root (system tmpdir or `~/tmp`) before deletion, preventing accidental removal of arbitrary directories. (#487)

## [0.4.11] - 2026-04-02

### Added
- **PreToolUse auth prompt logging hook**: logs permission request events for audit and analysis (#466)
- **Codex project-level config**: split Codex configuration into project-level and global locations for multi-project support (#475)
- **Control message supersede**: equivalent pending control messages are automatically superseded, reducing duplicate processing (#465, closes #454)
- **Claude default model backfill on upgrade**: self-upgrade now ensures the Claude default model is configured (#456)
- **Daily Claude Code upgrade opt-in**: automatic daily upgrade is now disabled by default, configurable via settings (#460)

### Changed
- **Unified input box detection**: cursor_x fast path with cursor_y/prompt_y fallback replaces previous detection logic, improving accuracy for multi-line edge cases (#473)
- **Memory sync decoupled from new-session**: faster session switching by running memory sync independently (#449)
- **autoMemory and autoDream disabled by default**: both features now opt-in to reduce unnecessary background processing (#476)
- **Periodic heartbeat disabled by default for Claude runtime (at this release)**: the config default reduced unnecessary heartbeat traffic (#472). AM v3 (#545) later removed the gate but retained an enabled periodic primary path; #807 removes that path.
- **Usage sidecar probes removed**: simplified architecture by removing the dedicated usage sidecar probe flow (#471)
- **check-context hidden from user menu**: skill remains available to Claude but not shown in user-facing skill list (#453)
- **c4 require-idle flag renamed**: external flag name updated for clarity (#409)

### Fixed
- **block-queue-until-idle removed from non-exit messages**: context threshold, startup fallback, usage notification, and session handoff messages no longer wait for idle state before delivery — only `/exit` commands retain the flag (#478)
- **heartbeatEnabled scope corrected**: `heartbeatEnabled=false` now only disables primary polling dispatch — recovery, detection, and immediate probe paths remain active for both Claude and Codex runtimes (#477)
- **Periodic probe gated behind heartbeatEnabled**: at this release, the 30-min periodic health probe respected the `heartbeat_enabled` config flag and defaulted off (#479). This gate did not survive AM v3 (#545); the remaining periodic path is removed in #807.
- **PM2 restart semantics**: ecosystem-managed services now restart correctly with proper fallback paths for runtime recovery (#450, closes #443)
- **Self-upgrade settings.json restart**: Claude auto-restarts after settings.json changes during upgrade (#463)
- **SessionStart hook matcher split**: matchers correctly exclude resume events, preventing duplicate hook execution (#458)
- **Hook sync forward pass**: matcher-aware forward pass prevents incorrect hook synchronization (#462)
- **Bootstrap restart enqueue**: restart enqueue moved into sync-settings-hooks to fix bootstrap ordering (#464)
- **Codex input box detection**: empty prompt and status-line layout correctly recognized (#440)
- **Activity-monitor health checks**: now run daily instead of being skipped (#459)
- **Activity-monitor statusline format**: handles five_hour/seven_day format variants correctly
- **Recent conversations order**: C4 recent conversations now print chronologically (#457)
- **Early memory sync guard**: prevents memory sync from triggering before sufficient unsummarized content exists (#455)
- **Self-upgrade step11 service restart**: repaired service restart step in self-upgrade flow (#456)

## [0.4.10] - 2026-03-28

### Added
- **Usage sidecar probe**: moved `/usage` checks out of the main runtime input path into a dedicated sidecar flow, preventing message loss and session blocking during usage probing. New modules: sidecar probe runner, probe lock (ownership token + stale lock recovery), usage parser. Codex-specific: rollout rate-limit reader and `/status` endpoint parser as dual data sources (#429, closes #376)
- **Heartbeat config module**: extracted heartbeat configuration (enabled/disabled, default per-runtime) into dedicated `heartbeat-config.js` for cleaner separation (#439)

### Fixed
- **Codex heartbeat disabled by default**: Codex runtime now defaults to heartbeat off, preventing false liveness timeouts on a runtime that doesn't support interactive heartbeat probing (#439)
- **Codex runtime auth checks for custom base URL**: auth validation now works correctly when a custom API base URL is configured (#435)
- **Idle heartbeat auto-ack full version**: complete implementation with primary probe limitation, phase markers, and atomic write/retry-read (full #431, previously cherry-picked partially into v0.4.9)

## [0.4.9] - 2026-03-27

### Fixed
- **Idle heartbeat auto-ack limited to primary probes**: only periodic `primary` heartbeat probes are auto-acked when the agent is healthy and stably idle; `stuck`, `recovery`, and `down-check` phases still require full end-to-end delivery to verify liveness (#431)
- **Auth probe diagnostics improved**: `checkAuth()` fallback branch now includes the CLI output (truncated to 500 chars) in the result, and Guardian logs the actual error text for easier remote debugging (#432)
- **Spurious auth-failure C4 notification removed**: Guardian no longer enqueues a control message on auth failure — the existing passive reply in `c4-receive.js` already notifies users when they send a message during auth_failed state (#432)

### Added
- **Heartbeat phase tagging**: heartbeat content now includes `[phase=primary|stuck|recovery|down-check]` markers, enabling phase-aware dispatch decisions (#431)
- **Atomic status file writes**: `atomicWriteJson()` in activity-monitor prevents torn writes to the agent status file; `readJsonFileWithRetry()` in c4-dispatcher adds retry-on-parse-failure for robustness (#431)

## [0.4.8] - 2026-03-26

### Added
- Base URL support (#418)

## [0.4.7] - 2026-03-26

### Fixed
- **Periodic probe interval corrected to 30 minutes**: activity-monitor periodic liveness checks were unintentionally reduced from 5 minutes to 3 minutes in v0.4.1. They now run every 30 minutes as intended, avoiding unnecessary idle probe traffic while preserving message-triggered and heartbeat-based recovery paths (#426)

## [0.4.6] - 2026-03-26 _(superseded by 0.4.7 — restores the intended periodic probe interval after the previous over-aggressive reduction)_ ⚠️ UPGRADE STRONGLY RECOMMENDED

> **All instances should upgrade to this version.** Heartbeat probes previously used normal priority (3), which could be delayed behind queued conversation messages. This caused false liveness timeouts and unnecessary kill-restart cycles. v0.4.6 sets heartbeat priority to 0 (highest), ensuring timely delivery regardless of queue depth.

### Fixed
- **Heartbeat probe priority elevated to highest (0)**: both `claude-probe` and `codex-probe` now enqueue heartbeat checks at priority 0 instead of 3, preventing false timeout kills when the C4 queue has pending conversation messages (#421)

## [0.4.5] - 2026-03-26 _(superseded by 0.4.6 — heartbeat priority fix prevents false timeout kills)_

### Fixed
- **Codex self-upgrade config backfill**: `0.4.3 -> 0.4.4` upgrades now also backfill `~/.codex/config.toml` through the installed `sync-settings-hooks.js` path, so Codex sessions get `[features] multi_agent = true` even when the running upgrader is still the old 11-step flow (#415)
- **Symlinked skills-root backup path**: self-upgrade now handles installations where the top-level `skills/` directory is itself a symlink, avoiding `EEXIST` failures during `backup_core_skills` (#414)

## [0.4.4] - 2026-03-26 _(superseded by 0.4.5 — self-upgrade compatibility fixes for symlinked skills roots and Codex config backfill)_

### Added
- **Codex multi-agent config bootstrap**: `init`, runtime switching, and self-upgrade now ensure `~/.codex/config.toml` contains `[features] multi_agent = true` for Codex sessions (#407)

### Fixed
- **Codex startup bootstrap flow**: startup hooks now inject session context reliably, and the startup control prompt avoids redundant recent-conversation fetching during bootstrap (#400, #404)
- **Codex heartbeat delivery behavior**: heartbeat ack handling stays silent, and periodic heartbeat controls now use normal priority instead of the previous overly aggressive queue priority (#384, #408)
- **Codex context rotation / new-session flow**: context rotation now routes through the `new-session` skill, enforces handoff behavior correctly, and uses `/exit` as the Codex session switch command (#401, #403, #406)
- **Codex Memory Sync / new-session guidance**: runtime instructions now distinguish Claude vs Codex behavior correctly, remove the invalid Codex `model: sonnet` guidance, and require Memory Sync to finish before enqueueing Codex `/exit` (#411)

## [0.4.3] - 2026-03-22 _(superseded by 0.4.4 — Codex session rotation, Memory Sync, and heartbeat flow fixes)_

### Added
- **OpenClaw ecosystem compatibility**: documentation for skill installation, capability mapping, and natural-language skill messaging (#372)

### Fixed
- **Codex heartbeat kill-restart loop**: replaced tmux stdin injection with C4 control queue delivery, matching Claude's architecture. Eliminates false timeouts from `rollout_path` null after restart and user conversation disruption (#379)
- **checkAuth over-engineered**: removed Stage 1 (`claude auth status`) and Stage 2 (HTTP `/v1/models`) — neither validates setup tokens or API keys reliably. Now uses only `claude -p ping --max-turns 1` for end-to-end auth verification (#378)
- **Hardcoded Chinese in context rotation message**: replaced with English — zylos-core is open source, the agent translates at runtime (#377)
- **Codex heartbeat ack instruction too vague**: updated `codex-addon.md` to explicitly instruct Codex to execute the ack command, matching Claude's template (#379)

## [0.4.2] - 2026-03-20

### Added
- **Beta version upgrades (`--beta` flag)**: `zylos upgrade --self --beta` and `zylos upgrade <component> --beta` now check for prerelease versions. Without `--beta`, only stable releases are shown — default behavior unchanged (#368)
- **Tag-based version detection for zylos-core**: self-upgrade now uses GitHub tags (unified with component upgrades) instead of reading `package.json` from the main branch (#368)

### Fixed
- **Downgrade suggestion when on beta**: `hasUpdate` now uses semver directional comparison instead of string inequality, preventing false "update available" when the user is on a higher beta version than the latest stable (e.g. 0.6.0-beta.1 → 0.5.0) (#368)
- **Chinese example messages in templates**: all example messages in `claude-addon.md`, `codex-addon.md`, and `ZYLOS.md` are now in English — the bot adapts to the user's language at runtime (#369)
- **Onboarding security copy**: refined security disclosure for cloud deployment scenarios (#364)

### Changed
- **Version query instructions**: added `zylos --version` and `zylos upgrade --self --check` guidance to ZYLOS.md and component-management SKILL.md (#365)

## [0.4.1] - 2026-03-19

### Added
- **`auth_failed` health state**: authentication failures now set a dedicated health state instead of silently staying `ok`. Users see "authentication issues — please check credentials" instead of a generic error. User messages trigger immediate auth retry with no 3-minute wait (#359)
- **Proactive API error scan**: detects API errors (HTTP 400/401/403/500) within ~15 seconds via tmux pane scanning, triggering fast heartbeat recovery instead of waiting for the next periodic probe (#355)
- **/proc context-switch sampling**: frozen-process detection via `/proc/<pid>/status` context-switch counters — catches stuck Claude processes that appear alive but aren't processing (#351)
- **API error fast-detection for heartbeat recovery**: `detectApiError` callback in HeartbeatEngine — on heartbeat failure, scans for API errors before triggering kill+restart, enabling targeted recovery (#352)

### Fixed
- **Auth recovery delayed by 3 minutes**: user messages during auth failure now clear the backoff timer immediately via the existing signal file mechanism (#359)
- **`notifyPendingChannels` skipped after auth recovery**: health was prematurely cleared to `ok` before heartbeat verification, causing queued users to miss the "service recovered" notification. Health now stays `auth_failed` until heartbeat confirms the agent is alive (#359)
- **Signal acceleration missing for `auth_failed`**: process signal detection (`_trackAgentRunning`) and acceleration (`processHeartbeat`) now include `auth_failed`, ensuring immediate heartbeat verification after auth-recovered restart instead of waiting up to 30 minutes (#359)
- **Init fails to accept Claude terms**: `zylos init` now creates `settings.json` with autonomous mode consent regardless of auth state, fixing "NOT READY — autonomous mode not yet accepted" after adding a token post-init (#357)
- **Stale heartbeat pending on new session**: `startAgent()` now clears leftover `heartbeat-pending.json` before launching, preventing false "recovering" transitions from a previous session's timed-out heartbeat (#354)
- **.env parsing breaks on special characters**: regex-based `.env` parser now handles values with spaces, quotes, and special characters; 3-minute startup grace period prevents false alarms during slow launches (#353)
- **Auth check failure causes infinite restart loop**: Guardian now suppresses restart attempts for 3 minutes after auth failure, with owner notification rate-limited to once per hour (#346)
- **Auto-restart service after upgrade**: post-upgrade hook now restarts PM2 services automatically (#345)
- **HTTP validation for API keys**: replaced 30-second ping-based validation with direct HTTP header check (`x-api-key`) for faster, more reliable auth verification (#341, #344)
- **Guard /usage against active prompts**: `/usage` check skips when an active prompt is in progress, preventing interference with ongoing Claude operations (#343)
- **`--temp-dir` contents validation before smart merge**: prevents corrupted temp directories from breaking the upgrade merge step (#342)
- **`checkAuth()` false-positive with no credentials**: handles non-zero exit and missing credentials in Claude v2.1.76+ (#336, #339, #340)
- **Codex API key leaked to .env**: API key now stored only in `~/.codex/auth.json` (#338)
- **`execSync` hangs in monitor/dispatcher**: added timeouts to all `execSync` calls to prevent indefinite blocking (#335)
- **Periodic probe interval too long**: reduced from 5 minutes to 3 minutes for faster liveness detection (#334)
- **PM2 systemd unit instability**: stable systemd integration with consistent `zylos start` behavior (#331)
- **Guardian tightly coupled to heartbeat engine**: decoupled Guardian restart logic from HeartbeatEngine internals via `canRestart()` API, live auth check before each restart, and periodic probe scheduling (#332)
- **Boot-time service discovery**: component PM2 services are now auto-discovered and started on boot (#317)

## [0.4.0] - 2026-03-15

### Added
- **OpenAI Codex runtime support**: run Zylos on Codex CLI instead of Claude Code. Switch anytime with `zylos runtime codex` — memory, skills, and channels are fully preserved across the switch (#311)
- **`zylos runtime <name>` command**: switch AI runtime at any time without reinstalling. Handles install, auth, and tmux session management automatically
- **`--runtime` and `--codex-api-key` install flags**: non-interactive Codex install support — `curl | bash -s -- --runtime codex --codex-api-key sk-xxx`. `ZYLOS_RUNTIME` and `OPENAI_API_KEY` env vars also supported (key is stored in `~/.codex/auth.json`, not `.env`)
- **RuntimeAdapter abstraction**: `ClaudeAdapter` and `CodexAdapter` implement a shared interface — all core systems (heartbeat, context monitoring, guardian) are now runtime-agnostic
- **Per-runtime instruction files**: `ZYLOS.md` (shared core) + `claude-addon.md` / `codex-addon.md` runtime addons, assembled into `CLAUDE.md` (Claude) or `AGENTS.md` (Codex) at setup time
- **Codex skill discovery**: `.agents/skills/` symlink created at Codex launch so Codex discovers all installed skills natively via the Agent Skills spec
- **Context rotation notifications**: when context is near full, the activity monitor sends a user notification before rotating to a new session — works across all communication channels
- **Per-runtime heartbeat probes**: `ClaudeProbe` and `CodexProbe` handle liveness detection for each runtime's specific behavior

### Changed
- **Layered instruction files**: `CLAUDE.md` is now assembled from `ZYLOS.md` + `claude-addon.md` on each install/upgrade. Existing `CLAUDE.md` is migrated to `ZYLOS.md` on first upgrade to v0.4.0

### Fixed
- **activity-monitor crash after upgrade from 0.3.x**: when upgrading from a pre-v0.4.0 version, the old upgrade code restarted PM2 services before deploying the new ecosystem config, leaving `ZYLOS_PACKAGE_ROOT` unset. activity-monitor now falls back to `npm root -g` to locate the runtime package, preventing the crash
- **self-upgrade rollback on slow services**: step 11 (verify services) used a one-shot 2-second check, causing false rollbacks when component services (Lark, Telegram, BotsHub) took longer than 2 seconds to restart. Now polls every 2 seconds for up to 30 seconds

## [0.3.7] - 2026-03-11

### Added
- **Comprehensive onboarding flow**: guided first-run experience with step-by-step setup wizard covering auth, channels, and Caddy configuration (#291)
- **Interactive security consent**: users must explicitly accept autonomous mode permissions during installation, replacing silent opt-in (#306)

### Fixed
- **API key exposed in process command line**: replaced `execSync` string interpolation with `execFileSync` + temp env file pattern — secrets no longer visible in `ps aux` or `/proc/cmdline` (#289)
- **Web console URL shows /console/ without Caddy**: `zylos init` and `zylos doctor` now show direct `ip:port` URL when Caddy is not configured, instead of the Caddy-only `/console/` path (#307)
- **Context rotation delivery deadlock**: fixed deadlock where context rotation and message delivery could block each other, causing session restart failures (#274)
- **PM2 daemon foreign cgroup warning**: detect and warn when PM2 daemon runs in a different cgroup (e.g., after system upgrade), which can cause silent service failures (#302)
- **Local address detection for Caddy**: automatically detect localhost/private IPs and configure HTTP on a high port instead of requesting HTTPS certificates (#298)
- **Recovery notification dedup failure**: fix dedup key parsing when message contains `|req:xxx` suffix, preventing duplicate recovery notifications (#270)
- **Docker entrypoint working directory**: fix Claude starting in wrong directory inside Docker container (#292)

## [0.3.6] - 2026-03-09

### Added
- **Interactive CLI mode (`zylos shell`)**: minimal-dependency REPL that communicates with Claude via C4 — the simplest way to talk to your agent (#278)
- **Docker deployment**: full Docker support with Dockerfile, docker-compose.yml, entrypoint script, and deployment guide. Supports OAuth tokens and API keys, persistent volumes, Telegram/Lark channel passthrough, and Synology NAS (#276)
- **Docker image auto-publish to GHCR**: CI workflow builds and pushes multi-platform images (amd64 + arm64) on push to main (`:main` tag) and on version tags (`:x.y.z` + `:latest`) (#283)
- **Friendly Docker startup progress**: entrypoint now shows step-by-step progress (Step 1/4 ~ 4/4) with color-coded output, version banner, and web console URL on completion (#285)
- **Pre-uninstall lifecycle hook**: components can define a `pre-uninstall` script in their registry entry, executed before removal (#284)
- **SSH install method for unsupported platforms**: documented how to install Zylos on Windows/NAS via `claude --ssh` (#275)

### Fixed
- **Docker stop hangs**: rewrote entrypoint shutdown logic — sleep loop replaces `wait` on child PID, allowing SIGTERM trap to fire reliably (#282)

### Documentation
- Web console password retrieval guide for Docker (#286)
- `zylos shell` added as primary interaction method in README (EN + CN) and Docker docs (#287)

## [0.3.5] - 2026-03-06

### Added
- **User message triggers recovery in all unavailable states**: user messages now trigger recovery attempts in `recovering` and `down` states (not just `rate_limited`). Recovery cooldown reduced from 5 minutes to 1 minute. Error messages are honest about the bot's actual state instead of always claiming "rate limited" (#254)

### Fixed
- **False positive rate limit detection**: replaced aggressive tick-level tmux text scanning with dual-signal detection — rate limit is now only detected when both heartbeat failure AND specific rate-limit text are present in the tmux pane. Prevents conversation content containing "rate limit" keywords from triggering false positives. Includes 71 tests (#257, closes #256)
- **Rate-limited recovery deadlock**: `triggerRecovery` was blocked by a `rate_limited` guard that prevented recovery even when cooldown expired. Recovery now correctly proceeds after cooldown (#253)

## [0.3.4] - 2026-03-05

### Added
- **Exponential backoff for activity monitor**: replaces fixed 30-second retry with exponential backoff (30s → 60s → 120s → 240s, max 5 min) when Claude crashes or exits unexpectedly. Backoff resets after 60 seconds of stable runtime. Process signals (SIGTERM → SIGKILL escalation) ensure clean restarts. Includes 50 tests (#241, closes #177)
- **RATE_LIMITED health state**: activity monitor now detects Anthropic rate-limit responses (429/529), enters a dedicated `RATE_LIMITED` state with parsed reset time, and automatically recovers — either when the reset time expires or when a user message arrives (whichever comes first). Channel bots show human-readable wait times. Includes 67 tests (#242, closes #233)

### Fixed
- **Install script defaults to latest release tag**: `install.sh` without `--branch` now installs the latest GitHub release tag instead of `main`, preventing accidental installation of unreleased code (#239)
- **macOS curl|bash install PTY issue**: `zylos init` failed to authenticate on macOS when run via `curl | bash` because stdin was a pipe, not a TTY. Now allocates a fresh PTY for the Claude auth step (#231)
- **Component routes inserted into wrong Caddy block**: `zylos install` placed reverse_proxy routes outside the primary server block, causing Caddy to reject the config. Now correctly inserts into the main HTTPS block (#236)
- **Built-in registry lark description**: clarified "Lark/Feishu" → "Lark (international)" to prevent confusion with the separate `feishu` component (#244)
- **Web console password env var mismatch**: `zylos init` wrote `ZYLOS_WEB_PASSWORD` but `server.js` only read `WEB_CONSOLE_PASSWORD`. Now reads `ZYLOS_WEB_PASSWORD` with fallback to legacy name for backward compatibility (#248)

## [0.3.3] - 2026-03-04

### Added
- **Plan usage monitoring**: activity monitor periodically checks `/usage` via tmux capture during idle periods, parses session/weekly usage percentages, and sends owner notifications when thresholds are exceeded (80% warning, 90% high, 95% critical). Only checks during active hours when Claude is idle with no pending work. Configurable via `zylos config` (#225, closes #206)

### Fixed
- **Startup prompt blocking**: `ensureOnboardingComplete()` now also sets `effortCalloutDismissed` in `~/.claude.json` and `skipDangerousModePermissionPrompt` in `~/.claude/settings.json` — prevents new Claude Code interactive prompts from blocking automated startup on VMs (#227, closes #226)
- **Usage monitor fires immediately on fresh install**: `lastUsageCheckAt` defaulted to 0, causing `/usage` to trigger 30 seconds after first startup instead of waiting the full check interval. Now defaults to current time when no persisted state exists (#229)

## [0.3.2] - 2026-03-04

### Fixed
- **Auth conflict with `claude login` + `.env` API key**: Guardian now detects native `claude login` auth (credentials.json on Linux, system Keychain on macOS) and skips `.env` token injection when present — prevents "Auth conflict: Both a token and an API key are set" error. Stale tokens are also stripped from existing tmux sessions (#219, closes #218)
- **Onboarding prompts block native auth startup**: onboarding and workspace trust pre-acceptance was embedded inside `approveApiKey()`, so native auth users without `.env` tokens saw interactive prompts in tmux. Extracted `ensureOnboardingComplete()` as a standalone function called for all auth methods (#219, supersedes #217)

## [0.3.1] - 2026-03-04 _(superseded by 0.3.2 — auth conflict fix was incomplete)_

### Fixed
- **Guardian token override causes 401**: `startClaude()` always injected the static `CLAUDE_CODE_OAUTH_TOKEN` from `.env` into tmux, overriding `~/.claude/.credentials.json` which supports automatic token refresh. Once the static token expired, Claude got stuck on 401 errors despite having valid auto-refreshable credentials. Guardian now checks for `credentials.json` first and skips `.env` token injection when present. All three auth methods (claude login, setup token, API key) remain fully supported (#215, closes #211)

## [0.3.0] - 2026-03-04

### Added
- **`zylos doctor` command**: two-layer diagnostic and auto-repair system — Layer 1 runs health checks (tmux, PM2, network, Claude CLI, services, versions), Layer 2 delegates fixes to Claude when available, otherwise shows manual hints. Supports `--check` flag for diagnosis-only mode (#205, closes #202)
- **`zylos uninstall --self`**: cleanly remove zylos from the system — stops all services (tmux + PM2), uninstalls the npm package, removes `~/zylos/` and shell PATH entries, with optional interactive cleanup of PM2 and Claude CLI. PM2 service detection uses runtime path matching instead of hardcoded names. `--force` flag for non-interactive mode (#213, closes #212)

### Fixed
- `zylos init` no longer asks "Start services now?" — services always start unconditionally after init, removing an unnecessary prompt (#210)
- Install script always shows the `source` reminder after install, regardless of whether the PATH was already configured (#209, closes #207, #208)
- Resolved 3 Dependabot security alerts: minimatch ReDoS and qs prototype pollution/DoS vulnerabilities (#204)

## [0.2.7] - 2026-02-28

### Added
- **Non-interactive init**: deploy Zylos without manual intervention — pass flags like `--setup-token`, `--timezone`, `--domain` directly through `curl | bash`, and the installer handles everything unattended. Designed for Docker images, CI/CD pipelines, and batch provisioning across multiple servers. See `zylos init --help` for the full flag and environment variable list (#196, closes #195)
- **Auto-detect headless mode**: non-interactive mode activates automatically when there's no TTY (Docker, CI runners), or when `CI=true` / `NONINTERACTIVE=1` is set — no need to pass `-y` explicitly in truly headless environments (#196)
- **Setup token verification**: setup tokens are validated via an actual API call before being accepted — invalid or expired tokens are caught immediately, rolled back, and reported with a clear error instead of silently failing later (#196)
- **`install.sh --no-init`**: install dependencies and the zylos CLI without running `zylos init`, for cases where initialization needs to happen separately (#196)
- **Structured exit codes**: exit code 1 for fatal errors (invalid token, bad config), exit code 2 for partial success (e.g. Caddy download failed but core setup succeeded) — useful for scripted deployments that need to distinguish between failure modes (#196)

### Fixed
- Caddy download failed on macOS due to incorrect platform name in the URL — `darwin` now correctly maps to `mac` (#188, closes #185)
- PM2 startup `sudo` failed silently on wrong password — now prompts interactively with retry, and shows a clear message explaining auto-start is optional if it still fails (#190, closes #186)
- Authentication failure was easy to miss in init output — now shows a prominent yellow warning box at the end with the exact fix command (#196)
- Validation errors now include actionable recovery commands — each error tells you exactly what to run to fix it (e.g. "Generate one with: `claude setup-token`") (#196)
- Docker's default `TZ=UTC` could silently overwrite a user-configured timezone on re-init — `zylos init` no longer reads `TZ` from the environment, only from the `--timezone` flag (#196)

### Changed
- `WEB_CONSOLE_PASSWORD` renamed to `ZYLOS_WEB_PASSWORD` for naming consistency (old name still works as fallback) (#196)
- Logo updated to official Zylos brand logo (#184)
- README: added pronunciation guide (/ˈzaɪ.lɒs/ 赛洛丝) and non-interactive install documentation (#192, #193, #197)

## [0.2.6] - 2026-02-27

### Added
- **Setup token authentication**: authenticate on headless servers without a browser — pass a Claude setup token during `zylos init` or set `CLAUDE_SETUP_TOKEN` in `.env`, and the agent handles the rest (#174)
- **Branch install**: test unreleased changes before they land on main — `curl ... | bash -s -- --branch <name>` installs directly from any Git branch (#182)
- **Zero-step first run**: fresh installs now auto-run `zylos init` immediately after setup, so new users go from `curl | bash` to a running agent with no extra commands (#176)

### Fixed
- `curl | bash` install no longer swallows interactive prompts — stdin is properly redirected from `/dev/tty` so `zylos init` questions work inside a pipe (#179)
- Web console now shows Local + Network URL (vite-style) when no domain is configured, instead of a blank info section (#181)
- Post-install reminder box wording clarified to better guide users on next steps (#180)

## [0.2.5] - 2026-02-26

### Added
- **One-click install**: single `curl | bash` command to get Zylos up and running (#150)
- **API key authentication**: use your own `ANTHROPIC_API_KEY` as an alternative to `claude login` — key is validated on entry and all startup dialogs are auto-resolved (#165)
- **`zylos attach` command**: connect to the Claude session with a friendly UX — persistent status bar hint and 3-second overlay remind new users how to detach, with context-aware error messages when no session is running (#168)
- **Smoother first-run experience**: autonomous mode terms are pre-accepted during init, and the web console password is now prominently highlighted so it won't get lost in output (#158)
- **Smarter `zylos status`**: detects and clearly reports when Claude Code is stuck on an unaccepted prompt, instead of just showing "OFFLINE" (#158)

### Fixed
- `zylos upgrade --check --branch` now correctly compares against the branch version instead of the latest release tag (#166)
- Long messages sent via communication bridge no longer get truncated (#162)
- Caddy setup no longer warns about missing `sudo` when running as root in Docker (#171)

## [0.2.4] - 2026-02-22

### Fixed
- **Activity monitor Intl.DateTimeFormat memory leak**: `getLocalHour()` and `getLocalDate()` created new `Intl.DateTimeFormat` instances on every call (~3/sec from DailySchedule). V8/ICU allocates native memory per instance that GC never reclaims, causing unbounded RSS growth (~18 MB per 1 000 instantiations). Hoisted formatters to module-level constants. Activity monitor bumped to v15.

## [0.2.3] - 2026-02-22

### Added
- Three-way smart merge for upgrades: non-conflicting changes auto-merge via diff3, conflicts backed up with timestamps for manual review
- Manifest originals storage: saves installed file copies in `.zylos/originals/` as merge base for future upgrades
- File deletion during upgrades: files removed in new version are cleaned up (user-added files preserved)
- `--mode overwrite` flag for `zylos upgrade`: skip smart merge, force-overwrite all files
- Event-driven context monitoring via statusLine hook: replaces hourly polling with instant, zero-turn-cost detection
- `new-session` skill: graceful context handoff via `/clear` — preserves background tasks and hands off state to new session
- Session cost tracking: logs per-session cost to `cost-log.jsonl` on session change
- Unit tests for smart merge pipeline (43 tests via Jest)
- Activity monitor exit code logging: each Claude exit logged to `claude-exit.log` with timestamp and exit code
- Activity monitor critical events now output to stdout (visible in `pm2 logs`)

### Fixed
- `zylos upgrade --self --check --branch`: version check now reads from specified branch instead of always main
- File deletion no longer removes user-added files — only files tracked in the old manifest
- Path traversal guard in manifest originals (`assertWithinDir`)
- Binary file detection to prevent corruption during text merge
- Predictable temp file path replaced with `mkdtempSync`
- Busy-wait replaced with `sleep` in self-upgrade pipeline
- Deprecated `--production` flag replaced with `--omit=dev`
- Context monitor: reduce cooldown from 10min to 5min, atomic writes (write-then-rename) to prevent state file corruption
- Context monitor: fix cost carry-over bug on session change, track `used_percentage` every turn
- Self-upgrade: step 8 shells out to newly installed `sync-settings-hooks.js` to avoid bootstrap problem
- **Postinstall bootstrap fix**: settings sync now runs even during self-upgrade, ensuring new config fields (e.g. statusLine) are synced when upgrading from any old version
- **Activity monitor PATH fix**: pass PATH to tmux session via `-e` flag — tmux server may not inherit activity-monitor's PATH, causing "command not found"
- **Activity monitor CLAUDECODE env fix**: strip `CLAUDECODE` and `CLAUDE_CODE_ENTRYPOINT` env vars before starting Claude in tmux — fixes infinite restart loop when PM2 inherits Claude's runtime environment
- **Activity monitor startupGrace bypass**: grace period now checked in offline branch (tmux not found), preventing 5s retry loop when Claude crashes immediately
- **Activity monitor exponential backoff**: restart delay escalates 5s → 10s → 20s → 40s → 60s cap; requires 60s stable running before reset

### Changed
- Upgrade pipeline uses smart merge instead of brute-force overwrite for both components and core skills
- C4 upgrade reply includes auto-merged files and conflict details
- `check-context` skill simplified: reads `statusline.json` directly (always current)
- Activity monitor bumped to v14: env cleanup, exponential backoff, exit logging, stdout output
- statusLine config added to settings template with auto-sync on upgrade
- `postinstall.js` restructured: skill sync and settings sync separated; settings sync always runs when zylos is initialized

### Removed
- Polling-based context check (check-context script + activity monitor hourly poll)

## [0.2.2] - 2026-02-22 _(superseded by 0.2.3 — activity monitor env pollution bug caused infinite restart loop on affected instances)_

## [0.2.1] - 2026-02-22 _(superseded by 0.2.2 — postinstall did not sync settings during self-upgrade from older versions)_

## [0.2.0] - 2026-02-21

### Added
- Heartbeat v2: replace verify phase with stuck detection — no activity for 5 min triggers immediate probe with 2 min timeout
- Hook-based activity tracking: Claude Code hooks (PreToolUse, PostToolUse, Stop, UserPromptSubmit) replace non-functional fetch-preload
- Recovery backoff: failed recovery attempts wait progressively longer (1 min, 2 min, ... up to 5 min cap)
- DOWN state periodic retry: after exhausting recovery budget, check back every 30 min
- Daily upgrade check: queries GitHub at 6 AM for newer versions of core and all installed components, notifies via C4
- Diagnostic logging: hook timing, delivery failures, and tmux captures logged to activity-monitor directory
- Recovery notices: notify pending channels when Claude comes back online after downtime
- Auto-sync settings.json hooks on upgrade: template is now the single source of truth for all hook configurations
- `applyMigrationHints()` in self-upgrade pipeline (step 8): automatically adds missing hooks, updates modified hooks, removes obsolete core hooks
- `sync-settings-hooks.js` standalone script for postinstall path
- `hook-utils.js` shared module for hook matching utilities

### Fixed
- Stuck probe cooldown: short retry (60s) on probe failure, full cooldown on success
- Heartbeat state machine: prevent deadlock when enqueue fails during recovery
- Reset hook activity state on Claude restart to prevent false busy detection
- Deduplicate recovery notices for same chat with different message IDs
- Preserve failed notifications in pending-channels file instead of discarding
- postinstall.js: use execFileSync instead of execSync to prevent shell injection
- Tmux capture truncation: keep last 8KB (most recent content) instead of first 8KB
- Upgrade check: normalize v-prefix on both sides of version comparison
- Upgrade check: return false on C4 enqueue failure to allow DailySchedule retry
- DOWN state retry: only advance lastDownCheckAt after successful enqueue
- Settings.json hooks not updated during `zylos upgrade core`

### Changed
- `postinstall.js` uses template-based hook sync instead of `setup-hooks.js`
- `templates/.claude/settings.json` now includes all hooks (SessionStart + activity-monitor)
- Upgrade check runs as detached child process to avoid blocking monitor loop
- Safety-net heartbeat interval relaxed to 2 hours (stuck detection is primary mechanism)
- Activity monitor bumped to v12

### Removed
- `setup-hooks.js`: replaced by `sync-settings-hooks.js` which handles all hooks from the template

## [0.1.9] - 2026-02-21 _(superseded by 0.2.0 — settings.json hooks were not synced on upgrade)_

## [0.1.8] - 2026-02-18

### Added
- restart-claude: structured 5-step pre-restart session handoff checklist — stop background tasks, sync memory, write handoff summary, send to user/console, enqueue /exit (#117)
- upgrade-claude: same 5-step pre-upgrade session handoff checklist (#117)
- CLAUDE.md: context overflow protection rule — research tasks with many searches must use background subagents (#116)
- upgrade-claude: ISO timestamps on all log output for post-mortem analysis (#118)

### Fixed
- `zylos add`: try public URL first before authenticated GitHub API — fixes 403 on public repos when token lacks org access (#115)
- `fetchRawFile` and `fetchLatestTag`: same public-first fallback pattern (#115)

## [0.1.7] - 2026-02-17

### Added
- Dispatcher `REQUIRE_IDLE_MIN_SECONDS` config: sustained idle check before delivering require_idle messages (#113)

### Fixed
- Remove endpoint format restriction from C4 validation — endpoint format is now channel-specific (#113)
- restart-claude: use c4-control enqueue instead of nohup script to prevent race condition (#113)
- upgrade-claude: use c4-control enqueue instead of script-level idle detection (#113)
- upgrade-claude: cancel queued /exit on timeout abort to prevent orphaned restarts (#113)
- upgrade-claude: add ack-deadline to /exit enqueue to prevent stale running records (#113)
- check-context: use c4-control enqueue with `--with-restart-check` flag (#113)
- Dispatcher: require `idle_seconds >= 3` (sustained idle) before delivering require_idle messages (#113)

### Changed
- Increase file attachment threshold from 1KB to 2KB (#113)
- Simplify activity-monitor `enqueueContextCheck()` to delegate to check-context.js (#113)
- Delete legacy `restart.js` script (no remaining callers) (#113)
- Session-start-prompt: enqueue via c4-control instead of direct c4-receive (#113)

## [0.1.6] - 2026-02-17

### Added
- `zylos upgrade --branch <name>` flag for testing PR branches before merge (#111)
- Session startup hook (`session-start-prompt.js`) for injecting context at session start (#111)
- Upgrade migration hints: detect new, modified, and removed hooks by script path matching (#111)
- `hasStartupHook()` with fallback to C4 control enqueue when hook is not configured (#111)

### Changed
- Context check split into two-step flow with deadline spacing (600s/630s) (#111)
- Write context check state before enqueue to prevent retry flooding (#111)
- Control queue dispatch uses ORDER BY id for deterministic FIFO ordering (#111)

### Fixed
- Resolve repo fallback for `--branch` upgrade when version check fails (#111)
- Reject flag-like values (e.g. `--self`) as branch names (#111)
- Anchor `hasStartupHook()` regex to path separator to prevent false matches (#111)
- Extract last path-like token in hook commands to skip shell prefixes (#111)

## [0.1.5] - 2026-02-15

### Added
- Default to latest release tag instead of main branch when installing components (#105)

### Fixed
- Distinguish network errors from missing releases in `zylos add` (#105)
- Run daily memory commit in `~/zylos/memory/` instead of `~/zylos/` (#106)
- Remove timeout on post-install hook execution to support interactive hooks (#107)

## [0.1.4] - 2026-02-14

### Added
- Terminal color highlighting for all CLI commands — zero-dependency ANSI colors (#102)
- Web console: auto-configure Caddy route, password generation, and URL display (#101)

### Fixed
- Fix PM2 startup: use spawnSync to capture output on non-zero exit (#99)
- Adapt auth flow to new Claude Code CLI commands (#100)
- Redirect bare `/console` to `/console/` for Caddy wildcard routes (#103)

## [0.1.3] - 2026-02-13

### Added
- PM2 boot auto-start during `zylos init` — services survive reboot (#98)

## [0.1.2] - 2026-02-13

### Added
- Activity monitor: enqueue startup control after launching Claude (#94)
- Web console: read password from .env file directly (#97)

### Fixed
- Add nextSteps and SKILL.md guidance to C4 install flow (#95)
- Make nextSteps handling explicit and actionable in install workflow (#96)

## [0.1.1] - 2026-02-12

### Added
- Configurable HTTP/HTTPS protocol for Caddy (`zylos config set protocol http/https`) (#90)
- `zylos add --branch` flag for installing components from specific git branches (#92)
- Behavioral rule: isolate web operations from main loop (#89)
- Recommend nvm for Node.js installation in docs (#88)

### Fixed
- Strip `\r\n` from user input during interactive config collection (#91)
- Prevent Ctrl+C during `claude auth` from killing `zylos init` process (#93)

## [0.1.0] - 2026-02-11

Initial public release.

### Added
- Complete CLI: `zylos init`, `add`, `upgrade`, `remove`, `info`, `list`, `search`
- Component registry with GitHub-based distribution
- 8-step upgrade pipeline with backup, rollback, and manifest-based preservation
- Memory v5 (Inside Out architecture): tiered persistence with identity, state, references
- Memory Sync as forked subagent — runs in background without blocking main agent
- C4 Communication Bridge with control queue, heartbeat liveness, periodic task dispatch
- User-space Caddy: download binary, prompt for domain, generate Caddyfile, PM2-managed
- Caddy auto-configuration for components declaring `http_routes`
- Interactive component setup: `zylos add` prompts for config, writes `.env`, starts service
- SKILL.md `bin` field support: component CLIs symlinked to `~/zylos/bin/`
- Self-upgrade support for IM channels with two-step confirmation
- Claude Code auth flow in `zylos init`
- Timezone selection during init (auto-detect + confirm)
- Core Skills sync with user modification detection
- Lock-based concurrency control for upgrades
- `--json` output mode for programmatic consumption
- ESM-only codebase

### Infrastructure
- GitHub Actions CI workflow
- Modular lib/ architecture (config, components, download, github, manifest, skill, etc.)
