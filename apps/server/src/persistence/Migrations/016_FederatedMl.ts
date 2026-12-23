import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Privacy-preserving Federated Learning coordinator storage.
 * Stores only aggregated global model parameters (FedAvg) and opaque
 * idempotency receipts. No raw listening telemetry, track IDs, timestamps,
 * or individual device deltas are persisted on the server.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS federated_ml_models (
      model_id TEXT PRIMARY KEY,
      model_version INTEGER NOT NULL,
      round INTEGER NOT NULL DEFAULT 0,
      total_samples INTEGER NOT NULL DEFAULT 0,
      contributor_updates INTEGER NOT NULL DEFAULT 0,
      weights_json TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS federated_ml_receipts (
      update_id TEXT PRIMARY KEY,
      round INTEGER NOT NULL,
      accepted_at_ms INTEGER NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_federated_ml_receipts_time
    ON federated_ml_receipts(accepted_at_ms DESC)
  `;
});
