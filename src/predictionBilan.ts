export type PredictionBilanRow = {
  game: string;
  market?: string | null;
  selection: string;
  predictionResult?: string | null;
  resultStatus?: string | null;
};

export type PredictionBilanMetrics = {
  total: number;
  evaluated: number;
  won: number;
  lost: number;
  pending: number;
  unrated: number;
  accuracyPct: number | null;
};

export type PredictionBilanSummary = {
  draws: PredictionBilanMetrics;
  wins: PredictionBilanMetrics & { home: PredictionBilanMetrics; away: PredictionBilanMetrics };
  mixed: PredictionBilanMetrics;
};

export type PredictionOutcomeKind = "draw" | "home" | "away" | null;

function normalize(value: unknown): string {
  return String(value ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function matchSides(game: string): { home: string; away: string } | null {
  const parts = String(game ?? "").split(/\s+(?:–|—|-|vs\.?|v)\s+/i).map(normalize).filter(Boolean);
  return parts.length >= 2 ? { home: parts[0], away: parts[1] } : null;
}

/** Classifies only match-result/1X2 picks; unrelated markets are deliberately excluded. */
export function classifyPredictionOutcome(row: PredictionBilanRow): PredictionOutcomeKind {
  const market = normalize(row.market);
  const selection = normalize(row.selection);
  const isResultMarket = !market || /(^| )(1x2|match result|resultat du match|head to head|winner|vainqueur)( |$)/.test(market);
  if (!isResultMarket) return null;
  if (["draw", "tie", "x", "nul", "match nul", "match nul x"].includes(selection) || selection.includes("match nul")) return "draw";
  if (["home", "1", "victoire domicile", "equipe domicile"].includes(selection)) return "home";
  if (["away", "2", "victoire exterieur", "equipe exterieur"].includes(selection)) return "away";
  const sides = matchSides(row.game);
  if (!sides || !selection) return null;
  if (selection === sides.home || selection.includes(sides.home) || sides.home.includes(selection)) return "home";
  if (selection === sides.away || selection.includes(sides.away) || sides.away.includes(selection)) return "away";
  return null;
}

function metrics(rows: PredictionBilanRow[]): PredictionBilanMetrics {
  const won = rows.filter(row => row.predictionResult === "won").length;
  const lost = rows.filter(row => row.predictionResult === "lost").length;
  const evaluated = won + lost;
  const unrated = rows.filter(row => row.resultStatus === "settled" && row.predictionResult !== "won" && row.predictionResult !== "lost").length;
  return {
    total: rows.length, evaluated, won, lost,
    pending: rows.length - evaluated - unrated,
    unrated,
    accuracyPct: evaluated ? Number((won / evaluated * 100).toFixed(1)) : null
  };
}

export function summarizePredictionBilan(rows: PredictionBilanRow[]): PredictionBilanSummary {
  const classified = rows.map(row => ({ row, outcome: classifyPredictionOutcome(row) })).filter(item => item.outcome !== null);
  const draws = classified.filter(item => item.outcome === "draw").map(item => item.row);
  const home = classified.filter(item => item.outcome === "home").map(item => item.row);
  const away = classified.filter(item => item.outcome === "away").map(item => item.row);
  const wins = [...home, ...away];
  return { draws: metrics(draws), wins: { ...metrics(wins), home: metrics(home), away: metrics(away) }, mixed: metrics([...draws, ...wins]) };
}
