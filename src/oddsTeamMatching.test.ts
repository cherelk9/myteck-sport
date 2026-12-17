import { describe, expect, it } from "vitest";
import { oddsTeamNamesMatch } from "./oddsTeamMatching";

describe("oddsTeamNamesMatch", () => {
  it.each([
    ["Kuwait SC", "Al Kuwait"],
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
    ["Kuwait SC", "Kazma SC"],
    ["Bayern Munich", "Borussia Dortmund"],
    ["Al Ahly", "Al Hilal"],
  ])("does not confuse different clubs: %s / %s", (left, right) => {
    expect(oddsTeamNamesMatch(left, right)).toBe(false);
  });

  it.each([
    ["Paris FC", "Paris Saint-Germain"],
    ["Paris FC", "PSG"],
    ["United", "Manchester United"],
    ["Bayer Leverkusen", "Bayern Munich"]
  ])("rejects ambiguous short labels: %s / %s", (left, right) => {
    expect(oddsTeamNamesMatch(left, right)).toBe(false);
  });

  it("rejects empty names", () => {
    expect(oddsTeamNamesMatch("", "Bayern")).toBe(false);
  });
});
