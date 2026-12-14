import { neon } from "@neondatabase/serverless";
import { trainEloModel, type LearningFixture } from "./mSportsLearning";
import { getSportModelProfile, VALIDATION_MINIMUM_SAMPLE_COUNT } from "./mSportsModels";

export type NeonHistoricalFixture = LearningFixture & {
  competition: string;
  source: string;
};

export type NeonTrainingFixtureRow = {
  id: string; sport: string; startsAt: string; homeScore: number; awayScore: number;
  home: string; away: string; competition: string | null;
};

/** Read the internal historical archive used by the Neon model engine. */
export async function listNeonTrainingFixtureResults(
  databaseUrl: string, sport: string, limit = 3000, days = 365
): Promise<NeonTrainingFixtureRow[]> {
  if (!databaseUrl) return [];
  const sql = neon(databaseUrl);
  const boundedLimit = Math.max(1, Math.min(3000, Math.floor(limit)));
  const boundedDays = Math.max(1, Math.min(3650, Math.floor(days)));
  const since = new Date(Date.now() - boundedDays * 86400000).toISOString();
  return await sql`SELECT fixture_key AS id, sport, starts_at AS "startsAt",
      home_score AS "homeScore", away_score AS "awayScore",
      home_team AS home, away_team AS away, competition
    FROM m_sports_training_fixtures
    WHERE sport = ${sport} AND home_score IS NOT NULL AND away_score IS NOT NULL
      AND starts_at >= ${since}
    ORDER BY starts_at DESC LIMIT ${boundedLimit}` as NeonTrainingFixtureRow[];
}

export type NeonModelInsightsData = {
  finished: NeonTrainingFixtureRow[];
  upcoming: Array<{id:string;sport:string;startsAt:string;home:string;away:string;competition:string|null}>;
  ratings: Array<{sport:string;team:string;rating:number;matches:number}>;
  state: Record<string,string>;
};

/** Single-source Neon snapshot for the model laboratory and insight pages. */
export async function loadNeonModelInsightsData(
  databaseUrl: string, sport = "all", limit = 3000
): Promise<NeonModelInsightsData> {
  if (!databaseUrl) throw new Error("NEON_DATABASE_URL is not configured");
  const sql = neon(databaseUrl);
  const boundedLimit = Math.max(1, Math.min(5000, Math.floor(limit)));
  const since = new Date(Date.now() - 365 * 86400000).toISOString();
  const [finished, upcoming, ratings, stateRows] = await Promise.all([
    sport === "all"
      ? sql`SELECT fixture_key AS id,sport,starts_at AS "startsAt",home_score AS "homeScore",away_score AS "awayScore",home_team AS home,away_team AS away,competition FROM m_sports_training_fixtures WHERE home_score IS NOT NULL AND away_score IS NOT NULL AND starts_at >= ${since} ORDER BY starts_at DESC LIMIT ${boundedLimit}`
      : sql`SELECT fixture_key AS id,sport,starts_at AS "startsAt",home_score AS "homeScore",away_score AS "awayScore",home_team AS home,away_team AS away,competition FROM m_sports_training_fixtures WHERE sport=${sport} AND home_score IS NOT NULL AND away_score IS NOT NULL AND starts_at >= ${since} ORDER BY starts_at DESC LIMIT ${boundedLimit}`,
    sport === "all"
      ? sql`SELECT f.id,f.sport_id AS sport,f.starts_at AS "startsAt",h.name AS home,a.name AS away,c.name AS competition FROM fixtures f JOIN teams h ON h.id=f.home_team_id JOIN teams a ON a.id=f.away_team_id LEFT JOIN competitions c ON c.id=f.competition_id WHERE f.starts_at > NOW() AND f.home_score IS NULL AND f.away_score IS NULL AND lower(trim(COALESCE(f.status,''))) NOT IN ('cancelled','canceled','postponed','abandoned','ft','aet','pen','finished','complete','completed') ORDER BY f.starts_at LIMIT ${boundedLimit}`
      : sql`SELECT f.id,f.sport_id AS sport,f.starts_at AS "startsAt",h.name AS home,a.name AS away,c.name AS competition FROM fixtures f JOIN teams h ON h.id=f.home_team_id JOIN teams a ON a.id=f.away_team_id LEFT JOIN competitions c ON c.id=f.competition_id WHERE f.sport_id=${sport} AND f.starts_at > NOW() AND f.home_score IS NULL AND f.away_score IS NULL AND lower(trim(COALESCE(f.status,''))) NOT IN ('cancelled','canceled','postponed','abandoned','ft','aet','pen','finished','complete','completed') ORDER BY f.starts_at LIMIT ${boundedLimit}`,
    sport === "all"
      ? sql`SELECT sport,team_name AS team,rating,matches FROM m_sports_team_ratings ORDER BY rating DESC LIMIT ${boundedLimit}`
      : sql`SELECT sport,team_name AS team,rating,matches FROM m_sports_team_ratings WHERE sport=${sport} ORDER BY rating DESC LIMIT ${boundedLimit}`,
    sql`SELECT state_key,state_value FROM m_sports_model_state`
  ]);
  return {
    finished: finished as NeonTrainingFixtureRow[],
    upcoming: upcoming as Array<{id:string;sport:string;startsAt:string;home:string;away:string;competition:string|null}>,
    ratings: ratings as Array<{sport:string;team:string;rating:number;matches:number}>,
    state: Object.fromEntries((stateRows as Array<{state_key:string;state_value:string}>).map(row=>[row.state_key,row.state_value]))
  };
}

