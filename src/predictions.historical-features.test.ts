import { describe, expect, it } from "vitest";
import { buildPrediction } from "./predictions";

describe("M Football production inference", () => {
  const base = {
    status: "Scheduled",
    home_team: "Manchester City",
    away_team: "Arsenal",
    start_time: "2099-12-16T20:00:00.000Z",
    home_elo_rating: 1600,
    away_elo_rating: 1550,
    home_elo_matches: 80,
    away_elo_matches: 80,
    football_model_version: "m-football 2.0.0",
    model_validation_ready: true,
    // CatBoost artifact output order is [away, draw, home].
    football_boosting_probabilities: [0.2, 0.3, 0.5]
  };

  it("uses the calibrated CatBoost 1X2 probabilities without Elo or weather recalibration", () => {
    const prediction = buildPrediction({
      ...base,
      weather: { precipitationMm: 90, windKph: 100, temperatureC: -5, humidityPct: 100 }
    }, "football");
    expect(prediction).not.toBeNull();
    expect(prediction).toMatchObject({ home: 50, draw: 30, away: 20, modelVersion: "2.0.0" });
    expect(prediction!.engine).toContain("CatBoost");
  });

  it("refuses to silently fall back to Elo when the CatBoost artifact is missing", () => {
    expect(buildPrediction({ ...base, football_boosting_probabilities: undefined }, "football")).toBeNull();
    expect(buildPrediction({ ...base, football_model_version: "m-football 1.1.2" }, "football")).toBeNull();
  });

  it("does not let legacy form or rating changes override the CatBoost output", () => {
    const first = buildPrediction({ ...base, home_form: "WWWWW", away_form: "LLLLL" }, "football");
    const second = buildPrediction({
      ...base, home_form: "LLLLL", away_form: "WWWWW",
      home_elo_rating: 1900, away_elo_rating: 1200
    }, "football");
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect([first!.home, first!.draw, first!.away]).toEqual([second!.home, second!.draw, second!.away]);
  });

  it("keeps non-football sport models independent from the football CatBoost requirement", () => {
    const prediction = buildPrediction({
      status: "Scheduled", home_team: "Home", away_team: "Away",
      home_elo_rating: 1540, away_elo_rating: 1460,
      home_elo_matches: 12, away_elo_matches: 12,
      model_validation_ready: true
    }, "basketball");
    expect(prediction).not.toBeNull();
    expect(prediction!.draw).toBeNull();
  });
});
