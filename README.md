# Grace

Self-hosted lossless music server, offline-first PWA, native Android client (`me.c137.grace`), and E2EE personal music relay.

This repository mirrors `projects/grace/` publicly at `rad:zmNhq38RYUUsUqgjfDDDwCDFteCN` on Radicle and [`danielphan2003/grace`](https://github.com/danielphan2003/grace) on GitHub (read-only code mirror; Pull Requests, Actions, Projects, Wiki, and Discussions are disabled; use Issues for bug reports).

## Quick start

### Binary release (`curl` install)

Installs the standalone Bun AOT binary (`~/.local/bin/grace`) and bundled PWA assets (`~/.local/share/grace/web`):

```sh
curl -fsSL https://raw.githubusercontent.com/danielphan2003/grace/main/install.sh | sh
```

Start a personal desktop node with background service management (`systemd --user` on Linux, `launchd` on macOS) and an optional outbound E2EE relay link:

```sh
grace up --music-dir ~/Music --connect
grace pair
```

Or run directly in the foreground:

```sh
GRACE_MUSIC_DIR=~/Music GRACE_DB_PATH=~/.local/share/grace/grace.sqlite GRACE_DEV_USER=admin grace serve
```

### Docker (`dcr.c-137.me/grace`)

Run the published multi-architecture container image with persistent `/data` storage and read-only `/music`:

```sh
docker run -d \
  --name grace \
  --restart unless-stopped \
  -p 3880:3880 \
  -v grace-data:/data \
  -v "$HOME/Music:/music:ro" \
  dcr.c-137.me/grace:latest
```

Mint a device pairing code inside the running container:

```sh
docker exec -it grace grace pair --data-dir /data --origin http://localhost:3880
```

## Build from source

Requires Node `>= 26`, `pnpm@12.24.0`, and Bun `1.5.0`:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm check
pnpm build:web
pnpm build:server
```

Build the container image locally:

```sh
docker build -t dcr.c-137.me/grace:latest .
```

## Agent skills

Agent skills for deploying and operating Grace live in [`skills/`](skills):

- [`skills/grace-docker`](skills/grace-docker/SKILL.md): Build, push to `dcr.c-137.me`, deploy, pair, and troubleshoot Grace containers.
- [`skills/grace-cli`](skills/grace-cli/SKILL.md): Install prebuilt Grace CLI binary releases via `curl` and run foreground, background service, relay, and pairing workflows.

## License

[AGPL-3.0-only](LICENSE)