export type NeonPromotionDecision = "promote" | "provisional" | "reject";

/** Never replace an existing model unless independent validation beats baseline and does not regress against the published reference. */
export function neonPromotionDecision(input: {
  hasExistingRatings: boolean;
  validationCount: number;
  accuracyPct: number | null;
  baselineAccuracyPct: number | null;
  brierScore: number | null;
  previousAccuracyPct?: number | null;
  previousBrierScore?: number | null;
}): NeonPromotionDecision {
  const hasPreviousValidation = input.previousAccuracyPct !== null && input.previousAccuracyPct !== undefined &&
    input.previousBrierScore !== null && input.previousBrierScore !== undefined &&
    Number.isFinite(input.previousAccuracyPct) && Number.isFinite(input.previousBrierScore);
  const beatsPrevious = !hasPreviousValidation ||
    (input.accuracyPct !== null && input.brierScore !== null &&
      input.accuracyPct >= input.previousAccuracyPct! &&
      input.brierScore <= input.previousBrierScore! &&
      (input.accuracyPct > input.previousAccuracyPct! || input.brierScore < input.previousBrierScore!));
  const validated = input.validationCount >= VALIDATION_MINIMUM_SAMPLE_COUNT &&
    input.accuracyPct !== null && input.baselineAccuracyPct !== null &&
    input.accuracyPct > input.baselineAccuracyPct &&
    input.brierScore !== null && input.brierScore < 0.7 && beatsPrevious;
  if (validated) return "promote";
  return input.hasExistingRatings ? "reject" : "provisional";
}

export type NeonTrainingSummary = {
  id: string;
  sport: string;
  sampleCount: number;
  trainCount: number;
  validationCount: number;
  accuracyPct: number | null;
  brierScore: number | null;
  status: "completed" | "insufficient_data" | "provisional" | "not_promoted";
  trainedAt: string;
};

/**
 * Neon-native learning path. It writes incoming history, trains from Neon only,
 * and atomically publishes candidate ratings + model state after validation.
 * It deliberately never reads or writes Cloudflare D1.
 */
