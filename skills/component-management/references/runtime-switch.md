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

Credential storage depends on the runtime and the selected login method.

## Switching to Codex (`AUTH_FAILED`, or login required after an uncertain check)

Ask the user which auth method they prefer. API key is fastest; device auth
is a good fallback if the user has no API key. Example message:

> "Codex authentication required:
> 1. **API Key** (recommended, fastest): send me your OpenAI API key (sk-...) and I'll configure it
> 2. **Device auth** (no API key): I'll start the auth flow and send you a link to complete
> 3. Browser login
> Which one?"

- **Option 1 — API key**: user sends the key, run `zylos runtime codex --save-apikey <key> --yes`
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
> 1. **API Key** (recommended, fastest): send me your Anthropic API key (sk-ant-api...) and I'll configure it
> 2. **Setup Token** (for automated setups): send me your setup token (sk-ant-oat...) and I'll configure it
> 3. Browser OAuth login
> Which one?"

- **Option 1 — API key**: user sends the key, run `zylos runtime claude --save-apikey <key> --yes`
- **Option 2 — Setup token**: user sends the token, run `zylos runtime claude --save-setup-token <token> --yes`
- **Option 3 — Browser OAuth**: run `claude auth login` in shell, capture the login URL, send to user via IM. After user confirms, retry `zylos runtime claude --yes`.

Claude credentials live in `~/.claude/settings.json` and `~/zylos/.env`.

## Switching to Antigravity (`agy`)

For `AUTH_NOT_CONFIRMED`, check network/proxy connectivity, then retry
`zylos runtime agy --yes`. API-key validation also requires `curl`.

For `AUTH_FAILED`, offer a Gemini API key first. Use
`zylos runtime agy --save-apikey <key> --yes` with a new key from the user.
If the user chooses Google subscription login, send this warning before starting it:

> Warning: Google's terms for personal plans do not allow using Antigravity through third-party agents such as Zylos, and Google may suspend or terminate the account. Google accounts from mainland China, Hong Kong and Macau cannot use it. A Gemini API key is the supported option. Continue with subscription login?

For a Chinese conversation, use:

> 注意：Google 个人订阅条款不允许通过 Zylos 这类第三方 agent 使用 Antigravity，账号可能被暂停或封禁；中国大陆、香港、澳门的 Google 账号无法使用。推荐用 Gemini API key。确定要用订阅登录吗？

Wait for explicit consent. Without it, use the API-key option only. If
`GEMINI_API_KEY` is configured, tell the user it takes precedence and have
them remove it before continuing. In an interactive shell run
`zylos auth agy`, answer `y` after the user's consent, and relay the Google login
link printed by the native CLI in the same conversation. Collect the
authorization code through a private, one-time form and submit it to the
running CLI. When private one-time input is unavailable, have the user run
`zylos auth agy` in their terminal. After sign-in, type `/exit` and wait for
Zylos to confirm authentication. Then send the transition notice and run
`zylos runtime agy --yes`.

## After authentication succeeds

Send a brief transition notice through the original C4 reply route, then run
`zylos runtime <target> --yes` for the confirmed switch. The current session
may restart as soon as the switch is saved. The new runtime sends its own
ready message. Keep the transition notice focused on the switch and readiness.
For example, "Switching now. The new session will announce when it's ready."
Do NOT mention `zylos attach` (that is for terminal users only).
