# Docker Deployment

The Docker image provides Node.js, PM2, and system tools. A single named volume
mounted at `/home/zylos` stores Zylos, Claude Code, credentials, settings,
workspace data, and the saved PM2 process list.

## Start with Docker Compose

Download the Compose file and start the container.

```bash
mkdir zylos && cd zylos
curl -fsSLO https://raw.githubusercontent.com/zylos-ai/zylos-core/main/docker-compose.yml
docker compose up -d
docker compose logs -f
```

On an empty volume the container automatically installs the latest stable
Zylos. Allow about a minute for the first start and follow the logs for
progress. If installation cannot save the PM2 process list, for example when
the network is unavailable, the container exits and Docker retries it.

You can supply either `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` for
first-time setup. Installation also works with both variables empty. To
configure authentication later, run:

```bash
docker compose exec -it zylos zylos init
```

Once installed, manage authentication and channel tokens inside the container.
Later starts restore the saved PM2 list without importing Compose tokens into
the workspace. Tokens left in the container environment can still take
precedence over a saved login when you run Claude Code. After setup, you can
clear both Compose variables and recreate the container with
`docker compose up -d` to remove them from new container shells. PM2 records
the first-install values in its saved service list, so restored services
still inherit those values. By default, Claude sessions launched by Zylos use
credentials from `~/zylos/.env` and are unaffected by the saved PM2 values.
[Claude Code authentication precedence](https://code.claude.com/docs/en/authentication#authentication-precedence)

Setup may report partial completion if configuring PM2 boot startup requires
`sudo`. Once PM2 has saved the service list, Docker restores those services
on later starts.

## Start with Docker Run

```bash
docker run -d --name zylos \
  --init --restart unless-stopped \
  -p 3470:3470 \
  -v zylos-home:/home/zylos \
  ghcr.io/zylos-ai/zylos-core:latest

docker logs -f zylos
```

For optional first-time authentication, add `-e CLAUDE_CODE_OAUTH_TOKEN`
or `-e ANTHROPIC_API_KEY` before the image name to pass a variable from your
shell.

## Use an outbound proxy

If the host needs a proxy to reach the internet, pass the proxy settings to
the container before its first start. The installer uses curl, npm, and Git,
which read these environment variables. Add the following to the existing
`zylos` service, keeping its other settings:

```yaml
services:
  zylos:
    extra_hosts:
      - "host.docker.internal:host-gateway"
    environment:
      HTTP_PROXY: "http://host.docker.internal:7890"
      HTTPS_PROXY: "http://host.docker.internal:7890"
      http_proxy: "http://host.docker.internal:7890"
      https_proxy: "http://host.docker.internal:7890"
      NO_PROXY: "127.0.0.1,localhost"
```

For Docker Run, pass the same variables with `-e`.

```bash
proxy_url=http://host.docker.internal:7890
docker run -d --name zylos --init --restart unless-stopped -p 3470:3470 -v zylos-home:/home/zylos --add-host=host.docker.internal:host-gateway -e HTTP_PROXY="$proxy_url" -e HTTPS_PROXY="$proxy_url" -e http_proxy="$proxy_url" -e https_proxy="$proxy_url" -e NO_PROXY=127.0.0.1,localhost ghcr.io/zylos-ai/zylos-core:latest
```

Docker can also inject proxy settings into new containers from the `proxies`
section of `~/.docker/config.json`.
[Docker CLI proxy configuration](https://docs.docker.com/engine/cli/proxy/)

Use a proxy address reachable from the container. Inside the container,
`127.0.0.1` refers to the container itself, so a proxy listening only on the
host's loopback address is unreachable at that address. Configure the proxy
to listen on a host Docker bridge address (for example, `172.17.0.1`) or a
reachable LAN address. On Linux, the `host-gateway` mapping in the examples
lets you use `host.docker.internal` for the Docker host. The proxy still needs
to accept connections on the address that name resolves to.

## Open Dashboard

Open `http://localhost:3470/` to access Dashboard and the Origin conversation.
Quiet installation keeps the password out of container logs. Set a password
from your terminal with the following command. It prints the new password
once and signs out existing Dashboard sessions.

```bash
docker compose exec -it zylos zylos dashboard reset-password
```

Docker seeds the Dashboard listen address when it first mounts an empty
named home volume. If you bind-mount a host directory as the container's
home, set `"host": "0.0.0.0"` in
`~/zylos/components/dashboard/config.json` in that home before starting the
container. Preserve any other settings already in the file.

## Upgrade and restart

Upgrade Zylos inside the running container, or ask your agent to upgrade
it. The installed version stays in the home volume across container
recreation.

```bash
docker compose exec zylos zylos upgrade --self
```

Pull a new image when the runtime environment changes, such as for a Node.js
security update. The highest stable release publishes a new `latest` image
when the Dockerfile, container startup script, or host installer changed
since the previous stable release.

```bash
docker compose pull
docker compose up -d
```

For Docker Run, recreate the container from the new image with the same
settings and home volume. Both restart and recreation restore services
from the saved process list. This layout starts with a fresh home volume.
Existing two-volume Docker deployments have no migration path to this image.

The image stays on Node.js 24. Moving to a new Node.js major version requires
rebuilding native modules in the persistent volume. Avoid `pm2 kill` and
`pm2 update` inside the container. Stopping the PM2 daemon exits the
container, and Docker's restart policy starts it again.

## Check services

```bash
docker compose exec zylos pm2 status
docker compose logs -f
```

On Synology NAS, import the Compose file with **Container Manager** →
**Project**, then follow the container logs until setup finishes.

## Development and test image

`ghcr.io/zylos-ai/zylos-core:dev` is the same image plus a C compiler, for
test runners whose integration tests compile small native fixtures. Do not
deploy it. It is built from the `dev` stage of the same Dockerfile
(`docker build --target dev .`) and published after each `latest` image, or
on demand from `main` with the Docker Publish workflow's manual run. Each
publish also carries a per-commit `dev-<commit>` tag; pin runners to the
digest shown in the workflow run summary. The release gate looks at the whole
`Dockerfile`, so a change to the `dev` stage alone also makes the next stable
tag that passes the gate republish `latest`.

`ghcr.io/zylos-ai/zylos-core:dev-llm` adds pinned versions of Claude Code and
Codex for test jobs that exercise those CLIs. Use this image only for tests.
Jobs supply any required gateway URL and credentials at runtime through the
job environment and secrets. Docker Publish builds it after `dev` and records
its digest in the run summary. Pin jobs to that digest because publishing the
same commit again can overwrite the `dev-llm-<sha>` tag.
