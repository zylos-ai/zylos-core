# Custom API endpoints

How `zylos init` and `zylos runtime` choose, verify and save Claude and Codex credentials for a custom API endpoint. Flags and environment variables are listed in the [README](../README.md#quick-start) under non-interactive install.

Choose the Claude credential type required by your provider: `--api-key` writes
`ANTHROPIC_API_KEY` and uses `x-api-key`; `--auth-token` writes
`ANTHROPIC_AUTH_TOKEN` and uses `Authorization: Bearer`. These options and
`--setup-token` are mutually exclusive. Only an explicit `--api-key` or
`--auth-token` flag replaces an existing Claude login. If Claude is already
authenticated (including when `.env` already contains Claude credentials), `--setup-token` retains the existing login without re-verifying
or saving the supplied token. Without an explicit API-key or Bearer flag,
credential environment variables are also ignored, even when both API-key and
Bearer variables are set. When authentication is needed, `--setup-token`
continues through the existing save-and-verify flow. Environment input keeps
its existing OAuth-token priority; without an OAuth token, setting both
`ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` is an error. Interactive init
asks which header to use for a custom Claude endpoint; it does not try both.
Only when an API credential will actually be verified does init look up its
base URL: CLI flag > environment > saved `~/zylos/.env` > native Claude settings
or Codex config. An unreadable or invalid selected saved address produces a
generic error before verification instead of falling back to the official
address. Existing-login and subscription/setup-token paths do not parse saved
endpoint files just to re-run init.

```bash
# Bearer-authenticated Anthropic-compatible endpoint; placeholders only.
ANTHROPIC_BASE_URL=https://relay.example.com \
ANTHROPIC_AUTH_TOKEN=... zylos init -y --runtime claude

# The x-api-key form is separate; do not set both credential variables.
ANTHROPIC_BASE_URL=https://relay.example.com \
ANTHROPIC_API_KEY=... zylos init -y --runtime claude
```

The `sk-ant-` format check remains for the `api.anthropic.com` hostname and is
not applied to other hosts. Credentials are saved in the instance credential directory under `~/zylos/.zylos/credentials`; the selected address is stored with the credential. Existing `.env` and native runtime files remain the built-in login. Zylos leaves `~/.claude/settings.json`
unchanged, but Claude Code applies that file's `env` values over the environment
Zylos passes; when a key there would override a Zylos value, Zylos names the key,
so remove stale credential keys there yourself. Subscription login remains available through the existing
setup-token and OAuth paths. Prefer environment variables on shared machines,
because credential flags are visible in process listings.
If credential or base-URL persistence fails, init stops with an error before
starting services; `~/.claude.json` (key approval) or Codex's own configuration
may already have changed. A credential
that contains non-printable or non-ASCII characters, or cannot be represented
losslessly in `.env`, fails generically before any credential store is changed.
The shared writers also make `zylos runtime claude --save-apikey` and
`--save-setup-token` remove competing Claude credential variables.
`zylos runtime ... --save-base-url` now rejects addresses containing userinfo,
query strings, or fragments, as init does.

Verification sends one GET request with the selected authentication header
and follows no redirects. Claude appends `/v1/models` to its base URL and sends
the `anthropic-version` header. Supply a root or path prefix such as
`https://relay.example.com/anthropic`, without a trailing `/v1` unless your
provider requires it. Codex appends `/models` to its base URL; its
default is `https://api.openai.com/v1`, and a compatible custom base commonly
ends in `/v1`. Codex credential-directory entries use Bearer authentication and keep the key in the credential entry. Existing `~/.codex/auth.json` remains the built-in login.
When initializing Claude, an explicit `--codex-base-url` still updates only the
Codex endpoint; an ambient `OPENAI_API_KEY` does not suppress this update or
cause Codex authentication.

A 2xx response verifies the credential, and 401 or 403 rejects it. Other HTTP
responses (including 404 when a relay lacks the models endpoint), network
failures, and timeouts leave verification inconclusive. Init warns and saves
the supplied credential so the runtime can report the actual endpoint behavior.
