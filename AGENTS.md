# Grace

Grace is Daniel's self-hosted music platform (`projects/grace/` inside `factory`, package scope `@grace/*`, Android ID `me.c137.grace`, server binary `grace-server`).

## Architecture

- **Server (`apps/server`, `@grace/server`):** TypeScript on Bun with Effect v4, SQLite WAL + FTS5 (`@effect/sql-sqlite-bun` in Bun runtime and `@effect/sql-sqlite-node` in Vitest), zero-copy `Bun.file()` streaming, compiled to a standalone Bun AOT binary (`bun build --compile --bytecode --format=esm --minify --target=bun --compile-exec-argv="--smol"`).
- **Web & Desktop (`apps/web`, `@grace/web`):** First-class installable PWA (Vite + React 19, Web Audio API gapless playback and ReplayGain, OPFS cache, Media Session API). No Tauri, no platform webviews, no Electron.
- **Android (`apps/mobile/android`, `@grace/mobile`):** Kotlin, Jetpack Compose and a single Navigation Compose host. A Media3 session service owns ExoPlayer. Android SQLite stores the library and pending mutations. The package scripts are build entry points. See [the Android decision](docs/rewrite.md#android-decision).
- **Shared packages:**
  - `packages/contracts` (`@grace/contracts`): Effect Schema wire contracts, branded IDs, sync cursors, lyrics cues, and Music Memories models.
  - `packages/client-runtime` (`@grace/client-runtime`): TypeScript client logic used by web. Android consumes the server wire format directly.

## Verify

Run builds, installs, and heavy checks on `bridge` (32 GiB RAM) rather than `supercomputer` (16 GiB RAM):

- `pnpm check` runs format check, lint, `knip`, typecheck across all workspaces, and unit tests.
- `pnpm check:changed` runs format, lint, affected typechecks, and related tests for files changed against `rad/main` (or a ref passed as an argument).
- `pnpm build:server` compiles the standalone Bun AOT binary to `apps/server/dist/grace-server`.
- `pnpm test:bun-smoke` verifies the compiled Bun AOT binary boots, enables WAL + incremental auto_vacuum + FTS5, and answers `/api/health` and `/api/stats`.
- `pnpm test:e2e` runs the real-app Playwright vertical slice against the compiled `grace-server` binary and built `apps/web/dist` PWA.
- `pnpm --filter @grace/mobile fingerprint` computes the deterministic native fingerprint for `me.c137.grace`.
- `pnpm --filter @grace/mobile android:apk` runs the checked-in Gradle wrapper for `arm64-v8a` by default. Pass `-- --release` for R8 and set `GRACE_ANDROID_ABI=x86_64` for emulator QA. The local debug signature is replaced by the patchbay signer for distribution.
- From `apps/mobile/android` use JDK 21 and `./gradlew testDebugUnitTest`. The optional loopback integration test is documented in [rewrite.md](docs/rewrite.md#verification).
- `pnpm visual <android|web|all> [screen]` runs deterministic layout invariant tests and stitches Light/Dark/compact/large-text contact sheets under `.visual/` (gitignored) without booting an emulator. Run it after UI edits, open the resulting sheets, and fix clipping before emulator QA. For a quick pass use `pnpm visual android listen` or `pnpm visual web playback-settings`. Requires Python 3 with Pillow and DejaVu Sans, JDK 21 for Android, and Chromium plus ffmpeg for web.

## Engineering conventions (aligned with T3 Code)

### Effect services and errors

- One module per service in order: imports, errors and schemas, `Context.Service` tag with its interface inline (no standalone `*Shape` interface; consumers reference `Foo["Service"]`), private `make`, then `export const layer = Layer.effect(Foo, make)`.
- Import Effect subpaths and service modules as namespaces (`import * as Effect from "effect/Effect"`, `import * as LibraryStore from "./LibraryStore.ts"`).
- Keep transport handlers thin: decode input, call one service method, and map typed errors to transport responses. Business logic belongs in domain services so HTTP, WebSocket, OpenSubsonic `/rest`, and background workers share the same methods.
- Define typed failures with `Schema.TaggedError` and fixed or attribute-derived `override get message()` (never interpolating `cause.message` or raw payloads). Catch known tags with `Effect.catchTags({ ... })`, even for one tag.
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