export async function trainAndPublishNeonSportModel(
  databaseUrl: string,
  sport: string,
  incomingFixtures: NeonHistoricalFixture[],
  sourceLabel: string,
  runId: string,
  startedAt: string
): Promise<NeonTrainingSummary> {
  const profile = getSportModelProfile(sport);
  if (!profile) throw new Error("No dedicated M Sports model for " + sport);
  if (!databaseUrl) throw new Error("NEON_DATABASE_URL is required for Neon-native training");

  const sql = neon(databaseUrl);
  const updatedAt = new Date().toISOString();

  // Keep each provider batch small to bound the HTTP SQL payload and avoid
  // creating one enormous transaction for a long historical import.
  for (let offset = 0; offset < incomingFixtures.length; offset += 100) {
    const batch = incomingFixtures.slice(offset, offset + 100).map((fixture) => ({
      fixture_key: fixture.id,
      sport: fixture.sport,
      competition: fixture.competition || "Competition not supplied",
      home_team: fixture.home,
      away_team: fixture.away,
      starts_at: fixture.startsAt,
      home_score: fixture.homeScore,
      away_score: fixture.awayScore,
      source: fixture.source || sourceLabel,
      updated_at: updatedAt
    }));
    await sql`INSERT INTO m_sports_training_fixtures
      (fixture_key, sport, competition, home_team, away_team, starts_at, home_score, away_score, source, updated_at)
      SELECT x.fixture_key, x.sport, x.competition, x.home_team, x.away_team, x.starts_at,
        x.home_score, x.away_score, x.source, x.updated_at
      FROM jsonb_to_recordset(${JSON.stringify(batch)}::jsonb) AS x(
        fixture_key text, sport text, competition text, home_team text, away_team text,
        starts_at text, home_score integer, away_score integer, source text, updated_at text
      )
      ON CONFLICT (fixture_key) DO UPDATE SET
        competition = EXCLUDED.competition, home_team = EXCLUDED.home_team,
        away_team = EXCLUDED.away_team, starts_at = EXCLUDED.starts_at,
        home_score = EXCLUDED.home_score, away_score = EXCLUDED.away_score,
        source = EXCLUDED.source, updated_at = EXCLUDED.updated_at`;
  }

  // Close the live feedback loop from application predictions to verified Neon results.
  // A feedback failure must never block the independent historical Elo training run.
  try {
    const feedback = await settleNeonPredictionFeedback(databaseUrl, sport);
    if (feedback.newlySettled > 0) console.log("M Sports Neon prediction feedback", sport, feedback.newlySettled, feedback.accuracyPct, feedback.brierScore);
  } catch (feedbackError) {
    console.warn("M Sports Neon prediction feedback settlement unavailable", sport, String(feedbackError));
  }

  // Cover the complete current internal archive: the football history alone
  // exceeds the former 120k cap. The bounded limits still protect Worker memory.
  const historyLimit = sport === "football" ? 200000 : 75000;
  // Select the most recent bounded history first, then restore chronological
  // order for Elo replay. An ascending LIMIT would accidentally train on the
  // oldest fixtures and discard the newest seasons for football.
  const historicalRows = await sql`SELECT id, sport, home, away, "homeScore", "awayScore", "startsAt"
    FROM (
      SELECT fixture_key AS id, sport, home_team AS home, away_team AS away,
        home_score AS "homeScore", away_score AS "awayScore", starts_at AS "startsAt"
      FROM m_sports_training_fixtures
      WHERE sport = ${sport}
      ORDER BY starts_at DESC
      LIMIT ${historyLimit}
    ) AS recent_history
    ORDER BY "startsAt" ASC` as Array<LearningFixture>;

  const trained = trainEloModel(historicalRows);
  const completedAt = trained.trainedAt;
  if (trained.sampleCount < 20 || !trained.ratings.length) {
    const summary: NeonTrainingSummary = {
      id: runId, sport, sampleCount: trained.sampleCount, trainCount: trained.trainCount,
      validationCount: trained.validationCount, accuracyPct: null, brierScore: null,
      status: "insufficient_data", trainedAt: completedAt
    };
    await sql`INSERT INTO m_sports_training_runs
      (id, started_at, completed_at, source, sample_count, train_count, validation_count,
       accuracy_pct, brier_score, status, error_message)
      VALUES (${runId}, ${startedAt}, ${completedAt}, ${sourceLabel}, ${trained.sampleCount},
       ${trained.trainCount}, ${trained.validationCount}, NULL, NULL, 'insufficient_data',
       'At least 20 valid completed fixtures are required; active ratings were preserved.')
      ON CONFLICT (id) DO UPDATE SET completed_at = EXCLUDED.completed_at,
       sample_count = EXCLUDED.sample_count, train_count = EXCLUDED.train_count,
       validation_count = EXCLUDED.validation_count, status = EXCLUDED.status,
       error_message = EXCLUDED.error_message`;
    return summary;
  }

  const [previousValidationRows, sourceRows, existingRatingRows] = await Promise.all([
    sql`SELECT state_value FROM m_sports_model_state WHERE state_key = 'validation_by_sport' LIMIT 1`,
    sql`SELECT source, COUNT(*)::integer AS total FROM m_sports_training_fixtures
      WHERE sport = ${sport} GROUP BY source ORDER BY total DESC`,
    sql`SELECT COUNT(*)::integer AS total FROM m_sports_team_ratings WHERE sport = ${sport}`
  ]);
  const hasExistingRatings = Number(existingRatingRows[0]?.total ?? 0) > 0;
  let validationBySport: Record<string, unknown> = {};
  try {
    const raw = previousValidationRows[0]?.state_value;
    validationBySport = typeof raw === "string" ? JSON.parse(raw) as Record<string, unknown> : {};
  } catch {
    validationBySport = {};
  }
  const previousMetrics = validationBySport[sport] && typeof validationBySport[sport] === "object"
    ? validationBySport[sport] as Record<string, unknown>
    : null;
  const previousAccuracyPct = previousMetrics?.accuracyPct === undefined || previousMetrics.accuracyPct === null
    ? null : Number(previousMetrics.accuracyPct);
  const previousBrierScore = previousMetrics?.brierScore === undefined || previousMetrics.brierScore === null
    ? null : Number(previousMetrics.brierScore);
  const promotion = neonPromotionDecision({
    hasExistingRatings,
    validationCount: trained.validationCount,
    accuracyPct: trained.accuracyPct,
    baselineAccuracyPct: trained.baselineAccuracyPct,
    brierScore: trained.brierScore,
    previousAccuracyPct: Number.isFinite(previousAccuracyPct) ? previousAccuracyPct : null,
    previousBrierScore: Number.isFinite(previousBrierScore) ? previousBrierScore : null
  });
  if (promotion === "reject") {
    const summary: NeonTrainingSummary = {
      id: runId, sport, sampleCount: trained.sampleCount, trainCount: trained.trainCount,
      validationCount: trained.validationCount, accuracyPct: trained.accuracyPct, brierScore: trained.brierScore,
      status: "not_promoted", trainedAt: completedAt
    };
    await sql.transaction([
      sql`INSERT INTO m_sports_training_runs
        (id, started_at, completed_at, source, sample_count, train_count, validation_count,
         accuracy_pct, brier_score, status, error_message)
        VALUES (${runId}, ${startedAt}, ${completedAt}, ${sourceLabel}, ${trained.sampleCount},
         ${trained.trainCount}, ${trained.validationCount}, ${trained.accuracyPct}, ${trained.brierScore}, 'not_promoted',
         'Candidate did not beat the previous published model on the independent validation gate; active ratings and model state were preserved.')
        ON CONFLICT (id) DO UPDATE SET completed_at = EXCLUDED.completed_at,
         sample_count = EXCLUDED.sample_count, train_count = EXCLUDED.train_count,
         validation_count = EXCLUDED.validation_count, accuracy_pct = EXCLUDED.accuracy_pct,
         brier_score = EXCLUDED.brier_score, status = EXCLUDED.status,
         error_message = EXCLUDED.error_message`,
      sql`INSERT INTO m_sports_model_state (state_key, state_value, updated_at)
        VALUES (${"candidate_status_" + sport}, 'not_promoted', ${completedAt})
        ON CONFLICT (state_key) DO UPDATE SET state_value = EXCLUDED.state_value, updated_at = EXCLUDED.updated_at`,
      sql`INSERT INTO m_sports_model_state (state_key, state_value, updated_at)
        VALUES (${"last_attempt_at_" + sport}, ${startedAt}, ${completedAt})
        ON CONFLICT (state_key) DO UPDATE SET state_value = EXCLUDED.state_value, updated_at = EXCLUDED.updated_at`
    ]);
    return summary;
  }
  const provisional = promotion === "provisional";
  const validationReady = promotion === "promote";
  if (promotion === "promote") Object.assign(validationBySport, trained.validationBySport);
  else delete validationBySport[sport];
  const dataSources = (sourceRows as Array<{ source: string; total: number }>).map(row => row.source + " (" + row.total + ")").join(" · ") || sourceLabel;
  const metrics = trained.validationBySport[sport];
  const state: Array<[string, string]> = [
    ["model_version", profile.id + " " + profile.version],
    ["model_version_" + sport, profile.id + " " + profile.version],
    ["algorithm", profile.algorithm],
    ["algorithm_" + sport, profile.algorithm],
    ["sample_count", String(trained.sampleCount)],
    ["sample_count_" + sport, String(trained.sampleCount)],
    ["train_count", String(trained.trainCount)],
    ["train_count_" + sport, String(trained.trainCount)],
    ["validation_count", String(trained.validationCount)],
    ["validation_count_" + sport, String(trained.validationCount)],
    ["accuracy_pct", !validationReady || trained.accuracyPct === null ? "" : String(trained.accuracyPct)],
    ["accuracy_pct_" + sport, !validationReady || trained.accuracyPct === null ? "" : String(trained.accuracyPct)],
    ["baseline_accuracy_pct", !validationReady || trained.baselineAccuracyPct === null ? "" : String(trained.baselineAccuracyPct)],
    ["baseline_accuracy_pct_" + sport, !validationReady || trained.baselineAccuracyPct === null ? "" : String(trained.baselineAccuracyPct)],
    ["balanced_accuracy_pct", !validationReady || trained.balancedAccuracyPct === null ? "" : String(trained.balancedAccuracyPct)],
    ["balanced_accuracy_pct_" + sport, !validationReady || trained.balancedAccuracyPct === null ? "" : String(trained.balancedAccuracyPct)],
    ["brier_score", !validationReady || trained.brierScore === null ? "" : String(trained.brierScore)],
    ["brier_score_" + sport, !validationReady || trained.brierScore === null ? "" : String(trained.brierScore)],
    ["validation_by_sport", JSON.stringify(validationBySport)],
    ["team_count", String(trained.ratings.length)],
    ["trained_at", completedAt],
    ["trained_at_" + sport, completedAt],
    ["last_attempt_at", startedAt],
    ["last_attempt_at_" + sport, startedAt],
    ["last_error", ""],
    ["last_error_" + sport, ""],
    ["contextual_samples", String(trained.contextualSamples)],
    ["contextual_samples_" + sport, String(trained.contextualSamples)],
    ["feature_coverage", JSON.stringify(trained.featureCoverage)],
    ["feature_coverage_" + sport, JSON.stringify(trained.featureCoverage)],
    ["training_status", provisional ? "provisional" : "trained"],
    ["training_status_" + sport, provisional ? "provisional" : "trained"],
    ["data_sources", dataSources],
    ["data_sources_" + sport, dataSources]
  ];

  const statements = [];
  for (let offset = 0; offset < trained.ratings.length; offset += 200) {
    const batch = trained.ratings.slice(offset, offset + 200).map((row) => ({
      sport: row.sport, team_name: row.team, rating: row.rating,
      matches: row.matches, updated_at: completedAt
    }));
    statements.push(sql`INSERT INTO m_sports_team_ratings (sport, team_name, rating, matches, updated_at)
      SELECT x.sport, x.team_name, x.rating, x.matches, x.updated_at
      FROM jsonb_to_recordset(${JSON.stringify(batch)}::jsonb) AS x(
        sport text, team_name text, rating double precision, matches integer, updated_at text
      )
      ON CONFLICT (sport, team_name) DO UPDATE SET
        rating = EXCLUDED.rating, matches = EXCLUDED.matches, updated_at = EXCLUDED.updated_at`);
  }
  for (const [key, value] of state) {
    statements.push(sql`INSERT INTO m_sports_model_state (state_key, state_value, updated_at)
      VALUES (${key}, ${value}, ${completedAt})
      ON CONFLICT (state_key) DO UPDATE SET state_value = EXCLUDED.state_value,
        updated_at = EXCLUDED.updated_at`);
  }
  statements.push(sql`INSERT INTO m_sports_training_runs
    (id, started_at, completed_at, source, sample_count, train_count, validation_count,
     accuracy_pct, brier_score, status, error_message)
    VALUES (${runId}, ${startedAt}, ${completedAt}, ${sourceLabel}, ${trained.sampleCount},
      ${trained.trainCount}, ${trained.validationCount},
      ${validationReady ? trained.accuracyPct : null},
      ${validationReady ? trained.brierScore : null}, ${provisional ? "provisional" : "completed"},
      ${provisional ? "Provisional bootstrap; no previous active ratings existed." : null})
    ON CONFLICT (id) DO UPDATE SET completed_at = EXCLUDED.completed_at,
      sample_count = EXCLUDED.sample_count, train_count = EXCLUDED.train_count,
      validation_count = EXCLUDED.validation_count, accuracy_pct = EXCLUDED.accuracy_pct,
      brier_score = EXCLUDED.brier_score, status = EXCLUDED.status, error_message = EXCLUDED.error_message`);
  await sql.transaction(statements);

  return {
    id: runId, sport, sampleCount: trained.sampleCount, trainCount: trained.trainCount,
    validationCount: trained.validationCount,
    accuracyPct: validationReady ? trained.accuracyPct : null,
    brierScore: validationReady ? trained.brierScore : null,
    status: provisional ? "provisional" : "completed", trainedAt: completedAt
  };
}


