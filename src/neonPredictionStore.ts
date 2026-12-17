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
  modelVersion: string;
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
  await reconcileNeonAiPredictionHistory(databaseUrl, sport, nowIso);
  const sql = neon(databaseUrl);
  const rows = await sql`SELECT id, sport, league, game,
      game_time_utc AS "gameTimeUtc", market, selection,
      model_probability_pct AS "modelProbabilityPct", fair_odds AS "fairOdds",
      bookmaker_odds AS "bookmakerOdds", bookmaker_name AS "bookmakerName",
      bookmaker_market AS "bookmakerMarket",
      bookmaker_probability_pct AS "bookmakerProbabilityPct",
      value_edge_pct AS "valueEdgePct", expected_value_pct AS "expectedValuePct",
      odds_provider AS "oddsProvider", odds_updated_at AS "oddsUpdatedAt",
      confidence, verdict, created_at AS "createdAt", model_version AS "modelVersion"
    FROM ai_predictions
    WHERE game_time_utc > ${nowIso}
      AND provider = 'M Sports local'
      AND (sport <> 'football' OR model_version = '2.0.0')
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

/** Reconcile all pending M Sports 1X2 predictions against verified, completed provider fixtures. */
export async function reconcileNeonAiPredictionHistory(databaseUrl: string, sport: string, nowIso: string): Promise<number> {
  if (!databaseUrl) throw new Error("NEON_DATABASE_URL is required");
  const sql = neon(databaseUrl);
  const updated = await sql`UPDATE ai_predictions AS p
    SET actual_home_score = f.home_score,
        actual_away_score = f.away_score,
        actual_outcome = CASE
          WHEN f.home_score > f.away_score THEN 'home'
          WHEN f.home_score < f.away_score THEN 'away'
          ELSE 'draw' END,
        prediction_result = CASE
          WHEN lower(trim(p.selection)) IN ('home','1')
            OR lower(p.selection) = lower(h.name)
            OR lower(p.selection) LIKE '%' || lower(h.name) || '%'
            OR regexp_replace(translate(lower(p.selection), 'áàâäãåéèêëíìîïóòôöõúùûüçñýÿ', 'aaaaaaeeeeiiiiooooouuuucnyy'), '[^a-z0-9]+', '', 'g')
              LIKE '%' || regexp_replace(translate(lower(h.name), 'áàâäãåéèêëíìîïóòôöõúùûüçñýÿ', 'aaaaaaeeeeiiiiooooouuuucnyy'), '[^a-z0-9]+', '', 'g') || '%'
            THEN CASE WHEN f.home_score > f.away_score THEN 'won' ELSE 'lost' END
          WHEN lower(trim(p.selection)) IN ('away','2')
            OR lower(p.selection) = lower(a.name)
            OR lower(p.selection) LIKE '%' || lower(a.name) || '%'
            OR regexp_replace(translate(lower(p.selection), 'áàâäãåéèêëíìîïóòôöõúùûüçñýÿ', 'aaaaaaeeeeiiiiooooouuuucnyy'), '[^a-z0-9]+', '', 'g')
              LIKE '%' || regexp_replace(translate(lower(a.name), 'áàâäãåéèêëíìîïóòôöõúùûüçñýÿ', 'aaaaaaeeeeiiiiooooouuuucnyy'), '[^a-z0-9]+', '', 'g') || '%'
            THEN CASE WHEN f.away_score > f.home_score THEN 'won' ELSE 'lost' END
          WHEN lower(trim(p.selection)) IN ('draw','tie','x','match nul')
            OR translate(lower(trim(p.selection)), 'áàâäãåéèêëíìîïóòôöõúùûüçñýÿ', 'aaaaaaeeeeiiiiooooouuuucnyy') LIKE '%match nul%'
            THEN CASE WHEN f.home_score = f.away_score THEN 'won' ELSE 'lost' END
          ELSE 'unrated' END,
        result_status = 'settled',
        evaluated_at = CURRENT_TIMESTAMP
    FROM fixtures AS f
    JOIN teams AS h ON h.id = f.home_team_id
    JOIN teams AS a ON a.id = f.away_team_id
    WHERE p.provider = 'M Sports local'
      AND p.result_status = 'pending'
      AND p.game_time_utc IS NOT NULL
      AND p.game_time_utc::timestamptz::date = f.starts_at::timestamptz::date
      AND (
        translate(lower(p.game), 'áàâäãåéèêëíìîïóòôöõúùûüçñýÿ', 'aaaaaaeeeeiiiiooooouuuucnyy')
          LIKE '%' || translate(lower(h.name), 'áàâäãåéèêëíìîïóòôöõúùûüçñýÿ', 'aaaaaaeeeeiiiiooooouuuucnyy') || '%'
        OR regexp_replace(translate(lower(p.game), 'áàâäãåéèêëíìîïóòôöõúùûüçñýÿ', 'aaaaaaeeeeiiiiooooouuuucnyy'), '[^a-z0-9]+', '', 'g')
          LIKE '%' || regexp_replace(translate(lower(h.name), 'áàâäãåéèêëíìîïóòôöõúùûüçñýÿ', 'aaaaaaeeeeiiiiooooouuuucnyy'), '[^a-z0-9]+', '', 'g') || '%'
      )
      AND (
        translate(lower(p.game), 'áàâäãåéèêëíìîïóòôöõúùûüçñýÿ', 'aaaaaaeeeeiiiiooooouuuucnyy')
          LIKE '%' || translate(lower(a.name), 'áàâäãåéèêëíìîïóòôöõúùûüçñýÿ', 'aaaaaaeeeeiiiiooooouuuucnyy') || '%'
        OR regexp_replace(translate(lower(p.game), 'áàâäãåéèêëíìîïóòôöõúùûüçñýÿ', 'aaaaaaeeeeiiiiooooouuuucnyy'), '[^a-z0-9]+', '', 'g')
          LIKE '%' || regexp_replace(translate(lower(a.name), 'áàâäãåéèêëíìîïóòôöõúùûüçñýÿ', 'aaaaaaeeeeiiiiooooouuuucnyy'), '[^a-z0-9]+', '', 'g') || '%'
      )
      AND (lower(f.status) IN ('ft','aet','pen','finished','full time','final','ended','complete','completed')
        OR lower(f.status) LIKE '%finished%' OR lower(f.status) LIKE '%full time%')
      AND f.home_score IS NOT NULL AND f.away_score IS NOT NULL
      AND (lower(p.market) LIKE '%head to head%' OR lower(p.market) LIKE '%1x2%'
        OR lower(p.market) LIKE '%match result%' OR lower(p.market) LIKE '%winner%' OR lower(p.market) LIKE '%résultat du match%')
      AND p.game_time_utc < ${nowIso}
      AND (${sport} = 'all' OR p.sport = ${sport})
    RETURNING p.id`;
  return updated.length;
}

/** Reconcile and read the M Sports prediction history using verified Neon fixtures. */
export async function listNeonAiPredictionHistory(
  databaseUrl: string,
  sport: string,
  nowIso: string
): Promise<Array<Record<string, unknown>>> {
  if (!databaseUrl) throw new Error("NEON_DATABASE_URL is required");
  await reconcileNeonAiPredictionHistory(databaseUrl, sport, nowIso);
  const sql = neon(databaseUrl);
  const rows = await sql`SELECT id, sport, league, game,
      game_time_utc AS "gameTimeUtc", market, selection,
      model_probability_pct AS "modelProbabilityPct", fair_odds AS "fairOdds",
      bookmaker_odds AS "bookmakerOdds", bookmaker_name AS "bookmakerName",
      bookmaker_market AS "bookmakerMarket",
      bookmaker_probability_pct AS "bookmakerProbabilityPct",
      value_edge_pct AS "valueEdgePct", expected_value_pct AS "expectedValuePct",
      odds_provider AS "oddsProvider", odds_updated_at AS "oddsUpdatedAt",
      confidence, verdict, provider, created_at AS "createdAt",
      model_version AS "modelVersion", COALESCE(result_status, 'pending') AS "resultStatus",
      actual_outcome AS "actualOutcome", actual_home_score AS "actualHomeScore",
      actual_away_score AS "actualAwayScore", prediction_result AS "predictionResult"
    FROM ai_predictions
    WHERE (${sport} = 'all' OR sport = ${sport})
    ORDER BY COALESCE(game_time_utc, created_at) DESC`;
  return rows as Array<Record<string, unknown>>;
}
