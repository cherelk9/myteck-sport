import { describe, expect, it } from "vitest";
import {
  eloOutcomeProbabilities,
  footballConditionalEloProbabilities,
  footballGoalRateProbabilities,
  footballScorelineProbabilities
} from "./mSportsLearning";

describe("M Football Dixon-Coles goal model", () => {
  it("produces a normalized three-way distribution from score rates", () => {
    const probabilities = footballScorelineProbabilities(1.35, 1.05);
    expect(probabilities).toHaveLength(3);
    expect(probabilities.every(value => value > 0 && Number.isFinite(value))).toBe(true);
    expect(probabilities.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 8);
  });

  it("allows a draw to be the most likely result in a low-scoring balanced fixture", () => {
    const probabilities = footballScorelineProbabilities(0.65, 0.65);
    expect(probabilities[1]).toBeGreaterThan(probabilities[0]);
    expect(probabilities[1]).toBeGreaterThan(probabilities[2]);
  });

  it("uses venue-specific scoring and conceding rates alongside Elo strength", () => {
    const balanced = footballGoalRateProbabilities(1500, 1500, 0.7, 0.6, 0.7, 0.6);
    const attackHeavy = footballGoalRateProbabilities(1500, 1500, 2.1, 1.8, 1.7, 1.9);
    expect(balanced).toHaveLength(3);
    expect(balanced.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 8);
    expect(balanced[1]).toBeGreaterThan(attackHeavy[1]);
  });

  it("does not count home advantage twice when venue baselines already include it", () => {
    const probabilities = footballGoalRateProbabilities(1500, 1500, 1.45, 1.15, 1.15, 1.45);
    expect(probabilities[0]).toBeLessThan(0.5);
    expect(probabilities[2]).toBeGreaterThan(0.25);
  });

  it("can select a low-scoring draw when both teams have weak venue attack rates", () => {
    const probabilities = footballGoalRateProbabilities(1500, 1500, 0.45, 0.45, 0.45, 0.45);
    expect(probabilities[1]).toBeGreaterThan(probabilities[0]);
    expect(probabilities[1]).toBeGreaterThan(probabilities[2]);
  });

  it("keeps the football historical-strength prior three-way and normalized", () => {
    const probabilities = eloOutcomeProbabilities(1500, 1500, "football");
    expect(probabilities).toHaveLength(3);
    expect(probabilities[1]).toBeGreaterThan(0);
    expect(probabilities.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 8);
  });

  it("raises draw likelihood for low-scoring balanced football fixtures", () => {
    const lowScoring = footballConditionalEloProbabilities(1500, 1500, 0.45, 0.45, 0.45, 0.45);
    const highScoring = footballConditionalEloProbabilities(1500, 1500, 2.1, 1.8, 1.7, 1.9);
    expect(lowScoring).toHaveLength(3);
    expect(lowScoring[1]).toBeGreaterThan(highScoring[1]);
    expect(lowScoring.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 8);
  });
});
