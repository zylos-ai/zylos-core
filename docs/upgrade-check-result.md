# Upgrade check result and notice state

The activity monitor's upgrade check
(`skills/activity-monitor/scripts/upgrade-check.js`) writes two files under
`~/zylos/activity-monitor/`. This page describes their formats for Dashboard
and Core maintainers. Agents use the activity-monitor skill's
[upgrade check reference](../skills/activity-monitor/references/upgrade-check.md)
for how the check runs and what it does.

The check looks up GitHub release tags through the configured
[GitHub upstream](upstream-routing.md). Without upstream configuration, it uses
the GitHub API directly. For tag-based installs from other Git repositories,
it queries the recorded Git source URL.

## Result file

Every run, daily or check-only, replaces
`~/zylos/activity-monitor/upgrade-check-result.json` in one step (written to a
temporary file, then renamed), so a reader never sees a partial file.
Dashboard's components page reads it; nothing else is stored in Dashboard's
database.

```json
{
  "version": 1,
  "checkedAt": "2026-11-29T06:00:12.345Z",
  "core": { "current": "0.9.2", "latest": "0.9.3", "updateAvailable": true },
  "components": {
    "telegram": { "current": "0.9.0", "latest": "1.0.0", "updateAvailable": true },
    "pages": { "current": "1.0.0", "latest": "1.0.0", "updateAvailable": false },
    "preview": { "current": "1.0.0-beta.1", "latest": null, "updateAvailable": false }
  },
  "failed": ["lark"],
  "skipped": [{ "name": "development", "reason": "branch" }]
}
```

- `version`: format version, currently `1`.
- `checkedAt`: ISO time the run finished checking.
- `core`: the installed and latest stable zylos-core version on the same major
  version, or `null` when core could not be checked.
- `components`: one entry per successful component check. `latest` is the
  highest stable tag found. An empty tag list or a list with only prereleases
  gives `latest: null` and `updateAvailable: false`.
- `failed`: names whose check failed (`zylos-core` for core); they have no
  entry in `core`/`components` for this run. Network, HTTP and invalid tag
  responses count as failures. A read error for the component registry is
  counted in the log without adding a component name here.
- `skipped`: each component omitted from lookup, with its `name` and
  `reason`. The reason is `branch` for a non-GitHub Git branch install,
  `missing-version` for an entry without an installed version, or
  `missing-repository` for entries without a supported repository source,
  including local-path installs with a version.

## Notice state file

Only the daily run reads and writes
`~/zylos/activity-monitor/upgrade-check-notices.json`; check-only runs leave it
untouched. The daily run replaces it atomically.

Each entry under `components` can contain:

- `autoStarted`: the last version accepted for automatic upgrade.
- `autoStartedAt`: the ISO timestamp when that request was accepted.
- `notified`: the last version included in a successfully queued reminder.

Core uses the key `zylos-core`. A version whose automatic upgrade was accepted
becomes eligible for one reminder once `autoStartedAt` is at least one hour
old, and is not requested again automatically. A missing or invalid
`autoStartedAt` makes the reminder eligible immediately. A corrupt state file is
logged and preserved for recovery.
