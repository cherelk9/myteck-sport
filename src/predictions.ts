import { recentForm } from "./analysis";
import { contextualRatingAdjustment, weatherDrawAdjustment, type MatchContext } from "./mSportsContext";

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

function percentages(home: number, away: number, drawRate: number, contextAdjustment = 0): [number, number, number] {
  const difference = home - away + 0.08 + contextAdjustment / 250;
  const homeShare = 1 / (1 + Math.exp(-difference * 2.4));
  const homePct = Math.round(homeShare * (1 - drawRate) * 100);
  const drawPct = Math.round(drawRate * 100);
  return [homePct, drawPct, 100 - homePct - drawPct];
}

/** Indicative contextual estimate; the live feed is not yet calibrated against the full trained Elo model. */
export function buildPrediction(match: Match, sport: string): Prediction | null {
  const status = String(match.status ?? match.state ?? match.strStatus ?? "").toLowerCase();
  if (/live|in progress|finished|complete|full.?time|cancel|postpon|abandon|en cours|terminé|final/.test(status)) return null;
  const eventDate = String(match.dateEvent ?? match.date ?? match.start_time ?? "").slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(eventDate) && eventDate < new Date().toISOString().slice(0, 10)) return null;
  const scoreKeys = ["home_score", "homeScore", "intHomeScore", "score_home", "away_score", "awayScore", "intAwayScore", "score_away"];
  if (scoreKeys.some((key) => match[key] !== undefined && match[key] !== null && match[key] !== "")) return null;

  const homeForm = recentForm(match, "home");
  const awayForm = recentForm(match, "away");
  if (homeForm.length < 3 || awayForm.length < 3) return null;

  const homeStrength = formStrength(homeForm);
  const awayStrength = formStrength(awayForm);
  const numberField = (...keys: string[]): number | undefined => {
    for (const key of keys) {
      const value = match[key];
      if (typeof value === "number" && Number.isFinite(value)) return value;
      if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
    }
    return undefined;
  };
  const rawWeather = match.weather && typeof match.weather === "object" ? match.weather as Record<string, unknown> : {};
  const context: MatchContext = {
    homeRecentForm: homeStrength, awayRecentForm: awayStrength,
    homeRestDays: numberField("home_rest_days", "homeRestDays"),
    awayRestDays: numberField("away_rest_days", "awayRestDays"),
    homeMatchesLast7Days: numberField("home_matches_last_7_days", "homeMatchesLast7Days"),
    awayMatchesLast7Days: numberField("away_matches_last_7_days", "awayMatchesLast7Days"),
    homeInjuryImpact: numberField("home_injury_impact", "homeInjuryImpact"),
    awayInjuryImpact: numberField("away_injury_impact", "awayInjuryImpact"),
    homeSuspensionImpact: numberField("home_suspension_impact", "homeSuspensionImpact"),
    awaySuspensionImpact: numberField("away_suspension_impact", "awaySuspensionImpact"),
    homeLineupStrength: numberField("home_lineup_strength", "homeLineupStrength"),
    awayLineupStrength: numberField("away_lineup_strength", "awayLineupStrength"),
    homeTravelKm: numberField("home_travel_km", "homeTravelKm"),
    awayTravelKm: numberField("away_travel_km", "awayTravelKm"),
    homeAltitudeAdaptation: numberField("home_altitude_adaptation", "homeAltitudeAdaptation"),
    awayAltitudeAdaptation: numberField("away_altitude_adaptation", "awayAltitudeAdaptation"),
    attendanceRatio: numberField("attendance_ratio", "attendanceRatio"),
    seasonProgress: numberField("season_progress", "seasonProgress"),
    weather: {
      precipitationMm: typeof rawWeather.precipitationMm === "number" ? rawWeather.precipitationMm : undefined,
      windKph: typeof rawWeather.windKph === "number" ? rawWeather.windKph : undefined,
      temperatureC: typeof rawWeather.temperatureC === "number" ? rawWeather.temperatureC : undefined,
      humidityPct: typeof rawWeather.humidityPct === "number" ? rawWeather.humidityPct : undefined
    }
  };
  const contextAdjustment = contextualRatingAdjustment(context);
  const drawRate = Math.min(0.4, (sport === "football" ? 0.24 : sport === "rugby" ? 0.12 : 0) + weatherDrawAdjustment(context.weather));
  const [home, drawPct, away] = percentages(0.5, 0.5, drawRate, contextAdjustment);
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
  const suppliedContext = [context.homeRestDays !== undefined && context.awayRestDays !== undefined ? "récupération" : "", context.homeMatchesLast7Days !== undefined && context.awayMatchesLast7Days !== undefined ? "charge du calendrier" : "", context.homeInjuryImpact !== undefined && context.awayInjuryImpact !== undefined ? "blessures" : "", Object.values(context.weather || {}).some(value => value !== undefined) ? "météo" : ""].filter(Boolean);
  const explanation = "Basé sur " + homeForm.length + " résultats récents côté domicile et " + awayForm.length + " côté extérieur, avec avantage domicile. Facteurs contextuels disponibles : " + (suppliedContext.join(", ") || "aucun autre facteur externe fourni") + ".";
  return { home, draw, away, favorite, label, confidence, sampleSize, explanation };
}
