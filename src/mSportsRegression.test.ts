import { describe, expect, it } from "vitest";
import { trainEloModel, eloOutcomeProbabilities, type LearningFixture } from "./mSportsLearning";
import { buildPrediction } from "./predictions";

describe("M Sports training data integrity", () => {
  it("does not collapse two same-day fixtures in separate kickoff windows", () => {
    const fixtures: LearningFixture[] = [
      { id: "first", sport: "basketball", home: "Team A", away: "Team B", homeScore: 90, awayScore: 80, startsAt: "2026-01-10T18:00:00Z" },
      { id: "second", sport: "basketball", home: "Team A", away: "Team B", homeScore: 88, awayScore: 84, startsAt: "2026-01-10T22:00:00Z" }
    ];
    expect(trainEloModel(fixtures).sampleCount).toBe(2);
  });

  it("scopes provider event IDs by sport", () => {
    const fixtures: LearningFixture[] = [
      { id: "shared-id", sport: "football", home: "Team A", away: "Team B", homeScore: 2, awayScore: 1, startsAt: "2026-01-10T18:00:00Z" },
      { id: "shared-id", sport: "basketball", home: "Team A", away: "Team B", homeScore: 90, awayScore: 80, startsAt: "2026-01-10T18:00:00Z" }
    ];
    expect(trainEloModel(fixtures).sampleCount).toBe(2);
  });

  it("still collapses near-identical cross-provider copies inside the same kickoff window", () => {
    const fixtures: LearningFixture[] = [
      { id: "provider-a", sport: "football", home: "FC Barcelona", away: "Real Madrid", homeScore: 2, awayScore: 1, startsAt: "2026-01-10T18:00:00Z" },
      { id: "provider-b", sport: "football", home: "Real Madrid", away: "Barcelona", homeScore: 1, awayScore: 2, startsAt: "2026-01-10T20:00:00Z" }
    ];
    expect(trainEloModel(fixtures).sampleCount).toBe(1);
  });
});

describe("M Sports form-only prediction calibration", () => {
  it("uses recent form once instead of counting the same form signal twice", () => {
    const match = {
      status: "Scheduled",
      home_team: "Home FC",
      away_team: "Away FC",
      home_form: "WWWWW",
      away_form: "LLLLL"
    };
    const prediction = buildPrediction(match, "football");
    expect(prediction).not.toBeNull();
    const expected = eloOutcomeProbabilities(250, 0, "football");
    expect(Math.abs(prediction!.home - expected[0] * 100)).toBeLessThanOrEqual(1);
    expect(Math.abs(prediction!.draw! - expected[1] * 100)).toBeLessThanOrEqual(1);
    expect(Math.abs(prediction!.away - expected[2] * 100)).toBeLessThanOrEqual(1);
  });
});
