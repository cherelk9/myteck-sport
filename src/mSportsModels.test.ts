import { describe, expect, it } from "vitest";
import { getSportModelProfile, SPORT_MODEL_REGISTRY } from "./mSportsModels";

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
    for (const sport of ["basketball", "tennis", "baseball", "cricket", "hockey"]) {
      expect(getSportModelProfile(sport)?.drawBase).toBe(0);
    }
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

  it("returns the exact dedicated model identity on each prediction", () => {
    const prediction = buildPrediction({
      status: "Scheduled", home_team: "Home", away_team: "Away",
      home_elo_rating: 1500, away_elo_rating: 1500,
      home_elo_matches: 12, away_elo_matches: 12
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