export type NeonPredictionFeedbackRow = {
  id: string;
  predictionKey: string;
  sport: string;
  league: string;
  game: string;
  gameTimeUtc: string;
  market: string;
  selection: string;
  modelProbabilityPct: number;
  fairOdds: number | null;
  confidence: string;
  verdict: string;
  modelVersion: string;
  bookmakerOdds: number | null;
  bookmakerName: string | null;
  bookmakerMarket: string | null;
  bookmakerProbabilityPct: number | null;
  valueEdgePct: number | null;
  expectedValuePct: number | null;
  oddsProvider: string | null;
  oddsUpdatedAt: string | null;
};

/** Mirror predictions emitted by the live application to Neon without reading D1. */
export async function mirrorNeonPredictions(
  databaseUrl: string,
  predictions: NeonPredictionFeedbackRow[]
): Promise<number> {
  if (!databaseUrl || !predictions.length) return 0;
  const sql = neon(databaseUrl);
  let written = 0;
  for (let offset = 0; offset < predictions.length; offset += 100) {
    const batch = predictions.slice(offset, offset + 100).map((p) => ({
      id: p.id, prediction_key: p.predictionKey, sport: p.sport, league: p.league,
      game: p.game, game_time_utc: p.gameTimeUtc, market: p.market, selection: p.selection,
      model_probability_pct: p.modelProbabilityPct, fair_odds: p.fairOdds,
      confidence: p.confidence, verdict: p.verdict, provider: "M Sports local",
      model_version: p.modelVersion, bookmaker_odds: p.bookmakerOdds,
      bookmaker_name: p.bookmakerName, bookmaker_market: p.bookmakerMarket,
      bookmaker_probability_pct: p.bookmakerProbabilityPct, value_edge_pct: p.valueEdgePct,
      expected_value_pct: p.expectedValuePct, odds_provider: p.oddsProvider,
      odds_updated_at: p.oddsUpdatedAt
    }));
    const rows = await sql`INSERT INTO ai_predictions
      (id, prediction_key, sport, league, game, game_time_utc, market, selection,
       model_probability_pct, fair_odds, confidence, verdict, provider, model_version,
       bookmaker_odds, bookmaker_name, bookmaker_market, bookmaker_probability_pct,
       value_edge_pct, expected_value_pct, odds_provider, odds_updated_at)
      SELECT x.id, x.prediction_key, x.sport, x.league, x.game, x.game_time_utc, x.market,
        x.selection, x.model_probability_pct, x.fair_odds, x.confidence, x.verdict,
        x.provider, x.model_version, x.bookmaker_odds, x.bookmaker_name, x.bookmaker_market,
        x.bookmaker_probability_pct, x.value_edge_pct, x.expected_value_pct,
        x.odds_provider, x.odds_updated_at
      FROM jsonb_to_recordset(${JSON.stringify(batch)}::jsonb) AS x(
        id text, prediction_key text, sport text, league text, game text, game_time_utc text,
        market text, selection text, model_probability_pct double precision, fair_odds double precision,
        confidence text, verdict text, provider text, model_version text, bookmaker_odds double precision,
        bookmaker_name text, bookmaker_market text, bookmaker_probability_pct double precision,
        value_edge_pct double precision, expected_value_pct double precision, odds_provider text,
        odds_updated_at text
      )
      ON CONFLICT (prediction_key) DO UPDATE SET
        model_probability_pct = EXCLUDED.model_probability_pct,
        bookmaker_odds = COALESCE(EXCLUDED.bookmaker_odds, ai_predictions.bookmaker_odds),
        bookmaker_name = COALESCE(EXCLUDED.bookmaker_name, ai_predictions.bookmaker_name),
        bookmaker_market = COALESCE(EXCLUDED.bookmaker_market, ai_predictions.bookmaker_market),
        bookmaker_probability_pct = COALESCE(EXCLUDED.bookmaker_probability_pct, ai_predictions.bookmaker_probability_pct),
        value_edge_pct = COALESCE(EXCLUDED.value_edge_pct, ai_predictions.value_edge_pct),
        expected_value_pct = COALESCE(EXCLUDED.expected_value_pct, ai_predictions.expected_value_pct),
        odds_provider = COALESCE(EXCLUDED.odds_provider, ai_predictions.odds_provider),
        odds_updated_at = COALESCE(EXCLUDED.odds_updated_at, ai_predictions.odds_updated_at)
      RETURNING id`;
    written += rows.length;
  }
  return written;
}

