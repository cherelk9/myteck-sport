import { describe, expect, it } from "vitest";
import { FOOTBALL_BOOSTING_FEATURES, buildFootballBoostingFeatures, predictFootballBoosting, type FootballBoostingArtifact } from "./footballBoosting";
import { arbitrateFootballProbabilities } from "./predictions";

describe("CatBoost football inference", () => {
  it("evaluates oblivious-tree leaves and returns normalized away/draw/home probabilities", () => {
    const features = Array.from({ length: 32 }, () => 0);
    const artifact: FootballBoostingArtifact = {
      schemaVersion: 1,
      modelFamily: "catboost-oblivious-ensemble",
      trainedAt: "2026-12-16T00:00:00.000Z",
      featureNames: [...FOOTBALL_BOOSTING_FEATURES],
      models: [{
        oblivious_trees: [{
          splits: [{ float_feature_index: 0, border: 0.5 }],
          // CatBoost multiclass JSON stores one contiguous block of leaves per class.
          leaf_values: [0, 2, 0, 0, 0, 0]
        }]
      }],
      classLogitBias: [0, 0, 0],
      blendWeight: 1
    };
    const probabilities = predictFootballBoosting(artifact, features);
    expect(probabilities).not.toBeNull();
    expect(probabilities).toHaveLength(3);
    expect(probabilities!.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 8);
    expect(probabilities![1]).toBeGreaterThan(probabilities![0]);
  });

  it("builds the complete pre-match feature vector and excludes the target fixture", () => {
    const fixtures = [
      { home_team: "Home FC", away_team: "Rival A", home_score: 2, away_score: 0, starts_at: "2026-12-01T15:00:00Z" },
      { home_team: "Rival B", away_team: "Away FC", home_score: 1, away_score: 1, starts_at: "2026-12-02T15:00:00Z" },
      { home_team: "Home FC", away_team: "Rival C", home_score: 1, away_score: 1, starts_at: "2026-12-03T15:00:00Z" },
      { home_team: "Rival D", away_team: "Away FC", home_score: 0, away_score: 2, starts_at: "2026-12-04T15:00:00Z" },
      { home_team: "Home FC", away_team: "Away FC", home_score: 9, away_score: 0, starts_at: "2026-12-20T15:00:00Z" }
    ];
    const features = buildFootballBoostingFeatures({
      fixtures, home: "Home FC", away: "Away FC", kickoff: "2026-12-10T15:00:00Z",
      homeElo: 1550, awayElo: 1490, homeMatches: 12, awayMatches: 10
    });
    expect(features).toHaveLength(32);
    expect(features![0]).toBe(1550);
    expect(features![1]).toBe(1490);
    expect(features!.every(Number.isFinite)).toBe(true);
    expect(features![2]).toBe(60);
  });

  it("fails closed on a mismatched feature vector or unsupported artifact", () => {
    const artifact: FootballBoostingArtifact = {
      schemaVersion: 1, modelFamily: "catboost-oblivious-ensemble", trainedAt: "",
      featureNames: ["only-one"], models: [], classLogitBias: [0, 0, 0], blendWeight: 1
    };
    expect(predictFootballBoosting(artifact, [1])).toBeNull();
    expect(predictFootballBoosting(null, null)).toBeNull();
  });

  it("rejects same-length but misordered features, invalid blend metadata and unsupported splits", () => {
    const valid: FootballBoostingArtifact = {
      schemaVersion: 1, modelFamily: "catboost-oblivious-ensemble", trainedAt: "",
      featureNames: [...FOOTBALL_BOOSTING_FEATURES],
      models: [{ oblivious_trees: [{ splits: [{ float_feature_index: 0, border: 0.5 }], leaf_values: [0, 0, 0, 0, 0, 0] }] }],
      classLogitBias: [0, 0, 0], blendWeight: 1
    };
    expect(predictFootballBoosting({ ...valid, featureNames: [...valid.featureNames].reverse() }, Array(32).fill(0))).toBeNull();
    expect(predictFootballBoosting({ ...valid, classLogitBias: [Number.NaN, 0, 0] }, Array(32).fill(0))).toBeNull();
    const badSplit = { ...valid, models: [{ oblivious_trees: [{ splits: [{ float_feature_index: 99, border: 0.5 }], leaf_values: [0, 0, 0, 0, 0, 0] }] }] };
    expect(predictFootballBoosting(badSplit, Array(32).fill(0))).toBeNull();
  });
});


