# Docker Deployment

The Docker image provides Node.js, PM2, and system tools. A single named volume
mounted at `/home/zylos` stores Zylos, Claude Code, credentials, settings,
workspace data, and the saved PM2 process list.

## Install with Docker Compose

Download the Compose file and start the container.

```bash
mkdir zylos && cd zylos
curl -fsSLO https://raw.githubusercontent.com/zylos-ai/zylos-core/main/docker-compose.yml
docker compose up -d
```

With a fresh volume, PM2 waits for services. Run the host installer inside
the container and follow its prompts to configure authentication.

```bash
docker compose exec -it zylos bash /usr/local/lib/zylos/install.sh
```

You can pass the same installer flags you use on a host, such as
`--setup-token`. The installer starts the services and saves their PM2
process list in the home volume. Manage authentication and channel tokens
inside the container with the usual Zylos commands or by editing
`~/zylos/.env`.

The installer may report partial completion if configuring PM2 boot
startup requires `sudo`. You can ignore that specific warning in Docker.
On later starts, the container runs `pm2 resurrect --no-daemon` and restores
services from the saved process list.

## Install with Docker Run

```bash
docker run -d --name zylos \
  --init --restart unless-stopped \
  -p 3470:3470 \
  -v zylos-home:/home/zylos \
  ghcr.io/zylos-ai/zylos-core:latest

docker exec -it zylos bash /usr/local/lib/zylos/install.sh
```

## Open Dashboard

Open `http://localhost:3470/` to access Dashboard and the Origin conversation.
The interactive installer prints the Dashboard password once. To set a new
password, run the following command in your terminal. It prints the new
password once and signs out existing Dashboard sessions.

```bash
docker compose exec -it zylos zylos dashboard reset-password
```

Docker seeds the Dashboard listen address when it first mounts an empty
named home volume. If you bind-mount a host directory as the container's
home, set `"host": "0.0.0.0"` in
`~/zylos/components/dashboard/config.json` inside that home before installing.
Preserve any other settings already in the file.

## Upgrade and restart

Upgrade Zylos inside the running container, or ask your agent to upgrade
it. The installed version stays in the home volume across container
recreation.

```bash
docker compose exec zylos zylos upgrade --self
```

Pull a new image when the runtime environment changes, such as for a Node.js
security update. The highest stable release publishes a new `latest` image
when the Dockerfile or host installer changed since the previous stable
release.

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
**Project**, then use the container terminal to run the same installer.