/**
 * Settle mirrored M Sports picks against completed fixtures already imported into
 * Neon, then persist outcome/error diagnostics. No D1 reads or writes occur here.
 */
export async function settleNeonPredictionFeedback(databaseUrl: string, sport: string): Promise<{
  newlySettled: number;
  evaluatedCount: number;
  accuracyPct: number | null;
  brierScore: number | null;
}> {
  if (!databaseUrl) return { newlySettled: 0, evaluatedCount: 0, accuracyPct: null, brierScore: null };
  const profile = getSportModelProfile(sport);
  if (!profile) return { newlySettled: 0, evaluatedCount: 0, accuracyPct: null, brierScore: null };
  const activeModelVersion = profile.version;
  const versionKey = activeModelVersion.replace(/[^a-zA-Z0-9]+/g, "_");
  const sql = neon(databaseUrl);
  const updated = await sql`UPDATE ai_predictions p
    SET actual_outcome = CASE
          WHEN f.home_score > f.away_score THEN 'home'
          WHEN f.home_score < f.away_score THEN 'away'
          ELSE 'draw' END,
        actual_home_score = f.home_score,
        actual_away_score = f.away_score,
        prediction_result = CASE
          WHEN lower(trim(p.selection)) IN ('home','1') OR lower(trim(p.selection)) = lower(trim(f.home_team))
            OR lower(trim(p.selection)) LIKE '%' || lower(trim(f.home_team)) || '%'
            THEN CASE WHEN f.home_score > f.away_score THEN 'won' ELSE 'lost' END
          WHEN lower(trim(p.selection)) IN ('away','2') OR lower(trim(p.selection)) = lower(trim(f.away_team))
            OR lower(trim(p.selection)) LIKE '%' || lower(trim(f.away_team)) || '%'
            THEN CASE WHEN f.away_score > f.home_score THEN 'won' ELSE 'lost' END
          WHEN lower(trim(p.selection)) IN ('draw','tie','x','match nul')
            THEN CASE WHEN f.home_score = f.away_score THEN 'won' ELSE 'lost' END
          ELSE 'unrated' END,
        result_status = 'settled',
        evaluated_at = CURRENT_TIMESTAMP
    FROM m_sports_training_fixtures f
    WHERE p.sport = ${sport}
      AND p.provider = 'M Sports local'
      AND p.model_version = ${activeModelVersion}
      AND p.result_status = 'pending'
      AND p.game_time_utc IS NOT NULL
      AND p.game_time_utc::timestamptz::date = f.starts_at::timestamptz::date
      AND p.game ILIKE '%' || f.home_team || '%'
      AND p.game ILIKE '%' || f.away_team || '%'
      AND f.sport = p.sport
    RETURNING p.id`;
  const rows = await sql`SELECT model_probability_pct, prediction_result
    FROM ai_predictions
    WHERE sport = ${sport} AND provider = 'M Sports local'
      AND model_version = ${activeModelVersion}
      AND result_status = 'settled'
      AND prediction_result IN ('won','lost')
      AND model_probability_pct IS NOT NULL
    ORDER BY evaluated_at DESC NULLS LAST LIMIT 2000`;
  const count = rows.length;
  let accuracyPct: number | null = null;
  let brierScore: number | null = null;
  if (count) {
    const wins = rows.filter((r: Record<string, unknown>) => r.prediction_result === "won").length;
    accuracyPct = Number((wins / count * 100).toFixed(2));
    brierScore = Number((rows.reduce((sum: number, r: Record<string, unknown>) => {
      const probability = Math.max(0, Math.min(1, Number(r.model_probability_pct) / 100));
      const actual = r.prediction_result === "won" ? 1 : 0;
      return sum + (probability - actual) ** 2;
    }, 0) / count).toFixed(5));
  }
  const updatedAt = new Date().toISOString();
  const state = [
    ["prediction_feedback_count_" + sport, String(count)],
    ["prediction_feedback_accuracy_pct_" + sport, accuracyPct === null ? "" : String(accuracyPct)],
    ["prediction_feedback_brier_score_" + sport, brierScore === null ? "" : String(brierScore)],
    ["prediction_feedback_updated_at_" + sport, updatedAt],
    ["prediction_feedback_model_version_" + sport, activeModelVersion],
    ["prediction_feedback_count_" + sport + "_" + versionKey, String(count)],
    ["prediction_feedback_accuracy_pct_" + sport + "_" + versionKey, accuracyPct === null ? "" : String(accuracyPct)],
    ["prediction_feedback_brier_score_" + sport + "_" + versionKey, brierScore === null ? "" : String(brierScore)]
  ];
  await sql.transaction(state.map(([key, value]) => sql`INSERT INTO m_sports_model_state (state_key, state_value, updated_at)
    VALUES (${key}, ${value}, ${updatedAt})
    ON CONFLICT (state_key) DO UPDATE SET state_value = EXCLUDED.state_value, updated_at = EXCLUDED.updated_at`));
  return { newlySettled: updated.length, evaluatedCount: count, accuracyPct, brierScore };
}

