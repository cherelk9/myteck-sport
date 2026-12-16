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
  matchesUsed: number;
  latestMatchAt: string | null;
};

type Result = { at: number; won: number; scored: number; conceded: number; home: boolean };

function average(rows: Result[], field: "won" | "scored" | "conceded"): number {
  return rows.length ? rows.reduce((sum, row) => sum + row[field], 0) / rows.length : 0;
}

/** Derive strictly pre-match, team-specific form and scoring features from verified completed fixtures. */
export function deriveTeamMatchFeatures(
  fixtures: HistoricalTeamMatch[],
  teamName: string,
  venue: "home" | "away",
  before: string
): TeamMatchFeatures | null {
  const identity = teamIdentity(teamName);
  const cutoff = Date.parse(before);
  if (!identity || !Number.isFinite(cutoff)) return null;
  const seen = new Set<string>();
  const rows: Result[] = [];
  for (const fixture of fixtures) {
    const at = Date.parse(fixture.starts_at);
    if (!Number.isFinite(at) || at >= cutoff || !Number.isInteger(fixture.home_score) ||
      !Number.isInteger(fixture.away_score) || fixture.home_score < 0 || fixture.away_score < 0) continue;
    const isHome = teamIdentity(fixture.home_team) === identity;
    const isAway = teamIdentity(fixture.away_team) === identity;
    if (!isHome && !isAway) continue;
    const other = isHome ? fixture.away_team : fixture.home_team;
    const key = [fixture.sport, Math.min(at, cutoff), identity, teamIdentity(other)].join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    const scored = isHome ? fixture.home_score : fixture.away_score;
    const conceded = isHome ? fixture.away_score : fixture.home_score;
    rows.push({ at, won: scored > conceded ? 1 : scored === conceded ? 0.5 : 0, scored, conceded, home: isHome });
  }
  rows.sort((a, b) => b.at - a.at);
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
    matchesUsed: rows.length,
    latestMatchAt: new Date(rows[0].at).toISOString()
  };
}

/** Convert observed form, scoring balance and venue performance into a bounded Elo-point adjustment. */
export function teamFeatureRatingAdjustment(features: TeamMatchFeatures | null): number {
  if (!features) return 0;
  const form = features.recentForm5 * 0.5 + features.recentForm10 * 0.3 + features.recentForm15 * 0.2;
  const goalBalance = (features.goalsFor5 - features.goalsAgainst5) * 0.5 +
    (features.goalsFor10 - features.goalsAgainst10) * 0.3 +
    (features.goalsFor15 - features.goalsAgainst15) * 0.2;
  const venueRate = features.homeWinRate ?? features.awayWinRate;
  const venueAdjustment = venueRate === null ? 0 : (venueRate - 0.5) * 24;
  const adjustment = (form - 0.5) * 80 + Math.max(-2, Math.min(2, goalBalance)) * 12 + venueAdjustment;
  return Math.round(Math.max(-45, Math.min(45, adjustment * 0.5)) * 100) / 100;
}
