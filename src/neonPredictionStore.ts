import { neon } from "@neondatabase/serverless";

export type NeonAiPrediction = {
  id: string;
  sport: string;
  league: string;
  game: string;
  gameTimeUtc: string;
  market: string;
  selection: string;
  modelProbabilityPct: number;
  fairOdds: number;
  bookmakerOdds: number | null;
  bookmakerName: string | null;
  bookmakerMarket: string | null;
  bookmakerProbabilityPct: number | null;
  valueEdgePct: number | null;
  expectedValuePct: number | null;
  oddsProvider: string | null;
  oddsUpdatedAt: string | null;
  valueSignal: string;
  confidence: string;
  verdict: string;
  createdAt: string;
};

export function predictionValueSignal(row: {
  bookmakerOdds: number | null;
  valueEdgePct: number | null;
  expectedValuePct: number | null;
}): string {
  if (row.bookmakerOdds === null) return "Cote réelle indisponible";
  if ((row.valueEdgePct ?? 0) >= 2 && (row.expectedValuePct ?? 0) >= 3) return "Écart positif à surveiller";
  if ((row.expectedValuePct ?? 0) > 0) return "Potentiel positif faible";
  return "Pas de valeur détectée";
}

/** Read-only Neon query for the live M Predictions list. */
export async function listNeonAiPredictions(
  databaseUrl: string,
  sport: string,
  nowIso: string
): Promise<NeonAiPrediction[]> {
  if (!databaseUrl) throw new Error("NEON_DATABASE_URL is required");
  const sql = neon(databaseUrl);
  const rows = await sql`SELECT id, sport, league, game,
      game_time_utc AS "gameTimeUtc", market, selection,
      model_probability_pct AS "modelProbabilityPct", fair_odds AS "fairOdds",
      bookmaker_odds AS "bookmakerOdds", bookmaker_name AS "bookmakerName",
      bookmaker_market AS "bookmakerMarket",
      bookmaker_probability_pct AS "bookmakerProbabilityPct",
      value_edge_pct AS "valueEdgePct", expected_value_pct AS "expectedValuePct",
      odds_provider AS "oddsProvider", odds_updated_at AS "oddsUpdatedAt",
      confidence, verdict, created_at AS "createdAt"
    FROM ai_predictions
    WHERE game_time_utc > ${nowIso}
      AND provider = 'M Sports local'
      AND (${sport} = 'all' OR sport = ${sport})
    ORDER BY game_time_utc ASC
    LIMIT 100`;
  return (rows as unknown as Omit<NeonAiPrediction, "valueSignal">[]).map(row => ({
    ...row,
    valueSignal: predictionValueSignal({
      bookmakerOdds: row.bookmakerOdds,
      valueEdgePct: row.valueEdgePct,
      expectedValuePct: row.expectedValuePct
    })
  }));
}

/** Read-only Neon summary for M Statistics. */
export async function getNeonAiPredictionStats(
  databaseUrl: string,
  nowIso: string
): Promise<{ total: number; upcoming: number; bySport: Array<{ sport: string; total: number; upcoming: number }> }> {
  if (!databaseUrl) throw new Error("NEON_DATABASE_URL is required");
  const sql = neon(databaseUrl);
  const [totals, bySport] = await Promise.all([
    sql`SELECT COUNT(*)::integer AS total,
      COUNT(*) FILTER (WHERE game_time_utc > ${nowIso})::integer AS upcoming
      FROM ai_predictions`,
    sql`SELECT sport, COUNT(*)::integer AS total,
      COUNT(*) FILTER (WHERE game_time_utc > ${nowIso})::integer AS upcoming
      FROM ai_predictions GROUP BY sport ORDER BY total DESC`
  ]);
  return {
    total: Number(totals[0]?.total ?? 0),
    upcoming: Number(totals[0]?.upcoming ?? 0),
    bySport: bySport.map(row => ({
      sport: String(row.sport),
      total: Number(row.total ?? 0),
      upcoming: Number(row.upcoming ?? 0)
    }))
  };
}
