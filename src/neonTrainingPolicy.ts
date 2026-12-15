export type OpenFootballCacheTtls = {
  dataTtlSeconds: number;
  markerTtlSeconds: number;
};

/** Keep the active season fresh while allowing immutable past seasons to stay cached. */
export function getOpenFootballCacheTtls(season: string, currentSeason: string): OpenFootballCacheTtls {
  return season === currentSeason
    ? { dataTtlSeconds: 6 * 60 * 60, markerTtlSeconds: 6 * 60 * 60 }
    : { dataTtlSeconds: 180 * 24 * 60 * 60, markerTtlSeconds: 365 * 24 * 60 * 60 };
}

/** Model training must fail closed instead of reading or writing training data in D1. */
export function requireNeonTrainingDatabase(databaseUrl?: string): string {
  const normalized = databaseUrl?.trim();
  if (!normalized) throw new Error("NEON_DATABASE_URL is required. M Sports training never falls back to D1.");
  return normalized;
}
