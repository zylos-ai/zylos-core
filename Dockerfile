# ────────────────────────────────────────────────────────────────────────────
# Zylos — Official Dockerfile
#
# Build:  docker build -t zylos .
# Run:    docker compose up -d   (see docker-compose.yml)
#
# The image supplies the runtime environment. Zylos and agent tools live in
# the persistent home volume and are installed on first start.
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

# ── Entrypoint and installer ────────────────────────────────────────────────
WORKDIR /home/zylos
COPY --chmod=755 docker/entrypoint.sh /usr/local/lib/zylos/entrypoint.sh
COPY scripts/install.sh docker/dashboard-host.mjs /usr/local/lib/zylos/

# ── Ports ─────────────────────────────────────────────────────────────────────
# Dashboard (zylos-dashboard service, default 3470)
EXPOSE 3470
# Caddy / reverse proxy (optional, enabled via .env)
EXPOSE 8080

# Healthcheck is defined in docker-compose.yml (start_period=600s for slow init).
# No HEALTHCHECK here to avoid a conflicting override.

ENTRYPOINT ["/usr/local/lib/zylos/entrypoint.sh"]
