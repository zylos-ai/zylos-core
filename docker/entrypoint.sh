#!/usr/bin/env bash
# ────────────────────────────────────────────────────────────────────────────
# Zylos Docker Entrypoint
#
# Installs Zylos into the home volume on first start, then runs init and
# supervises the PM2 daemon from PID 1.
# ────────────────────────────────────────────────────────────────────────────
set -euo pipefail

ZYLOS_DIR="${HOME}/zylos"
ENV_FILE="${ZYLOS_DIR}/.env"
ECOSYSTEM="${ZYLOS_DIR}/pm2/ecosystem.config.cjs"
IMAGE_SCRIPTS="$(dirname -- "${BASH_SOURCE[0]}")"
PM2_STATE_DIR="${PM2_HOME:-${HOME}/.pm2}"

# ── Colour helpers ────────────────────────────────────────────────────────────
info()  { echo -e "\033[0;36m[zylos]\033[0m $*"; }
ok()    { echo -e "\033[0;32m[zylos]\033[0m ✓ $*"; }
warn()  { echo -e "\033[1;33m[zylos]\033[0m $*"; }
error() { echo -e "\033[0;31m[zylos]\033[0m $*" >&2; }
step()  { echo -e "\033[0;36m[zylos]\033[0m ── Step $1/$TOTAL_STEPS: $2"; }

TOTAL_STEPS=3

# Read the container's live daemon without invoking PM2, whose CLI can
# start a new daemon. A PID left in the volume can identify another process.
pm2_daemon_pid() {
  local pid title
  { pid="$(< "${PM2_STATE_DIR}/pm2.pid")"; } 2>/dev/null || return 1
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  { IFS= read -r -d '' title < "/proc/${pid}/cmdline"; } 2>/dev/null || return 1
  [[ "$title" == "PM2 v"*": God Daemon (${PM2_STATE_DIR})" ]] || return 1
  printf '%s\n' "$pid"
}

cleanup() {
  info "Shutting down..."
  if pm2_daemon_pid >/dev/null; then
    pm2 kill 2>/dev/null || true
  fi
  exit 0
}
trap cleanup SIGTERM SIGINT

# ── Step 1: Validate auth ─────────────────────────────────────────────────────
step 1 "Checking authentication..."
# Accept Anthropic credentials (Claude runtime) OR OpenAI/Codex credentials (Codex runtime).
if [ -z "${ANTHROPIC_API_KEY:-}" ] && [ -z "${CLAUDE_CODE_OAUTH_TOKEN:-}" ] && \
   [ -z "${OPENAI_API_KEY:-}" ] && [ -z "${CODEX_API_KEY:-}" ]; then
  # Check mounted .env as fallback
  if ! grep -qE '^(ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN|OPENAI_API_KEY|CODEX_API_KEY)=' "${ENV_FILE}" 2>/dev/null; then
    error "No auth configured. Set ANTHROPIC_API_KEY / CLAUDE_CODE_OAUTH_TOKEN (Claude) or OPENAI_API_KEY / CODEX_API_KEY (Codex)."
    exit 1
  fi
fi
ok "Authentication configured"

# ── Step 2: Workspace initialisation via zylos init ───────────────────────────
# zylos init handles: directory structure, .env creation from template,
# auth credential storage, timezone config and PM2 ecosystem.
# It uses upsert semantics — safe to re-run (won't overwrite existing values).
# Runs every startup (no marker) so template files stay in sync after image upgrades.
step 2 "Initializing workspace..."

if ! command -v zylos >/dev/null; then
  info "Installing the latest stable Zylos into the home volume..."
  if ! bash "${IMAGE_SCRIPTS}/install.sh" --no-init --yes || ! command -v zylos >/dev/null; then
    error "Zylos installation failed. Check the installer output and restart the container to retry."
    exit 1
  fi
fi
info "Zylos $(zylos --version)"

if ! pm2_daemon_pid >/dev/null; then
  rm -f -- "${PM2_STATE_DIR}/pm2.pid" "${PM2_STATE_DIR}/rpc.sock" "${PM2_STATE_DIR}/pub.sock"
fi

# Init can start Dashboard immediately. Set the listen address before it reads
# the config, so publishing the port does not require a second service start.
if ! node "${IMAGE_SCRIPTS}/dashboard-host.mjs" "${ZYLOS_DIR}/components/dashboard/config.json"; then
  warn "Dashboard host not set; it may be reachable only inside the container."
fi

# Resolve auth token — auto-detect type regardless of which env var it's in
AUTH_TOKEN="${CLAUDE_CODE_OAUTH_TOKEN:-${ANTHROPIC_API_KEY:-}}"
AUTH_FLAG=""
if [ -n "${AUTH_TOKEN}" ]; then
  if [[ "${AUTH_TOKEN}" == sk-ant-oat* ]]; then
    AUTH_FLAG="--setup-token ${AUTH_TOKEN}"
  else
    AUTH_FLAG="--api-key ${AUTH_TOKEN}"
  fi
