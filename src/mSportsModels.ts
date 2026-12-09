export type SportModelProfile = {
  sport: string;
  id: string;
  name: string;
  algorithm: string;
  version: string;
  homeAdvantage: number;
  kFactor: number;
  minimumTeamMatches: number;
  drawBase: number;
  drawCap: number;
  drawDecay: number;
};

// Each discipline owns an isolated model identity and sport-specific Elo calibration.
// Ratings are stored and trained by sport; no team rating can cross sport boundaries.
export const SPORT_MODEL_REGISTRY: Record<string, SportModelProfile> = {
  football: {
    sport: "football", id: "m-football", name: "M Football",
    algorithm: "Elo chronologique adaptatif · priorité à la précision 1X2 avec calibration prudente",
    version: "1.1.2", homeAdvantage: 45, kFactor: 20, minimumTeamMatches: 3,
    drawBase: 0.32, drawCap: 0.35, drawDecay: 650
  },
  basketball: {
    sport: "basketball", id: "m-basketball", name: "M Basketball",
    algorithm: "Elo chronologique adaptatif · marge de victoire FiveThirtyEight · NBA",
    version: "1.1.0", homeAdvantage: 75, kFactor: 20, minimumTeamMatches: 3,
    drawBase: 0, drawCap: 0, drawDecay: 650
  },
  tennis: {
    sport: "tennis", id: "m-tennis", name: "M Tennis",
    algorithm: "Elo chronologique neutre · duel individuel sans marché nul",
    version: "1.1.0", homeAdvantage: 0, kFactor: 26, minimumTeamMatches: 3,
    drawBase: 0, drawCap: 0, drawDecay: 650
  },
  baseball: {
    sport: "baseball", id: "m-baseball", name: "M Baseball",
    algorithm: "Elo chronologique adaptatif · victoire/défaite",
    version: "1.0.0", homeAdvantage: 35, kFactor: 22, minimumTeamMatches: 3,
    drawBase: 0, drawCap: 0, drawDecay: 650
  },
  cricket: {
    sport: "cricket", id: "m-cricket", name: "M Cricket",
    algorithm: "Elo chronologique neutre · résultats T20/ODI/ODM · victoire/défaite",
    version: "1.1.0", homeAdvantage: 0, kFactor: 20, minimumTeamMatches: 3,
    drawBase: 0, drawCap: 0, drawDecay: 650
  },
  hockey: {
    sport: "hockey", id: "m-hockey", name: "M Hockey",
    algorithm: "Elo chronologique adaptatif · résultat à deux issues",
    version: "1.0.0", homeAdvantage: 40, kFactor: 22, minimumTeamMatches: 3,
    drawBase: 0, drawCap: 0, drawDecay: 650
  },
  rugby: {
    sport: "rugby", id: "m-rugby", name: "M Rugby",
    algorithm: "Elo chronologique adaptatif · probabilités victoire/nul/défaite",
    version: "1.0.0", homeAdvantage: 50, kFactor: 26, minimumTeamMatches: 3,
    drawBase: 0.15, drawCap: 0.25, drawDecay: 650
  },
  motorsport: {
    sport: "motorsport", id: "m-motorsport", name: "M Motorsport",
    algorithm: "Elo chronologique adaptatif · classement à deux issues",
    version: "1.0.0", homeAdvantage: 0, kFactor: 20, minimumTeamMatches: 3,
    drawBase: 0, drawCap: 0, drawDecay: 650
  }
};

export function getSportModelProfile(sport: string): SportModelProfile | null {
  return SPORT_MODEL_REGISTRY[sport.toLowerCase()] ?? null;
}

export const VALIDATION_MINIMUM_SAMPLE_COUNT = 100;
export function hasReliableValidationSample(sampleCount: number): boolean {
  return Number.isFinite(sampleCount) && sampleCount >= VALIDATION_MINIMUM_SAMPLE_COUNT;
}
