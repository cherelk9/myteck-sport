import { describe, expect, it } from "vitest";
import { parseSportsDataHqCsv } from "./sportsDataHq";

describe("SportsDataHQ season pack normalizer", () => {
  it("parses hockey scores and quoted CSV fields without corrupting team names", () => {
    const csv = [
      "league,season,game_type,date,home_team,away_team,home_score,away_score,venue",
      'nhl,20252026,regular,2025-10-07,Florida Panthers,Chicago Blackhawks,3,2,"Arena, Florida"'
    ].join("\n");
    const [fixture] = parseSportsDataHqCsv("hockey", csv, "puckapi-nhl-2025-2026-games.csv");
    expect(fixture).toMatchObject({
      sport: "hockey",
      home: "Florida Panthers",
      away: "Chicago Blackhawks",
      homeScore: 3,
      awayScore: 2,
      competition: "NHL · 20252026 · regular"
    });
    expect(fixture.source).toContain("Data: PuckAPI (puckapi.com)");
  });

  it("normalizes basketball and baseball final scores", () => {
    const basketball = parseSportsDataHqCsv(
      "basketball",
      "league,season,stage,date,home_team,away_team,home_score,away_score\nnba,2026,regular,2025-10-21,Oklahoma City Thunder,Houston Rockets,125,124",
      "dunkapi-nba-2026-games.csv"
    );
    const baseball = parseSportsDataHqCsv(
      "baseball",
      "league,season,stage,round,date,home_team,away_team,home_score,away_score\nmlb,2026,regular,,2026-03-25,San Francisco Giants,New York Yankees,0,7",
      "fastballapi-mlb-2026-games.csv"
    );
    expect(basketball).toHaveLength(1);
    expect(basketball[0].homeScore).toBe(125);
    expect(baseball).toHaveLength(1);
    expect(baseball[0].awayScore).toBe(7);
    expect(baseball[0].source).toContain("Data: FastballAPI (fastballapi.com)");
  });

  it("uses tennis sets as the outcome and excludes retired or undecided matches", () => {
    const csv = [
      "league,season,tournament,surface,draw,round,date,player1,player2,seed1,seed2,winner,score,outcome,sets1,sets2",
      "atp,2025,Brisbane International,hard,main,Round 1,2025-01-01,Player A,Player B,,,Player A,6-3 6-2,completed,2,0",
      "atp,2025,Brisbane International,hard,main,Round 1,2025-01-02,Player C,Player D,,,Player C,3-1 ret.,retired,1,0"
    ].join("\n");
    const fixtures = parseSportsDataHqCsv("tennis", csv, "acesapi-atp-2025-matches.csv");
    expect(fixtures).toHaveLength(1);
    expect(fixtures[0]).toMatchObject({ home: "Player A", away: "Player B", homeScore: 2, awayScore: 0 });
    expect(fixtures[0].source).toContain("Data: AcesAPI (acesapi.com)");
  });

  it("rejects malformed dates, scores, and self-matches", () => {
    const csv = [
      "league,season,stage,date,home_team,away_team,home_score,away_score",
      "nba,2026,regular,not-a-date,Team A,Team B,90,80",
      "nba,2026,regular,2026-01-01,Team A,Team B,,80",
      "nba,2026,regular,2026-01-01,Team A,Team A,90,80"
    ].join("\n");
    expect(parseSportsDataHqCsv("basketball", csv, "dunkapi-nba-2026-games.csv")).toHaveLength(0);
  });
});
