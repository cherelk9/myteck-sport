export type OddsSide = "home" | "draw" | "away";
export type OddsMarketInput = {
  bookmaker: string;
  market: string;
  updatedAt: string;
  provider: string;
  values: Array<{ label: string; odd: number }>;
};
export type OddsValueResult = {
  bookmakerOdds: number;
  bookmakerName: string;
  bookmakerMarket: string;
  bookmakerProbabilityPct: number;
  valueEdgePct: number;
  expectedValuePct: number;
  oddsProvider: string;
  oddsUpdatedAt: string;
};

import { oddsTeamNamesMatch } from "./oddsTeamMatching";

function normalize(value: unknown): string {
  return String(value ?? "").toLowerCase().normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
}

/** Accept only full-match winner markets; never mix double-chance, half-time or side markets into 1X2. */
export function isFullTimeResultMarket(market: unknown): boolean {
  const name = normalize(market);
  if (!name || /\b(first half|second half|half time|half-time|1st half|2nd half|quarter|period|set|inning|map|double chance|draw no bet|correct score|over under|total|handicap|corners|cards)\b/.test(name)) {
    return false;
  }
  return /^(1x2|match odds|match result|full time result|full time winner|match winner|game winner|head to head|h2h|moneyline|money line|winner)(?:\\s+(?:90 minutes|regular time|including overtime|incl overtime))?$/.test(name);
}

/** Resolve only mutually exclusive 1X2/winner outcomes. 1X and X2 are double-chance markets, not home/away wins. */
export function resolveOddsSide(label: unknown, home: string, away: string): OddsSide | null {
  const value = normalize(label);
  const h = normalize(home);
  const a = normalize(away);
  if (["draw", "tie", "x", "the draw", "match nul", "egalite"].includes(value)) return "draw";
  if (["home", "home team", "home win", "1", "w1"].includes(value)) return "home";
  if (["away", "away team", "away win", "2", "w2"].includes(value)) return "away";
  const matchesHome = h.length > 2 && oddsTeamNamesMatch(label, home);
  const matchesAway = a.length > 2 && oddsTeamNamesMatch(label, away);
  // Ambiguous aliases must never be assigned to either side.
  if (matchesHome === matchesAway) return null;
  return matchesHome ? "home" : "away";
}

export function evaluateBookmakerOdds(
  markets: OddsMarketInput[],
  home: string,
  away: string,
  outcome: OddsSide,
  modelProbabilityPct: number,
  drawExpected: boolean
): OddsValueResult | null {
  if (!home.trim() || !away.trim() || normalize(home) === normalize(away) ||
      !Number.isFinite(modelProbabilityPct) || modelProbabilityPct < 0 || modelProbabilityPct > 100) return null;
  let best: OddsValueResult | null = null;
  for (const market of markets) {
    if (!isFullTimeResultMarket(market.market)) continue;
    const prices: Partial<Record<OddsSide, number>> = {};
    for (const value of market.values) {
      const side = resolveOddsSide(value.label, home, away);
      if (side && Number.isFinite(value.odd) && value.odd > 1) {
        prices[side] = Math.max(prices[side] ?? 0, value.odd);
      }
    }
    if (!prices.home || !prices.away || (drawExpected && !prices.draw) || !prices[outcome]) continue;
    const sides: OddsSide[] = drawExpected ? ["home", "draw", "away"] : ["home", "away"];
    const overround = sides.reduce((sum, side) => sum + 1 / (prices[side] as number), 0);
    if (!Number.isFinite(overround) || overround <= 0) continue;
    const odd = prices[outcome] as number;
    const implied = (1 / odd) / overround * 100;
    const edge = modelProbabilityPct - implied;
    const expectedValue = (modelProbabilityPct / 100 * odd - 1) * 100;
    const candidate: OddsValueResult = {
      bookmakerOdds: Math.round(odd * 1000) / 1000,
      bookmakerName: market.bookmaker,
      bookmakerMarket: market.market,
      bookmakerProbabilityPct: Math.round(implied * 100) / 100,
      valueEdgePct: Math.round(edge * 100) / 100,
      expectedValuePct: Math.round(expectedValue * 100) / 100,
      oddsProvider: market.provider,
      oddsUpdatedAt: market.updatedAt
    };
    if (!best || candidate.bookmakerOdds > best.bookmakerOdds) best = candidate;
  }
  return best;
}


export type BookmakerOutcomeOdds = {
  bookmakerName: string;
  market: string;
  provider: string;
  updatedAt: string;
  home: number;
  draw: number;
  away: number;
};

/** Preserve complete, real 1X2 price sets so a ticket can use one bookmaker for every leg. */
export function collectBookmakerOutcomeOdds(
  markets: OddsMarketInput[],
  home: string,
  away: string
): BookmakerOutcomeOdds[] {
  const collected: BookmakerOutcomeOdds[] = [];
  for (const market of markets) {
    if (!isFullTimeResultMarket(market.market)) continue;
    const prices: Partial<Record<OddsSide, number>> = {};
    for (const value of market.values) {
      const side = resolveOddsSide(value.label, home, away);
      if (side && Number.isFinite(value.odd) && value.odd > 1) {
        prices[side] = Math.max(prices[side] ?? 0, value.odd);
      }
    }
    if (!prices.home || !prices.draw || !prices.away) continue;
    if (!market.bookmaker.trim() || !market.provider.trim() || !market.updatedAt) continue;
    collected.push({
      bookmakerName: market.bookmaker,
      market: market.market,
      provider: market.provider,
      updatedAt: market.updatedAt,
      home: Math.round(prices.home * 1000) / 1000,
      draw: Math.round(prices.draw * 1000) / 1000,
      away: Math.round(prices.away * 1000) / 1000
    });
  }
  return collected;
}
