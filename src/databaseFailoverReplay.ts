import { neon } from "@neondatabase/serverless";
import {
  isTransientDatabaseFailure,
  listPendingFallbackWrites,
  markFallbackWrite,
  type D1FailoverDatabase,
  type JournalRecord
} from "./databaseFailover";

type ProviderFixtureBundle = {
  competition:{id:string;sportId:string;name:string;country:string|null;provider:string;providerCompetitionId:string};
  homeTeam:{id:string;sportId:string;name:string;shortName:string|null;logoUrl:string|null;provider:string;providerTeamId:string};
  awayTeam:{id:string;sportId:string;name:string;shortName:string|null;logoUrl:string|null;provider:string;providerTeamId:string};
  fixture:{id:string;competitionId:string;sportId:string;homeTeamId:string;awayTeamId:string;startsAt:string;status:string;homeScore:number|null;awayScore:number|null;provider:string;providerFixtureId:string};
};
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

type NotificationPayload = { id:string; sport:string; eventKey:string; kind:string; title:string; message:string; targetUrl:string; createdAt?:string };

async function replayNotification(databaseUrl: string, record: JournalRecord): Promise<void> {
  const sql = neon(databaseUrl);
  if (record.operation === "insert") {
    const payload = record.payload as unknown as NotificationPayload;
    if (!payload.id || !payload.eventKey || !payload.sport || !payload.title) throw new Error("Invalid sport_notifications insert payload");
    const payloadHash = await sha256Hex(JSON.stringify(record.payload));
    await sql`WITH receipt AS (
      INSERT INTO database_sync_receipts (operation_id,entity,row_key,payload_sha256)
      VALUES (${record.operationId},'sport_notifications',${record.rowKey},${payloadHash})
      ON CONFLICT (operation_id) DO UPDATE SET operation_id=EXCLUDED.operation_id
        WHERE database_sync_receipts.payload_sha256=EXCLUDED.payload_sha256
      RETURNING operation_id
    )
    INSERT INTO sport_notifications (id,sport,event_key,kind,title,message,target_url,created_at)
    SELECT ${payload.id},${payload.sport},${payload.eventKey},${payload.kind},${payload.title},${payload.message},${payload.targetUrl},${payload.createdAt??record.createdAt}::text
    FROM receipt
    WHERE NOT EXISTS (SELECT 1 FROM notification_tombstones WHERE event_key=${payload.eventKey})
    ON CONFLICT (event_key) DO NOTHING`;
    const receipts = await sql`SELECT payload_sha256 FROM database_sync_receipts WHERE operation_id=${record.operationId} LIMIT 1` as unknown as Array<{payload_sha256:string}>;
    if (!receipts.length || String(receipts[0].payload_sha256) !== payloadHash) throw new Error("Notification insert receipt hash mismatch");
    return;
  }
  if (record.operation === "delete") {
    const payload = record.payload as {
      id?:string; ids?:string[];
      notifications?:Array<{id:string;event_key:string}>;
      reason?:"user_delete"|"ttl_expired"|"admin_delete";
    };
    const items = payload.notifications ?? [];
    const ids = payload.ids ?? (payload.id ? [payload.id] : items.map(item=>item.id));
    if (!ids.length) throw new Error("Notification delete journal must contain exact IDs captured at deletion time");
    const payloadHash = await sha256Hex(JSON.stringify(record.payload));
    // Resolve event keys for legacy delete records before applying the tombstone.
    const existing = items.length ? items : await sql`SELECT id,event_key FROM sport_notifications
      WHERE id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))` as unknown as Array<{id:string;event_key:string}>;
    await sql.transaction([
      sql`INSERT INTO database_sync_receipts(operation_id,entity,row_key,payload_sha256)
        VALUES (${record.operationId},'sport_notifications',${record.rowKey},${payloadHash})
        ON CONFLICT(operation_id) DO UPDATE SET operation_id=EXCLUDED.operation_id
          WHERE database_sync_receipts.payload_sha256=EXCLUDED.payload_sha256`,
      sql`INSERT INTO notification_tombstones(event_key,notification_id,reason)
        SELECT x.event_key,x.id,${payload.reason??"user_delete"}
        FROM jsonb_to_recordset(${JSON.stringify(existing)}::jsonb) AS x(id text,event_key text)
        ON CONFLICT(event_key) DO NOTHING`,
      sql`DELETE FROM sport_notifications
        WHERE id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`
    ]);
    const receipts = await sql`SELECT payload_sha256 FROM database_sync_receipts WHERE operation_id=${record.operationId} LIMIT 1` as unknown as Array<{payload_sha256:string}>;
    if (!receipts.length || String(receipts[0].payload_sha256) !== payloadHash) throw new Error("Notification delete receipt hash mismatch");
    return;
  }
  throw new Error("Unsupported sport_notifications operation");
}

