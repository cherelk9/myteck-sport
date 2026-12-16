import { teamIdentity } from "./analysis";

export type HistoricalTeamMatch = {
  sport: string;
  home_team: string;
  away_team: string;
  home_score: number;
  away_score: number;
  starts_at: string;
};

export type TeamMatchFeatures = {
  recentForm5: number;
  recentForm10: number;
  recentForm15: number;
  goalsFor5: number;
  goalsAgainst5: number;
  goalsFor10: number;
  goalsAgainst10: number;
  goalsFor15: number;
  goalsAgainst15: number;
  homeWinRate: number | null;
  awayWinRate: number | null;
  venueGoalsFor10: number;
  venueGoalsAgainst10: number;
  venueMatchesUsed: number;
  restDays: number;
  matchesLast7Days: number;
  matchesUsed: number;
  latestMatchAt: string | null;
  /** Bounded, sport-normalized scoring differential; zero for sports where raw margins are not comparable. */
  normalizedScoreBalance: number;
};

type Result = { at: number; won: number; scored: number; conceded: number; home: boolean; normalizedScoreDiff: number };

function average(rows: Result[], field: "won" | "scored" | "conceded"): number {
  return rows.length ? rows.reduce((sum, row) => sum + row[field], 0) / rows.length : 0;
}

export type TeamMatchFeatureIndex = Map<string, Result[]>;

/** Index verified results once so a multi-match page does not rescan the archive for every team. */
export function buildTeamMatchFeatureIndex(fixtures: HistoricalTeamMatch[]): TeamMatchFeatureIndex {
  const index: TeamMatchFeatureIndex = new Map();
  const seenByTeam = new Map<string, Set<string>>();
  const scoreScale: Record<string, number> = {
    football: 2, hockey: 2, baseball: 3, basketball: 15, rugby: 12, cricket: 40
  };
  const add = (identity: string, key: string, row: Result) => {
    if (!identity) return;
    const seen = seenByTeam.get(identity) ?? new Set<string>();
    if (seen.has(key)) return;
    seen.add(key);
    seenByTeam.set(identity, seen);
    const rows = index.get(identity) ?? [];
    rows.push(row);
    index.set(identity, rows);
  };
  for (const fixture of fixtures) {
    const at = Date.parse(fixture.starts_at);
    if (!Number.isFinite(at) || !Number.isInteger(fixture.home_score) ||
      !Number.isInteger(fixture.away_score) || fixture.home_score < 0 || fixture.away_score < 0) continue;
    const homeIdentity = teamIdentity(fixture.home_team);
    const awayIdentity = teamIdentity(fixture.away_team);
    if (!homeIdentity || !awayIdentity || homeIdentity === awayIdentity) continue;
    const homeKey = [fixture.sport, at, awayIdentity].join("|");
    const awayKey = [fixture.sport, at, homeIdentity].join("|");
    const scale = scoreScale[fixture.sport.toLowerCase()];
    const homeDiff = scale ? Math.max(-1, Math.min(1, (fixture.home_score - fixture.away_score) / scale)) : 0;
    const awayDiff = scale ? Math.max(-1, Math.min(1, (fixture.away_score - fixture.home_score) / scale)) : 0;
    add(homeIdentity, homeKey, { at, won: fixture.home_score > fixture.away_score ? 1 : fixture.home_score === fixture.away_score ? 0.5 : 0,
      scored: fixture.home_score, conceded: fixture.away_score, home: true, normalizedScoreDiff: homeDiff });
    add(awayIdentity, awayKey, { at, won: fixture.away_score > fixture.home_score ? 1 : fixture.away_score === fixture.home_score ? 0.5 : 0,
      scored: fixture.away_score, conceded: fixture.home_score, home: false, normalizedScoreDiff: awayDiff });
  }
  for (const rows of index.values()) rows.sort((a, b) => b.at - a.at);
  return index;
}

/** Derive strictly pre-match, team-specific form and scoring features from an existing index. */
export function deriveTeamMatchFeaturesFromIndex(
  index: TeamMatchFeatureIndex,
  teamName: string,
  venue: "home" | "away",
  before: string
): TeamMatchFeatures | null {
  const identity = teamIdentity(teamName);
  const cutoff = Date.parse(before);
  if (!identity || !Number.isFinite(cutoff)) return null;
  const rows = (index.get(identity) ?? []).filter(row => row.at < cutoff);
  if (!rows.length) return null;
  const last5 = rows.slice(0, 5), last10 = rows.slice(0, 10), last15 = rows.slice(0, 15);
  const venueRows = rows.filter(row => venue === "home" ? row.home : !row.home).slice(0, 10);
  return {
    recentForm5: average(last5, "won"),
    recentForm10: average(last10, "won"),
    recentForm15: average(last15, "won"),
    goalsFor5: average(last5, "scored"),
    goalsAgainst5: average(last5, "conceded"),
    goalsFor10: average(last10, "scored"),
    goalsAgainst10: average(last10, "conceded"),
    goalsFor15: average(last15, "scored"),
    goalsAgainst15: average(last15, "conceded"),
    homeWinRate: venue === "home" && venueRows.length ? average(venueRows, "won") : null,
    awayWinRate: venue === "away" && venueRows.length ? average(venueRows, "won") : null,
    venueGoalsFor10: average(venueRows, "scored"),
    venueGoalsAgainst10: average(venueRows, "conceded"),
    venueMatchesUsed: venueRows.length,
    restDays: Math.max(0, Math.min(30, (cutoff - rows[0].at) / 86400000)),
    matchesLast7Days: rows.filter(row => cutoff - row.at >= 0 && cutoff - row.at <= 7 * 86400000).length,
    matchesUsed: rows.length,
    latestMatchAt: new Date(rows[0].at).toISOString(),
    normalizedScoreBalance: last5.reduce((sum, row) => sum + row.normalizedScoreDiff, 0) / last5.length * 0.5 +
      last10.reduce((sum, row) => sum + row.normalizedScoreDiff, 0) / last10.length * 0.3 +
      last15.reduce((sum, row) => sum + row.normalizedScoreDiff, 0) / last15.length * 0.2
  };
}

/** Convenience wrapper for single-team callers. */
export function deriveTeamMatchFeatures(
  fixtures: HistoricalTeamMatch[],
  teamName: string,
  venue: "home" | "away",
  before: string
): TeamMatchFeatures | null {
  return deriveTeamMatchFeaturesFromIndex(buildTeamMatchFeatureIndex(fixtures), teamName, venue, before);
}

/** Convert observed form, scoring balance and venue performance into a bounded Elo-point adjustment. */
export function teamFeatureRatingAdjustment(features: TeamMatchFeatures | null): number {
  if (!features) return 0;
  const form = features.recentForm5 * 0.5 + features.recentForm10 * 0.3 + features.recentForm15 * 0.2;
  const goalBalance = features.normalizedScoreBalance;
  const venueRate = features.homeWinRate ?? features.awayWinRate;
  const venueAdjustment = venueRate === null ? 0 : (venueRate - 0.5) * 24;
  const adjustment = (form - 0.5) * 80 + Math.max(-2, Math.min(2, goalBalance)) * 12 + venueAdjustment;
  return Math.round(Math.max(-45, Math.min(45, adjustment * 0.5)) * 100) / 100;
}
