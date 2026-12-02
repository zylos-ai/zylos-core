# Docker Deployment

Zylos can be run inside a Docker container — useful for platforms like Synology NAS, VPS, or any environment where running the native install script is impractical.

## Prerequisites

- Docker 24+
- A Claude Code OAuth token or Anthropic API key (Claude runtime), **or** an OpenAI / Codex API key (Codex runtime)

## Quick Start

The `latest` image supplies Node.js, PM2, and system dependencies. On first
start, the host installer installs the latest stable Zylos into the persistent
home volume. Later starts use the version already installed in that volume.

### Option A: Docker Run (simplest)

```bash
docker run -d --name zylos \
  -e CLAUDE_CODE_OAUTH_TOKEN=YOUR_TOKEN_HERE \
  -p 3470:3470 \
  -v zylos-home:/home/zylos \
  ghcr.io/zylos-ai/zylos-core:latest
```

Open `http://localhost:3470/` to access Dashboard and its Origin conversation.

### Option B: Docker Compose (more config options)

```bash
mkdir zylos && cd zylos
curl -fsSLO https://raw.githubusercontent.com/zylos-ai/zylos-core/main/docker-compose.yml
```

Set your token and start:

```bash
export CLAUDE_CODE_OAUTH_TOKEN=YOUR_TOKEN_HERE
docker compose up -d
```

The compose file supports timezone, channel tokens (Telegram, Lark), and more — edit it or pass via environment variables.

### Dashboard Password

Container startup runs `zylos init --yes --quiet`. It generates a Dashboard
password when needed but never prints that password to startup output or
`docker logs`. After startup, run this directly in your terminal:

```bash
docker exec -it zylos zylos dashboard reset-password
```

The command generates a new password and displays it once in that terminal.
Save it privately. Reset enables authentication, clears existing browser/API
sessions (including remembered logins), and restarts a running Dashboard.
Outside Docker, use `zylos dashboard reset-password` on the host. Non-quiet
interactive init continues to display its newly generated password once.

### Talk to Your Agent

```bash
# Interactive CLI — the simplest way to chat
docker exec -it zylos zylos shell
```

Or open `http://localhost:3470/` and use the Origin conversation in Dashboard.

### Verify

```bash
# Check services
docker exec zylos pm2 status

# Follow logs
docker logs -f zylos
```

That's it. Zylos initialises its workspace on first boot and starts all services automatically.

## How It Works

On startup the entrypoint checks authentication and installs Zylos into
`~/.npm-global` if needed. It sets the Dashboard listen address and runs
`zylos init --yes --quiet` to prepare the workspace and start its services.
For the Claude runtime, init installs Claude Code into `~/.local` if it is
missing. The entrypoint writes channel settings to `.env`, starts any
ecosystem applications init did not register, and stays up while the PM2
daemon is alive. Stopping the container shuts down PM2.

## Architecture

```
docker container: zylos
├── PM2 services
│   ├── activity-monitor            ← starts and supervises the agent sessions
│   ├── c4-dispatcher               ← message routing bridge
│   ├── scheduler                   ← cron / heartbeat
│   ├── zylos-dashboard             ← Dashboard (port 3470)
│   ├── caddy (optional)            ← reverse proxy (port 8080)
│   └── channel adapters            ← telegram, lark, etc.
└── tmux sessions (started by activity-monitor)
    ├── zylos-group-origin          ← Origin: alerts, scheduled work, internal messages
    └── zylos-group-<group>         ← one per conversation (multi-session mode only)
```

`zylos session-mode` shows or switches the mode: multi-session (the default for a
new workspace) or single-session, where only Origin runs.

## Persistent Data

Compose mounts a single named volume, `zylos-home`, at `/home/zylos`.
It keeps the Zylos installation, workspace, Claude Code, runtime credentials
and settings, user tool configuration, and PM2 state across container
recreation. Back up this volume with credentials included in your backup
protections.

This layout starts with a fresh home volume. Existing two-volume Docker
deployments have no migration path to this image.

## Environment Variables

Set variables in `docker-compose.yml`, a `.env` file alongside `docker-compose.yml`, or via `export` before running `docker compose up`.

### Required (choose one auth method)

| Variable | Description |
|---|---|
| `CLAUDE_CODE_OAUTH_TOKEN` | Claude Code token (Pro/Max subscription) |
| `ANTHROPIC_API_KEY` | Anthropic API key (usage-based billing) |
| `OPENAI_API_KEY` | OpenAI API key (Codex runtime) |
| `CODEX_API_KEY` | Codex API key (Codex runtime) |

When `ZYLOS_RUNTIME` is not set and only `OPENAI_API_KEY` or `CODEX_API_KEY` is
present (no `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`), the container
selects the Codex runtime automatically. Otherwise the runtime comes from the
workspace configuration (Claude by default). Set `ZYLOS_RUNTIME` to choose
explicitly.

### Optional

| Variable | Default | Description |
|---|---|---|
| `TZ` | `UTC` | Timezone for scheduler (IANA format, e.g. `Asia/Singapore`) |
| `TELEGRAM_BOT_TOKEN` | — | Telegram channel token |
| `LARK_APP_ID` / `LARK_APP_SECRET` | — | Lark/Feishu app credentials |
| `DASHBOARD_PORT` | `3470` | Host port mapped to Dashboard's container port 3470 |
| `HTTP_PORT` | `8080` | Host port for Caddy proxy |

## Mounting Your Own `.env`

Instead of the `environment:` block in `docker-compose.yml`, you can mount a file:

```yaml
volumes:
  - ./zylos.env:/home/zylos/zylos/.env:ro
```

When a mounted `.env` is detected, the entrypoint skips `.env` generation and uses it directly.

## Synology NAS (DSM)

1. Open **Container Manager** → **Project** → **Create**
2. Upload `docker-compose.yml` and set environment variables in the GUI
3. Start the project

Or via SSH:
```bash
ssh admin@<nas-ip>
cd /volume1/docker/zylos
docker compose up -d
```

## Updating

Upgrade Zylos from inside the running container, or ask your agent to run the
upgrade. The installed version persists across container recreation.

```bash
docker exec -it zylos zylos upgrade --self
# Or with Compose
docker compose exec zylos zylos upgrade --self
```

Pull a new image when the runtime environment changes, such as a Node.js
security update. The highest stable Zylos release publishes a new `latest`
image when the Dockerfile, Docker support files, or host installer changed
since the previous stable release.

**Docker Compose**

```bash
docker compose pull
docker compose up -d
```

For Docker Run, pull the image, then recreate the container with the same
settings and `-v zylos-home:/home/zylos`.

The image stays on Node.js 24. Moving to a new Node.js major version requires
rebuilding native modules in the persistent volume.

## Troubleshooting

### Agent not starting

```bash
# Enter the Origin session (detach with Ctrl+B d)
docker exec -it zylos zylos attach

# Session status
docker exec zylos zylos status

# Check Claude auth
docker exec -it zylos claude auth status
```

### PM2 services not running

```bash
docker exec -it zylos pm2 status
docker exec -it zylos pm2 logs --lines 50
```

### Volume location on host

```bash
docker volume inspect zylos_zylos-home
```

