import { describe, expect, it } from "vitest";
import { buildPrediction } from "./predictions";

describe("M Sports historical-form prediction integration", () => {
  const base = {
    status: "Scheduled",
    home_team: "Manchester City",
    away_team: "Arsenal",
    start_time: "2099-12-16T20:00:00.000Z",
    home_elo_rating: 1600,
    away_elo_rating: 1550,
    home_elo_matches: 80,
    away_elo_matches: 80,
    home_historical_form_available: true,
    away_historical_form_available: true,
    home_performance_adjustment: 12,
    away_performance_adjustment: -4
  };

  it("does not count provider recent form a second time when historical features are present", () => {
    const first = buildPrediction({ ...base, home_form: "WWWWW", away_form: "LLLLL" }, "football");
    const second = buildPrediction({ ...base, home_form: "LLLLL", away_form: "WWWWW" }, "football");
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(first?.home).toBe(second?.home);
    expect(first?.draw).toBe(second?.draw);
    expect(first?.away).toBe(second?.away);
  });

  it("applies bounded historical performance adjustments to the Elo estimate", () => {
    const neutral = buildPrediction({
      ...base,
      home_performance_adjustment: 0,
      away_performance_adjustment: 0
    }, "football");
    const adjusted = buildPrediction(base, "football");
    expect(neutral).not.toBeNull();
    expect(adjusted).not.toBeNull();
    expect(adjusted!.home).toBeGreaterThan(neutral!.home);
  });

  it("keeps the legacy provider-form path when historical features are unavailable", () => {
    const strongHome = buildPrediction({
      ...base,
      home_historical_form_available: false,
      away_historical_form_available: false,
      home_form: "WWWWW",
      away_form: "LLLLL",
      home_performance_adjustment: 0,
      away_performance_adjustment: 0
    }, "football");
    const strongAway = buildPrediction({
      ...base,
      home_historical_form_available: false,
      away_historical_form_available: false,
      home_form: "LLLLL",
      away_form: "WWWWW",
      home_performance_adjustment: 0,
      away_performance_adjustment: 0
    }, "football");
    expect(strongHome).not.toBeNull();
    expect(strongAway).not.toBeNull();
    expect(strongHome!.home).toBeGreaterThan(strongAway!.home);
  });
});
