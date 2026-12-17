import { describe, expect, it } from "vitest";
import { oddsTeamNamesMatch } from "./oddsTeamMatching";

describe("oddsTeamNamesMatch", () => {
  it.each([
    ["Kuwait SC", "Al Kuwait"],
    ["Kuwait SC", "Kuwait"],
    ["Al-Kuwait Club", "Kuwait"],
    ["Bayern Munich", "Bayern"],
    ["Paris Saint-Germain", "PSG"],
    ["Manchester United FC", "Manchester United"],
    ["Étoile du Sahel", "Etoile Sahel"],
    ["Sporting CP", "Sporting"],
  ])("matches provider spelling %s / %s", (left, right) => {
    expect(oddsTeamNamesMatch(left, right)).toBe(true);
  });

  it.each([
    ["Manchester City", "Manchester United"],
    ["Manchester", "Manchester City"],
    ["Kuwait SC", "Kazma SC"],
    ["Bayern Munich", "Borussia Dortmund"],
    ["Al Ahly", "Al Hilal"],
  ])("does not confuse different clubs: %s / %s", (left, right) => {
    expect(oddsTeamNamesMatch(left, right)).toBe(false);
  });

  it("rejects empty names", () => {
    expect(oddsTeamNamesMatch("", "Bayern")).toBe(false);
  });
});
