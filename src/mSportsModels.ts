export type SportModelProfile = {
  sport: string;
  id: string;
  name: string;
  algorithm: string;
  version: string;
  homeAdvantage: number;
  kFactor: number;
  minimumTeamMatches: number;
  /** Bayesian prior strength used to stabilize teams with short histories. */
  priorMatches: number;
  /** Probability temperature; remains neutral until out-of-sample calibration proves otherwise. */
  calibrationTemperature: number;
  drawBase: number;
  drawCap: number;
  drawDecay: number;
};

// Each discipline owns an isolated model identity and sport-specific Elo calibration.
// Ratings are stored and trained by sport; no team rating can cross sport boundaries.
export const SPORT_MODEL_REGISTRY: Record<string, SportModelProfile> = {
  football: {
    sport: "football", id: "m-football", name: "M Football",
    algorithm: "Ensemble CatBoost multi-classes calibré sur 32 variables pré-match : forme, buts, rythme, force historique et splits domicile/extérieur (indice de force en variable complémentaire uniquement)",
    version: "2.0.0", homeAdvantage: 45, kFactor: 20, minimumTeamMatches: 3, priorMatches: 8, calibrationTemperature: 1,
    drawBase: 0.32, drawCap: 0.35, drawDecay: 650
  },
  basketball: {
    sport: "basketball", id: "m-basketball", name: "M Basketball",
    algorithm: "Elo chronologique adaptatif · marge de victoire FiveThirtyEight · NBA",
    version: "1.2.0", homeAdvantage: 75, kFactor: 20, minimumTeamMatches: 3, priorMatches: 10, calibrationTemperature: 1,
    drawBase: 0, drawCap: 0, drawDecay: 650
  },
  tennis: {
    sport: "tennis", id: "m-tennis", name: "M Tennis",
    algorithm: "Elo chronologique neutre · duel individuel sans marché nul",
    version: "1.2.0", homeAdvantage: 0, kFactor: 26, minimumTeamMatches: 3, priorMatches: 8, calibrationTemperature: 1,
    drawBase: 0, drawCap: 0, drawDecay: 650
  },
  baseball: {
    sport: "baseball", id: "m-baseball", name: "M Baseball",
    algorithm: "Elo chronologique adaptatif · victoire/défaite",
    version: "1.1.0", homeAdvantage: 35, kFactor: 22, minimumTeamMatches: 3, priorMatches: 10, calibrationTemperature: 1,
    drawBase: 0, drawCap: 0, drawDecay: 650
  },
  cricket: {
    sport: "cricket", id: "m-cricket", name: "M Cricket",
    algorithm: "Elo chronologique neutre · victoire/nul/défaite selon format · sans résultat exclu",
    version: "1.2.0", homeAdvantage: 0, kFactor: 20, minimumTeamMatches: 3, priorMatches: 12, calibrationTemperature: 1,
    drawBase: 0.08, drawCap: 0.16, drawDecay: 750
  },
  hockey: {
    sport: "hockey", id: "m-hockey", name: "M Hockey",
    algorithm: "Elo chronologique adaptatif · victoire/nul/défaite en temps réglementaire",
    version: "1.1.0", homeAdvantage: 40, kFactor: 22, minimumTeamMatches: 3, priorMatches: 10, calibrationTemperature: 1,
    drawBase: 0.12, drawCap: 0.18, drawDecay: 700
  },
  rugby: {
    sport: "rugby", id: "m-rugby", name: "M Rugby",
    algorithm: "Elo chronologique adaptatif · probabilités victoire/nul/défaite",
    version: "1.1.0", homeAdvantage: 50, kFactor: 26, minimumTeamMatches: 3, priorMatches: 10, calibrationTemperature: 1,
    drawBase: 0.15, drawCap: 0.25, drawDecay: 650
  },
  motorsport: {
    sport: "motorsport", id: "m-motorsport", name: "M Motorsport",
    algorithm: "Elo chronologique adaptatif · duel relatif de pilotes et classement, sans marché nul",
    version: "1.1.0", homeAdvantage: 0, kFactor: 20, minimumTeamMatches: 3, priorMatches: 12, calibrationTemperature: 1,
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
