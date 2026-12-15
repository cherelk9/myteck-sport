import { describe, expect, it } from "vitest";
import { analyzeOddsMarkets, fitGoalModel } from "./bookmakerMarketModel";

describe("M Sports bookmaker market model", () => {
  it("fits plausible independent goal rates to a valid 1X2 forecast", () => {
    const fitted = fitGoalModel({ home: 52, draw: 26, away: 22 });
    expect(fitted).not.toBeNull();
    expect(fitted!.homeGoals).toBeGreaterThan(fitted!.awayGoals);
    expect(fitted!.fitError).toBeLessThanOrEqual(0.035);
  });

  it("estimates full-time totals, BTTS and correct scores from its goal distribution", () => {
    const markets = [
      { name: "Over/Under Total Goals", values: [{label:"Over 2.5",odd:1.9},{label:"Under 2.5",odd:1.9}] },
      { name: "Both Teams To Score", values: [{label:"Yes",odd:1.8},{label:"No",odd:2.0}] },
      { name: "Correct Score", values: [{label:"1-0",odd:7.0}] }
    ];
    const result = analyzeOddsMarkets(markets, {home:52,draw:26,away:22});
    expect(result[0].values.every(value=>value.modelProbabilityPct!==null)).toBe(true);
    expect(result[1].values[0].modelProbabilityPct).toBeGreaterThan(0);
    expect(result[2].values[0].modelProbabilityPct).toBeGreaterThan(0);
    expect(result[0].values[0].modelProbabilityPct!+result[0].values[1].modelProbabilityPct!).toBeCloseTo(100,1);
  });

  it("does not publish estimates for half-time, corners, cards or unsupported selections", () => {
    const markets = [
      {name:"Over/Under 1st Half",values:[{label:"Over 0.5",odd:1.5}]},
      {name:"Total Corners",values:[{label:"Over 8.5",odd:1.8}]},
      {name:"Total Cards",values:[{label:"Over 3.5",odd:1.9}]}
    ];
    const result = analyzeOddsMarkets(markets,{home:52,draw:26,away:22});
    expect(result.flatMap(market=>market.values).every(value=>value.modelProbabilityPct===null)).toBe(true);
  });

  it("keeps all markets unevaluated when no independent 1X2 model is supplied", () => {
    const result = analyzeOddsMarkets([{name:"Both Teams To Score",values:[{label:"Yes",odd:1.8}]}],null);
    expect(result[0].values[0].modelProbabilityPct).toBeNull();
  });
});
