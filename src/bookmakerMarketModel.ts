import { oddsTeamNamesMatch } from "./oddsTeamMatching";
export type ModelOddsValue = { label: string; odd: number; modelProbabilityPct: number | null; marketProbabilityPct: number | null; valueEdgePct: number | null; expectedValuePct: number | null; modelMethod: string | null };
export type ModelOddsMarket = { name: string; values: ModelOddsValue[] };
export type GoalModelInput = { home: number; draw: number | null; away: number };
export type GoalModelRates = { homeGoals: number; awayGoals: number; fitError: number };
export type HistoricalGoalFixture = { homeTeam: string; awayTeam: string; homeScore: number; awayScore: number };
export type HistoricalGoalBaseline = { homeGoals: number; awayGoals: number; sampleCount: number };

/** Derives expected goals from real, pre-kickoff home/away team history with Bayesian shrinkage to the competition baseline. */
export function deriveHistoricalGoalRates(
  homeTeam: string,
  awayTeam: string,
  homeHistory: HistoricalGoalFixture[],
  awayHistory: HistoricalGoalFixture[],
  baseline: HistoricalGoalBaseline
): GoalModelRates | null {
  const normalize = (value: string) => value.trim().toLocaleLowerCase();
  const homeKey = normalize(homeTeam), awayKey = normalize(awayTeam);
  const valid = (row: HistoricalGoalFixture) => Number.isInteger(row.homeScore) && Number.isInteger(row.awayScore) && row.homeScore >= 0 && row.awayScore >= 0;
  const homeRows = homeHistory.filter(row => valid(row) && oddsTeamNamesMatch(row.homeTeam, homeTeam));
  const awayRows = awayHistory.filter(row => valid(row) && oddsTeamNamesMatch(row.awayTeam, awayTeam));
  if (homeRows.length < 5 || awayRows.length < 5 || baseline.sampleCount < 20 ||
      !Number.isFinite(baseline.homeGoals) || !Number.isFinite(baseline.awayGoals) ||
      baseline.homeGoals <= 0 || baseline.awayGoals <= 0) return null;
  const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  const shrink = (observed: number, count: number, prior: number) => (observed * count + prior * 5) / (count + 5);
  const homeAttack = shrink(mean(homeRows.map(row => row.homeScore)), homeRows.length, baseline.homeGoals);
  const homeDefenceWeakness = shrink(mean(homeRows.map(row => row.awayScore)), homeRows.length, baseline.awayGoals);
  const awayAttack = shrink(mean(awayRows.map(row => row.awayScore)), awayRows.length, baseline.awayGoals);
  const awayDefenceWeakness = shrink(mean(awayRows.map(row => row.homeScore)), awayRows.length, baseline.homeGoals);
  const homeGoals = homeAttack * awayDefenceWeakness / baseline.homeGoals;
  const awayGoals = awayAttack * homeDefenceWeakness / baseline.awayGoals;
  if (![homeGoals, awayGoals].every(value => Number.isFinite(value) && value > 0)) return null;
  return { homeGoals: Number(Math.max(0.15, Math.min(3.5, homeGoals)).toFixed(3)),
    awayGoals: Number(Math.max(0.15, Math.min(3.5, awayGoals)).toFixed(3)), fitError: 0 };
}

const factorial = (n: number): number => {
  let value = 1;
  for (let i = 2; i <= n; i++) value *= i;
  return value;
};
function poisson(lambda: number, max = 12): number[] {
  const values = Array.from({ length: max + 1 }, (_, k) => Math.exp(-lambda) * Math.pow(lambda, k) / factorial(k));
  const tail = Math.max(0, 1 - values.reduce((sum, value) => sum + value, 0));
  values[max] += tail;
  return values;
}
function outcomeProbabilities(homeGoals: number, awayGoals: number): { home: number; draw: number; away: number } {
  const h = poisson(homeGoals), a = poisson(awayGoals);
  let home = 0, draw = 0, away = 0;
  h.forEach((hp, hi) => a.forEach((ap, ai) => {
    if (hi > ai) home += hp * ap;
    else if (hi === ai) draw += hp * ap;
    else away += hp * ap;
  }));
  const total = home + draw + away || 1;
  return { home: home / total, draw: draw / total, away: away / total };
}

