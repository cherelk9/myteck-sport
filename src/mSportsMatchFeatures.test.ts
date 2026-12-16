import { describe, expect, it } from "vitest";
import { deriveTeamMatchFeatures, teamFeatureRatingAdjustment, type HistoricalTeamMatch } from "./mSportsMatchFeatures";

const kickoff = "2026-12-16T20:00:00.000Z";

function fixture(
  id: string,
  home_team: string,
  away_team: string,
  home_score: number,
  away_score: number,
  starts_at: string
): HistoricalTeamMatch {
  return { sport: "football", home_team, away_team, home_score, away_score, starts_at };
}

describe("M Sports historical match features", () => {
  it("uses only completed history strictly before the target kickoff", () => {
    const history = [
      fixture("1", "Manchester City FC", "Arsenal", 3, 0, "2026-12-10T18:00:00.000Z"),
      fixture("2", "Liverpool", "Manchester City", 1, 2, "2026-12-12T18:00:00.000Z"),
      fixture("3", "Manchester City", "Chelsea", 4, 0, kickoff),
      fixture("4", "Manchester City", "Everton", 8, 0, "2026-12-17T18:00:00.000Z"),
      fixture("5", "Manchester City", "Spurs", -1, 0, "2026-12-14T18:00:00.000Z")
    ];
    const result = deriveTeamMatchFeatures(history, "Manchester City", "home", kickoff);
    expect(result?.matchesUsed).toBe(2);
    expect(result?.goalsFor5).toBe(2.5);
    expect(result?.goalsAgainst5).toBe(0.5);
    expect(result?.latestMatchAt).toBe("2026-12-12T18:00:00.000Z");
    expect(result?.venueGoalsFor10).toBe(3);
    expect(result?.venueGoalsAgainst10).toBe(0);
    expect(result?.venueMatchesUsed).toBe(1);
    expect(result?.restDays).toBeCloseTo(4.0833, 3);
    expect(result?.matchesLast7Days).toBe(2);
  });

  it("normalizes team identity consistently across harmless provider suffixes", () => {
    const history = [
      fixture("1", "Atlético Madrid", "Sevilla", 2, 0, "2026-12-10T18:00:00.000Z"),
      fixture("2", "Atletico Madrid FC", "Valencia", 1, 1, "2026-12-12T18:00:00.000Z")
    ];
    const result = deriveTeamMatchFeatures(history, "Atletico Madrid", "home", kickoff);
    expect(result?.matchesUsed).toBe(2);
    expect(result?.recentForm5).toBe(0.75);
  });

  it("returns no fabricated features when the history is empty or the cutoff is invalid", () => {
    expect(deriveTeamMatchFeatures([], "Manchester City", "home", kickoff)).toBeNull();
    expect(deriveTeamMatchFeatures([], "Manchester City", "home", "not-a-date")).toBeNull();
  });

  it("keeps rating adjustments finite and within the published safety bound", () => {
    const extremeHistory = Array.from({ length: 20 }, (_, index) =>
      fixture(String(index), "Dominant FC", "Opponent " + index, 12, 0,
        new Date(Date.parse(kickoff) - (index + 1) * 86400000).toISOString())
    );
    const features = deriveTeamMatchFeatures(extremeHistory, "Dominant FC", "home", kickoff);
    const adjustment = teamFeatureRatingAdjustment(features);
    expect(Number.isFinite(adjustment)).toBe(true);
    expect(adjustment).toBeLessThanOrEqual(45);
    expect(adjustment).toBeGreaterThanOrEqual(-45);
    expect(teamFeatureRatingAdjustment(null)).toBe(0);
  });

  it("uses venue-specific history only when the team has played at that venue", () => {
    const history = [
      fixture("1", "Home FC", "Rivals", 2, 0, "2026-12-10T18:00:00.000Z"),
      fixture("2", "Other", "Home FC", 0, 1, "2026-12-12T18:00:00.000Z")
    ];
    const home = deriveTeamMatchFeatures(history, "Home FC", "home", kickoff);
    const away = deriveTeamMatchFeatures(history, "Home FC", "away", kickoff);
    expect(home?.homeWinRate).toBe(1);
    expect(away?.awayWinRate).toBe(1);
    expect(home?.awayWinRate).toBeNull();
    expect(away?.homeWinRate).toBeNull();
  });
});


describe("indexed team-match features", () => {
  it("matches single-team feature extraction and excludes fixtures after kickoff", async () => {
    const { buildTeamMatchFeatureIndex, deriveTeamMatchFeaturesFromIndex } = await import("./mSportsMatchFeatures");
    const fixtures: HistoricalTeamMatch[] = [
      { sport: "football", home_team: "Manchester City FC", away_team: "Arsenal FC", home_score: 2, away_score: 1, starts_at: "2026-11-01T15:00:00Z" },
      { sport: "football", home_team: "Liverpool FC", away_team: "Manchester City", home_score: 0, away_score: 1, starts_at: "2026-11-08T15:00:00Z" },
      { sport: "football", home_team: "Arsenal", away_team: "Manchester City", home_score: 1, away_score: 1, starts_at: "2026-11-10T15:00:00Z" },
      { sport: "football", home_team: "Manchester City", away_team: "Chelsea", home_score: 9, away_score: 0, starts_at: "2026-12-20T15:00:00Z" }
    ];
    const index = buildTeamMatchFeatureIndex(fixtures);
    const before = "2026-12-10T15:00:00Z";
    expect(deriveTeamMatchFeaturesFromIndex(index, "Man City", "home", before))
      .toEqual(deriveTeamMatchFeatures(fixtures, "Manchester City FC", "home", before));
    expect(deriveTeamMatchFeaturesFromIndex(index, "Manchester City", "home", before)?.matchesUsed).toBe(3);
  });
});