type DailyAnalysisPayload = { id:string; analysisDate:string; sport:string; provider:string; matchCount:number; analysisText:string; generatedAt:string };

async function replayDailyAnalysis(databaseUrl: string, record: JournalRecord): Promise<void> {
  const sql=neon(databaseUrl);
  const payload=record.payload as unknown as DailyAnalysisPayload;
  if (!payload.id || !payload.analysisDate || !payload.sport || typeof payload.analysisText!=="string") {
    throw new Error("Invalid sport_daily_analyses journal payload");
  }
  const payloadHash=await sha256Hex(JSON.stringify(record.payload));
  await sql`WITH receipt AS (
      INSERT INTO database_sync_receipts (operation_id,entity,row_key,payload_sha256)
      VALUES (${record.operationId},'sport_daily_analyses',${record.rowKey},${payloadHash})
      ON CONFLICT (operation_id) DO UPDATE SET operation_id=EXCLUDED.operation_id
        WHERE database_sync_receipts.payload_sha256=EXCLUDED.payload_sha256
      RETURNING operation_id
    )
    INSERT INTO sport_daily_analyses (id,analysis_date,sport,provider,match_count,analysis_text,generated_at)
    SELECT ${payload.id},${payload.analysisDate},${payload.sport},${payload.provider},${payload.matchCount},${payload.analysisText},${payload.generatedAt}
    FROM receipt
    ON CONFLICT (analysis_date,sport) DO UPDATE SET id=EXCLUDED.id,provider=EXCLUDED.provider,
      match_count=EXCLUDED.match_count,analysis_text=EXCLUDED.analysis_text,generated_at=EXCLUDED.generated_at
    WHERE COALESCE(NULLIF(sport_daily_analyses.generated_at,'')::timestamptz,'epoch'::timestamptz) < EXCLUDED.generated_at::timestamptz`;
  const receipts=await sql`SELECT payload_sha256 FROM database_sync_receipts WHERE operation_id=${record.operationId} LIMIT 1` as unknown as Array<{payload_sha256:string}>;
  if(!receipts.length||String(receipts[0].payload_sha256)!==payloadHash) throw new Error("Daily analysis operation receipt hash mismatch");
}

