import { describe, expect, it } from "vitest";
import { deriveHistoricalGoalRates, type HistoricalGoalFixture } from "./bookmakerMarketModel";

describe("historical bookmaker goal rates", () => {
  it("uses alias-aware home and away history instead of exact provider spelling", () => {
    const homeHistory: HistoricalGoalFixture[] = Array.from({length: 6}, () => ({
      homeTeam: "Al Kuwait",
      awayTeam: "Opponent",
      homeScore: 2,
      awayScore: 1
    }));
    const awayHistory: HistoricalGoalFixture[] = Array.from({length: 6}, () => ({
      homeTeam: "Opponent",
      awayTeam: "Kazma",
      homeScore: 0,
      awayScore: 1
    }));
    const result = deriveHistoricalGoalRates("Kuwait SC", "Kazma SC", homeHistory, awayHistory, {
      homeGoals: 1.4,
      awayGoals: 1.1,
      sampleCount: 100
    });
    expect(result).not.toBeNull();
    expect(result?.homeGoals).toBeGreaterThan(0);
    expect(result?.awayGoals).toBeGreaterThan(0);
  });
});
