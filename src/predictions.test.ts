import { describe, expect, it } from "vitest";
import { arbitrateFootballProbabilities, buildPrediction } from "./predictions";

const baseFootballMatch = {
  sport: "football",
  status: "scheduled",
  home_team: "Manchester City",
  away_team: "Arsenal",
  start_time: "2026-12-20T15:00:00.000Z",
  home_elo_rating: 1600,
  away_elo_rating: 1550,
  home_elo_matches: 25,
  away_elo_matches: 22,
  football_model_version: "m-football 2.0.0",
  football_boosting_probabilities: [0.27, 0.31, 0.42],
  model_validation_ready: true,
  model_validation_sample_count: 23112,
  model_validation_accuracy_pct: 46.9886,
  model_validation_baseline_accuracy_pct: 52.5138,
  model_validation_balanced_accuracy_pct: 46.6683,
  model_validation_baseline_balanced_accuracy_pct: 44.1765,
  model_validation_brier_score: 0.610247
};

describe("prediction confidence from version-matched model validation", () => {
  it("uses balanced accuracy improvement when overall football accuracy trades off for draw detection", () => {
    const prediction = buildPrediction(baseFootballMatch, "football");
    expect(prediction).not.toBeNull();
    expect(prediction?.confidence).toBe("modérée");
    expect(prediction?.explanation).toContain("précision équilibrée 46.6683 %");
    expect(prediction?.explanation).toContain("confiance est donc plafonnée à modérée");
  });

  it("keeps Elo predictions available when football boosting validation is unavailable", () => {
    const prediction = buildPrediction({ ...baseFootballMatch, model_validation_ready: false }, "football");
    expect(prediction).not.toBeNull();
    expect(prediction?.engine).toContain("Elo prioritaire");
    expect(prediction?.confidence).toBe("faible");
  });

  it("falls back to Elo when football validation metadata is missing", () => {
    const { model_validation_ready: _validationReady, ...unvalidatedMatch } = baseFootballMatch;
    const prediction = buildPrediction(unvalidatedMatch, "football");
    expect(prediction).not.toBeNull();
    expect(prediction?.engine).toContain("Elo prioritaire");
    expect(prediction?.confidence).toBe("faible");
  });

  it("does not publish non-football predictions from an unvalidated model version", () => {
    expect(buildPrediction({
      sport: "cricket",
      status: "Scheduled",
      home_team: "Home",
      away_team: "Away",
      home_elo_rating: 1550,
      away_elo_rating: 1500,
      home_elo_matches: 30,
      away_elo_matches: 28,
      model_validation_ready: false
    }, "cricket")).toBeNull();
  });

  it("describes basketball Elo history as available sample, not a minimum requirement", () => {
    const prediction = buildPrediction({
      sport: "basketball", status: "Scheduled", home_team: "Texas Longhorns", away_team: "Memphis Tigers",
      start_time: "2026-12-17T02:00:00.000Z", home_elo_rating: 1640, away_elo_rating: 1570,
      home_elo_matches: 64, away_elo_matches: 72, season_progress: 0.96, model_validation_ready: true,
      model_validation_sample_count: 11855, model_validation_accuracy_pct: 68.7,
      model_validation_baseline_accuracy_pct: 61.94, model_validation_balanced_accuracy_pct: 62.89,
      model_validation_brier_score: 0.4116
    }, "basketball");
    expect(prediction).not.toBeNull();
    expect(prediction?.explanation).toContain("Indice Elo de force historique · 64 matchs d’historique disponibles");
    expect(prediction?.explanation).not.toContain("64 matchs minimum par équipe");
    expect(prediction?.explanation).toContain("Phase de saison : 96 %");
    expect(prediction?.engine).toContain("Elo dédié");
  });
  it("can show good confidence when accuracy and calibration both beat the baseline", () => {
    const prediction = buildPrediction({
      ...baseFootballMatch,
      model_validation_accuracy_pct: 56,
      model_validation_baseline_accuracy_pct: 52,
      model_validation_brier_score: 0.57
    }, "football");
    expect(prediction?.confidence).toBe("bonne");
  });
});

describe("football Elo/new-model arbitration", () => {
  const eloHome = [0.12, 0.18, 0.70];
  const eloAway = [0.70, 0.18, 0.12];
  const modelDraw = [0.22, 0.56, 0.22];
  const modelHome = [0.12, 0.18, 0.70];
  const modelAway = [0.70, 0.18, 0.12];

  it("lets the new model override an Elo home win when it predicts a draw", () => {
    const result = arbitrateFootballProbabilities(eloHome, modelDraw);
    expect(result.source).toBe("new-model");
    expect(result.probabilities).toBe(modelDraw);
  });
  it("lets the new model override an Elo away win when it predicts a draw", () => {
    const result = arbitrateFootballProbabilities(eloAway, modelDraw);
    expect(result.source).toBe("new-model");
    expect(result.probabilities).toBe(modelDraw);
  });
  it("keeps Elo when the new model predicts the opposite non-draw outcome", () => {
    const result = arbitrateFootballProbabilities(eloHome, modelAway);
    expect(result.source).toBe("elo");
    expect(result.probabilities).toBe(eloHome);
  });
  it("keeps Elo when both models predict a non-draw outcome", () => {
    const result = arbitrateFootballProbabilities(eloHome, modelHome);
    expect(result.source).toBe("elo");
    expect(result.probabilities).toBe(eloHome);
  });
  it("keeps an Elo draw when the new model predicts a non-draw outcome", () => {
    const eloDraw = [0.20, 0.60, 0.20];
    const result = arbitrateFootballProbabilities(eloDraw, modelHome);
    expect(result.source).toBe("elo");
    expect(result.probabilities).toBe(eloDraw);
  });
  it("uses Elo if the new model is unavailable", () => {
    const result = arbitrateFootballProbabilities(eloHome, null);
    expect(result.source).toBe("elo");
    expect(result.probabilities).toBe(eloHome);
  });
  it("uses the new model only as a fallback if Elo is unavailable", () => {
    const result = arbitrateFootballProbabilities(null, modelHome);
    expect(result.source).toBe("new-model");
    expect(result.probabilities).toBe(modelHome);
  });
  it("returns no prediction if both models are unavailable", () => {
    expect(arbitrateFootballProbabilities(null, null)).toEqual({ probabilities: null, source: null });
  });
});
