import { recentForm } from "./analysis";

export type Prediction = {
  home: number;
  draw: number | null;
  away: number;
  favorite: "home" | "draw" | "away";
  label: string;
  confidence: "faible" | "modérée";
  sampleSize: number;
  explanation: string;
};

type Match = Record<string, unknown>;

function formStrength(form: string): number {
  const values = [...form].map((value, index) => ({
    points: value === "W" ? 1 : value === "D" ? 0.5 : 0,
    weight: index + 1
  }));
  const totalWeight = values.reduce((sum, item) => sum + item.weight, 0);
  return totalWeight ? values.reduce((sum, item) => sum + item.points * item.weight, 0) / totalWeight : 0.5;
}

function percentages(home: number, away: number, drawRate: number): [number, number, number] {
  const difference = home - away + 0.08;
  const homeShare = 1 / (1 + Math.exp(-difference * 2.4));
  const homePct = Math.round(homeShare * (1 - drawRate) * 100);
  const drawPct = Math.round(drawRate * 100);
  return [homePct, drawPct, 100 - homePct - drawPct];
}

/** Indicative form-based estimate; not a trained or calibrated model. */
export function buildPrediction(match: Match, sport: string): Prediction | null {
  const status = String(match.status ?? match.state ?? match.strStatus ?? "").toLowerCase();
  if (/live|in progress|finished|complete|full.?time|cancel|postpon|abandon|en cours|terminé|final/.test(status)) return null;
  const eventDate = String(match.dateEvent ?? match.date ?? match.start_time ?? "").slice(0, 10);
  if (/^\\d{4}-\\d{2}-\\d{2}$/.test(eventDate) && eventDate < new Date().toISOString().slice(0, 10)) return null;
  const scoreKeys = ["home_score", "homeScore", "intHomeScore", "score_home", "away_score", "awayScore", "intAwayScore", "score_away"];
  if (scoreKeys.some((key) => match[key] !== undefined && match[key] !== null && match[key] !== "")) return null;

  const homeForm = recentForm(match, "home");
  const awayForm = recentForm(match, "away");
  if (homeForm.length < 3 || awayForm.length < 3) return null;

  const homeStrength = formStrength(homeForm);
  const awayStrength = formStrength(awayForm);
  const drawRate = sport === "football" ? 0.24 : sport === "rugby" ? 0.12 : 0;
  const [home, drawPct, away] = percentages(homeStrength, awayStrength, drawRate);
  const draw = drawRate ? drawPct : null;
  const candidates = [
    { key: "home" as const, value: home },
    ...(draw !== null ? [{ key: "draw" as const, value: draw }] : []),
    { key: "away" as const, value: away }
  ];
  const favorite = candidates.reduce((best, current) => current.value > best.value ? current : best).key;
  const homeName = String(match.home_team ?? match.homeTeam ?? match.strHomeTeam ?? "équipe à domicile");
  const awayName = String(match.away_team ?? match.awayTeam ?? match.strAwayTeam ?? "équipe extérieure");
  const label = favorite === "home" ? "Avantage " + homeName
    : favorite === "away" ? "Avantage " + awayName
    : "Match nul envisageable";
  const sampleSize = Math.min(homeForm.length, awayForm.length);
  const confidence = sampleSize >= 5 ? "modérée" : "faible";
  const explanation = "Basé uniquement sur " + homeForm.length + " résultats récents côté domicile et " + awayForm.length + " côté extérieur, avec pondération des résultats récents et avantage domicile modéré.";
  return { home, draw, away, favorite, label, confidence, sampleSize, explanation };
}
