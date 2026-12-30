# Grace

Grace is Daniel's self-hosted music platform (`projects/grace/` inside `factory`, package scope `@grace/*`, Android ID `me.c137.grace`, CLI/server binary `grace`).

## Architecture

- **Server (`apps/server`, `@grace/server`):** TypeScript on Bun with Effect v4, SQLite WAL + FTS5 (`@effect/sql-sqlite-bun`), zero-copy `Bun.file()` streaming, `Bun.Image` cover resizing, compiled to a standalone Bun AOT binary (`bun build --compile --bytecode --format=esm --minify --target=bun`).
- **Web & Desktop (`apps/web`, `@grace/web`):** First-class installable PWA (Vite + React 19, Web Audio API gapless playback and ReplayGain, OPFS cache, Media Session API). The browser facade delegates queue, shuffle, favorites, sync, and playback restore to `GraceClientStore`, using `WebAudioHost` and `WebOfflineHost`. IndexedDB hydrates before the store is constructed. Hosted sessions use cookies and linked servers use Bearer tokens. No Tauri, no platform webviews, no Electron.
- **Android (`apps/mobile`, `@grace/mobile`):** Nitro UI + Hermes + Media3 + shared `@grace/client-runtime` Android app (`me.c137.grace`). Native Nitro modules (`GraceAudio`, `GracePlatform`, `GraceUIKit`) own ExoPlayer/MediaSessionService, offline pins/covers/lyrics, and Material 3 Expressive widgets.
- **Shared packages:**
  - `packages/contracts` (`@grace/contracts`): Effect Schema wire contracts, branded IDs, sync cursors, lyrics cues, and Music Memories models.
  - `packages/client-runtime` (`@grace/client-runtime`): Hermes-safe TypeScript client store, sync engine, offline replay outbox, and playback state shared across web and Android.

## Verify

- `pnpm check` runs format check, lint, `knip`, typecheck across all workspaces, and unit tests.
- `pnpm check:changed` runs format, lint, affected typechecks, and related tests for files changed against `rad/main` (or a ref passed as an argument).
- `pnpm build:server` compiles the standalone Bun AOT binary to `apps/server/dist/grace`.
- `pnpm test:bun-smoke` verifies the compiled Bun AOT binary boots, enables WAL + incremental auto_vacuum + FTS5, and answers `/api/health` and `/api/stats`.
- `pnpm test:e2e` runs the real-app Playwright vertical slice against the compiled `grace` binary and built `apps/web/dist` PWA.
- `pnpm build:android` (or `pnpm --filter @grace/mobile android:apk`) builds the `arm64-v8a` release APK with Bazel (`//projects/grace/apps/mobile/android:app` via `tools/bazel/nitro_android.bzl`, verifying JNI-required Nitro classes via `:jni_classes_test`); set `GRACE_ANDROID_ABI=x86_64` for emulator QA. It shares the persistent Bazel output base and disk cache under `~/.cache/grace/` (override with `GRACE_ANDROID_BAZEL_OUTPUT_BASE` / `GRACE_ANDROID_BAZEL_DISK_CACHE`) and defaults `FACTORY_NINJA_JOBS` to `min(CPUs, 16)`; reuse a persistent release checkout/worktree so the Bazel cache stays warm. The local debug signature is replaced by the patchbay signer for distribution. [publish-grace.sh](../../bootstrap/publish-grace.sh) synthesizes a self-contained Bazel root when mirroring to public `danielphan2003/grace`.
- `pnpm visual web [screen]` runs deterministic web layout snapshot tests and stitches Light/Dark desktop/mobile contact sheets under `.visual/` (gitignored). Requires Python 3 with Pillow and DejaVu Sans, plus Chromium and ffmpeg.

## Engineering conventions (aligned with T3 Code)

### Effect services and errors

- One module per service in order: imports, errors and schemas, `Context.Service` tag with its interface inline (no standalone `*Shape` interface; consumers reference `Foo["Service"]`), private `make`, then `export const layer = Layer.effect(Foo, make)`.
- Import Effect subpaths and service modules as namespaces (`import * as Effect from "effect/Effect"`, `import * as LibraryStore from "./LibraryStore.ts"`).
- Use `Predicate.isObject` / `Predicate.isTagged` from `effect/Predicate`, bare `export const isFoo = Schema.is(Foo)` predicates, and shared guards from `@grace/contracts` (`packages/contracts/src/guards.ts`) instead of local `isRecord` or primitive guard clones (`grace/no-duplicate-type-guards`).
- Keep transport handlers thin: decode input, call one service method, and map typed errors to transport responses. Business logic belongs in domain services so HTTP, WebSocket, OpenSubsonic `/rest`, and background workers share the same methods.
- Use a two-layer error architecture (aligned with T3 Code): internal and service errors are status-free `Schema.TaggedError` classes with typed `reason` literals and structured fields, and transport boundaries (`http/HttpErrors.ts`, `http/Routes.ts`, `acquisition/AcquisitionServer.ts`, `relay/RelayServer.ts`, and `packages/contracts/src/httpApi.ts` `{ httpApiStatus }` contract errors) map tags or reasons to HTTP status codes in one exhaustive `switch` / `Effect.catchTags` block. Never branch on `error.message` strings or add raw HTTP `status` fields to internal errors (`grace/no-ad-hoc-errors`).
- Define typed failures with `Schema.TaggedError` and fixed or attribute-derived `override get message()` (never interpolating `cause.message` or raw payloads). Catch known tags with `Effect.catchTags({ ... })`, even for one tag (`grace/prefer-catch-tags`).
- Use `Effect.fn("Service.operation")` for public service methods and I/O. Use `Effect.fnUntraced` only for per-row/per-chunk helpers already covered by an enclosing span, and comment why.
- `knip` fails `pnpm check` on unused exports, files, or dependencies.

### SQLite persistence

- All persistence setup lives in `apps/server/src/persistence/Sqlite.ts` and numbered `effect/sql/Migrator` files in `apps/server/src/persistence/Migrations/`.
- Fresh databases set `PRAGMA auto_vacuum = INCREMENTAL` before the first table is created, plus `busy_timeout = 5000`, `foreign_keys = ON`, `journal_mode = WAL`, `synchronous = NORMAL`, `checkpoint_fullfsync = ON`, `temp_store = MEMORY`, and `journal_size_limit = 128 MiB`.
- File databases open a separate read-only connection (`Sqlite.ReadOnlySql`) for read queries so search, stats, and playback metadata never queue behind writer transactions, plus a scoped periodic passive WAL checkpoint and incremental vacuum fiber.
- Parent directories are created automatically, and `SQLITE_CORRUPT` (11) / `SQLITE_NOTADB` (26) surface actionable recovery errors.

### Client, React Compiler, and testing

- Keep `packages/contracts` and `packages/client-runtime` Hermes-safe (`grace/no-hermes-unsupported-apis`).
- Rely on the React Compiler instead of manual `useMemo`/`useCallback` (`grace/no-manual-memo`, `grace/no-hookless-use-function`). Every kept `useEffect` must state what external system it syncs with (`grace/no-unreasoned-state-sync`).
- Background workers use `DrainableWorker` (`TxQueue` + `TxRef`) so tests deterministically drain both queued and in-flight work.
- Tests must be deterministic: `it.effect` with `TestClock`, `Deferred`, or `DrainableWorker.drain`; never real-time sleeps, polling loops, wall-clock deltas, or per-test timeouts.
- Never write em dashes in product copy, docs, or comments (`grace/no-em-dash-copy`).
- Every lint or type suppression must state its reason (`-- <reason>`).
