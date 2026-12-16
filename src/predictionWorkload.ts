export const INSIGHTS_PREDICTION_LIMIT = 8;
export const FOOTBALL_PICKS_PREDICTION_LIMIT = 24;
export const OTHER_SPORT_PICKS_PREDICTION_LIMIT = 20;

/** Bound synchronous model inference to a predictable per-request CPU budget. */
export function predictionCandidateLimit(sport: string): number {
  return sport.toLowerCase() === "football"
    ? FOOTBALL_PICKS_PREDICTION_LIMIT
    : OTHER_SPORT_PICKS_PREDICTION_LIMIT;
}
