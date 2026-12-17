import { describe, expect, it } from "vitest";
import { FOOTBALL_BOOSTING_FEATURES, buildFootballBoostingFeatures, predictFootballBoosting, type FootballBoostingArtifact } from "./footballBoosting";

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
    const probabilities = predictFootballBoosting(artifact, features, [0.34, 0.32, 0.34]);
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
    expect(predictFootballBoosting(artifact, [1], [0.3, 0.3, 0.4])).toBeNull();
    expect(predictFootballBoosting(null, null, [0.3, 0.3, 0.4])).toBeNull();
  });

  it("rejects same-length but misordered features, invalid blend metadata and unsupported splits", () => {
    const valid: FootballBoostingArtifact = {
      schemaVersion: 1, modelFamily: "catboost-oblivious-ensemble", trainedAt: "",
      featureNames: [...FOOTBALL_BOOSTING_FEATURES],
      models: [{ oblivious_trees: [{ splits: [{ float_feature_index: 0, border: 0.5 }], leaf_values: [0, 0, 0, 0, 0, 0] }] }],
      classLogitBias: [0, 0, 0], blendWeight: 1
    };
    expect(predictFootballBoosting({ ...valid, featureNames: [...valid.featureNames].reverse() }, Array(32).fill(0), [0.3, 0.3, 0.4])).toBeNull();
    expect(predictFootballBoosting({ ...valid, blendWeight: Number.NaN }, Array(32).fill(0), [0.3, 0.3, 0.4])).toBeNull();
    const badSplit = { ...valid, models: [{ oblivious_trees: [{ splits: [{ float_feature_index: 99, border: 0.5 }], leaf_values: [0, 0, 0, 0, 0, 0] }] }] };
    expect(predictFootballBoosting(badSplit, Array(32).fill(0), [0.3, 0.3, 0.4])).toBeNull();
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
