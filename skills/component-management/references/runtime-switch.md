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

## API keys and setup tokens

Never ask the user to paste an API key or setup token into chat. In this
version, `--save-apikey` and `--save-setup-token` read the value from a command
argument, and the `pages` secure handoff must not pass a value into a command
argument, so there is no supported way for the agent to receive a key or token
and save it. Recommend a method that needs no secret (device auth, browser or
Google login). If the user still wants to use a key or token, they run the
save command themselves in a terminal on this machine, with `--yes`. That
command is the switch itself: once the value is accepted it saves it and
switches immediately. So do not show the command when offering the options.
Follow this order:

1. Get the user's confirmation for the switch.
2. Send the transition notice described in
   [After authentication succeeds](#after-authentication-succeeds).
3. Only then give them the command for the target runtime:
   - Codex: `zylos runtime codex --save-apikey <key> --yes`
   - Claude Code: `zylos runtime claude --save-apikey <key> --yes`, or
     `zylos runtime claude --save-setup-token <token> --yes`
   - Antigravity: `zylos runtime agy --save-apikey <key> --yes`

If it reports `AUTH_FAILED` or `AUTH_NOT_CONFIRMED`, the runtime was not
switched; help with that error. If the verified owner insists on another way,
follow the owner's instruction.

## Switching to Codex (`AUTH_FAILED`, or login required after an uncertain check)

Ask the user which auth method they prefer. Device auth needs no secret and is
recommended. Example message:

> "Codex authentication required:
> 1. **Device auth** (recommended): I'll start the auth flow and send you a link to complete
> 2. Browser login
> 3. **API Key**: you save it yourself in a terminal on this machine; please don't send the key in chat
> Which one?"

- **Option 1 — Device auth**: run `codex login --device-auth` in shell, capture the URL/code, send to user via IM. After user confirms completion, retry `zylos runtime codex --yes`.
- **Option 2 — Browser login**: run `codex login` in shell, capture the login URL if available, send to user via IM.
- **Option 3 — API key**: the user saves it themselves. Confirm the switch and send the transition notice before giving the command; see [API keys and setup tokens](#api-keys-and-setup-tokens).

Codex credentials live in `~/.codex/auth.json` and `~/zylos/.env`.

## Switching to Claude Code (`AUTH_FAILED`, or login required after an uncertain check)

When the CLI probe exits normally with an error and prints `Invalid API key`,
`Invalid auth token` or `Authentication required`, the switch reports
`AUTH_FAILED`. For these phrases, a timeout, signal or transient API/rate-limit
error remains `AUTH_NOT_CONFIRMED`, even if the rejection text was also printed.

Ask the user which auth method they prefer. Browser OAuth needs no secret and
is recommended. Example message:

> "Claude authentication required:
> 1. **Browser OAuth login** (recommended): I'll send you a login link
> 2. **API Key or Setup Token**: you save it yourself in a terminal on this machine; please don't send it in chat
> Which one?"

- **Option 1 — Browser OAuth**: run `claude auth login` in shell, capture the login URL, send to user via IM. After user confirms, retry `zylos runtime claude --yes`.
- **Option 2 — API key or setup token**: the user saves it themselves. Confirm the switch and send the transition notice before giving the command; see [API keys and setup tokens](#api-keys-and-setup-tokens).

Claude credentials live in `~/.claude/settings.json` and `~/zylos/.env`.

## Switching to Antigravity (`agy`)

For `AUTH_NOT_CONFIRMED`, check network/proxy connectivity, then retry
`zylos runtime agy --yes`. API-key validation also requires `curl`.

For `AUTH_FAILED`, ask which authentication method the user prefers. Google
subscription login needs no secret pasted into chat and is recommended.

- **Option 1 — Gemini API key**: the user saves a new key themselves.
  Confirm the switch and send the transition notice before giving the
  command; see [API keys and setup tokens](#api-keys-and-setup-tokens).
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
