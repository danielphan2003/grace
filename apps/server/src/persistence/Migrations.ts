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
import Migration0021 from "./Migrations/021_TrackIndexesAndQueueMembership.ts";
import Migration0022 from "./Migrations/022_HotQueryIndexes.ts";
import Migration0023 from "./Migrations/023_SharedYoutubeFilePaths.ts";
import Migration0024 from "./Migrations/024_ArtistAlbumMetadataCache.ts";
import Migration0025 from "./Migrations/025_CoverOptimizeAttemptedAndPartialIndexes.ts";
import Migration0026 from "./Migrations/026_CoverDimensionsAndUpgradeState.ts";
import Migration0027 from "./Migrations/027_TrackUpgradeState.ts";
import Migration0028 from "./Migrations/028_ArtistLookupIndexes.ts";
import Migration0034 from "./Migrations/034_PlayEventUserPlayedAtIndex.ts";
import Migration0036 from "./Migrations/036_CatalogArtistRevision.ts";
import Migration0029 from "./Migrations/029_UpgraderAndCoverIndexes.ts";
import Migration0030 from "./Migrations/030_NormalizeArtistCredits.ts";
import Migration0031 from "./Migrations/031_TrackBrowseSortIndex.ts";
import Migration0032 from "./Migrations/032_StreamTickets.ts";
import Migration0033 from "./Migrations/033_MergeDuplicateTracks.ts";
import Migration0035 from "./Migrations/035_CoverOptimizationQueue.ts";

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
  [21, "TrackIndexesAndQueueMembership", Migration0021],
  [22, "HotQueryIndexes", Migration0022],
  [23, "SharedYoutubeFilePaths", Migration0023],
  [24, "ArtistAlbumMetadataCache", Migration0024],
  [25, "CoverOptimizeAttemptedAndPartialIndexes", Migration0025],
  [26, "CoverDimensionsAndUpgradeState", Migration0026],
  [27, "TrackUpgradeState", Migration0027],
  [28, "ArtistLookupIndexes", Migration0028],
  [34, "PlayEventUserPlayedAtIndex", Migration0034],
  [36, "CatalogArtistRevision", Migration0036],
  [29, "UpgraderAndCoverIndexes", Migration0029],
  [30, "NormalizeArtistCredits", Migration0030],
  [31, "TrackBrowseSortIndex", Migration0031],
  [32, "StreamTickets", Migration0032],
  [33, "MergeDuplicateTracks", Migration0033],
  [35, "CoverOptimizationQueue", Migration0035],
] as const;

export const migrationManifest = [...migrationEntries]
  .sort(([a], [b]) => a - b)
  .map(([id, name]) => [id, name] as const);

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

// Shared ledger probe; both callers already run inside Effect.fn spans.
const latestRecordedMigrationId = Effect.fnUntraced(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (ledger.length === 0) return 0;
  const rows = yield* sql<{ readonly id: number | null }>`
    SELECT MAX(migration_id) AS id FROM effect_sql_migrations
  `;
  return rows[0]?.id ?? 0;
});

export const hasPendingMigrations = Effect.fn("Migrations.hasPendingMigrations")(function* () {
  const latestRecordedId = yield* latestRecordedMigrationId();
  return latestRecordedId < latestMigrationId;
});

export const runMigrations = Effect.fn("Migrations.runMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const latestRecordedId = yield* latestRecordedMigrationId();
  const pending = migrationEntries.filter(([id]) => id > latestRecordedId);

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