/** Latest run lookup used by the manual training endpoint without querying D1. */
export async function getLatestNeonTrainingRun(databaseUrl: string, sport?: string): Promise<Record<string, unknown> | null> {
  if (!databaseUrl) return null;
  const sql = neon(databaseUrl);
  const rows = sport
    ? await sql`SELECT id, started_at AS "startedAt", completed_at AS "completedAt",
        sample_count AS "sampleCount", train_count AS "trainCount",
        validation_count AS "validationCount", accuracy_pct AS "accuracyPct",
        brier_score AS "brierScore", status, error_message AS "errorMessage"
      FROM m_sports_training_runs WHERE source LIKE ${sport + " ·%"}
      ORDER BY started_at DESC LIMIT 1`
    : await sql`SELECT id, started_at AS "startedAt", completed_at AS "completedAt",
        sample_count AS "sampleCount", train_count AS "trainCount",
        validation_count AS "validationCount", accuracy_pct AS "accuracyPct",
        brier_score AS "brierScore", status, error_message AS "errorMessage"
      FROM m_sports_training_runs ORDER BY started_at DESC LIMIT 1`;
  return (rows[0] as Record<string, unknown> | undefined) ?? null;
}


/** Reads the active ratings for one discipline from Neon, never D1. */
export async function loadNeonRatings(databaseUrl: string, sport: string, limit = 1000): Promise<Array<{ sport: string; team: string; rating: number; matches: number }>> {
  if (!databaseUrl) return [];
  const sql = neon(databaseUrl);
  const boundedLimit = Math.max(1, Math.min(5000, Math.floor(limit)));
  return await sql`SELECT sport, team_name AS team, rating, matches
    FROM m_sports_team_ratings WHERE sport = ${sport}
    ORDER BY matches DESC LIMIT ${boundedLimit}` as Array<{ sport: string; team: string; rating: number; matches: number }>;
}


