import { describe, expect, it } from "vitest";
import { bookmakerMarketKind, bookmakerMarketLabel, bookmakerSelectionLabel, oddsOutcomeSide, oddsProbabilityBand, sortBookmakerOutcomes, teamInitials } from "./bookmakerDisplay";

describe("bookmaker market-aware selection mapping", () => {
  const home = "Chiangrai United";
  const away = "FC Mahasarakham";

  it("never turns a correct-score outcome into a team-win label", () => {
    expect(bookmakerMarketKind("Score correct temps réglementaire")).toBe("correct-score");
    expect(bookmakerSelectionLabel("1-0", home, away, "Score correct temps réglementaire")).toBe("1 – 0");
    expect(bookmakerSelectionLabel("2:1", home, away, "Correct Score")).toBe("2 – 1");
    expect(bookmakerSelectionLabel(home, home, away, "Correct Score")).toBe("Score unavailable");
  });

  it("maps first-half result outcomes to the correct home/draw/away identities", () => {
    const market = "Résultat première mi-temps";
    expect(bookmakerMarketKind(market)).toBe("three-way");
    expect(bookmakerSelectionLabel(home, home, away, market)).toBe("1 · Chiangrai United");
    expect(bookmakerSelectionLabel("Draw", home, away, market)).toBe("X · Draw");
    expect(bookmakerSelectionLabel(away, home, away, market)).toBe("2 · FC Mahasarakham");
  });

  it("preserves English provider labels and normalizes known French market translations", () => {
    expect(bookmakerMarketLabel("Over/Under 1st Half")).toBe("Over/Under 1st Half");
    expect(bookmakerMarketLabel("European Handicap")).toBe("European Handicap");
    expect(bookmakerMarketLabel("Correct Score")).toBe("Correct Score");
    expect(bookmakerMarketLabel("Score correct temps réglementaire")).toBe("Correct Score (Full Time)");
    expect(bookmakerMarketLabel("Handicap européen")).toBe("European Handicap");
    expect(bookmakerMarketLabel("Résultat première mi-temps")).toBe("1st Half Result");
    expect(bookmakerMarketLabel("Plus ou moins")).toBe("Over/Under");
    expect(bookmakerMarketKind("Plus ou moins")).toBe("totals");
    expect(bookmakerMarketLabel("Temps réglementaire")).toBe("Full Time");
    expect(bookmakerMarketLabel("First Half Result")).toBe("First Half Result");
    expect(bookmakerSelectionLabel("Over 1.5", home, away, "Over/Under 1st Half")).toBe("Over 1.5");
    expect(bookmakerSelectionLabel("Under 2.5", home, away, "Total Goals")).toBe("Under 2.5");
    expect(bookmakerSelectionLabel("Yes", home, away, "Both Teams To Score")).toBe("Yes · Both Teams To Score");
    expect(bookmakerSelectionLabel("No", home, away, "Both Teams To Score")).toBe("No · At Least One Team Fails To Score");
  });

  it("matches provider short names but never accepts partial team-name fragments", () => {
    expect(oddsOutcomeSide("Kuwait", "Kuwait SC", "Kazma SC")).toBe("home");
    expect(oddsOutcomeSide("Kazma", "Kuwait SC", "Kazma SC")).toBe("away");
    expect(bookmakerMarketKind("Match Odds")).toBe("three-way");
    expect(bookmakerMarketKind("H2H")).toBe("three-way");
    expect(oddsOutcomeSide("Chiangr", home, away)).toBeNull();
    expect(oddsOutcomeSide("Mahasara", home, away)).toBeNull();
    expect(oddsOutcomeSide("Mahasarakham", home, away)).toBe("away");
  });

  it("orders a three-way market by home, draw, away rather than provider array order", () => {
    const values = [{label:away,odd:4.7},{label:"Draw",odd:3.2},{label:home,odd:1.15}];
    expect(sortBookmakerOutcomes(values,home,away,"Résultat première mi-temps").map(value=>value.label)).toEqual([home,"Draw",away]);
  });

  it("keeps probability bands and two-letter team crests explicit", () => {
    expect(oddsProbabilityBand(70)).toBe("green");
    expect(oddsProbabilityBand(55)).toBe("orange");
    expect(oddsProbabilityBand(30)).toBe("red");
    expect(oddsProbabilityBand(null)).toBe("unknown");
    expect(teamInitials(home)).toBe("CU");
    expect(teamInitials(away)).toBe("MA");
  });
});
