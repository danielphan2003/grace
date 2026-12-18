# Grace rewrite

Listen opens on the current sleeve. The narrow strip beside it shows the next item in the actual queue. Reordering changes that strip. A tap on the current sleeve opens Now Playing. A tap on the strip advances playback. Albums without artwork get a stable landscape derived from the album name.

## Android decision

Use Kotlin, Jetpack Compose, AndroidX Navigation Compose, Media3 and Android SQLite. Android already needs a native service for audio focus, noisy outputs, media controls, wake management and offload. Owning the activity and the service in Kotlin removes the JavaScript runtime, the generated native bridge and the second navigation lifecycle. This costs us shared UI with iOS. This workspace now targets Android only for mobile. The PWA keeps its own TypeScript implementation.

The server wire contracts in `packages/contracts` are shared at the HTTP boundary. The JVM fixture test exercises Kotlin decoding against the actual server. TypeScript reducers in `packages/domain` remain available to the web client. Keep changes to the wire format compatible across both clients.

### Back and motion

One activity hosts one NavController. Listen is the root. Collection, Offline, Search, Artist, Album, Now Playing, Lyrics, Queue and Playback settings are destinations. Settings takes a whole destination so it uses the same predictive transition and previous entry as every other screen. No nested dialog, custom back listener or edit mode intercepts a pop. The toolbar pops once. Forward navigation checks the entry is resumed and uses single-top. Navigation Compose owns cancellation and commit. The keyboard owns its dismissal while visible. Search never requests focus on return.

The artwork swipe starts inside the screen gutter. Queue handles move rows with Media3 playlist operations so the playing occurrence survives duplicate IDs. Accessibility actions move a row up or down without dragging. Queue controls and lyric toggles never push entries.

### Playback and power

The activity binds to a local MediaSessionService. The service registers its session, owns the ExoPlayer playlist, handles audio focus and unplugging, requests hardware offload when supported and uses WAKE_MODE_LOCAL. Speed, sleep timer and ReplayGain belong to the service. ReplayGain attenuates through player volume with peak protection. Positive amplification is capped at unity to avoid a software audio processor. Source metadata describes the file, not a measured output format.

Opening the app restores the saved playlist and position paused. Player events and activity stop trigger checkpoints. Visible time updates are scoped to a resumed navigation entry. Lyrics schedule against the next word or line boundary, resampling the player at least once a second during playback. Manual drag suspends following until Resume sync or a line tap. Backgrounding closes live updates. No JavaScript engine or permanent UI timer runs during screen-off playback.

Screen-off drain below 3% per hour and smooth 120 Hz interaction are device acceptance targets. Measure a warmed, cached playlist on the intended phone, observe offload eligibility and compare battery drain with the same output and volume. Check frame timing while dragging, seeking and crossing a track boundary. A successful APK build cannot establish these numbers.

### Data and offline behavior

- Auth supports direct connection, optional bearer credentials, a confirmed pairing link and Authelia PKCE S256. The callback must match the saved state. The Android Keystore protects the saved session. Cleartext is limited to localhost and 127.0.0.1.
- Account-specific SQLite databases store tracks and pending writes. Initial sync uses /api/sync and later pages use /api/sync/events. WebSocket updates prompt foreground refreshes. A local playback queue wins on resume. The remote queue seeds a fresh connection. Versioned mutation IDs allow safe retries. Older servers without the mutation route use the individual write endpoints.
- The catalog stays in SQLite. Search uses precomputed in-memory folded keys with Vietnamese Đ mapping and Unicode decomposition. Original names remain intact for display. Search cost grows linearly with library size.
- A 128 MiB Media3 LRU cache holds disposable stream bytes. Pins live in separate account-specific persistent storage. Downloads check the server byte count, sync the file and rename it atomically before publishing the check mark. Launch reconciles missing files and interrupted transfers. The server exposes no audio digest, so length verification cannot detect same-length corruption. Interrupted downloads require retry.
- Removing the Expo client changes the local storage layout. Existing users need to reconnect and pin their offline selection again. A source rollback restores the previous mobile workspace, workspace manifests, build scripts and Nix dependency hash together.

## Verification

From `projects/grace`, run `pnpm fmt && pnpm check`, then `pnpm --filter @grace/mobile fingerprint`. Use JDK 21 with Android SDK 37. From `apps/mobile/android`, run `./gradlew testDebugUnitTest`. To include the fixture test, start an isolated grace-server with a fresh database, GRACE_HOST=127.0.0.1, GRACE_PORT=38793, GRACE_DEV_USER=fixture and GRACE_MUSIC_DIR pointing to the absolute path of `fixtures/tracks`. Run `GRACE_ANDROID_FIXTURE=1 ./gradlew testDebugUnitTest --rerun-tasks`. The test scans the library and writes a favorite. Never point it at personal data.

Run `pnpm --filter @grace/mobile android:apk` to build the production arm64-v8a release with Bazel, R8 and resource shrinking. Pass `-- --gradle` to use the Gradle fallback; add `GRACE_ANDROID_ABI=x86_64` to that command for emulator QA. The APK has a local debug signature until patchbay re-signs it. The CLI reports the APK path, size, ABI, variant, builder, SHA-256 and native fingerprint. Both builders stage at `apps/mobile/android/app/build/outputs/apk/release/app-release.apk` for the patchbay signing flow.

On Android 14 through 17, open each route from its actual parent. Cancel halfway, check the previous screen preview, then commit once. Verify audio, queue order, scroll and query state. Repeat with three-button navigation, rotation, notification entry and a cold start. Test loopback sign-in, a disconnected pin, interrupted writes, cache clearing, Bluetooth controls and sleep with the display off.
