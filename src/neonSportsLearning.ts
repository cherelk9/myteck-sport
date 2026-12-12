import { neon } from "@neondatabase/serverless";
import { trainEloModel, type LearningFixture } from "./mSportsLearning";
import { getSportModelProfile, VALIDATION_MINIMUM_SAMPLE_COUNT } from "./mSportsModels";

export type NeonHistoricalFixture = LearningFixture & {
  competition: string;
  source: string;
};

export type NeonPromotionDecision = "promote" | "provisional" | "reject";

/** Never replace an existing model unless independent validation beats a simple baseline. */
export function neonPromotionDecision(input: {
  hasExistingRatings: boolean;
  validationCount: number;
  accuracyPct: number | null;
  baselineAccuracyPct: number | null;
  brierScore: number | null;
}): NeonPromotionDecision {
  const validated = input.validationCount >= VALIDATION_MINIMUM_SAMPLE_COUNT &&
    input.accuracyPct !== null && input.baselineAccuracyPct !== null &&
    input.accuracyPct > input.baselineAccuracyPct &&
    input.brierScore !== null && input.brierScore < 0.7;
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

  const historicalRows = await sql`SELECT fixture_key AS id, sport, home_team AS home,
      away_team AS away, home_score AS "homeScore", away_score AS "awayScore",
      starts_at AS "startsAt"
    FROM m_sports_training_fixtures
    WHERE sport = ${sport}
    ORDER BY starts_at ASC
    LIMIT ${sport === "football" ? 120000 : 60000}` as Array<LearningFixture>;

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
  const promotion = neonPromotionDecision({
    hasExistingRatings,
    validationCount: trained.validationCount,
    accuracyPct: trained.accuracyPct,
    baselineAccuracyPct: trained.baselineAccuracyPct,
    brierScore: trained.brierScore
  });
  if (promotion === "reject") {
    const summary: NeonTrainingSummary = {
      id: runId, sport, sampleCount: trained.sampleCount, trainCount: trained.trainCount,
      validationCount: trained.validationCount, accuracyPct: null, brierScore: null,
      status: "not_promoted", trainedAt: completedAt
    };
    await sql.transaction([
      sql`INSERT INTO m_sports_training_runs
        (id, started_at, completed_at, source, sample_count, train_count, validation_count,
         accuracy_pct, brier_score, status, error_message)
        VALUES (${runId}, ${startedAt}, ${completedAt}, ${sourceLabel}, ${trained.sampleCount},
         ${trained.trainCount}, ${trained.validationCount}, NULL, NULL, 'not_promoted',
         'Candidate did not beat the independent validation promotion gate; active ratings were preserved.')
        ON CONFLICT (id) DO UPDATE SET completed_at = EXCLUDED.completed_at,
         sample_count = EXCLUDED.sample_count, train_count = EXCLUDED.train_count,
         validation_count = EXCLUDED.validation_count, status = EXCLUDED.status,
         error_message = EXCLUDED.error_message`,
      sql`INSERT INTO m_sports_model_state (state_key, state_value, updated_at)
        VALUES (${"training_status_" + sport}, 'needs_validation', ${completedAt})
        ON CONFLICT (state_key) DO UPDATE SET state_value = EXCLUDED.state_value, updated_at = EXCLUDED.updated_at`,
      sql`INSERT INTO m_sports_model_state (state_key, state_value, updated_at)
        VALUES (${"last_attempt_at_" + sport}, ${startedAt}, ${completedAt})
        ON CONFLICT (state_key) DO UPDATE SET state_value = EXCLUDED.state_value, updated_at = EXCLUDED.updated_at`
    ]);
    return summary;
  }
  const provisional = promotion === "provisional";
  const validationReady = promotion === "promote";
  let validationBySport: Record<string, unknown> = {};
  try {
    const raw = previousValidationRows[0]?.state_value;
    validationBySport = typeof raw === "string" ? JSON.parse(raw) as Record<string, unknown> : {};
  } catch {
    validationBySport = {};
  }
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
