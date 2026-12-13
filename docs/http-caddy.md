# HTTP layer: Caddy setup

This page describes how `zylos init` sets up the Caddy web server for
maintainers and readers of the setup code (`cli/commands/init.js`). The
agent-facing commands for file sharing and troubleshooting are in the http
skill's `SKILL.md`.

## Setup during `zylos init`

Unless `--no-caddy` is given, `zylos init` sets up Caddy:

1. Prompts for a domain (or takes `--domain`) and stores the domain and
   protocol in `~/zylos/.zylos/config.json`. A local or private address uses
   plain HTTP on port 3800, which is also stored there.
2. Downloads the Caddy binary to `~/zylos/bin/caddy`.
3. Sets the port binding capability (`setcap`, one-time sudo) so Caddy can bind
   ports 80 and 443. This step is skipped for a local address on port 3800.
4. Generates `~/zylos/http/Caddyfile`.
5. Runs Caddy as the PM2 service `caddy` from the generated ecosystem
   configuration once both the binary and the Caddyfile exist.

When the binary, the Caddyfile and a configured domain already exist and no
`--domain` is given, init reports that Caddy is already configured and leaves
it unchanged.
