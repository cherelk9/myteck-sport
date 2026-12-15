import { describe, expect, it } from "vitest";
import { parseOddsPapiTrainingResult } from "./oddsPapiTraining";

const fixture = {
  fixtureId: "oddspapi-123",
  statusId: 2,
  statusName: "Finished",
  participant1Name: "Cameroon",
  participant2Name: "France",
  tournamentName: "International Friendly",
  startTime: "2026-12-14T18:00:00.000Z"
};

describe("OddsPapi football training results", () => {
  it("uses the 90-minute fulltime score rather than the settled result after extra time", () => {
    expect(parseOddsPapiTrainingResult(fixture, {
      scores: { periods: {
        p1: { participant1Score: 0, participant2Score: 1 },
        fulltime: { participant1Score: 1, participant2Score: 1 },
        result: { participant1Score: 2, participant2Score: 1 }
      } }
    })).toMatchObject({ home_team: "Cameroon", away_team: "France", home_score: 1, away_score: 1, provider: "OddsPapi" });
  });

  it("accepts result as a fallback when the feed has no fulltime period", () => {
    expect(parseOddsPapiTrainingResult(fixture, {
      scores: { periods: { result: { participant1Score: 2, participant2Score: 0 } } }
    })).toMatchObject({ home_score: 2, away_score: 0 });
  });

  it("rejects unfinished fixtures and invalid or missing scores", () => {
    expect(parseOddsPapiTrainingResult({ ...fixture, statusId: 0, statusName: "Pre-Game" }, {
      scores: { periods: { fulltime: { participant1Score: 1, participant2Score: 0 } } }
    })).toBeNull();
    expect(parseOddsPapiTrainingResult(fixture, { scores: { periods: {} } })).toBeNull();
  });
});
