import { describe, expect, it } from "vitest";
import { normalizeOddsTeamName, oddsTeamNamesMatch } from "./oddsTeamMatching";

describe("bookmaker team-name matching", () => {
  it("normalizes common club suffixes and punctuation", () => {
    expect(normalizeOddsTeamName("Kuwait SC")).toBe("kuwait");
    expect(normalizeOddsTeamName("Kazma S.C.")).toBe("kazma");
    expect(oddsTeamNamesMatch("Kuwait SC", "Kuwait"));
    expect(oddsTeamNamesMatch("Kazma SC", "Kazma"));
  });

  it("matches provider long names to abbreviated club names", () => {
    expect(oddsTeamNamesMatch("Kuwait Sporting Club", "Kuwait SC"));
    expect(oddsTeamNamesMatch("Manchester City FC", "Manchester City"));
    expect(oddsTeamNamesMatch("AFC Wimbledon", "Wimbledon"));
  });

  it("does not match unrelated teams that share only a generic word", () => {
    expect(oddsTeamNamesMatch("Al Kuwait", "Kuwait SC")).toBe(false);
    expect(oddsTeamNamesMatch("Kazma SC", "Al Arabi SC")).toBe(false);
    expect(oddsTeamNamesMatch("City", "Manchester City")).toBe(false);
  });
});