describe("indexed football history for prediction batches", () => {
  it("reuses one team-history index without changing the 32 production features", async () => {
    const { buildFootballBoostingHistoryIndex, buildFootballBoostingFeaturesFromIndex } = await import("./footballBoosting");
    const fixtures = [
      { home_team: "Manchester City FC", away_team: "Arsenal FC", home_score: 2, away_score: 1, starts_at: "2026-11-01T15:00:00Z" },
      { home_team: "Liverpool FC", away_team: "Manchester City", home_score: 0, away_score: 1, starts_at: "2026-11-08T15:00:00Z" },
      { home_team: "Arsenal", away_team: "Liverpool", home_score: 1, away_score: 1, starts_at: "2026-11-10T15:00:00Z" },
      { home_team: "Manchester City", away_team: "Chelsea", home_score: 8, away_score: 0, starts_at: "2026-12-20T15:00:00Z" }
    ];
    const index = buildFootballBoostingHistoryIndex(fixtures);
    const input = { home: "Manchester City", away: "Arsenal", kickoff: "2026-12-10T15:00:00Z", homeElo: 1600, awayElo: 1550 };
    const indexed = buildFootballBoostingFeaturesFromIndex(index, input);
    const scanned = buildFootballBoostingFeatures({ fixtures, ...input });
    expect(indexed).toEqual(scanned);
    expect(indexed).toHaveLength(32);
    const coldStart = buildFootballBoostingFeaturesFromIndex(index, {
      ...input, home: "Svay Rieng", away: "Lion City Sailors", homeMatches: 0, awayMatches: 0
    });
    expect(coldStart).toHaveLength(32);
    expect(coldStart!.every(Number.isFinite)).toBe(true);
    expect(coldStart![11]).toBe(0);
    expect(coldStart![12]).toBe(0);
    expect(coldStart![13]).toBe(7);
    expect(coldStart![14]).toBe(7);
  });
});

describe("football full-model arbitration", () => {
  it("uses the validated model for home, draw and away outcomes", () => {
    for (const probabilities of [[0.15,0.2,0.65],[0.25,0.5,0.25],[0.65,0.2,0.15]]) {
      const result = arbitrateFootballProbabilities(probabilities);
      expect(result.source).toBe("new-model");
      expect(result.probabilities).toEqual(probabilities);
    }
  });
  it("does not substitute an Elo-only result when the model is unavailable", () => {
    expect(arbitrateFootballProbabilities(null)).toEqual({ probabilities: null, source: null });
    expect(arbitrateFootballProbabilities([0.7,0.2,0.2])).toEqual({ probabilities: null, source: null });
  });
});

describe("CatBoost and historical-prior inference parity", () => {
  const features = Array.from({ length: 32 }, () => 0);
  features[0] = 1500;
  features[1] = 1500;
  const artifact: FootballBoostingArtifact = {
    schemaVersion: 1,
    modelFamily: "catboost-oblivious-ensemble",
    trainedAt: "2026-12-16T00:00:00.000Z",
    featureNames: [...FOOTBALL_BOOSTING_FEATURES],
    models: [{ oblivious_trees: [{ splits: [], leaf_values: [0, 1, 2] }] }],
    classLogitBias: [0, 0, 0],
    blendWeight: 0.6
  };
  it("uses the pure historical prior when CatBoost blend weight is zero", () => {
    const result = predictFootballBoosting({ ...artifact, blendWeight: 0 }, features)!;
    const win = 1 / (1 + 10 ** (-45 / 400));
    const draw = Math.min(0.35, 0.32 * Math.exp(-45 / 650));
    const expected = [(1 - win) * (1 - draw), draw, win * (1 - draw)];
    result.forEach((value, index) => expect(value).toBeCloseTo(expected[index], 10));
  });
  it("uses the pure CatBoost probabilities when blend weight is one", () => {
    const result = predictFootballBoosting({ ...artifact, blendWeight: 1 }, features)!;
    const exp = [1, Math.E, Math.E ** 2];
    const total = exp.reduce((sum, value) => sum + value, 0);
    result.forEach((value, index) => expect(value).toBeCloseTo(exp[index] / total, 10));
  });
  it("applies the trained 60/40 CatBoost-to-prior blend before calibration", () => {
    const result = predictFootballBoosting(artifact, features)!;
    const exp = [1, Math.E, Math.E ** 2];
    const total = exp.reduce((sum, value) => sum + value, 0);
    const cat = exp.map(value => value / total);
    const win = 1 / (1 + 10 ** (-45 / 400));
    const draw = Math.min(0.35, 0.32 * Math.exp(-45 / 650));
    const prior = [(1 - win) * (1 - draw), draw, win * (1 - draw)];
    const expected = cat.map((value, index) => 0.6 * value + 0.4 * prior[index]);
    const expectedTotal = expected.reduce((sum, value) => sum + value, 0);
    result.forEach((value, index) => expect(value).toBeCloseTo(expected[index] / expectedTotal, 10));
  });
  it("rejects missing and out-of-range blend metadata", () => {
    const { blendWeight: _blendWeight, ...legacyArtifact } = artifact;
    expect(predictFootballBoosting(legacyArtifact as FootballBoostingArtifact, features)).toBeNull();
    expect(predictFootballBoosting({ ...artifact, blendWeight: 1.5 }, features)).toBeNull();
  });
});
