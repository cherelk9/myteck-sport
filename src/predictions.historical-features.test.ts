import { describe, expect, it } from "vitest";
import { buildPrediction } from "./predictions";

const VALIDATION_TEST_CONTEXT = {
  model_validation_ready: true,
  model_validation_sample_count: 23112,
  model_validation_accuracy_pct: 46.9886,
  model_validation_baseline_accuracy_pct: 52.5138,
  model_validation_balanced_accuracy_pct: 46.6683,
  model_validation_baseline_balanced_accuracy_pct: 44.1765,
  model_validation_brier_score: 0.610247
};
const NON_FOOTBALL_VALIDATION_CONTEXT = {
  model_validation_ready: true,
  model_validation_sample_count: 11855,
  model_validation_accuracy_pct: 68.7,
  model_validation_baseline_accuracy_pct: 61.94,
  model_validation_brier_score: 0.4116
};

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
    ...VALIDATION_TEST_CONTEXT,
    // CatBoost artifact output order is [away, draw, home].
    football_boosting_probabilities: [0.2, 0.3, 0.5]
  };

  it("uses Elo for a side outcome and keeps probabilities normalized", () => {
    const prediction = buildPrediction({
      ...base,
      weather: { precipitationMm: 90, windKph: 100, temperatureC: -5, humidityPct: 100 }
    }, "football");
    expect(prediction).not.toBeNull();
    expect(prediction!.home + (prediction!.draw ?? 0) + prediction!.away).toBe(100);
    expect(prediction!.engine).toContain("Elo prioritaire");
    expect(prediction!.modelVersion).toBe("2.0.0");
  });

  it("falls back to validated Elo when the new-model artifact is missing or version-mismatched", () => {
    const missing = buildPrediction({ ...base, football_boosting_probabilities: undefined }, "football");
    const mismatched = buildPrediction({ ...base, football_model_version: "m-football 1.1.2" }, "football");
    expect(missing).not.toBeNull();
    expect(mismatched).not.toBeNull();
    expect(missing!.engine).toContain("Elo prioritaire");
    expect(mismatched!.engine).toContain("Elo prioritaire");
  });

  it("lets the new model override Elo when it selects a draw", () => {
    const drawModel = { ...base, football_boosting_probabilities: [0.2, 0.6, 0.2] };
    const first = buildPrediction({ ...drawModel, home_elo_rating: 1600, away_elo_rating: 1550 }, "football");
    const second = buildPrediction({ ...drawModel, home_elo_rating: 1900, away_elo_rating: 1200 }, "football");
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(first!.favorite).toBe("draw");
    expect(second!.favorite).toBe("draw");
    expect([first!.home, first!.draw, first!.away]).toEqual([20, 60, 20]);
    expect([second!.home, second!.draw, second!.away]).toEqual([20, 60, 20]);
    expect(first!.engine).toContain("Nouveau modèle prioritaire");
  });

  it("keeps non-football sport models independent from the football CatBoost requirement", () => {
    const prediction = buildPrediction({
      status: "Scheduled", home_team: "Home", away_team: "Away",
      home_elo_rating: 1540, away_elo_rating: 1460,
      home_elo_matches: 12, away_elo_matches: 12,
      ...NON_FOOTBALL_VALIDATION_CONTEXT
    }, "basketball");
    expect(prediction).not.toBeNull();
    expect(prediction!.draw).toBeNull();
  });
});
