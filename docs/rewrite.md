# Grace rewrite

Grace is being rebuilt around one calm listening model. The current clients have grown into three overlapping state machines, each owning parts of playback, queueing, caching, lyrics, and synchronization. The rewrite puts those decisions in a small platform-neutral domain layer and leaves platform code responsible for rendering and audio output.

## Product promise

- Listening starts immediately and remains uninterrupted while browsing.
- The current track, queue, lyrics state, and offline guarantee are always legible.
- Motion communicates continuity and stops when it has no meaning.
- Network and storage work quietly, with explanations at the point of decision.
- A listener can finish a session without opening settings.

## Destinations

The primary route model is `listen`, `library`, `offline`, and `search`. Now Playing is global. Listen is for resuming and recent context. Library is for deliberate discovery. Offline is for guaranteed playback. Search is available from every destination.

## Domain boundary

`packages/domain` owns pure transitions for playback, queue commands, sync cursors, and mutation retries. It has no React, React Native, Bun, SQLite, or network imports. The web and mobile clients will consume the same transitions. Platform adapters provide audio output, durable storage, notifications, and visibility state.

The server remains authoritative for catalog and user mutations. WebSocket becomes a wake-up signal. Clients catch up from a durable cursor and apply validated events in order.

## Battery budgets

- No animation-frame loop while paused, backgrounded, or with lyrics hidden.
- At most one next-track buffer, capped by an explicit byte budget.
- No background sync traffic while paused and hidden.
- Playback clock updates are quantized to lyric boundary changes and isolated from the root render tree.
- Transient cache defaults to 128 MiB on mobile and 64 MiB on web. Pinned media is accounted for separately.
- A normal cached session targets under 3% battery per hour with the screen off.

## Migration order

1. Adopt the domain transitions and event envelope without changing the visual shell.
2. Replace sync with durable cursor replay and idempotent mutations.
3. Move Listen, Library, and Offline onto a route-driven shell.
4. Replace playback adapters with bounded streaming and a shared queue model.
5. Remove the old stores and compatibility paths after web and mobile vertical slices pass the same contract tests.

The old application stays runnable during migration. Each step must have a rollback path and a measured before/after result.