async function replayPrediction(databaseUrl: string, record: JournalRecord): Promise<void> {
  const sql = neon(databaseUrl);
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
      league = CASE WHEN ${record.operation === "insert"} THEN EXCLUDED.league ELSE ai_predictions.league END,
      game = CASE WHEN ${record.operation === "insert"} THEN EXCLUDED.game ELSE ai_predictions.game END,
      game_time_utc = CASE WHEN ${record.operation === "insert"} THEN EXCLUDED.game_time_utc ELSE ai_predictions.game_time_utc END,
      market = CASE WHEN ${record.operation === "insert"} THEN EXCLUDED.market ELSE ai_predictions.market END,
      selection = CASE WHEN ${record.operation === "insert"} THEN EXCLUDED.selection ELSE ai_predictions.selection END,
      model_probability_pct = CASE WHEN ${record.operation === "insert"} THEN EXCLUDED.model_probability_pct ELSE ai_predictions.model_probability_pct END,
      fair_odds = CASE WHEN ${record.operation === "insert"} THEN EXCLUDED.fair_odds ELSE ai_predictions.fair_odds END,
      confidence = CASE WHEN ${record.operation === "insert"} THEN EXCLUDED.confidence ELSE ai_predictions.confidence END,
      verdict = CASE WHEN ${record.operation === "insert"} THEN EXCLUDED.verdict ELSE ai_predictions.verdict END,
      provider = CASE WHEN ${record.operation === "insert"} THEN EXCLUDED.provider ELSE ai_predictions.provider END,
      model_version = CASE WHEN ${record.operation === "insert"} THEN EXCLUDED.model_version ELSE ai_predictions.model_version END,
      bookmaker_odds = COALESCE(EXCLUDED.bookmaker_odds,ai_predictions.bookmaker_odds),
      bookmaker_name = COALESCE(EXCLUDED.bookmaker_name,ai_predictions.bookmaker_name),
      bookmaker_market = COALESCE(EXCLUDED.bookmaker_market,ai_predictions.bookmaker_market),
      bookmaker_probability_pct = COALESCE(EXCLUDED.bookmaker_probability_pct,ai_predictions.bookmaker_probability_pct),
      value_edge_pct = COALESCE(EXCLUDED.value_edge_pct,ai_predictions.value_edge_pct),
      expected_value_pct = COALESCE(EXCLUDED.expected_value_pct,ai_predictions.expected_value_pct),
      odds_provider = COALESCE(EXCLUDED.odds_provider,ai_predictions.odds_provider),
      odds_updated_at = COALESCE(EXCLUDED.odds_updated_at,ai_predictions.odds_updated_at)
    WHERE (${record.operation === "insert"} AND COALESCE(NULLIF(ai_predictions.created_at,'')::timestamptz,'epoch'::timestamptz) <= ${record.createdAt ?? "1970-01-01T00:00:00.000Z"}::timestamptz)
      OR (EXCLUDED.odds_updated_at IS NOT NULL
        AND (ai_predictions.odds_updated_at IS NULL
          OR ai_predictions.odds_updated_at < EXCLUDED.odds_updated_at))`;
  const receipts = await sql`SELECT payload_sha256 FROM database_sync_receipts WHERE operation_id = ${record.operationId} LIMIT 1` as unknown as Array<{payload_sha256:string}>;
  if (!receipts.length || String(receipts[0].payload_sha256) !== payloadHash) {
    throw new Error("Journal operation id already exists with a different payload hash");
  }
}

type ModelSnapshotPayload = {
  sport:string;
  run:{id:string;startedAt:string;completedAt:string;source:string;sampleCount:number;trainCount:number;validationCount:number;accuracyPct:number|null;brierScore:number|null;status:"completed"};
  ratings:Array<{sport:string;team:string;rating:number;matches:number}>;
  state:Array<{key:string;value:string}>;
};
async function replayModelSnapshot(databaseUrl:string,record:JournalRecord):Promise<void>{
 const sql=neon(databaseUrl);
 const payload=record.payload as unknown as ModelSnapshotPayload;
 if(!payload.sport||!payload.run?.id||payload.run.id!==record.rowKey||!Array.isArray(payload.ratings)||!Array.isArray(payload.state)){
  throw new Error("Invalid m_sports_model_snapshot journal payload");
 }
 const payloadHash=await sha256Hex(JSON.stringify(record.payload));
 const ratings=payload.ratings.map(row=>({sport:row.sport,team_name:row.team,rating:row.rating,matches:row.matches,updated_at:payload.run.completedAt}));
 const state=[...payload.state.map(row=>({state_key:row.key,state_value:row.value,updated_at:payload.run.completedAt})),{state_key:"neon_mirror_completed_at",state_value:payload.run.completedAt,updated_at:payload.run.completedAt}];
 await sql.transaction([
  sql`INSERT INTO database_sync_receipts (operation_id,entity,row_key,payload_sha256)
    VALUES (${record.operationId},'m_sports_model_snapshot',${record.rowKey},${payloadHash})
    ON CONFLICT (operation_id) DO UPDATE SET operation_id=EXCLUDED.operation_id
    WHERE database_sync_receipts.payload_sha256=EXCLUDED.payload_sha256`,
  sql`INSERT INTO m_sports_team_ratings (sport,team_name,rating,matches,updated_at)
    SELECT x.sport,x.team_name,x.rating,x.matches,x.updated_at
    FROM jsonb_to_recordset(${JSON.stringify(ratings)}::jsonb)
      AS x(sport text,team_name text,rating double precision,matches integer,updated_at text)
    WHERE EXISTS (SELECT 1 FROM database_sync_receipts WHERE operation_id=${record.operationId} AND payload_sha256=${payloadHash})
    ON CONFLICT (sport,team_name) DO UPDATE SET rating=EXCLUDED.rating,matches=EXCLUDED.matches,updated_at=EXCLUDED.updated_at
    WHERE COALESCE(NULLIF(m_sports_team_ratings.updated_at,'')::timestamptz,'epoch'::timestamptz) < EXCLUDED.updated_at::timestamptz`,
  sql`INSERT INTO m_sports_model_state (state_key,state_value,updated_at)
    SELECT x.state_key,x.state_value,x.updated_at
    FROM jsonb_to_recordset(${JSON.stringify(state)}::jsonb)
      AS x(state_key text,state_value text,updated_at text)
    WHERE EXISTS (SELECT 1 FROM database_sync_receipts WHERE operation_id=${record.operationId} AND payload_sha256=${payloadHash})
    ON CONFLICT (state_key) DO UPDATE SET state_value=EXCLUDED.state_value,updated_at=EXCLUDED.updated_at
    WHERE COALESCE(NULLIF(m_sports_model_state.updated_at,'')::timestamptz,'epoch'::timestamptz) < EXCLUDED.updated_at::timestamptz`,
  sql`INSERT INTO m_sports_training_runs
    (id,started_at,completed_at,source,sample_count,train_count,validation_count,accuracy_pct,brier_score,status,error_message)
    SELECT ${payload.run.id},${payload.run.startedAt},${payload.run.completedAt},${payload.run.source},${payload.run.sampleCount},${payload.run.trainCount},${payload.run.validationCount},${payload.run.accuracyPct},${payload.run.brierScore},${payload.run.status},NULL
    WHERE EXISTS (SELECT 1 FROM database_sync_receipts WHERE operation_id=${record.operationId} AND payload_sha256=${payloadHash})
    ON CONFLICT (id) DO NOTHING`
 ]);
 const receipts=await sql`SELECT payload_sha256 FROM database_sync_receipts WHERE operation_id=${record.operationId} LIMIT 1` as unknown as Array<{payload_sha256:string}>;
 if(!receipts.length||String(receipts[0].payload_sha256)!==payloadHash)throw new Error("Model snapshot receipt hash mismatch");
}

type TrainingFixtureBatchPayload = {
  fixtures:Array<{id:string;sport:string;competition:string;home:string;away:string;startsAt:string;homeScore:number;awayScore:number;source:string}>;
};
async function replayTrainingFixtureBatch(databaseUrl:string,record:JournalRecord):Promise<void>{
 const sql=neon(databaseUrl);
 const payload=record.payload as unknown as TrainingFixtureBatchPayload;
 if(!Array.isArray(payload.fixtures)||!payload.fixtures.length||payload.fixtures.some(row=>!row.id||!row.sport||!row.home||!row.away||!row.startsAt||!Number.isFinite(row.homeScore)||!Number.isFinite(row.awayScore))){
  throw new Error("Invalid m_sports_training_fixture_batch payload");
 }
 const payloadHash=await sha256Hex(JSON.stringify(record.payload));
 const rows=payload.fixtures.map(row=>({fixture_key:row.id,sport:row.sport,competition:row.competition,home_team:row.home,away_team:row.away,starts_at:row.startsAt,home_score:row.homeScore,away_score:row.awayScore,source:row.source}));
 await sql.transaction([
  sql`INSERT INTO database_sync_receipts (operation_id,entity,row_key,payload_sha256)
    VALUES (${record.operationId},'m_sports_training_fixture_batch',${record.rowKey},${payloadHash})
    ON CONFLICT (operation_id) DO UPDATE SET operation_id=EXCLUDED.operation_id
    WHERE database_sync_receipts.payload_sha256=EXCLUDED.payload_sha256`,
  sql`INSERT INTO m_sports_training_fixtures
    (fixture_key,sport,competition,home_team,away_team,starts_at,home_score,away_score,source)
    SELECT x.fixture_key,x.sport,x.competition,x.home_team,x.away_team,x.starts_at,x.home_score,x.away_score,x.source
    FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
      AS x(fixture_key text,sport text,competition text,home_team text,away_team text,starts_at text,home_score integer,away_score integer,source text)
    WHERE EXISTS (SELECT 1 FROM database_sync_receipts WHERE operation_id=${record.operationId} AND payload_sha256=${payloadHash})
    ON CONFLICT (fixture_key) DO NOTHING`
 ]);
 const receipts=await sql`SELECT payload_sha256 FROM database_sync_receipts WHERE operation_id=${record.operationId} LIMIT 1` as unknown as Array<{payload_sha256:string}>;
 if(!receipts.length||String(receipts[0].payload_sha256)!==payloadHash)throw new Error("Training fixture batch receipt hash mismatch");
 const mismatches=await sql`SELECT x.fixture_key FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
   AS x(fixture_key text,sport text,competition text,home_team text,away_team text,starts_at text,home_score integer,away_score integer,source text)
   JOIN m_sports_training_fixtures f USING(fixture_key)
   WHERE f.sport IS DISTINCT FROM x.sport OR f.competition IS DISTINCT FROM x.competition
     OR f.home_team IS DISTINCT FROM x.home_team OR f.away_team IS DISTINCT FROM x.away_team
     OR f.starts_at IS DISTINCT FROM x.starts_at OR f.home_score IS DISTINCT FROM x.home_score
     OR f.away_score IS DISTINCT FROM x.away_score
   LIMIT 1` as unknown as Array<{fixture_key:string}>;
 if(mismatches.length)throw new Error("Training fixture key collision with different row content: "+mismatches[0].fixture_key);
}

async function replayProviderFixtureBundle(databaseUrl: string, record: JournalRecord): Promise<void> {
  const sql = neon(databaseUrl);
  const payload = record.payload as unknown as ProviderFixtureBundle;
  const {competition,homeTeam,awayTeam,fixture}=payload;
  if (!competition?.id || !homeTeam?.id || !awayTeam?.id || !fixture?.id || fixture.id !== record.rowKey) {
    throw new Error("Invalid provider fixture bundle journal payload");
  }
  const payloadHash = await sha256Hex(JSON.stringify(record.payload));
  await sql.transaction([
    sql`INSERT INTO database_sync_receipts (operation_id,entity,row_key,payload_sha256)
      VALUES (${record.operationId},'provider_fixture_bundle',${record.rowKey},${payloadHash})
      ON CONFLICT (operation_id) DO UPDATE SET operation_id=EXCLUDED.operation_id
        WHERE database_sync_receipts.payload_sha256=EXCLUDED.payload_sha256`,
    sql`INSERT INTO competitions (id,sport_id,name,country,provider,provider_competition_id)
      SELECT ${competition.id},${competition.sportId},${competition.name},${competition.country},${competition.provider},${competition.providerCompetitionId}
      WHERE EXISTS (SELECT 1 FROM database_sync_receipts WHERE operation_id=${record.operationId} AND payload_sha256=${payloadHash})
      ON CONFLICT (provider,provider_competition_id) DO UPDATE SET name=EXCLUDED.name,country=EXCLUDED.country`,
    sql`INSERT INTO teams (id,sport_id,name,short_name,logo_url,provider,provider_team_id)
      SELECT ${homeTeam.id},${homeTeam.sportId},${homeTeam.name},${homeTeam.shortName},${homeTeam.logoUrl},${homeTeam.provider},${homeTeam.providerTeamId}
      WHERE EXISTS (SELECT 1 FROM database_sync_receipts WHERE operation_id=${record.operationId} AND payload_sha256=${payloadHash})
      ON CONFLICT (provider,provider_team_id) DO UPDATE SET name=EXCLUDED.name,logo_url=COALESCE(EXCLUDED.logo_url,teams.logo_url)`,
    sql`INSERT INTO teams (id,sport_id,name,short_name,logo_url,provider,provider_team_id)
      SELECT ${awayTeam.id},${awayTeam.sportId},${awayTeam.name},${awayTeam.shortName},${awayTeam.logoUrl},${awayTeam.provider},${awayTeam.providerTeamId}
      WHERE EXISTS (SELECT 1 FROM database_sync_receipts WHERE operation_id=${record.operationId} AND payload_sha256=${payloadHash})
      ON CONFLICT (provider,provider_team_id) DO UPDATE SET name=EXCLUDED.name,logo_url=COALESCE(EXCLUDED.logo_url,teams.logo_url)`,
    sql`INSERT INTO fixtures (id,competition_id,sport_id,home_team_id,away_team_id,starts_at,status,home_score,away_score,provider,provider_fixture_id,updated_at)
      SELECT ${fixture.id},${fixture.competitionId},${fixture.sportId},${fixture.homeTeamId},${fixture.awayTeamId},${fixture.startsAt},${fixture.status},${fixture.homeScore},${fixture.awayScore},${fixture.provider},${fixture.providerFixtureId},CURRENT_TIMESTAMP::text
      WHERE EXISTS (SELECT 1 FROM database_sync_receipts WHERE operation_id=${record.operationId} AND payload_sha256=${payloadHash})
      ON CONFLICT (provider,provider_fixture_id) DO UPDATE SET
        competition_id=EXCLUDED.competition_id,home_team_id=EXCLUDED.home_team_id,away_team_id=EXCLUDED.away_team_id,
        starts_at=EXCLUDED.starts_at,status=EXCLUDED.status,home_score=EXCLUDED.home_score,
        away_score=EXCLUDED.away_score,updated_at=CURRENT_TIMESTAMP::text
      WHERE COALESCE(NULLIF(fixtures.updated_at,'' )::timestamptz,'epoch'::timestamptz) <= ${record.createdAt}::timestamptz`
  ]);
  const receipts = await sql`SELECT payload_sha256 FROM database_sync_receipts WHERE operation_id=${record.operationId} LIMIT 1` as unknown as Array<{payload_sha256:string}>;
  if (!receipts.length || String(receipts[0].payload_sha256)!==payloadHash) {
    throw new Error("Provider fixture operation receipt hash mismatch");
  }
}

/** Replay only registered entity adapters. Unknown entities are quarantined, never guessed. */
export async function replayPendingSportsJournal(
  databaseUrl: string,
  d1: D1FailoverDatabase,
  limit = 100
): Promise<{ applied: number; conflicts: number; pending: number }> {
  if (!databaseUrl) throw new Error("NEON_DATABASE_URL is required for journal replay");
  const records = await listPendingFallbackWrites(d1, limit);
  let applied = 0;
  let conflicts = 0;
  for (const record of records) {
    try {
      await markFallbackWrite(d1, record.operationId, "processing");
      if (record.entity === "sport_notifications") await replayNotification(databaseUrl, record);
      else if (record.entity === "m_sports_model_snapshot") await replayModelSnapshot(databaseUrl, record);
      else if (record.entity === "m_sports_training_fixture_batch") await replayTrainingFixtureBatch(databaseUrl, record);
      else if (record.operation === "delete" || (record.entity !== "ai_predictions" && record.entity !== "provider_fixture_bundle" && record.entity !== "sport_daily_analyses" && record.entity !== "m_sports_training_fixture_batch")) {
        await markFallbackWrite(d1, record.operationId, "conflict", "No approved replay adapter for " + record.entity + "/" + record.operation);
        conflicts++;
        continue;
      } else if (record.entity === "ai_predictions") await replayPrediction(databaseUrl, record);
      else if (record.entity === "provider_fixture_bundle") await replayProviderFixtureBundle(databaseUrl, record);
      else await replayDailyAnalysis(databaseUrl, record);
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
