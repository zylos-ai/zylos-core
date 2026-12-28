# Component upgrade requests

Run the script from the component process with **no arguments**. Core uses
the component's recorded source. The caller cannot select a target component,
version or source through the command line.

## Host

```bash
node ~/zylos/.claude/skills/comm-bridge/scripts/upgrade-request.js
```

Inherit the service environment. Core reads `ZYLOS_COMPONENT` and checks
that it identifies an installed host component.

## Sandbox

```bash
node /zylos/.claude/skills/comm-bridge/scripts/upgrade-request.js
```

The gateway identifies the calling component.

## Enabling requests

Automatic upgrades are off by default for both host and sandboxed components.
Core returns `AUTO_UPGRADE_DISABLED` until the owner enables `autoUpgrade` in
the component's sandbox profile.

- In the Dashboard, open **Components & skills**, select the component, then
  turn on **Upgrade automatically** under **Sandbox profile** and click **Save**.
- On the host, run `zylos sandbox auto-upgrade <name> on`. Use `off` to disable
  automatic upgrades again.

For a host component without a sandbox profile, either method creates a profile
with the sandbox disabled so the component continues running on the host.

## Output and exit status

Read one line of JSON from stdout. Exit status 0 means Core accepted the
request. Save the operation ID for diagnostics.

```json
{"ok":true,"name":"example","opId":"upgrade-2c7268ab-34d2-4a1f-8564-8cc793ed4360","phase":"preparing"}
```

Exit status 1 means the request failed or was refused.

```json
{"ok":false,"code":"AUTO_UPGRADE_DISABLED"}
```

| Code | Meaning |
| --- | --- |
| `INVALID_ARGS` | The caller passed arguments. |
| `AUTO_UPGRADE_DISABLED` | Automatic upgrades are disabled for this component. |
| `UPGRADE_IN_PROGRESS` | A component upgrade is in progress. For host components, a Core upgrade (including pending session restarts) also returns this code. Retry after the upgrade finishes. |
| `operation_in_progress` | A component operation such as a sandbox switch is active. Wait for it to finish before retrying. |
| `UPGRADE_STATE_UNREADABLE` | Host components only: Core upgrade state could not be verified. Retry when the state is readable. |
| `COMPONENT_IDENTITY_REQUIRED` | The host process lacks a component identity. |
| `COMPONENT_IDENTITY_INVALID` | Core could not validate the installed host component. |
| `INVALID_SANDBOX_PROFILE` | The profile is invalid or unreadable. |
| `UPGRADE_LIMIT` | The sandbox gateway has reached its concurrent upgrade limit. |
| `GATEWAY_STOPPING` | The sandbox gateway is shutting down. |
| `UPGRADE_REQUEST_FAILED` | The worker could not start or the request failed without a specific code. |

The script returns only the error code alongside `ok:false`. Handle both causes of `UPGRADE_IN_PROGRESS` by retrying later.

Other gateway or system errors can also appear. Treat unknown error codes
as failures. A missing or malformed receipt leaves acceptance uncertain.

## After acceptance

Added permissions, changed declarations or script hooks can require owner
approval before installation.

The `preparing` receipt gives no final result. Do not repeat an accepted
request or report a completed upgrade based on the receipt. Core can
restart a running service on the new version. If installation fails,
Core may attempt rollback, which can also fail.

Core attempts to notify the owner and Agent if the accepted host upgrade fails,
including failures before installation. In the sandbox, Core reports failures
handled by the installation transaction. The notice includes the component,
known versions, a failure code, and the rollback outcome when available.
A duplicate request for an upgrade already in progress sends no failure notice.
A request that collides with another upgrade or a component operation such as a sandbox switch sends no failure notice.
