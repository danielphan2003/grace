# Grace

Grace is Daniel's self-hosted music platform (`projects/grace/` inside `factory`, package scope `@grace/*`, Android ID `me.c137.grace`, server binary `grace-server`).

## Architecture

- **Server (`apps/server`, `@grace/server`):** TypeScript on Bun with Effect v4, `bun:sqlite` WAL + FTS5 (via `@effect/sql-sqlite-bun` in Bun runtime and `@effect/sql-sqlite-node` in Vitest), zero-copy `Bun.file()` streaming, compiled to a standalone Bun AOT binary (`bun build --compile --bytecode --format=esm --minify --target=bun --compile-exec-argv="--smol"`).
- **Web & Desktop (`apps/web`, `@grace/web`):** First-class installable PWA (Vite + React 19, Web Audio API gapless playback and ReplayGain, OPFS cache, Media Session API). No Tauri, no platform webviews, no Electron.
- **Mobile (`apps/mobile`, `@grace/mobile`):** Expo + React Native with Nitro Modules (`react-native-nitro-modules` + `nitrogen`) for native Media3/ExoPlayer and AVPlayer playback, lookahead FLAC prefetching over 600 Mbps Wi-Fi with cellular fallback, byte-budgeted disk cache, native SQLite/FTS5 store, 120 fps karaoke clock, and mic acoustic fingerprinting for Music Memories. Distributed via `patchbay` (`apps.c-137.me` / Obtainium).
- **Shared packages:**
  - `packages/contracts` (`@grace/contracts`): Effect Schema wire contracts, branded IDs, sync cursors, lyrics cues, and Music Memories models.
  - `packages/client-runtime` (`@grace/client-runtime`): Hermes-safe client domain logic (lyrics cue lookup, lookahead prefetch planner, sync state reducers) shared by web and mobile.

## Verify

Run builds, installs, and heavy checks on `bridge` (32 GiB RAM) rather than `supercomputer` (16 GiB RAM):

- `pnpm check` runs format check, lint, typecheck across all workspaces, and unit tests.
- `pnpm check:changed` runs only format, lint, affected typechecks, and related tests for files changed against `rad/main` (or a ref passed as an argument).
- `pnpm build:server` compiles the standalone Bun AOT binary to `apps/server/dist/grace-server`.
- `pnpm test:bun-smoke` verifies the compiled Bun AOT binary boots, initializes SQLite WAL + FTS5, and answers `/api/health` and `/api/stats`.

## Rules

- Keep `packages/contracts` and `packages/client-runtime` Hermes-safe (enforced by `grace/no-hermes-unsupported-apis`).
- Follow Effect v4 conventions: `Context.Service`, `Layer.effect`, `Effect.fn`, `Schema.Struct` + same-name `interface`, `Schema.TaggedErrorClass`, and `Config` instead of raw `process.env`.
- Tests must be deterministic: use `it.effect` with `TestClock`, never real-time sleeps, polling loops, wall-clock deltas, or per-test timeouts. Enforced by `oxlint-plugin-grace`.
- Never write em dashes in product copy, docs, or comments.
- Every lint or type suppression must state its reason (`-- <reason>`).
