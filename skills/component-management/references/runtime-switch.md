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
  If the error names a saved credential, have the user run the suggested
  `zylos credential add … --replace …` command in their terminal (with
  `--login` for a saved login), or replace the credential in Dashboard, then
  retry the switch. Keep keys out of chat. The engine login steps below affect
  only the built-in login, so a retry still checks the rejected saved
  credential. Avoid `--save-apikey` and other built-in credential flags in
  this case. They can make the switch succeed while sessions still use the
  rejected default.
  Do not retry the same rejected credentials unchanged.
- `AUTH_NOT_CONFIRMED` (`authStatus=uncertain`): authentication could not be
  confirmed. Check network/proxy connectivity and CLI/tool availability first,
  then retry `zylos runtime <target> --yes`. This is not evidence of a bad key. If
  network/proxy connectivity is confirmed healthy but the result remains
  `AUTH_NOT_CONFIRMED`, follow the corresponding runtime's credential steps below.
  These steps apply only when the target's default credential is the built-in
  login. Check the `Default` column of `zylos credential list` first. If the
  default is a saved credential, have the user replace it as described under
  `AUTH_FAILED`, then retry the switch.

Credential storage depends on the runtime and authentication method. Claude
and Codex API credentials can be saved in their runtime settings and
`~/zylos/.env`. For Antigravity, saved API keys live in the instance credential directory and
Google login credentials stay in the native credential store.

## API keys and setup tokens

Never ask the user to paste an API key or setup token into chat. Collect it
through a one-time `pages` secure-handoff form and pipe it straight into
`zylos runtime <target> --save-apikey-stdin` (Claude setup tokens:
`--save-setup-token-stdin`). The value must never appear in a command
argument, an environment variable, chat, a log or your own output. If the
`pages` component is not installed, suggest `zylos add pages` to the owner,
or use the terminal fallback below.

The save command stores the credential and switches after one confirmation when running sessions may be affected. Follow this order:

1. Get the user's confirmation for the switch.
2. Start the handoff script below in the background, with the target, the
   flag and a form label, for example `codex --save-apikey-stdin "OpenAI API key"`.
   Its first output line is `{"submitUrl":"…"}`.
3. Send the user that link through the original C4 reply route, together with
   the transition notice: once the form is submitted, the switch starts and the
   new session announces when it's ready. The link expires after 15 minutes.
4. Wait for the script to finish. Its last line is the `--json` result of the
   switch. On `AUTH_FAILED` or `AUTH_NOT_CONFIRMED` the runtime was not
   switched; help with that error. On `expired`, offer a new link. On
   `pages_not_installed` or `service_unavailable`, use the terminal fallback
   below or ask the owner to install or start `pages`.

The script keeps the management token and the value in memory only. Run it
exactly as written; do not print, log or store what it reads:

```bash
node --input-type=module - codex --save-apikey-stdin "OpenAI API key" <<'EOF'
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
const [target, flag, label] = process.argv.slice(2);
const client = `${os.homedir()}/zylos/.claude/skills/pages/src/cli/secure-handoff.js`;
if (!fs.existsSync(client)) { console.log(JSON.stringify({ ok: false, error: 'pages_not_installed' })); process.exit(1); }
const run = (cmd, args, input) => new Promise((resolve) => {
  const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.setEncoding('utf8').on('data', (c) => { out += c; });
  child.stderr.setEncoding('utf8').on('data', (c) => { err += c; });
  child.on('error', () => resolve({ code: 1, out: '', err: '' }));
  child.on('close', (code) => resolve({ code, out, err }));
  child.stdin.on('error', () => {});
  child.stdin.end(input);
});
const ask = async (request) => {
  const { out, err } = await run(process.execPath, [client], JSON.stringify(request));
  for (const text of [out, err]) { try { return JSON.parse(text); } catch {} }
  return { ok: false, error: 'invalid_response' };
};
const created = await ask({ operation: 'create', ttlMs: 900000, label });
if (!created.ok) { console.log(JSON.stringify({ ok: false, error: created.error })); process.exit(1); }
console.log(JSON.stringify({ submitUrl: created.submitUrl }));
const handed = await ask({ operation: 'await', id: created.id, manageToken: created.manageToken });
if (!handed.ok || typeof handed.value !== 'string') { console.log(JSON.stringify({ ok: false, error: handed.error || 'invalid_value' })); process.exit(1); }
const result = await run('zylos', ['runtime', target, flag, '--yes', '--json'], handed.value);
process.stderr.write(result.err);
console.log(result.out.trim());
process.exitCode = result.code;
EOF
```

