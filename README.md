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

## Cover optimization

Library scans store new canonical cover bytes immediately and optimize them to WebP in the background. The default background batch is 8 covers every 2 seconds while work is pending, polling every 30 seconds when idle.

- `GRACE_DEFER_COVER_OPTIMIZATION=false` optimizes new canonical covers synchronously during scan instead of deferring them.
- `GRACE_COVER_OPTIMIZATION_DISABLED=true` disables canonical cover optimization completely. Raw covers remain readable, pending rows stay queued without retry churn, and optimization resumes after the switch is turned off.
- `GRACE_COVER_OPTIMIZATION_BATCH_SIZE` overrides the background batch size (default 8, clamped from 1 to 64). Requested covers are still optimized promptly through the lazy queue.

## Acquisition providers

Run `grace _acquisition` on a private interface. The default listener is `127.0.0.1:5031`. Its `GET /providers/status` endpoint reports capabilities, PO-token readiness, the selected Soulseek mode and installed tool versions. The acquisition listener has no authentication.

YouTube search and audio use native fetch, YouTube.js and googlevideo. Direct audio supports byte ranges. SABR audio is assembled into a bounded, seekable cache. BgUtils starts in the background and refreshes before its integrity token expires. Downloaded player and challenge scripts run inside embedded QuickJS with a minimal DOM. If WebAssembly, network access or an integrity grant is unavailable, status reports `degraded`. Cold tokens can start playback but some streams require a warm token to finish. Python and external tools are optional. Only an existing file explicitly selected by `GRACE_YTDLP_PATH` enables the last-resort fallback.

Set `GRACE_SLSK_MODE` to select Soulseek behavior.

- `auto` (default) selects slskr when both `GRACE_SLSKR_URL` and `GRACE_SLSKR_TOKEN` are set. Without a URL it selects native mode if both `SLSK_USERNAME` and `SLSK_PASSWORD` are set. Missing credentials disable Soulseek.
- `native` logs in on first use with the Soulseek credentials and accepts peer connections on TCP 2234. **Setting `GRACE_MUSIC_DIR` in this process shares its non-hidden files with peers.** Use a read-only mount containing only files you intend to share. The index skips symlinks. Set `GRACE_SLSKR_DOWNLOADS_DIR` to a separate writable directory visible to the importer (default `/downloads/complete`).
- `slskr` uses the configured HTTP service and bearer token. Grace does not start a sidecar.

The `@grace/providers/tools` API installs optional single-file releases under `$GRACE_DATA_DIR/tools/<toolId>/<version>/`. Use a trusted HTTPS release directory containing the asset and its `SHA2-256SUMS` manifest. The manager checks the digest and runs `--version` before switching `current`. Rollback verifies and reactivates `previous`. Installation and rollback are local operations. For a managed yt-dlp release set `GRACE_YTDLP_PATH` to `$GRACE_DATA_DIR/tools/yt-dlp/current/yt-dlp`.

## Build from source

Requires Node `>= 26`, `pnpm@12.24.0`, and Bun `1.5.0`:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm --filter @grace/mobile prepare:native
pnpm check
pnpm build:web
pnpm build:server
```

## Web playback

Cold local and cached tracks start through an HTML media element. Decoded next-track lookahead stays on Web Audio, primed only from explicit play gestures, and media-to-buffer handoff pre-rolls with a 120 ms gain-ramped crossfade. Public same-origin Wi-Fi lookahead uses conservative downlink utilization, high-RTT throttling, effective-type caps, configurable safety margins, and immediate media preload under severe congestion. Pre-roll pauses when the active media buffer is starved, and unadopted pre-roll sources stop after a short grace period. The engine option `mediaHandoffCrossfade: false` disables early pre-roll overlap, and `mediaHandoffPrerollMs` adjusts pre-roll within 0-500 ms.

Automated coverage runs against headless Chromium and deterministic Web Audio mocks. Mocks cover closed and interrupted context states, statechange recovery, prefixed `webkitAudioContext` and `webkitOfflineAudioContext` constructors, missing context constructors, partial Media Session APIs, missing `MediaMetadata`, cached codec MIME types, `canPlayType` decode fallback, and congestion kill switches. The following still need manual device QA before being treated as verified:

- iOS Safari after a real AudioContext suspension, audio-session interruption, backgrounding, or lock-screen transition, including whether resume settles and whether media-to-buffer handoff recovers as mocked.
- Physical iOS and Android browsers for autoplay policy differences, Media Session controls and artwork, and real codec decoder support beyond `canPlayType`.
- Severe congestion where actual throughput drops below the conservative downlink estimate can still leave a gap; media preload and pre-roll fallback reduce it but cannot guarantee gapless playback.
- Natural-end pre-roll starts 120 ms before the end and is an intentional audible crossfade. Auto-skip decisions made after the ended event can briefly overlap the pre-rolled next track before it is cancelled.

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
