# Upgrade Check Result

`scripts/upgrade-check.js` checks zylos-core and every component in
`~/zylos/.zylos/components.json` that has a `repo` and a `version` against the
release tags on GitHub.

## Ways to run it

- **Daily run** (started by the activity monitor, see SKILL.md "Upgrade
  Check"): writes the result file, then, when upgrades are available, enqueues
  one C4 control asking the agent to mention them to the user.
- **Check only** (`node scripts/upgrade-check.js --no-notify`, used by
  Dashboard's "Check for updates" button): writes the result file and enqueues
  nothing.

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
daily run logs the failure and still notifies.