/** Fits an independent Poisson score model to M Sports' independently produced 1X2 forecast. */
export function fitGoalModel(input: GoalModelInput): GoalModelRates | null {
  const target = [input.home, input.draw, input.away].map(value => value == null ? NaN : value / 100);
  if (target.some(value => !Number.isFinite(value) || value < 0 || value > 1) || Math.abs(target.reduce((a,b)=>a+b,0)-1) > 0.025) return null;
  let best: GoalModelRates | null = null;
  for (let home = 0.25; home <= 3.5; home += 0.05) {
    for (let away = 0.2; away <= 3.25; away += 0.05) {
      const predicted = outcomeProbabilities(home, away);
      const error = Math.pow(predicted.home-target[0],2)+Math.pow(predicted.draw-target[1],2)+Math.pow(predicted.away-target[2],2);
      if (!best || error < best.fitError) best = { homeGoals: Number(home.toFixed(2)), awayGoals: Number(away.toFixed(2)), fitError: error };
    }
  }
  return best && best.fitError <= 0.035 ? best : null;
}
function scoreProbability(home: number, away: number, rates: GoalModelRates): number {
  return poisson(rates.homeGoals)[home] * poisson(rates.awayGoals)[away];
}
function marketProbability(market: string, selection: string, rates: GoalModelRates, homeTeam = "", awayTeam = ""): number | null {
  const m = market.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g,"");
  const s = selection.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g,"").trim();
  const normalize = (value: string) => value.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g,"").trim();
  const h = poisson(rates.homeGoals), a = poisson(rates.awayGoals);
  // The 1X2 bookmaker market is the model's primary outcome distribution.
  // Previously it was never evaluated here, so even a valid CatBoost forecast
  // appeared as "Non évalué" on all three full-time result selections.
  if (/1x2|match odds|full time result|match result|match winner|head to head|\\bh2h\\b|moneyline|money line|three way|3 way|resultat final|resultat du match|winner/.test(m)) {
    const outcomes = outcomeProbabilities(rates.homeGoals, rates.awayGoals);
    if (["1", "home", "home win", "home team", "w1"].includes(s) || (homeTeam && oddsTeamNamesMatch(selection, homeTeam))) return outcomes.home;
    if (["x", "draw", "tie", "match nul", "egalite"].includes(s)) return outcomes.draw;
    if (["2", "away", "away win", "away team", "w2"].includes(s) || (awayTeam && oddsTeamNamesMatch(selection, awayTeam))) return outcomes.away;
  }
  if (/first half|1st half|2nd half|second half|mi temps|half time/.test(m)) return null;
  const isBtts = /both teams to score|btts|les deux equipes marquent/.test(m);
  if (isBtts && /^(yes|oui)$/.test(s)) return (1-h[0])*(1-a[0]);
  if (isBtts && /^(no|non)$/.test(s)) return 1-(1-h[0])*(1-a[0]);
  const score = s.match(/(?:^|[^0-9])(\d{1,2})\s*[-:–]\s*(\d{1,2})(?:$|[^0-9])/);
  if (/correct score|score correct|score exact/.test(m) && score) return scoreProbability(Number(score[1]),Number(score[2]),rates);
  const totalMatch = (s+" "+m).match(/\b(over|under|plus|moins|above|below)\s*(\d+(?:\.\d+)?)\b/i);
  if (totalMatch && /over.?under|total goals|total buts|goals|buts|corners|cards/.test(m)) {
    // Goal rates only support goal totals; corners/cards need their own trained distributions.
    if (/corner|card|carton/.test(m)) return null;
    const line = Number(totalMatch[2]);
    if (!Number.isFinite(line) || line < 0 || line > 12) return null;
    let over = 0, push = 0;
    h.forEach((hp, hi) => a.forEach((ap, ai) => { if (hi+ai > line) over += hp*ap; else if (hi+ai === line) push += hp*ap; }));
    const isOver = /^(over|plus|above)$/.test(totalMatch[1].toLowerCase());
    return isOver ? over : 1-over-push;
  }
  return null;
}
export function analyzeOddsMarkets<T extends { name: string; values: Array<{label:string;odd:number}> }>(
  markets: T[], input: GoalModelInput | null, historicalRates: GoalModelRates | null = null,
  teams: { home: string; away: string } = { home: "", away: "" }
): Array<Omit<T, "values"> & { values: ModelOddsValue[]; modelStatus: string }> {
  const rates = historicalRates ?? (input ? fitGoalModel(input) : null);
  const modelMethod = historicalRates ? "M Sports · historique réel domicile/extérieur" : "M Sports · Poisson calibré sur le 1X2";
  return markets.map(market => {
    const validOdds = market.values.filter(value=>Number.isFinite(value.odd)&&value.odd>1);
    const impliedTotal = validOdds.reduce((sum,value)=>sum+1/value.odd,0);
    return {
      ...market,
      modelStatus: historicalRates ? "historical-team-goals" : rates ? "poisson-fit-1x2" : "insufficient-model-data",
      values: market.values.map(value => {
        const marketKey = market.name.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g,"");
        const selectionKey = value.label.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g,"").trim();
        const isFullTimeResult = /1x2|full time result|match result|match winner|moneyline|money line|three way|3 way|resultat final|resultat du match|winner/.test(marketKey);
        const directCatBoostProbability = isFullTimeResult && input
          ? (["1","home","home win","home team","w1"].includes(selectionKey) || (teams.home && selectionKey === teams.home.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g,"")) ? input.home / 100
            : ["x","draw","tie","match nul","egalite"].includes(selectionKey) ? (input.draw === null ? null : input.draw / 100)
            : ["2","away","away win","away team","w2"].includes(selectionKey) || (teams.away && selectionKey === teams.away.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g,"")) ? input.away / 100 : null)
          : null;
        const probability = directCatBoostProbability ?? (rates ? marketProbability(market.name,value.label,rates,teams.home,teams.away) : null);
        const supported = probability !== null && Number.isFinite(probability) && probability >= 0 && probability <= 1;
        const marketProbabilityPct = impliedTotal>0&&Number.isFinite(value.odd)&&value.odd>1 ? Number(((1/value.odd)/impliedTotal*100).toFixed(2)) : null;
        const modelProbabilityPct = supported ? Number((probability!*100).toFixed(2)) : null;
        return {
          ...value, modelProbabilityPct, marketProbabilityPct,
          valueEdgePct: supported&&marketProbabilityPct!==null ? Number((modelProbabilityPct!-marketProbabilityPct).toFixed(2)) : null,
          expectedValuePct: supported ? Number(((probability!*value.odd-1)*100).toFixed(2)) : null,
          modelMethod: supported ? (directCatBoostProbability !== null ? "M Sports · CatBoost multi-modèles calibré" : modelMethod) : null
        };
      })
    };
  });
}
