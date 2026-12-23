---
name: grace-cli
description: >-
  Use to install Grace CLI via curl binary release, manage its background service (systemd or launchd), run a personal music node or E2EE relay, and pair devices.
license: AGPL-3.0-only
compatibility: Supports Linux (x86_64, arm64) and macOS (arm64) for prebuilt releases; requires curl and tar (plus systemd --user or launchd for background service mode).
metadata:
  harness: [claude, codex, opencode, antigravity]
  platform: [linux, darwin]
  requires: "curl, tar"
---

# Grace CLI binary install and operations

Installs the standalone compiled Grace binary (`grace`) plus bundled PWA assets from GitHub Releases (`danielphan2003/grace`), configures foreground or user-service modes, connects outbound E2EE relays, and pairs Web or Android (`me.c137.grace`) clients.

## Install via `curl`

Run the POSIX installer script (verifies `SHA256SUMS`, installs `bin/grace` to `~/.local/bin/grace` and PWA files to `~/.local/share/grace/web`):

```sh
curl -fsSL https://raw.githubusercontent.com/danielphan2003/grace/main/install.sh | sh
```

Override version or install path:

```sh
# Pin a release tag:
curl -fsSL https://raw.githubusercontent.com/danielphan2003/grace/main/install.sh | sh -s -- --version v0.1.0

# Custom prefix (installs <prefix>/bin/grace and <prefix>/share/grace/web):
curl -fsSL https://raw.githubusercontent.com/danielphan2003/grace/main/install.sh | sh -s -- --prefix /usr/local
```

Verify installation:

```sh
grace --version
grace help
```

Note: `grace` resolves bundled PWA assets automatically from `../share/grace/web` (or `./web` beside the binary), so `~/.local/bin/grace` serves the web UI without needing `GRACE_WEB_DIST_DIR`. Install `ffmpeg` on `PATH` for audio transcoding and embedded cover extraction.

## Mode 1: Personal node and background service (`grace up`)

Best for workstations, laptops, or home servers running as your user account (`systemd --user` on Linux, `launchd` LaunchAgent on macOS). Saves config to `~/.local/share/grace/config.json` (mode `0600`) and node key material to `relay-key.json` (`0600`).

```sh
# Configure ~/Music, install + start user service, connect outbound E2EE relay, and print pairing links:
grace up --music-dir ~/Music --connect

# LAN-reachable direct listener without outbound relay:
grace up --music-dir ~/Music --lan --port 3881

# Custom node display name and owner user:
grace up --music-dir ~/Music --name "Studio Mac" --user alice --connect
```

Manage the user service afterward:

```sh
grace status
grace service status
grace service restart
grace service stop
grace service start
grace service uninstall
```

## Mode 2: Foreground server mode (`grace serve`)

1. **Node-config foreground mode** (when flags are passed or `~/.local/share/grace/config.json` exists):

```sh
grace serve --music-dir ~/Music --data-dir ~/.local/share/grace --host 127.0.0.1 --port 3881 --pair
```

2. **Environment-driven server mode** (no CLI flags, when `GRACE_DB_PATH`, `GRACE_MUSIC_DIR`, `GRACE_UNIX_SOCKET`, or `GRACE_RELAY_ENABLED` is set, or no `config.json` exists yet):

```sh
GRACE_HOST=127.0.0.1 \
GRACE_PORT=3880 \
GRACE_DB_PATH="$HOME/.local/share/grace/grace.sqlite" \
GRACE_MUSIC_DIR="$HOME/Music" \
GRACE_SCAN_ON_START=true \
grace serve
```

3. **Standalone E2EE relay server** (forwards end-to-end encrypted ChaCha20-Poly1305 frames without holding decryption keys or scanning local audio):

```sh
grace relay --host 0.0.0.0 --port 3880
```

## Outbound E2EE relay and device pairing

Connect or inspect outbound relay status:

```sh
# Link to the default relay (https://grace.c-137.me) or a self-hosted relay URL:
grace connect
grace connect https://relay.example.com

# Check live relay reachability, node ID, and key fingerprint:
grace connect status

# Disable outbound relay while preserving the node identity key:
grace connect unlink
```

Pair Web PWA or Android (`me.c137.grace`) clients against your local database (`--data-dir` defaults to `~/.local/share/grace`):

```sh
# Print a 5-minute single-use code, Web (#pair=...) link, and Mobile (grace://pair?...) link:
grace pair --origin https://grace.c-137.me

# Approve a 6-character Quick Connect code shown in a client UI:
grace approve ABC-123

# Mint a persistent grc_* Bearer token:
grace token create --label "Laptop"
```

Pass `--data-dir <DIR>` when operating on a non-default database directory or a server-mode SQLite file, or set `GRACE_DB_PATH` explicitly.

## Verify and upgrade

Check server health and service state:

```sh
grace status
curl -fsS http://127.0.0.1:3881/api/health
```

Upgrade to the latest release in place:

```sh
curl -fsSL https://raw.githubusercontent.com/danielphan2003/grace/main/install.sh | sh
grace service restart   # if running as a background service
```
