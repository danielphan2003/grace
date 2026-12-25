import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import Migration0001 from "./Migrations/001_InitialLibrary.ts";
import Migration0002 from "./Migrations/002_Phase2LibraryAndSync.ts";
import Migration0003 from "./Migrations/003_Favorites.ts";
import Migration0004 from "./Migrations/004_ApiTokens.ts";
import Migration0005 from "./Migrations/005_AuthSyncAndSearch.ts";
import Migration0006 from "./Migrations/006_ScannerSourceFingerprint.ts";
import Migration0007 from "./Migrations/007_DurableMutationsAndHistory.ts";
import Migration0008 from "./Migrations/008_FtsExternalContentAndSummaries.ts";
import Migration0009 from "./Migrations/009_InheritedCoverFlag.ts";
import Migration0010 from "./Migrations/010_PlayEvents.ts";
import Migration0011 from "./Migrations/011_TrackArtists.ts";
import Migration0012 from "./Migrations/012_DevicePairCodes.ts";
import Migration0013 from "./Migrations/013_ServerMeta.ts";
import Migration0014 from "./Migrations/014_CompactSyncEvents.ts";
import Migration0015 from "./Migrations/015_CompressedLyrics.ts";
import Migration0016 from "./Migrations/016_FederatedMl.ts";
import Migration0017 from "./Migrations/017_TrackMetadataVerified.ts";
import Migration0018 from "./Migrations/018_PeerReputationAndAlbumUpgrades.ts";
import Migration0019 from "./Migrations/019_LyricsSearch.ts";
import Migration0020 from "./Migrations/020_ProviderEnvironment.ts";

const migrationEntries = [
  [1, "InitialLibrary", Migration0001],
  [2, "Phase2LibraryAndSync", Migration0002],
  [3, "Favorites", Migration0003],
  [4, "ApiTokens", Migration0004],
  [5, "AuthSyncAndSearch", Migration0005],
  [6, "ScannerSourceFingerprint", Migration0006],
  [7, "DurableMutationsAndHistory", Migration0007],
  [8, "FtsExternalContentAndSummaries", Migration0008],
  [9, "InheritedCoverFlag", Migration0009],
  [10, "PlayEvents", Migration0010],
  [11, "TrackArtists", Migration0011],
  [12, "DevicePairCodes", Migration0012],
  [13, "ServerMeta", Migration0013],
  [14, "CompactSyncEvents", Migration0014],
  [15, "CompressedLyrics", Migration0015],
  [16, "FederatedMl", Migration0016],
  [17, "TrackMetadataVerified", Migration0017],
  [18, "PeerReputationAndAlbumUpgrades", Migration0018],
  [19, "LyricsSearch", Migration0019],
  [20, "ProviderEnvironment", Migration0020],
] as const;

export const migrationManifest = migrationEntries.map(([id, name]) => [id, name] as const);

const latestMigrationId = Math.max(...migrationEntries.map(([id]) => id));

const makeMigrationLoader = (throughId?: number) =>
  Migrator.fromRecord(
    Object.fromEntries(
      migrationEntries
        .filter(([id]) => throughId === undefined || id <= throughId)
        .map(([id, name, migration]) => [`${id}_${name}`, migration]),
    ),
  );

const run = Migrator.make({});

export interface RunMigrationsOptions {
  readonly toMigrationInclusive?: number | undefined;
}

export const hasPendingMigrations = Effect.fn("Migrations.hasPendingMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return true;
  const rows = yield* sql<{ readonly latestId: number | null }>`
    SELECT MAX(migration_id) AS latestId FROM effect_sql_migrations
  `;
  return (rows[0]?.latestId ?? 0) < latestMigrationId;
});

export const runMigrations = Effect.fn("Migrations.runMigrations")(function* ({
  toMigrationInclusive,
}: RunMigrationsOptions = {}) {
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  const [latest] =
    ledger.length === 0
      ? []
      : yield* sql<{ readonly id: number | null }>`
          SELECT MAX(migration_id) AS id FROM effect_sql_migrations
        `;
  const latestRecordedId = latest?.id ?? 0;
  const pending = migrationEntries.filter(
    ([id]) =>
      id > latestRecordedId && (toMigrationInclusive === undefined || id <= toMigrationInclusive),
  );

  // One transaction per migration so a long index build resumes cleanly after a restart.
  const executedMigrations: Array<readonly [id: number, name: string]> = [];
  for (const [index, [id, name]] of pending.entries()) {
    if (latestRecordedId > 0) {
      yield* Effect.log("Applying database migration").pipe(
        Effect.annotateLogs({
          migration: `${id}_${name}`,
          progress: `${index + 1} of ${pending.length}`,
        }),
      );
    }
    executedMigrations.push(...(yield* run({ loader: makeMigrationLoader(id) })));
  }

  const migrations = executedMigrations.map(([id, name]) => `${id}_${name}`);
  yield* migrations.length === 0
    ? Effect.logDebug("Database schema is current")
    : Effect.log("Database migrations finished").pipe(Effect.annotateLogs({ migrations }));

  const recorded = yield* sql<{
    readonly migration_id: number;
    readonly name: string;
  }>`SELECT migration_id, name FROM effect_sql_migrations`;
  const manifestNames = new Map<number, string>(migrationEntries.map(([id, name]) => [id, name]));
  const divergent = recorded.flatMap((row) => {
    const expected = manifestNames.get(row.migration_id);
    if (expected === undefined) {
      return [`${row.migration_id}:${row.name} (unknown to this build)`];
    }
    return expected === row.name
      ? []
      : [`${row.migration_id}:${row.name} (this build: ${expected})`];
  });
  if (divergent.length > 0) {
    yield* Effect.logWarning(
      "Database migration history diverges from this build; recorded migration ids are skipped, not reconciled by name.",
    ).pipe(Effect.annotateLogs({ divergent }));
  }

  return executedMigrations;
});
