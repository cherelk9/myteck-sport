import { neon } from "@neondatabase/serverless";

export type NeonModelSnapshot = {
  sport: string;
  run: {
    id: string;
    startedAt: string;
    completedAt: string;
    source: string;
    sampleCount: number;
    trainCount: number;
    validationCount: number;
    accuracyPct: number | null;
    brierScore: number | null;
    status: "completed";
  };
  ratings: Array<{ sport: string; team: string; rating: number; matches: number }>;
  state: Array<{ key: string; value: string }>;
};

/**
 * Stores a completed model snapshot in Neon as an optional archive.
 * D1 remains authoritative; callers must catch failures and never gate predictions on this.
 */
export async function mirrorModelSnapshotToNeon(
  databaseUrl: string,
  snapshot: NeonModelSnapshot
): Promise<void> {
  if (!databaseUrl) return;
  const sql = neon(databaseUrl);
  const ratings = snapshot.ratings.map((row) => ({
    sport: row.sport,
    team_name: row.team,
    rating: row.rating,
    matches: row.matches,
    updated_at: snapshot.run.completedAt
  }));
  const state = snapshot.state.map((row) => ({
    state_key: row.key,
    state_value: row.value
  }));
  state.push({
    state_key: "neon_mirror_completed_at",
    state_value: snapshot.run.completedAt
  });

  const statements = [
    sql`DELETE FROM m_sports_team_ratings WHERE sport = ${snapshot.sport}`,
    sql`INSERT INTO m_sports_team_ratings (sport, team_name, rating, matches, updated_at)
        SELECT x.sport, x.team_name, x.rating, x.matches, x.updated_at
        FROM jsonb_to_recordset(${JSON.stringify(ratings)}::jsonb)
          AS x(sport text, team_name text, rating double precision, matches integer, updated_at text)
        ON CONFLICT (sport, team_name) DO UPDATE SET
          rating = EXCLUDED.rating, matches = EXCLUDED.matches, updated_at = EXCLUDED.updated_at`,
    sql`INSERT INTO m_sports_model_state (state_key, state_value, updated_at)
        SELECT x.state_key, x.state_value, ${snapshot.run.completedAt}
        FROM jsonb_to_recordset(${JSON.stringify(state)}::jsonb)
          AS x(state_key text, state_value text)
        ON CONFLICT (state_key) DO UPDATE SET
          state_value = EXCLUDED.state_value, updated_at = EXCLUDED.updated_at`,
    sql`INSERT INTO m_sports_training_runs
        (id, started_at, completed_at, source, sample_count, train_count, validation_count, accuracy_pct, brier_score, status, error_message)
        VALUES (${snapshot.run.id}, ${snapshot.run.startedAt}, ${snapshot.run.completedAt},
          ${snapshot.run.source}, ${snapshot.run.sampleCount}, ${snapshot.run.trainCount},
          ${snapshot.run.validationCount}, ${snapshot.run.accuracyPct}, ${snapshot.run.brierScore},
          ${snapshot.run.status}, NULL)
        ON CONFLICT (id) DO UPDATE SET
          completed_at = EXCLUDED.completed_at, sample_count = EXCLUDED.sample_count,
          train_count = EXCLUDED.train_count, validation_count = EXCLUDED.validation_count,
          accuracy_pct = EXCLUDED.accuracy_pct, brier_score = EXCLUDED.brier_score,
          status = EXCLUDED.status, error_message = NULL`
  ];
  await sql.transaction(statements);
}


/**
 * Reads only missing team ratings when D1 has no usable rating for a requested team.
 * This is a rare, optional fallback; normal prediction requests never need Neon.
 */
export async function loadTeamRatingsFromNeon(
  databaseUrl: string,
  sport: string,
  teamNames: string[]
): Promise<Array<{ team_name: string; rating: number; matches: number }>> {
  if (!databaseUrl || !teamNames.length) return [];
  const sql = neon(databaseUrl);
  return await sql`SELECT team_name, rating, matches
    FROM m_sports_team_ratings
    WHERE sport = ${sport} AND team_name = ANY(${teamNames})
    ORDER BY matches DESC LIMIT 20` as Array<{ team_name: string; rating: number; matches: number }>;
}