Replace `codex --save-apikey-stdin "OpenAI API key"` on the first line:

- Codex: `codex --save-apikey-stdin "OpenAI API key"`
- Claude Code: `claude --save-apikey-stdin "Anthropic API key"`, or
  `claude --save-setup-token-stdin "Claude setup token"`
- Antigravity: `agy --save-apikey-stdin "Gemini API key"`

Terminal fallback: if the secure handoff is unavailable, the user can run the
save command themselves in a terminal on this machine. Confirm the switch and
send the transition notice before giving them the command. It runs in a fresh
Bash process that turns off tracing (`set -x`) and auto-export (`set -a`) and
clears any existing `K`, so the value is not traced, exported to child
processes or kept afterwards. `read -rs` prompts without echoing, and the value
stays out of shell history and process arguments:

```bash
bash -c 'set +xa; unset K; IFS= read -rs K && printf "%s" "$K" | zylos runtime codex --save-apikey-stdin --yes'
```

Replace `codex --save-apikey-stdin` with the target and flag from the list above.

If the verified owner insists on another way, follow the owner's instruction.

## Switching to Codex (`AUTH_FAILED`, or login required after an uncertain check)

Ask the user which auth method they prefer. Device auth needs no secret and is
recommended. Example message:

> "Codex authentication required:
> 1. **Device auth** (recommended): I'll start the auth flow and send you a link to complete
> 2. Browser login
> 3. **API Key**: I'll send you a one-time secure form; please don't send the key in chat
> Which one?"

- **Option 1 — Device auth**: run `zylos auth codex --device-code` in shell, capture the URL and code from stderr, send to user via IM. After user confirms completion, retry `zylos runtime codex --yes`.
- **Option 2 — Browser login**: run `zylos auth codex` in shell, capture the login URL from stderr if available, send to user via IM.
- **Option 3 — API key**: see [API keys and setup tokens](#api-keys-and-setup-tokens).

Saved Codex API credentials live in the instance credential directory. Existing `~/.codex/auth.json` and `.env` remain the built-in login.

## Switching to Claude Code (`AUTH_FAILED`, or login required after an uncertain check)

When the CLI probe exits normally with an error and prints `Invalid API key`,
`Invalid auth token` or `Authentication required`, the switch reports
`AUTH_FAILED`. For these phrases, a timeout, signal or transient API/rate-limit
error remains `AUTH_NOT_CONFIRMED`, even if the rejection text was also printed.

Ask the user which auth method they prefer. Browser OAuth needs no secret and
is recommended. Example message:

> "Claude authentication required:
> 1. **Browser OAuth login** (recommended): I'll send you a login link
> 2. **API Key or Setup Token**: I'll send you a one-time secure form; please don't send it in chat
> Which one?"

- **Option 1 — Browser OAuth**: run `claude auth login` in shell, capture the login URL, send to user via IM. After user confirms, retry `zylos runtime claude --yes`.
- **Option 2 — API key or setup token**: see [API keys and setup tokens](#api-keys-and-setup-tokens).

Saved Claude API credentials live in the instance credential directory. Existing Claude native files and `.env` remain the built-in login.

## Switching to Antigravity (`agy`)

For `AUTH_NOT_CONFIRMED`, check network/proxy connectivity, then retry
`zylos runtime agy --yes`. API-key validation also requires `curl`.

For `AUTH_FAILED`, ask which authentication method the user prefers. Google
subscription login needs no secret pasted into chat and is recommended.

- **Option 1 — Gemini API key**: collect a new key; see
  [API keys and setup tokens](#api-keys-and-setup-tokens).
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

If the command returns `UPGRADE_IN_PROGRESS`, tell the user to wait for the Core upgrade to finish before switching. If the command reports that configuration was saved, restart the affected sessions after the upgrade finishes. Do not repeatedly retry while the upgrade remains in progress.
