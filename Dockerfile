# ────────────────────────────────────────────────────────────────────────────
# Zylos — Official Dockerfile
#
# Build:  docker build -t zylos .
# Run:    docker compose up -d   (see docker-compose.yml)
# Dev:    docker build --target dev -t zylos:dev .   (tests only, see below)
#
# The image supplies the runtime environment. Zylos and agent tools live in
# the persistent home volume and are installed when it is first used.
# ────────────────────────────────────────────────────────────────────────────

FROM node:24.24.0-slim AS product

LABEL org.opencontainers.image.source="https://github.com/zylos-ai/zylos-core"
LABEL org.opencontainers.image.description="Zylos — autonomous AI agent infrastructure"

# ── System packages ───────────────────────────────────────────────────────────
# The Node.js base image can lag behind Debian's glibc security updates, so
# take the current libc6 and libc-bin from the archive first. Not pinned: the
# security archive keeps only the newest version.
RUN apt-get update \
    && apt-get install -y --no-install-recommends --only-upgrade libc6 libc-bin \
    && apt-get install -y --no-install-recommends \
      git \
      curl \
      tmux \
      bash \
      ca-certificates \
      # Needed by some Claude Code operations
      procps \
      # ss for Dashboard host component peer checks
      iproute2 \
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

# ── Development/test image ────────────────────────────────────────────────────
# The product image plus a C compiler for native test fixtures and bubblewrap
# for sandbox tests. Published as `dev` and `dev-<sha>` for test runners.
FROM product AS dev
LABEL org.opencontainers.image.description="Zylos development/test image with a C compiler and bubblewrap (test runners only)"
USER root
RUN apt-get update && apt-get install -y --no-install-recommends \
      bubblewrap \
      gcc \
      libc6-dev \
    && rm -rf /var/lib/apt/lists/*
USER zylos

# ── Development/test image with runtime CLIs ──────────────────────────────────
FROM dev AS dev-llm
ARG CLAUDE_CODE_VERSION=2.1.357
ARG CODEX_VERSION=0.180.0
USER root
RUN export HOME=/tmp/llm-build npm_config_cache=/tmp/llm-build/npm-cache \
    && mkdir -p "$HOME" \
    && npm install -g --prefix /usr/local \
        "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
        "@openai/codex@${CODEX_VERSION}" \
    && claude_version="$(/usr/local/bin/claude --version)" \
    && test "${claude_version%% *}" = "$CLAUDE_CODE_VERSION" \
    && test "$(/usr/local/bin/codex --version)" = "codex-cli $CODEX_VERSION" \
    && rm -rf /tmp/llm-build
ENV DISABLE_AUTOUPDATER=1
USER zylos

# ── Default target ────────────────────────────────────────────────────────────
# Keep the product image as the last stage so a plain `docker build` and the
# release workflow never produce the development image.
FROM product
