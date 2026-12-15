# Upgrade Check Result

`scripts/upgrade-check.js` checks zylos-core and versioned components in
`~/zylos/.zylos/components.json` for stable release tags. It checks GitHub
repositories through the configured
[GitHub upstream](https://github.com/zylos-ai/zylos-core/blob/main/docs/upstream-routing.md).
Without upstream configuration, it uses the GitHub API directly. It checks
tag-based installs from other Git repositories at the recorded source URL.
Both kinds of repository use the same reminder and auto-upgrade settings.

When a lookup succeeds without a stable tag, the result records
`latest: null` and `updateAvailable: false`. The `skipped` list gives the
reason for each omitted component, including Git branch installs, local paths
and entries without an installed version. If any check fails, the log reports
the successful, failed and skipped counts and the updates found among the
successful checks.

## Ways to run it

- **Daily run** (started by the activity monitor, see SKILL.md "Upgrade
  Check"): writes the result file and starts the existing automatic upgrade
  flow for components that have a newer stable release and have opted in.
  Core itself and other available updates are eligible for one combined C4
  reminder. An accepted request suppresses the reminder for one hour. A
  collision with an upgrade already in progress suppresses it for the current
  check. Other request errors leave the component eligible for a reminder and
  the next daily attempt.
- **Check only** (`node scripts/upgrade-check.js --no-notify`, used by
  Dashboard's "Check for updates" button): writes the result file only.

If a component still has the same update available at least one hour after
its automatic upgrade request was accepted, that version gets one reminder and
is not requested again automatically.

A completed automatic upgrade notifies the owner and the agent. The existing
approval flow applies when a sandbox upgrade requires additional permissions.

## Result file

Every run replaces `~/zylos/activity-monitor/upgrade-check-result.json` in one
step. Dashboard's components page reads it. Its format and the daily run's
notice state file are described in the repository's
[docs/upgrade-check-result.md](https://github.com/zylos-ai/zylos-core/blob/main/docs/upgrade-check-result.md).

A check-only run whose result file cannot be written exits with status 1; the
daily run logs the failure and still handles upgrades and reminders.
