import { neon } from "@neondatabase/serverless";

export type UpcomingNeonFixture = {
  id: string;
  competition_id: string | null;
  sport: string;
  start_time: string;
  status: string;
  provider: string;
  providerFixtureId: string | null;
  home_team: string;
  away_team: string;
  competition: string | null;
};

/** Neon-first read of the application's own fixture catalogue. */
export async function listUpcomingNeonFixtures(
  databaseUrl: string,
  sport: string,
  afterIso: string,
  limit = 5000
): Promise<UpcomingNeonFixture[]> {
  if (!databaseUrl) return [];
  const sql = neon(databaseUrl);
  const boundedLimit = Math.max(1, Math.min(5000, Math.floor(limit)));
  return await sql`SELECT
      f.id,
      f.competition_id,
      f.sport_id AS sport,
      f.starts_at AS start_time,
      f.status,
      COALESCE(f.provider, 'Neon') AS provider,
      f.provider_fixture_id AS "providerFixtureId",
      h.name AS home_team,
      a.name AS away_team,
      c.name AS competition
    FROM fixtures f
    JOIN teams h ON h.id = f.home_team_id
    JOIN teams a ON a.id = f.away_team_id
    LEFT JOIN competitions c ON c.id = f.competition_id
    WHERE f.sport_id = ${sport}
      AND f.starts_at > ${afterIso}
      AND f.home_score IS NULL
      AND f.away_score IS NULL
      AND lower(trim(COALESCE(f.status, ''))) NOT IN (
        'ft','aet','pen','finished','full time','final','ended','complete','completed',
        'cancelled','canceled','postponed','abandoned'
      )
    ORDER BY f.starts_at ASC
    LIMIT ${boundedLimit}` as UpcomingNeonFixture[];
}


export type NeonCompletedTrainingFixture = {
  id: string;
  sport: string;
  competition: string;
  home: string;
  away: string;
  homeScore: number;
  awayScore: number;
  startsAt: string;
  source: string;
};

/** Completed scores already stored by MyTeck Sport are the first training source. */
export async function listCompletedNeonTrainingFixtures(
  databaseUrl: string,
  sport: string,
  limit = 5000
): Promise<NeonCompletedTrainingFixture[]> {
  if (!databaseUrl) return [];
  const sql = neon(databaseUrl);
  const boundedLimit = Math.max(1, Math.min(5000, Math.floor(limit)));
  return await sql`SELECT
      f.id,
      f.sport_id AS sport,
      COALESCE(c.name, 'Competition not supplied') AS competition,
      h.name AS home,
      a.name AS away,
      f.home_score AS "homeScore",
      f.away_score AS "awayScore",
      f.starts_at AS "startsAt",
      COALESCE(f.provider, 'MYTECK SPORT · Neon') AS source
    FROM fixtures f
    JOIN teams h ON h.id = f.home_team_id
    JOIN teams a ON a.id = f.away_team_id
    LEFT JOIN competitions c ON c.id = f.competition_id
    WHERE f.sport_id = ${sport}
      AND f.home_score IS NOT NULL
      AND f.away_score IS NOT NULL
      AND lower(trim(COALESCE(f.status, ''))) IN (
        'ft','aet','pen','finished','full time','final','ended','complete','completed',
        'after extra time','after penalties','match finished'
      )
    ORDER BY f.starts_at DESC
    LIMIT ${boundedLimit}` as NeonCompletedTrainingFixture[];
}


export type NeonCompetitionRow = {
  id: string;
  name: string;
  country: string | null;
  fixture_count: number;
};

/** Competition catalogue from the same internal Neon database as fixtures. */
export async function listNeonCompetitions(
  databaseUrl: string,
  sport: string,
  limit = 1000
): Promise<NeonCompetitionRow[]> {
  if (!databaseUrl) return [];
  const sql = neon(databaseUrl);
  const boundedLimit = Math.max(1, Math.min(1000, Math.floor(limit)));
  return await sql`SELECT c.id, c.name, c.country, COUNT(f.id)::integer AS fixture_count
    FROM competitions c
    LEFT JOIN fixtures f ON f.competition_id = c.id AND f.sport_id = c.sport_id
    WHERE c.sport_id = ${sport}
    GROUP BY c.id, c.name, c.country
    ORDER BY CASE WHEN COUNT(f.id) > 0 THEN 0 ELSE 1 END, c.name
    LIMIT ${boundedLimit}` as NeonCompetitionRow[];
}
