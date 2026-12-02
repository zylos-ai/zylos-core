# ────────────────────────────────────────────────────────────────────────────
# Zylos — Official Dockerfile
#
# Build:  docker build -t zylos .
# Run:    docker compose up -d   (see docker-compose.yml)
#
# The image supplies the runtime environment. Zylos and agent tools live in
# the persistent home volume and are installed when it is first used.
# ────────────────────────────────────────────────────────────────────────────

FROM node:24.23.0-slim

LABEL org.opencontainers.image.source="https://github.com/zylos-ai/zylos-core"
LABEL org.opencontainers.image.description="Zylos — autonomous AI agent infrastructure"

# ── System packages ───────────────────────────────────────────────────────────
RUN apt-get update && apt-get install -y --no-install-recommends \
      git \
      curl \
      tmux \
      bash \
      ca-certificates \
      # Needed by some Claude Code operations
      procps \
      # For `zylos doctor` network checks
      dnsutils \
    && rm -rf /var/lib/apt/lists/*

# ── Global npm tools ──────────────────────────────────────────────────────────
RUN npm install -g pm2@latest

# ── Create zylos user (non-root) ──────────────────────────────────────────────
RUN useradd -m -s /bin/bash zylos \
    && mkdir -p /home/zylos/.local/bin /home/zylos/.npm-global \
    && chown -R zylos:zylos /home/zylos
USER zylos
ENV HOME=/home/zylos
ENV NPM_CONFIG_PREFIX=/home/zylos/.npm-global
ENV PATH="/home/zylos/.npm-global/bin:/home/zylos/.local/bin:/usr/local/bin:${PATH}"

# Docker copies this bind address into a new named home volume. Zylos init
# still provisions the Dashboard password during installation.
WORKDIR /home/zylos
RUN umask 077 \
    && mkdir -p /home/zylos/zylos/components/dashboard \
    && printf '%s\n' '{"host": "0.0.0.0"}' > /home/zylos/zylos/components/dashboard/config.json

COPY --chmod=755 scripts/install.sh docker/start.sh /usr/local/lib/zylos/

# ── Ports ─────────────────────────────────────────────────────────────────────
# Dashboard (zylos-dashboard service, default 3470)
EXPOSE 3470
# Caddy / reverse proxy (optional, enabled via .env)
EXPOSE 8080

ENTRYPOINT ["/usr/local/lib/zylos/start.sh"]
