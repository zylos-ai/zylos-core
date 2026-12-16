# Codex runtime

Zylos cannot answer interactive sign-in or approval prompts over IM. Any prompt
that requires manual confirmation will stall the session.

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
