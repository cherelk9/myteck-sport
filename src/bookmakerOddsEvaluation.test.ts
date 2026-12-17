import { describe, expect, it } from "vitest";
import { bookmakerConsensusProbabilities, collectBookmakerOutcomeOdds, evaluateBookmakerOdds, isFullTimeResultMarket, resolveOddsSide } from "./bookmakerOddsEvaluation";

const market = (name: string, values: Array<{label:string;odd:number}>) => ({
  bookmaker: "Test bookmaker", market: name, updatedAt: "2026-12-17T09:00:00Z", provider: "test", values
});

describe("bookmaker result market evaluation", () => {
  it("accepts full-time 1X2 and winner markets only", () => {
    expect(isFullTimeResultMarket("1X2")).toBe(true);
    expect(isFullTimeResultMarket("Full Time Result")).toBe(true);
    expect(isFullTimeResultMarket("Match Winner")).toBe(true);
    expect(isFullTimeResultMarket("Head to Head")).toBe(true);
    expect(isFullTimeResultMarket("Moneyline")).toBe(true);
    expect(isFullTimeResultMarket("Double Chance")).toBe(false);
    expect(isFullTimeResultMarket("1st Half Result")).toBe(false);
    expect(isFullTimeResultMarket("Correct Score")).toBe(false);
  });

  it("does not mistake double-chance 1X and X2 selections for outright winners", () => {
    expect(resolveOddsSide("1X", "Manchester City", "Arsenal")).toBeNull();
    expect(resolveOddsSide("X2", "Manchester City", "Arsenal")).toBeNull();
    expect(resolveOddsSide("12", "Manchester City", "Arsenal")).toBeNull();
  });

  it("uses the full-time 1X2 market and ignores double-chance and half-time prices", () => {
    const result = evaluateBookmakerOdds([
      market("Double Chance", [{label:"1X",odd:1.2},{label:"X2",odd:1.7},{label:"12",odd:1.3}]),
      market("First Half Result", [{label:"Home",odd:1.4},{label:"Draw",odd:2.5},{label:"Away",odd:4.0}]),
      market("Full Time Result", [{label:"Home",odd:2.1},{label:"Draw",odd:3.2},{label:"Away",odd:3.5}])
    ], "Manchester City", "Arsenal", "home", 52, true);
    expect(result?.bookmakerMarket).toBe("Full Time Result");
    expect(result?.bookmakerOdds).toBe(2.1);
  });

  it("does not calculate a football 1X2 probability without all three outcomes", () => {
    const result = evaluateBookmakerOdds([
      market("1X2", [{label:"Home",odd:1.8},{label:"Away",odd:4.2}])
    ], "Club A", "Club B", "home", 55, true);
    expect(result).toBeNull();
  });

  it("matches full team names only and validates model probabilities", () => {
    expect(resolveOddsSide("Manchester", "Manchester City", "Arsenal")).toBeNull();
    expect(resolveOddsSide("Manchester City", "Manchester City", "Arsenal")).toBe("home");
    expect(evaluateBookmakerOdds([], "Same FC", "Same FC", "home", 50, false)).toBeNull();
    expect(evaluateBookmakerOdds([], "Home FC", "Away FC", "home", 101, false)).toBeNull();
  });
});

describe("complete bookmaker quote extraction",()=>{
 it("retains only complete full-time 1X2 price sets",()=>{
  const result=collectBookmakerOutcomeOdds([
   market("1X2",[{label:"Home",odd:2.1},{label:"Draw",odd:3.2},{label:"Away",odd:3.5}]),
   market("Double Chance",[{label:"1X",odd:1.2},{label:"X2",odd:1.7}]),
   {...market("1X2",[{label:"Home",odd:1.9},{label:"Away",odd:4.2}]),bookmaker:"Incomplete"}
  ],"Manchester City","Arsenal");
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({bookmakerName:"Test bookmaker",home:2.1,draw:3.2,away:3.5,provider:"test"});
 });
});


describe("bookmaker 1X2 consensus", () => {
  it("removes each bookmaker margin before averaging market probabilities", () => {
    const result = bookmakerConsensusProbabilities([
      {bookmakerName:"Book A",market:"1X2",provider:"OddsPapi",updatedAt:"2026-12-17T10:00:00Z",home:2,draw:3.5,away:4},
      {bookmakerName:"Book B",market:"1X2",provider:"OddsPapi",updatedAt:"2026-12-17T10:00:00Z",home:2.1,draw:3.4,away:3.8}
    ]);
    expect(result).not.toBeNull();
    expect(result!.home + result!.draw + result!.away).toBeCloseTo(100,1);
    expect(result!.home).toBeGreaterThan(result!.away);
  });
  it("does not invent probabilities when no complete real 1X2 prices exist", () => {
    expect(bookmakerConsensusProbabilities([])).toBeNull();
  });
});


describe("OddsPapi French 1X2 labels", () => {
  it("recognizes translated full-time markets and the French draw shorthand", () => {
    expect(isFullTimeResultMarket("Résultat du match")).toBe(true);
    expect(isFullTimeResultMarket("Résultat final")).toBe(true);
    expect(resolveOddsSide("N", "Équipe A", "Équipe B")).toBe("draw");
    expect(resolveOddsSide("1", "Équipe A", "Équipe B")).toBe("home");
    expect(resolveOddsSide("2", "Équipe A", "Équipe B")).toBe("away");
  });
});
