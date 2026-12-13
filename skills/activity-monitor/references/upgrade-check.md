# Upgrade Check Result

`scripts/upgrade-check.js` checks zylos-core and every component in
`~/zylos/.zylos/components.json` that has a `repo` and a `version` against the
release tags on GitHub.

## Ways to run it

- **Daily run** (started by the activity monitor, see SKILL.md "Upgrade
  Check"): writes the result file and starts the existing automatic upgrade
  flow for components that have a newer stable release and have opted in.
  Core itself and other available updates are eligible for one combined C4
  reminder. An accepted request or an upgrade already in progress suppresses
  the reminder for that component. Other request errors leave it eligible
  for a reminder and the next daily attempt.
- **Check only** (`node scripts/upgrade-check.js --no-notify`, used by
  Dashboard's "Check for updates" button): writes the result file only.

The daily run atomically writes `activity-monitor/upgrade-check-notices.json`.
Each entry under `components` can contain `autoStarted` (the last version
accepted for automatic upgrade) and `notified` (the last version included in a
successfully queued reminder). Core uses the key `zylos-core`. An opted-in
component whose update matches `autoStarted` is skipped on subsequent daily
runs. A corrupt state file is logged and preserved for recovery. Check-only
runs do not read or write this file.

A completed automatic upgrade notifies the owner and the agent. The existing
approval flow applies when a sandbox upgrade requires additional permissions.

## Result file

Every run replaces `~/zylos/activity-monitor/upgrade-check-result.json` in one
step (written to a temporary file, then renamed), so a reader never sees a
partial file. Dashboard's components page reads it; nothing else is stored in
Dashboard's database.

```json
{
  "version": 1,
  "checkedAt": "2026-11-29T06:00:12.345Z",
  "core": { "current": "0.9.2", "latest": "0.9.3", "updateAvailable": true },
  "components": {
    "telegram": { "current": "0.9.0", "latest": "1.0.0", "updateAvailable": true },
    "pages": { "current": "1.0.0", "latest": "1.0.0", "updateAvailable": false }
  },
  "failed": ["lark"]
}
```

- `version`: format version, currently `1`.
- `checkedAt`: ISO time the run finished checking.
- `core`: the installed and latest stable zylos-core version on the same major
  version, or `null` when core could not be checked.
- `components`: one entry per component that was checked. `latest` is the
  highest stable tag, or `null` when the repository has none. Components
  without `repo` or `version` are skipped and do not appear.
- `failed`: names whose check failed (`zylos-core` for core); they have no
  entry in `core`/`components` for this run.

A check-only run whose result file cannot be written exits with status 1; the
daily run logs the failure and still handles upgrades and reminders.
