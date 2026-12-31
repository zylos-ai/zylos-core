# Codex runtime

Zylos cannot answer interactive sign-in or approval prompts over IM. Any prompt
that requires manual confirmation will stall the session.

Core passes session identity to the Codex command environment. If you use a
`shell_environment_policy` allow-list (`include_only` or `filters`), include
`ZYLOS_SESSION_GROUP`, `ZYLOS_RUN_ID`, `ZYLOS_DIR`, and `ZYLOS_MODEL_CONFIG`.

## Codex Apps

Zylos disables Apps by default for new Codex sessions. The opt-in applies to
all Codex session groups on the instance. Use a dedicated single-owner instance
and grant each app only the permissions it needs.

Before opting in, connect apps in the official client. Where approvals are
required, configure a non-interactive Codex policy or use the `auto_review`
reviewer so that sessions can run unattended.

Set the following in the instance's `.env` and relaunch affected sessions:

```dotenv
CODEX_APPS_MODE=inherit
```

Only `inherit` removes the `features.apps=false` override. Codex then uses its
own Apps settings. Zylos reads the launcher's environment only if the key is
absent from `.env`. Blank or unrecognized values keep Apps disabled. To restore
the default, set `CODEX_APPS_MODE=off` and relaunch. The memory dream worker
always keeps Apps disabled.

## Codex approvals and sandbox

By default, Zylos passes `--dangerously-bypass-approvals-and-sandbox` to Codex
for unattended sessions. To omit this flag, configure Codex's own non-interactive
approval policy or `auto_review` reviewer and choose the sandbox policy you need.
Zylos does not select a reviewer for you.

Set the following in the instance's `.env`:

```dotenv
CODEX_BYPASS_PERMISSIONS=false
```

Only lowercase `false` opts out. Both project settings sync and native launch
use the instance's `.env` first, even if the value is blank. They fall back to
the launcher's environment only when the key is absent. If you previously
relied on a process override, check for a conflicting entry in `.env` before
upgrading. A blank or unrecognized value keeps bypass enabled.

On existing installations, sync project settings from the Core package directory:

```sh
node cli/lib/sync-settings-hooks.js
```

Relaunch affected sessions and verify the effective Codex approval and sandbox
settings. Explicit operator settings and resumed threads can retain earlier
permissions. To restore the default, remove the opt-out from both sources,
sync settings again and start fresh sessions.
