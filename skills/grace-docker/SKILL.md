---
name: grace-docker
description: >-
  Use to build, push to dcr.c-137.me, deploy, configure, pair, or troubleshoot the Grace music server and CLI via Docker or Podman.
license: AGPL-3.0-only
compatibility: Needs Docker (or Podman) with network access to dcr.c-137.me to pull/push images, plus persistent host directories for /data and /music.
metadata:
  harness: [claude, codex, opencode, antigravity]
  platform: [linux, darwin]
  requires: "docker or podman"
---

# Grace on Docker (`dcr.c-137.me/grace`)

Deploys and operates the Grace lossless music server, bundled PWA, and CLI inside containers backed by the `dcr.c-137.me` OCI registry (anonymous Bearer tokens allow unauthenticated `pull`; pushes require registry login).

## Pull and run standalone server

The runtime image runs as UID/GID `1000` (`grace`), exposes TCP `3880`, bundles `ffmpeg` and the PWA under `/usr/local/share/grace/web`, and defaults to `ENTRYPOINT ["/usr/local/bin/grace"]` with `CMD ["serve"]`.

```sh
docker run -d \
  --name grace \
  --restart unless-stopped \
  -p 3880:3880 \
  -v grace-data:/data \
  -v "$HOME/Music:/music:ro" \
  dcr.c-137.me/grace:latest
```

Wait for health before pairing:

```sh
curl -fsS http://127.0.0.1:3880/api/health
```

Key container environment defaults (already set in the image; override with `-e`):

- `GRACE_HOST=0.0.0.0`, `GRACE_PORT=3880`
- `GRACE_DB_PATH=/data/grace.sqlite`, `GRACE_DATA_DIR=/data`, `GRACE_MUSIC_DIR=/music`
- `GRACE_WEB_DIST_DIR=/usr/local/share/grace/web`
- `GRACE_SCAN_ON_START=true`, `GRACE_SCAN_INTERVAL_SEC=900`, `GRACE_WATCH_MUSIC_DIR=true`
- Optional public deployment settings:
  - `GRACE_PUBLIC_ORIGIN=https://music.example.com` (used in `grace pair` links)
  - `GRACE_RELAY_ENABLED=true` (enables the built-in zero-plaintext `/api/relay/*` endpoint)
  - `GRACE_ENVIRONMENT_NAME="Home Server"`
  - `GRACE_DEV_USER=admin` for trusted localhost-only setups only; never set `GRACE_DEV_USER` when exposed beyond localhost or a private VPN.

If bind-mounting a host directory to `/data` (instead of a named volume), ensure UID/GID `1000` owns it so SQLite WAL creation succeeds (on rootless Podman, also pass `--userns=keep-id`, and `:Z` on SELinux hosts):

```sh
mkdir -p ./grace-data && chown 1000:1000 ./grace-data
# Rootless Podman on SELinux (Fedora/RHEL):
podman run -d --name grace --userns=keep-id -p 3880:3880 -v ./grace-data:/data:Z -v "$HOME/Music:/music:ro,Z" dcr.c-137.me/grace:latest
```

## Docker Compose template

```yaml
services:
  grace:
    image: dcr.c-137.me/grace:latest
    container_name: grace
    restart: unless-stopped
    ports:
      - "127.0.0.1:3880:3880"
    environment:
      GRACE_PUBLIC_ORIGIN: "https://grace.example.com"
      GRACE_ENVIRONMENT_NAME: "Grace"
      GRACE_RELAY_ENABLED: "false"
      TZ: "UTC"
    volumes:
      - ./data:/data
      - /path/to/music:/music:ro
```

## Containerized E2EE relay node or standalone relay

1. Run a containerized personal node behind NAT connected outbound to an upstream E2EE relay (keeps `relay-key.json` and `grace.sqlite` in `/data`):

```sh
docker run -d \
  --name grace-node \
  --restart unless-stopped \
  -p 127.0.0.1:3880:3880 \
  -v grace-data:/data \
  -v "$HOME/Music:/music:ro" \
  dcr.c-137.me/grace:latest \
  serve --music-dir /music --data-dir /data --host 0.0.0.0 --port 3880 --connect --pair
```

Inspect `docker logs grace-node` for the Web (`#pair=`) and Mobile (`grace://pair`) pairing URLs and key fingerprint.

2. Run a standalone zero-plaintext relay (no music directory needed):

```sh
docker run -d \
  --name grace-relay \
  --restart unless-stopped \
  -p 3880:3880 \
  -v grace-relay-data:/data \
  dcr.c-137.me/grace:latest \
  relay --host 0.0.0.0 --port 3880
```

## Pair devices and mint tokens

Run CLI commands inside the running container against `/data/grace.sqlite` (always pass `--data-dir /data` when pairing):

```sh
# 5-minute single-use pairing code and QR/web links:
docker exec -it grace grace pair --data-dir /data --user admin --origin https://grace.example.com

# Approve a 6-character Quick Connect code shown in Web or Android:
docker exec -it grace grace approve ABC-123 --data-dir /data --user admin

# Mint a persistent grc_* Bearer token directly:
docker exec -it grace grace token create --data-dir /data --user admin --label "Phone"
```

## Build and push to `dcr.c-137.me` (maintainers)

From the root of the Grace repository:

1. Check registry availability (`401` with Bearer auth challenge, `200` on anonymous pull token endpoint):

```sh
curl -sS -D - -o /dev/null https://dcr.c-137.me/v2/
curl -fsS "https://dcr.c-137.me/auth/token?service=dcr.c-137.me&scope=repository:grace:pull" >/dev/null
```

2. Log in via `--password-stdin` so credentials stay out of shell history and transcripts:

```sh
# Example using a password file or credential manager:
docker login dcr.c-137.me -u <push-user> --password-stdin < /path/to/password-file
```

3. Build and push multi-arch (`linux/amd64`, `linux/arm64`) with Docker Buildx, or build/push the host architecture with Podman:

```sh
# Docker Buildx multi-arch:
docker buildx build \
  --platform linux/amd64,linux/arm64 \
  -t dcr.c-137.me/grace:latest \
  -t dcr.c-137.me/grace:v0.2.0 \
  --push .

# Single-arch Docker / Podman:
podman build -t dcr.c-137.me/grace:latest .
podman push dcr.c-137.me/grace:latest
```

## Upgrade and troubleshoot

```sh
docker pull dcr.c-137.me/grace:latest
docker stop grace && docker rm grace
# Re-run with the same -v /data and -v /music mounts
docker logs -n 100 grace
```

- **Permission denied opening `/data/grace.sqlite`:** Ensure host bind mount is owned by UID/GID `1000` (`chown 1000:1000 <dir>`).
- **`/` returns 404 JSON:** Confirm `GRACE_WEB_DIST_DIR=/usr/local/share/grace/web` exists inside the container (`docker exec grace ls /usr/local/share/grace/web/index.html`).
- **`401 Unauthorized` pushing to `dcr.c-137.me`:** Anonymous tokens only allow `pull`; run `docker login dcr.c-137.me` first.