/** Reads model metadata from Neon for health/status pages without D1 queries. */
export async function loadNeonModelState(databaseUrl: string): Promise<Record<string, string>> {
  if (!databaseUrl) return {};
  const sql = neon(databaseUrl);
  const rows = await sql`SELECT state_key, state_value FROM m_sports_model_state`;
  return Object.fromEntries(rows.map((row: Record<string, unknown>) => [String(row.state_key), String(row.state_value)]));
}


export type NeonTrainingOverview = {
  state: Record<string, string>;
  latestRun: Record<string, unknown> | null;
  recentRuns: Array<Record<string, unknown>>;
  teamCount: number;
  fixtureCount: number;
  trainingFixtureCount: number;
  trainingDataBySport: Array<Record<string, unknown>>;
};

/** Compact training-lab snapshot sourced entirely from Neon. */
export async function getNeonTrainingOverview(databaseUrl: string, sport?: string, allSports = false): Promise<NeonTrainingOverview> {
  const sql = neon(databaseUrl);
  const filter = sport || "";
  const [stateRows, latestRows, recentRows, countsRows, coverageRows] = await Promise.all([
    sql`SELECT state_key, state_value FROM m_sports_model_state`,
    allSports ? Promise.resolve([]) : filter
      ? sql`SELECT id, started_at AS "startedAt", completed_at AS "completedAt", sample_count AS "sampleCount",
          train_count AS "trainCount", validation_count AS "validationCount", accuracy_pct AS "accuracyPct",
          brier_score AS "brierScore", status FROM m_sports_training_runs
        WHERE source LIKE ${filter + " ·%"} ORDER BY started_at DESC LIMIT 1`
      : sql`SELECT id, started_at AS "startedAt", completed_at AS "completedAt", sample_count AS "sampleCount",
          train_count AS "trainCount", validation_count AS "validationCount", accuracy_pct AS "accuracyPct",
          brier_score AS "brierScore", status FROM m_sports_training_runs ORDER BY started_at DESC LIMIT 1`,
    allSports ? Promise.resolve([]) : filter
      ? sql`SELECT id, started_at AS "startedAt", completed_at AS "completedAt", sample_count AS "sampleCount",
          train_count AS "trainCount", validation_count AS "validationCount", accuracy_pct AS "accuracyPct",
          brier_score AS "brierScore", status FROM m_sports_training_runs
        WHERE source LIKE ${filter + " ·%"} ORDER BY started_at DESC LIMIT 10`
      : sql`SELECT id, started_at AS "startedAt", completed_at AS "completedAt", sample_count AS "sampleCount",
          train_count AS "trainCount", validation_count AS "validationCount", accuracy_pct AS "accuracyPct",
          brier_score AS "brierScore", status FROM m_sports_training_runs ORDER BY started_at DESC LIMIT 10`,
    filter
      ? sql`SELECT
          (SELECT COUNT(*)::integer FROM m_sports_team_ratings WHERE sport = ${filter}) AS "teamCount",
          (SELECT COUNT(*)::integer FROM fixtures WHERE sport_id = ${filter} AND lower(status) IN ('finished','ft','aet','pen','full time','final','ended','complete','completed') AND home_score IS NOT NULL AND away_score IS NOT NULL) AS "fixtureCount",
          (SELECT COUNT(*)::integer FROM m_sports_training_fixtures WHERE sport = ${filter}) AS "trainingFixtureCount"`
      : sql`SELECT
          (SELECT COUNT(*)::integer FROM m_sports_team_ratings) AS "teamCount",
          (SELECT COUNT(*)::integer FROM fixtures WHERE lower(status) IN ('finished','ft','aet','pen','full time','final','ended','complete','completed') AND home_score IS NOT NULL AND away_score IS NOT NULL) AS "fixtureCount",
          (SELECT COUNT(*)::integer FROM m_sports_training_fixtures) AS "trainingFixtureCount"`,
    sql`WITH counts AS (
        SELECT sport, COUNT(DISTINCT lower(home_team) || '|' || lower(away_team) || '|' || starts_at::date::text)::integer AS "sampleCount",
          MIN(starts_at) AS "firstMatchAt", MAX(starts_at) AS "lastMatchAt"
        FROM m_sports_training_fixtures GROUP BY sport
      ), team_rows AS (
        SELECT sport, lower(home_team) AS team FROM m_sports_training_fixtures
        UNION SELECT sport, lower(away_team) AS team FROM m_sports_training_fixtures
      ), team_counts AS (
        SELECT sport, COUNT(*)::integer AS teams FROM team_rows GROUP BY sport
      )
      SELECT counts.sport, counts."sampleCount", COALESCE(team_counts.teams, 0) AS teams,
        counts."firstMatchAt", counts."lastMatchAt"
      FROM counts LEFT JOIN team_counts ON team_counts.sport = counts.sport
      ORDER BY counts."sampleCount" DESC`
  ]);
  const state = Object.fromEntries(stateRows.map((row: Record<string, unknown>) => [String(row.state_key), String(row.state_value)]));
  const counts = countsRows[0] as Record<string, unknown> | undefined;
  return {
    state,
    latestRun: (latestRows[0] as Record<string, unknown> | undefined) ?? null,
    recentRuns: recentRows as Array<Record<string, unknown>>,
    teamCount: Number(counts?.teamCount ?? 0),
    fixtureCount: Number(counts?.fixtureCount ?? 0),
    trainingFixtureCount: Number(counts?.trainingFixtureCount ?? 0),
    trainingDataBySport: coverageRows as Array<Record<string, unknown>>
  };
}