fi

# Detect runtime — if only Codex credentials are present (no Claude creds), default to codex.
# ZYLOS_RUNTIME env var always wins when explicitly set.
RUNTIME_FLAG=""
if [ -z "${ZYLOS_RUNTIME:-}" ]; then
  HAS_CLAUDE_AUTH=false
  HAS_CODEX_AUTH=false
  [ -n "${ANTHROPIC_API_KEY:-}" ] || [ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ] && HAS_CLAUDE_AUTH=true
  [ -n "${OPENAI_API_KEY:-}" ] || [ -n "${CODEX_API_KEY:-}" ] && HAS_CODEX_AUTH=true
  if [ "${HAS_CODEX_AUTH}" = true ] && [ "${HAS_CLAUDE_AUTH}" = false ]; then
    RUNTIME_FLAG="--runtime codex"
  fi
fi

# Build init flags
INIT_ARGS="--yes --quiet"
[ -n "${TZ:-}" ] && INIT_ARGS="${INIT_ARGS} --timezone ${TZ}"
[ -n "${AUTH_FLAG}" ] && INIT_ARGS="${INIT_ARGS} ${AUTH_FLAG}"
[ -n "${RUNTIME_FLAG}" ] && INIT_ARGS="${INIT_ARGS} ${RUNTIME_FLAG}"

# shellcheck disable=SC2086
if ! zylos init ${INIT_ARGS}; then
  warn "zylos init exited with errors (may be partial). Check logs."
fi

ok "Workspace ready"

# ── Pass through channel env vars to .env ─────────────────────────────────────
# zylos init doesn't write channel tokens — those come from component installs.
# In Docker, we pass them via environment and append to .env here (upsert).
upsert_env() {
  local key="$1" value="$2"
  [ -z "${value}" ] && return
  # .env holds tokens: create it owner-only if zylos init did not.
  [ -e "${ENV_FILE}" ] || (umask 077; : > "${ENV_FILE}")
  if grep -q "^${key}=" "${ENV_FILE}" 2>/dev/null; then
    # Update existing value — env vars from docker-compose take precedence
    sed -i "s|^${key}=.*|${key}=${value}|" "${ENV_FILE}" 2>/dev/null || true
  else
    echo "${key}=${value}" >> "${ENV_FILE}" 2>/dev/null || true
  fi
}

upsert_env "TELEGRAM_BOT_TOKEN" "${TELEGRAM_BOT_TOKEN:-}"
upsert_env "LARK_APP_ID" "${LARK_APP_ID:-}"
upsert_env "LARK_APP_SECRET" "${LARK_APP_SECRET:-}"
upsert_env "CODEX_BYPASS_PERMISSIONS" "${CODEX_BYPASS_PERMISSIONS:-true}"
# Codex API credentials — persist to .env so runtime processes that read them
# there can find them on subsequent restarts without relying on Docker's
# environment re-injection.
upsert_env "OPENAI_API_KEY" "${OPENAI_API_KEY:-}"
upsert_env "CODEX_API_KEY" "${CODEX_API_KEY:-}"

# Save current PATH so PM2 services can find claude and node
upsert_env "SYSTEM_PATH" "${PATH}"

# ── Step 3: Start any apps that init did not register ─────────────────────────
step 3 "Checking services..."
if [ ! -f "$ECOSYSTEM" ]; then
  error "Zylos init did not generate the PM2 ecosystem. Check the initialization output."
  exit 1
fi

registered='[]'
if pm2_daemon_pid >/dev/null; then
  registered="$(pm2 jlist)"
fi
missing="$(node --input-type=commonjs -e '
  const fs = require("node:fs");
  const { apps } = require(process.argv[1]);
  const registered = new Set(JSON.parse(fs.readFileSync(0, "utf8")).map(app => app.name));
  const missing = apps.filter(app => !registered.has(app.name)).map(app => app.name);
  process.stdout.write(missing.join(","));
' "$ECOSYSTEM" <<< "$registered")"
if [ -n "$missing" ]; then
  pm2 start "$ECOSYSTEM" --only "$missing"
  pm2 save
fi
if ! PM2_PID="$(pm2_daemon_pid)"; then
  error "PM2 daemon did not start."
  exit 1
fi

# ── All done ──────────────────────────────────────────────────────────────────
echo ""
info "=========================================="
ok "Zylos is ready!"
info "=========================================="
echo ""
info "Dashboard: http://localhost:${DASHBOARD_PORT:-3470}/"
info "Set or reset the password: docker exec -it <container> zylos dashboard reset-password"
info "Use 'docker exec -it <container> zylos attach' to enter the agent session."
info "Use 'docker exec <container> pm2 list' to check services."
info "Monitoring PM2..."
while [[ "$(pm2_daemon_pid)" == "$PM2_PID" ]]; do
  sleep 1
done
error "PM2 daemon exited unexpectedly."
exit 1
