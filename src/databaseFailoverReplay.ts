import { neon } from "@neondatabase/serverless";
import {
  isTransientDatabaseFailure,
  listPendingFallbackWrites,
  markFallbackWrite,
  type D1FailoverDatabase,
  type JournalRecord
} from "./databaseFailover";

type PredictionPayload = {
  id: string; predictionKey: string; sport: string; league: string; game: string;
  gameTimeUtc: string | null; market: string; selection: string;
  modelProbabilityPct: number | null; fairOdds: number | null; confidence: string;
  verdict: string; provider: string; modelVersion: string;
  bookmakerOdds: number | null; bookmakerName: string | null; bookmakerMarket: string | null;
  bookmakerProbabilityPct: number | null; valueEdgePct: number | null; expectedValuePct: number | null;
  oddsProvider: string | null; oddsUpdatedAt: string | null;
};

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

async function replayPrediction<T extends ReturnType<typeof neon>>(sql: T, record: JournalRecord): Promise<void> {
  const payload = record.payload as unknown as PredictionPayload;
  if (!payload.id || !payload.predictionKey || !payload.sport || !payload.game || !payload.market) {
    throw new Error("Invalid ai_predictions journal payload");
  }
  const payloadHash = await sha256Hex(JSON.stringify(record.payload));
  // The receipt and prediction mutation are one PostgreSQL statement: a crash
  // cannot leave a receipt without its row, or a row without its receipt.
  await sql`WITH receipt AS (
      INSERT INTO database_sync_receipts (operation_id, entity, row_key, payload_sha256)
      VALUES (${record.operationId}, 'ai_predictions', ${record.rowKey}, ${payloadHash})
      ON CONFLICT (operation_id) DO NOTHING
      RETURNING operation_id
    )
    INSERT INTO ai_predictions (
      id, prediction_key, sport, league, game, game_time_utc, market, selection,
      model_probability_pct, fair_odds, confidence, verdict, provider, model_version,
      bookmaker_odds, bookmaker_name, bookmaker_market, bookmaker_probability_pct,
      value_edge_pct, expected_value_pct, odds_provider, odds_updated_at
    )
    SELECT ${payload.id}, ${payload.predictionKey}, ${payload.sport}, ${payload.league},
      ${payload.game}, ${payload.gameTimeUtc}, ${payload.market}, ${payload.selection},
      ${payload.modelProbabilityPct}, ${payload.fairOdds}, ${payload.confidence},
      ${payload.verdict}, ${payload.provider}, ${payload.modelVersion},
      ${payload.bookmakerOdds}, ${payload.bookmakerName}, ${payload.bookmakerMarket},
      ${payload.bookmakerProbabilityPct}, ${payload.valueEdgePct}, ${payload.expectedValuePct},
      ${payload.oddsProvider}, ${payload.oddsUpdatedAt}
    FROM receipt
    ON CONFLICT (prediction_key) DO UPDATE SET
      bookmaker_odds = EXCLUDED.bookmaker_odds,
      bookmaker_name = EXCLUDED.bookmaker_name,
      bookmaker_market = EXCLUDED.bookmaker_market,
      bookmaker_probability_pct = EXCLUDED.bookmaker_probability_pct,
      value_edge_pct = EXCLUDED.value_edge_pct,
      expected_value_pct = EXCLUDED.expected_value_pct,
      odds_provider = EXCLUDED.odds_provider,
      odds_updated_at = EXCLUDED.odds_updated_at
    WHERE EXCLUDED.odds_updated_at IS NOT NULL
      AND (ai_predictions.odds_updated_at IS NULL
        OR ai_predictions.odds_updated_at < EXCLUDED.odds_updated_at)`;
  const receipts = await sql`SELECT payload_sha256 FROM database_sync_receipts WHERE operation_id = ${record.operationId} LIMIT 1` as unknown as Array<{payload_sha256:string}>;
  if (!receipts.length || String(receipts[0].payload_sha256) !== payloadHash) {
    throw new Error("Journal operation id already exists with a different payload hash");
  }
}

/** Replay only registered entity adapters. Unknown entities are quarantined, never guessed. */
export async function replayPendingSportsJournal(
  databaseUrl: string,
  d1: D1FailoverDatabase,
  limit = 100
): Promise<{ applied: number; conflicts: number; pending: number }> {
  if (!databaseUrl) throw new Error("NEON_DATABASE_URL is required for journal replay");
  const sql = neon(databaseUrl);
  const records = await listPendingFallbackWrites(d1, limit);
  let applied = 0;
  let conflicts = 0;
  for (const record of records) {
    try {
      await markFallbackWrite(d1, record.operationId, "processing");
      if (record.entity !== "ai_predictions" || record.operation === "delete") {
        await markFallbackWrite(d1, record.operationId, "conflict", "No approved replay adapter for " + record.entity + "/" + record.operation);
        conflicts++;
        continue;
      }
      await replayPrediction(sql, record);
      await markFallbackWrite(d1, record.operationId, "applied");
      applied++;
    } catch (error) {
      if (isTransientDatabaseFailure(error)) {
        console.warn("Neon journal replay paused after transient failure", record.operationId, String(error));
        break;
      }
      await markFallbackWrite(d1, record.operationId, "conflict", error instanceof Error ? error.message : String(error));
      conflicts++;
    }
  }
  const remaining = await listPendingFallbackWrites(d1, 500);
  return { applied, conflicts, pending: remaining.length };
}
