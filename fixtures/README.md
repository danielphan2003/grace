# Grace Test Fixtures

Deterministic, self-contained audio and lyrics fixtures for unit tests, scanner tests, and E2E scenario proofs. Never point tests or dev servers at live music libraries or production databases.

Regenerate with:

```bash
pnpm fixtures:generate
```

Included files:

- `tracks/01-grace-note.flac`: 1-second 44.1 kHz 16-bit mono sine-chord FLAC with Vorbis metadata and ReplayGain tags.
- `tracks/01-grace-note.ttml`: Word-by-word TTML karaoke sidecar with Japanese text, romanization, and English translation.
