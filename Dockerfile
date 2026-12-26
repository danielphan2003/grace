# syntax=docker/dockerfile:1

ARG BUN_IMAGE=oven/bun:1.5.0-debian
ARG NODE_IMAGE=node:26-trixie-slim
ARG RUNTIME_IMAGE=debian:trixie-slim

FROM ${BUN_IMAGE} AS bun
FROM ${NODE_IMAGE} AS builder

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN npm install -g pnpm@12.24.0

WORKDIR /src

# Copy manifests and patches first for layer-cached workspace installs.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches
COPY oxlint-plugin-grace/package.json ./oxlint-plugin-grace/
COPY packages/contracts/package.json ./packages/contracts/
COPY packages/client-runtime/package.json ./packages/client-runtime/
COPY packages/domain/package.json ./packages/domain/
COPY packages/lyrics-alignment/package.json ./packages/lyrics-alignment/
COPY packages/providers/package.json ./packages/providers/
COPY apps/server/package.json ./apps/server/
COPY apps/web/package.json ./apps/web/
COPY apps/mobile/package.json ./apps/mobile/
COPY apps/mobile/Modules/GraceAudio/package.json ./apps/mobile/Modules/GraceAudio/
COPY apps/mobile/Modules/GracePlatform/package.json ./apps/mobile/Modules/GracePlatform/
COPY apps/mobile/Modules/GraceUIKit/package.json ./apps/mobile/Modules/GraceUIKit/

RUN pnpm install --frozen-lockfile --ignore-scripts

COPY . .

RUN pnpm build:web && pnpm build:server

FROM ${RUNTIME_IMAGE} AS runtime

RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates ffmpeg && \
    rm -rf /var/lib/apt/lists/* && \
    groupadd --gid 1000 grace && \
    useradd --uid 1000 --gid 1000 --home-dir /data --create-home --shell /usr/sbin/nologin grace && \
    mkdir -p /data /music /usr/local/share/grace/web && \
    chown -R grace:grace /data /music

COPY --from=builder /src/apps/server/dist/grace /usr/local/bin/grace
COPY --from=builder /src/apps/web/dist /usr/local/share/grace/web

ENV GRACE_HOST=0.0.0.0 \
    GRACE_PORT=3880 \
    GRACE_DB_PATH=/data/grace.sqlite \
    GRACE_DATA_DIR=/data \
    GRACE_MUSIC_DIR=/music \
    GRACE_WEB_DIST_DIR=/usr/local/share/grace/web \
    GRACE_SCAN_ON_START=true \
    GRACE_SCAN_INTERVAL_SEC=900 \
    GRACE_WATCH_MUSIC_DIR=true

EXPOSE 3880
VOLUME ["/data", "/music"]
USER 1000:1000
WORKDIR /data

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/${GRACE_PORT:-3880} && printf 'GET /api/health HTTP/1.0\\r\\nHost: localhost\\r\\n\\r\\n' >&3 && grep -q '\"status\":\"ok\"' <&3"]

ENTRYPOINT ["/usr/local/bin/grace"]
CMD ["serve"]
