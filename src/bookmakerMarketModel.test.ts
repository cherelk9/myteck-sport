import { describe, expect, it } from "vitest";
import { analyzeOddsMarkets, deriveHistoricalGoalRates, fitGoalModel } from "./bookmakerMarketModel";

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

  it("evaluates every full-time 1X2 selection from the same calibrated M Sports outcome distribution", () => {
    const result = analyzeOddsMarkets([
      {name:"Full Time Result",values:[{label:"Home",odd:1.36},{label:"Draw",odd:6.21},{label:"Away",odd:8.25}]}
    ],{home:58,draw:23,away:19},null,{home:"Bayern Munich",away:"Werder Bremen"});
    expect(result[0].values.every(value=>value.modelProbabilityPct!==null)).toBe(true);
    expect(result[0].values.map(value=>value.modelProbabilityPct)).toEqual([58,23,19]);
    expect(result[0].values.reduce((sum,value)=>sum+(value.modelProbabilityPct??0),0)).toBeCloseTo(100,1);
    expect(result[0].values.every(value=>value.modelMethod==="M Sports · CatBoost multi-modèles calibré")).toBe(true);
  });

  it("evaluates provider short-name outcomes against canonical club names", () => {
    const result = analyzeOddsMarkets([
      {name:"Match Odds",values:[{label:"Kuwait",odd:1.82},{label:"Draw",odd:3.4},{label:"Kazma",odd:4.1}]}
    ],{home:58,draw:24,away:18},null,{home:"Kuwait SC",away:"Kazma SC"});
    const probabilities = result[0].values.map(value=>value.modelProbabilityPct);
    expect(probabilities.every(value => value !== null && Number.isFinite(value))).toBe(true);
    expect(probabilities[0]!).toBeGreaterThan(probabilities[2]!);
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
  it("derives goal rates from real home/away history and uses them ahead of the 1X2 fallback", () => {
    const homeHistory = Array.from({length:8},(_,index)=>({
      homeTeam:"Al Kuwait",awayTeam:"Opponent "+index,homeScore:2,awayScore:1
    }));
    const awayHistory = Array.from({length:8},(_,index)=>({
      homeTeam:"Opponent "+index,awayTeam:"Kazma",homeScore:2,awayScore:1
    }));
    const learned = deriveHistoricalGoalRates("Kuwait SC","Kazma SC",homeHistory,awayHistory,
      {homeGoals:1.5,awayGoals:1.2,sampleCount:500});
    expect(learned).not.toBeNull();
    expect(learned!.homeGoals).toBeGreaterThan(learned!.awayGoals);
    const result = analyzeOddsMarkets([
      {name:"Over/Under Total Goals",values:[{label:"Over 2.5",odd:1.9}]}
    ],null,learned);
    expect(result[0].modelStatus).toBe("historical-team-goals");
    expect(result[0].values[0].modelProbabilityPct).not.toBeNull();
    expect(result[0].values[0].modelMethod).toContain("historique réel");
  });

  it("refuses historical goal rates when either team has fewer than five relevant matches", () => {
    const rows = Array.from({length:4},(_,index)=>({
      homeTeam:"Alpha FC",awayTeam:"Opponent "+index,homeScore:2,awayScore:1
    }));
    const awayRows = Array.from({length:6},(_,index)=>({
      homeTeam:"Opponent "+index,awayTeam:"Beta FC",homeScore:1,awayScore:1
    }));
    expect(deriveHistoricalGoalRates("Alpha FC","Beta FC",rows,awayRows,
      {homeGoals:1.5,awayGoals:1.2,sampleCount:500})).toBeNull();
  });

});
