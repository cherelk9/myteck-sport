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


import { teamIdentity } from "./analysis";
import { getSportModelProfile } from "./mSportsModels";

export type RecentTeamContext = {
  form: string;
  restDays: number | null;
  matchesLast7Days: number;
};

/** Builds recent form from the app's own verified score history, without web calls. */
export async function loadNeonRecentTeamContext(
  databaseUrl: string,
  sport: string,
  teamNames: string[],
  limit = 5000
): Promise<Record<string, RecentTeamContext>> {
  if (!databaseUrl || !teamNames.length) return {};
  const sql = neon(databaseUrl);
  const boundedLimit = Math.max(100, Math.min(10000, Math.floor(limit)));
  const rows = await sql`SELECT home_team, away_team, home_score, away_score, starts_at
    FROM m_sports_training_fixtures
    WHERE sport = ${sport}
      AND home_score IS NOT NULL AND away_score IS NOT NULL
    ORDER BY starts_at DESC
    LIMIT ${boundedLimit}` as Array<{home_team:string;away_team:string;home_score:number;away_score:number;starts_at:string}>;
  const wanted = new Set(teamNames.map(teamIdentity));
  const history = new Map<string, Array<{at:number;result:string}>>();
  const direction = getSportModelProfile(sport)?.scoreDirection ?? "higher";
  for (const row of rows) {
    const at = Date.parse(row.starts_at);
    if (!Number.isFinite(at)) continue;
    const homeKey = teamIdentity(row.home_team);
    const awayKey = teamIdentity(row.away_team);
    const isDraw = row.home_score === row.away_score;
    const homeWon = direction === "lower" ? row.home_score < row.away_score : row.home_score > row.away_score;
    const awayWon = direction === "lower" ? row.away_score < row.home_score : row.away_score > row.home_score;
    const homeResult = isDraw ? "D" : homeWon ? "W" : "L";
    const awayResult = isDraw ? "D" : awayWon ? "W" : "L";
    if (wanted.has(homeKey)) (history.get(homeKey) ?? (history.set(homeKey, []), history.get(homeKey)!)).push({at,result:homeResult});
    if (wanted.has(awayKey)) (history.get(awayKey) ?? (history.set(awayKey, []), history.get(awayKey)!)).push({at,result:awayResult});
  }
  const now = Date.now();
  const output: Record<string, RecentTeamContext> = {};
  for (const [key, entries] of history) {
    entries.sort((a,b)=>b.at-a.at);
    const recent = entries.slice(0,5).reverse();
    output[key] = {
      form: recent.map(row=>row.result).join(""),
      restDays: entries.length ? Math.max(0, Math.min(30, (now-entries[0].at)/86400000)) : null,
      matchesLast7Days: entries.filter(row=>now-row.at>=0&&now-row.at<=7*86400000).length
    };
  }
  return output;
}
