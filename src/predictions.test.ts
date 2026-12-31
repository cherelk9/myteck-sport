import { describe, expect, it } from "vitest";
import { arbitrateFootballProbabilities, buildPrediction, poissonDixonColesProbabilities } from "./predictions";

const baseFootballMatch = {
  sport: "football",
  status: "scheduled",
  home_team: "Manchester City",
  away_team: "Arsenal",
  start_time: "2099-12-20T15:00:00.000Z",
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

  it("does not publish a football forecast when model validation is unavailable", () => {
    expect(buildPrediction({ ...baseFootballMatch, model_validation_ready: false }, "football")).toBeNull();
  });

  it("does not fall back to Elo when football validation metadata is missing", () => {
    const { model_validation_ready: _validationReady, ...unvalidatedMatch } = baseFootballMatch;
    expect(buildPrediction(unvalidatedMatch, "football")).toBeNull();
  });


  it("uses the temporary Poisson-Dixon-Coles relay when CatBook is unavailable and venue history exists", () => {
    const prediction = buildPrediction({
      ...baseFootballMatch,
      model_validation_ready: false,
      football_boosting_probabilities: null,
      home_venue_goals_for_10: 1.8,
      home_venue_goals_against_10: 0.9,
      away_venue_goals_for_10: 1.1,
      away_venue_goals_against_10: 1.6
    }, "football");
    expect(prediction).not.toBeNull();
    expect(prediction?.engine).toContain("Poisson-Dixon-Coles");
    expect(prediction?.modelName).toContain("relais temporaire");
    expect(prediction?.modelVersion).toBe("poisson-fallback-1.0.0");
    expect(prediction?.confidence).toBe("faible");
    expect((prediction?.home ?? 0) + (prediction?.draw ?? 0) + (prediction?.away ?? 0)).toBe(100);
  });

  it("returns to CatBook automatically when its validated probabilities are available", () => {
    const prediction = buildPrediction(baseFootballMatch, "football");
    expect(prediction?.engine).toContain("CatBook");
    expect(prediction?.modelId).toBe("m-football");
    expect(prediction?.modelVersion).toBe("2.0.0");
  });

  it("does not fabricate a temporary forecast when historical venue-goal rates are missing", () => {
    expect(buildPrediction({ ...baseFootballMatch, model_validation_ready: false }, "football")).toBeNull();
  });

  it("normalizes the Poisson-Dixon-Coles outcome probabilities", () => {
    const result = poissonDixonColesProbabilities({
      home_venue_goals_for_10: 1.7,
      home_venue_goals_against_10: 1.1,
      away_venue_goals_for_10: 1.2,
      away_venue_goals_against_10: 1.5
    });
    expect(result).not.toBeNull();
    expect(result?.every(value => Number.isFinite(value) && value >= 0)).toBe(true);
    expect(result?.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 8);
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
      start_time: "2099-12-17T02:00:00.000Z", home_elo_rating: 1640, away_elo_rating: 1570,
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

describe("football full-model arbitration", () => {
  const modelHome = [0.12, 0.18, 0.70];
  const modelAway = [0.70, 0.18, 0.12];
  const modelDraw = [0.22, 0.56, 0.22];

  it("uses the new model for home-win outcomes", () => {
    expect(arbitrateFootballProbabilities(modelHome)).toEqual({ probabilities: modelHome, source: "new-model" });
  });
  it("uses the new model for away-win outcomes", () => {
    expect(arbitrateFootballProbabilities(modelAway)).toEqual({ probabilities: modelAway, source: "new-model" });
  });
  it("uses the new model for draw outcomes", () => {
    expect(arbitrateFootballProbabilities(modelDraw)).toEqual({ probabilities: modelDraw, source: "new-model" });
  });
  it("does not substitute an Elo-only result when the new model is unavailable", () => {
    expect(arbitrateFootballProbabilities(null)).toEqual({ probabilities: null, source: null });
  });
  it("rejects malformed probability vectors", () => {
    expect(arbitrateFootballProbabilities([0.7, 0.2, 0.2])).toEqual({ probabilities: null, source: null });
  });
});
