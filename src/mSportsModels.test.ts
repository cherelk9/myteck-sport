import { describe, expect, it } from "vitest";
import { getSportModelProfile, hasReliableValidationSample, SPORT_MODEL_REGISTRY, SUPPORTED_PREDICTION_SPORTS, VALIDATION_MINIMUM_SAMPLE_COUNT } from "./mSportsModels";

const VALIDATION_TEST_CONTEXT = {
  model_validation_ready: true,
  model_validation_sample_count: 500,
  model_validation_accuracy_pct: 60,
  model_validation_baseline_accuracy_pct: 50,
  model_validation_balanced_accuracy_pct: 60,
  model_validation_baseline_balanced_accuracy_pct: 50,
  model_validation_brier_score: 0.5
};

describe("isolated sport model registry", () => {
  it("provides a distinct identity and calibration for every trained discipline", () => {
    const models = Object.values(SPORT_MODEL_REGISTRY);
    expect(models.length).toBeGreaterThanOrEqual(8);
    expect(new Set(models.map(model => model.id)).size).toBe(models.length);
    expect(new Set(models.map(model => model.sport)).size).toBe(models.length);
    expect(models.every(model => model.name.startsWith("M "))).toBe(true);
    expect(models.every(model => model.kFactor > 0 && model.minimumTeamMatches >= 3)).toBe(true);
  });

  it("keeps draw markets specific to sports where draws are valid", () => {
    expect(getSportModelProfile("football")?.drawBase).toBeGreaterThan(0);
    expect(getSportModelProfile("rugby")?.drawBase).toBeGreaterThan(0);
    expect(getSportModelProfile("hockey")?.drawBase).toBeGreaterThan(0);
    expect(getSportModelProfile("cricket")?.drawBase).toBe(0);
    expect(getSportModelProfile("cricket")?.version).toBe("1.1.0");
    expect(getSportModelProfile("cricket")?.priorMatches).toBe(0);
    for (const sport of ["basketball", "tennis", "baseball", "motorsport"]) {
      expect(getSportModelProfile(sport)?.drawBase).toBe(0);
    }
  });

  it("exposes only registered model sports to AI prediction selectors", () => {
    expect([...SUPPORTED_PREDICTION_SPORTS].sort()).toEqual(Object.keys(SPORT_MODEL_REGISTRY).sort());
    expect(SUPPORTED_PREDICTION_SPORTS.size).toBe(8);
    expect(SUPPORTED_PREDICTION_SPORTS.has("football")).toBe(true);
    expect(SUPPORTED_PREDICTION_SPORTS.has("ski")).toBe(false);
  });

  it("does not silently route unknown sports into a different sport model", () => {
    expect(getSportModelProfile("unknown-sport")).toBeNull();
  });
});

import { eloOutcomeProbabilities } from "./mSportsLearning";
import { buildPrediction } from "./predictions";

describe("sport-specific model inference", () => {
  it("applies different home-court calibration and outcome spaces by sport", () => {
    const basketball = eloOutcomeProbabilities(1500, 1500, "basketball");
    const tennis = eloOutcomeProbabilities(1500, 1500, "tennis");
    const football = eloOutcomeProbabilities(1500, 1500, "football");
    expect(basketball).toHaveLength(2);
    expect(tennis).toHaveLength(2);
    expect(football).toHaveLength(3);
    expect(basketball[0]).toBeGreaterThan(tennis[0]);
    expect(basketball.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 8);
  });

  it("makes every registered sport model available to production prediction inference", () => {
    for (const [sport, profile] of Object.entries(SPORT_MODEL_REGISTRY)) {
      const prediction = buildPrediction({
        status: "Scheduled",
        home_team: "Home Team",
        away_team: "Away Team",
        home_elo_rating: 1540,
        away_elo_rating: 1460,
        home_elo_matches: 12,
        away_elo_matches: 12,
        ...VALIDATION_TEST_CONTEXT,
        ...(sport === "football" ? {
          football_model_version: "m-football 2.0.0",
          football_boosting_probabilities: [0.25, 0.25, 0.5]
        } : {})
      }, sport);
      expect(prediction, sport).not.toBeNull();
      expect(prediction?.modelId).toBe(profile.id);
      expect(prediction?.modelName).toBe(profile.name);
      expect(prediction!.home + prediction!.away + (prediction!.draw ?? 0)).toBe(100);
    }
  });

  it("returns the exact dedicated model identity on each prediction", () => {
    const prediction = buildPrediction({
      status: "Scheduled", home_team: "Home", away_team: "Away",
      home_elo_rating: 1500, away_elo_rating: 1500,
      home_elo_matches: 12, away_elo_matches: 12,
      ...VALIDATION_TEST_CONTEXT
    }, "basketball");
    expect(prediction?.modelId).toBe("m-basketball");
    expect(prediction?.modelName).toBe("M Basketball");
    expect(prediction?.draw).toBeNull();
    expect(prediction?.engine).toContain("M Basketball");
  });

  it("refuses to silently use football when a sport has no dedicated model", () => {
    expect(buildPrediction({status:"Scheduled",home_form:"WWD",away_form:"LLW"},"unregistered")).toBeNull();
  });
});

describe("model validation publication threshold", () => {
  it("does not publish accuracy from tiny samples", () => {
    expect(hasReliableValidationSample(2)).toBe(false);
    expect(hasReliableValidationSample(5)).toBe(false);
    expect(hasReliableValidationSample(VALIDATION_MINIMUM_SAMPLE_COUNT - 1)).toBe(false);
    expect(hasReliableValidationSample(VALIDATION_MINIMUM_SAMPLE_COUNT)).toBe(true);
  });
});
