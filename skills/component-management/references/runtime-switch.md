# Runtime Switch — Authentication Relay Playbook

Read this when `zylos runtime <target>` exits with **code 1** and reports
`AUTH_FAILED` or `AUTH_NOT_CONFIRMED`. Other exit-1 errors require their own remedy; do not
start authentication for every failure. Run `zylos init` for missing CLI or hooks.
The switch command itself (confirmation etiquette, what it does, transition
notice) is covered by the system instructions. This file holds the
per-target authentication relay scripts. When retrying a switch the user already
confirmed, send the transition notice before running the command with `--yes`.
This also applies to credential flags used as part of a switch.

## Choose the remedy by error code

- `AUTH_FAILED` (`authStatus=failure`): credentials were explicitly rejected or
  the runtime is not logged in (including a missing key in API-key mode).
  Replace the credentials or log in again using the target's steps below.
  Do not retry the same rejected credentials unchanged.
- `AUTH_NOT_CONFIRMED` (`authStatus=uncertain`): authentication could not be
  confirmed. Check network/proxy connectivity and CLI/tool availability first,
  then retry `zylos runtime <target> --yes`. This is not evidence of a bad key. If
  network/proxy connectivity is confirmed healthy but the result remains
  `AUTH_NOT_CONFIRMED`, follow the corresponding runtime's credential steps below.

Credential storage depends on the runtime and authentication method. Claude
and Codex API credentials can be saved in their runtime settings and
`~/zylos/.env`. For Antigravity, the API key is saved in `~/zylos/.env` and
Google login credentials stay in the native credential store.

## Collecting an API key or setup token

Never ask the user to paste an API key or setup token into chat. Collect it
through the one-time (burn-after-read) handoff of the `pages` component; see
the pages skill's secure handoff. If `pages` is not installed, suggest
installing it with `zylos add pages` (installing needs the user's
confirmation), or offer an option that needs no secret, such as device auth or
browser login. If the verified owner still insists on sending it in their
private channel, follow the owner's instruction. Never repeat the value in
messages, logs or memory.

## Switching to Codex (`AUTH_FAILED`, or login required after an uncertain check)

Ask the user which auth method they prefer. API key is fastest; device auth
is a good fallback if the user has no API key. Example message:

> "Codex authentication required:
> 1. **API Key** (recommended, fastest): I'll send you a one-time secure link to enter your OpenAI API key (sk-...); please don't paste it in chat
> 2. **Device auth** (no API key): I'll start the auth flow and send you a link to complete
> 3. Browser login
> Which one?"

- **Option 1 — API key**: collect the key as described in [Collecting an API key or setup token](#collecting-an-api-key-or-setup-token), then run `zylos runtime codex --save-apikey <key> --yes`
- **Option 2 — Device auth**: run `codex login --device-auth` in shell, capture the URL/code, send to user via IM. After user confirms completion, retry `zylos runtime codex --yes`.
- **Option 3 — Browser login**: run `codex login` in shell, capture the login URL if available, send to user via IM.

Codex credentials live in `~/.codex/auth.json` and `~/zylos/.env`.

## Switching to Claude Code (`AUTH_FAILED`, or login required after an uncertain check)

When the CLI probe exits normally with an error and prints `Invalid API key`,
`Invalid auth token` or `Authentication required`, the switch reports
`AUTH_FAILED`. For these phrases, a timeout, signal or transient API/rate-limit
error remains `AUTH_NOT_CONFIRMED`, even if the rejection text was also printed.

Ask the user which auth method they prefer. API key is fastest; setup token
is a good fallback for automated setups. Example message:

> "Claude authentication required:
> 1. **API Key** (recommended, fastest): I'll send you a one-time secure link to enter your Anthropic API key (sk-ant-api...); please don't paste it in chat
> 2. **Setup Token** (for automated setups): I'll send you a one-time secure link to enter your setup token (sk-ant-oat...)
> 3. Browser OAuth login
> Which one?"

- **Option 1 — API key**: collect the key as described in [Collecting an API key or setup token](#collecting-an-api-key-or-setup-token), then run `zylos runtime claude --save-apikey <key> --yes`
- **Option 2 — Setup token**: collect the token the same way, then run `zylos runtime claude --save-setup-token <token> --yes`
- **Option 3 — Browser OAuth**: run `claude auth login` in shell, capture the login URL, send to user via IM. After user confirms, retry `zylos runtime claude --yes`.

Claude credentials live in `~/.claude/settings.json` and `~/zylos/.env`.

## Switching to Antigravity (`agy`)

For `AUTH_NOT_CONFIRMED`, check network/proxy connectivity, then retry
`zylos runtime agy --yes`. API-key validation also requires `curl`.

For `AUTH_FAILED`, ask which authentication method the user prefers.

- **Option 1 — Gemini API key**: Use `zylos runtime agy --save-apikey <key> --yes`
  with a new key from the user, collected as described in
  [Collecting an API key or setup token](#collecting-an-api-key-or-setup-token).
- **Option 2 — Google subscription login**: In a tmux window, run
  `zylos auth agy` and relay the Google login link in the same conversation.
  Collect the authorization code through a private, one-time form and submit
  it as literal input to the running CLI with tmux `send-keys`. If private
  one-time input is unavailable, direct the user to run `zylos auth agy` in
  their terminal. After sign-in, type `/exit` and wait for Zylos to verify
  authentication. A saved or exported `GEMINI_API_KEY` takes precedence in the
  check, so have the user remove it if they want to use their subscription.
  Then send the transition notice and retry `zylos runtime agy --yes`.

## After authentication succeeds

Send a brief transition notice through the original C4 reply route, then run
`zylos runtime <target> --yes` for the confirmed switch. The current session
may restart as soon as the switch is saved. The new runtime sends its own
ready message. Keep the transition notice focused on the switch and readiness.
For example, "Switching now. The new session will announce when it's ready."
Do NOT mention `zylos attach` (that is for terminal users only).
