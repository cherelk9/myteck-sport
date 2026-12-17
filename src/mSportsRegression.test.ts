import { describe, expect, it } from "vitest";
import { trainEloModel, eloOutcomeProbabilities, marginOfVictoryMultiplier, parseOpenFootballSeason, type LearningFixture } from "./mSportsLearning";
import { buildPrediction } from "./predictions";
import { SPORT_MODEL_REGISTRY } from "./mSportsModels";
import { neonPromotionDecision } from "./neonSportsLearning";
import { teamIdentity } from "./analysis";

describe("M Sports training data integrity", () => {
  it("does not collapse two same-day fixtures in separate kickoff windows", () => {
    const fixtures: LearningFixture[] = [
      { id: "first", sport: "basketball", home: "Team A", away: "Team B", homeScore: 90, awayScore: 80, startsAt: "2026-01-10T18:00:00Z" },
      { id: "second", sport: "basketball", home: "Team A", away: "Team B", homeScore: 88, awayScore: 84, startsAt: "2026-01-10T22:00:00Z" }
    ];
    expect(trainEloModel(fixtures).sampleCount).toBe(2);
  });

  it("scopes provider event IDs by sport", () => {
    const fixtures: LearningFixture[] = [
      { id: "shared-id", sport: "football", home: "Team A", away: "Team B", homeScore: 2, awayScore: 1, startsAt: "2026-01-10T18:00:00Z" },
      { id: "shared-id", sport: "basketball", home: "Team A", away: "Team B", homeScore: 90, awayScore: 80, startsAt: "2026-01-10T18:00:00Z" }
    ];
    expect(trainEloModel(fixtures).sampleCount).toBe(2);
  });

  it("still collapses near-identical cross-provider copies inside the same kickoff window", () => {
    const fixtures: LearningFixture[] = [
      { id: "provider-a", sport: "football", home: "FC Barcelona", away: "Real Madrid", homeScore: 2, awayScore: 1, startsAt: "2026-01-10T18:00:00Z" },
      { id: "provider-b", sport: "football", home: "Real Madrid", away: "Barcelona", homeScore: 1, awayScore: 2, startsAt: "2026-01-10T20:00:00Z" }
    ];
    expect(trainEloModel(fixtures).sampleCount).toBe(1);
  });
});

describe("M Sports confidence and current-season context", () => {
  it("refuses football prediction when the CatBoost artifact is not supplied", () => {
    const prediction = buildPrediction({status:"Scheduled",home_team:"Home FC",away_team:"Away FC",home_elo_rating:1700,away_elo_rating:1500,home_elo_matches:362,away_elo_matches:362,model_validation_ready:true}, "football");
    expect(prediction).toBeNull();
  });

  it("requires independent holdout evidence before allowing high confidence with CatBoost", () => {
    const prediction = buildPrediction({status:"Scheduled",home_team:"Home FC",away_team:"Away FC",home_elo_rating:1700,away_elo_rating:1500,home_elo_matches:362,away_elo_matches:362,football_model_version:"m-football 2.0.0",football_boosting_probabilities:[0.2,0.3,0.5],model_validation_ready:true,model_validation_sample_count:150,model_validation_accuracy_pct:63,model_validation_baseline_accuracy_pct:51,model_validation_brier_score:0.48}, "football");
    expect(prediction).not.toBeNull();
    expect(prediction!.confidence).toBe("bonne");
    expect(prediction!.explanation).toContain("Validation indépendante");
  });

  it("includes the current season phase when a fixture date is available", () => {
    const prediction = buildPrediction({status:"Scheduled",home_team:"Home FC",away_team:"Away FC",date:"2099-12-20",home_elo_rating:1600,away_elo_rating:1550,home_elo_matches:20,away_elo_matches:20,football_model_version:"m-football 2.0.0",football_boosting_probabilities:[0.2,0.3,0.5],model_validation_ready:true,model_validation_sample_count:500,model_validation_accuracy_pct:60,model_validation_baseline_accuracy_pct:50,model_validation_brier_score:0.5}, "football");
    expect(prediction).not.toBeNull();
    expect(prediction!.explanation).toContain("Phase de saison :");
  });
});

describe("M Football Elo fallback policy", () => {
  it("publishes one low-confidence Elo forecast when the new-model artifact is unavailable", () => {
    const match = { status: "Scheduled", home_team: "Home FC", away_team: "Away FC", home_elo_rating: 1700, away_elo_rating: 1500, home_elo_matches: 362, away_elo_matches: 362, model_validation_ready: true };
    const prediction = buildPrediction(match, "football");
    expect(prediction).not.toBeNull();
    expect(prediction!.engine).toContain("Elo prioritaire");
    expect(prediction!.confidence).toBe("faible");
    expect(prediction!.home + (prediction!.draw ?? 0) + prediction!.away).toBe(100);
  });
});


import { internalProviderRef, publicProviderRef } from "./providerRefs";

describe("opaque backend source references", () => {
  it("does not reveal provider names to the browser", () => {
    expect(publicProviderRef("API-SPORTS · API Football")).toBe("source-a");
    expect(publicProviderRef("ESPN")).toBe("source-b");
    expect(publicProviderRef("SportScore")).toBe("source-c");
    expect(publicProviderRef("TheSportsDB")).toBe("source-d");
    expect(publicProviderRef("Cloudflare D1")).toBe("source-e");
    expect(publicProviderRef("unknown")).toBe("");
  });

  it("resolves opaque references to the correct internal route", () => {
    expect(internalProviderRef("source-a")).toBe("API-SPORTS");
    expect(internalProviderRef("source-b")).toBe("ESPN");
    expect(internalProviderRef("source-c")).toBe("SportScore");
    expect(internalProviderRef("source-d")).toBe("TheSportsDB");
    expect(internalProviderRef("source-e")).toBe("Cloudflare D1");
    expect(internalProviderRef("source-unknown")).toBe("");
  });
});


describe("OpenFootball compact historical ingestion", () => {
  it("keeps only completed scorelines and accepts cross-competition fixtures", () => {
    const fixtures = parseOpenFootballSeason("2024-25", "uefa.cl", {
      name: "UEFA Champions League 2024/25",
      matches: [
        { date: "2024-09-17", team1: "BSC Young Boys (SUI)", team2: "Aston Villa FC (ENG)", score: { ft: [0, 3] } },
        { date: "2024-09-18", team1: "Bologna FC 1909 (ITA)", team2: "Shakhtar Donetsk (UKR)", score: { ft: [null, null] } },
        { date: "invalid", team1: "Home", team2: "Away", score: { ft: [1, 0] } }
      ]
    });
    expect(fixtures).toHaveLength(1);
    expect(fixtures[0]).toMatchObject({
      sport: "football",
      competition: "UEFA Champions League 2024/25",
      home: "BSC Young Boys (SUI)",
      away: "Aston Villa FC (ENG)",
      homeScore: 0,
      awayScore: 3,
      source: "OpenFootball · CC0"
    });
  });
});

describe("sport-specific historical identity and training", () => {
  it("matches NBA franchise aliases between historical and live provider names", () => {
    expect(teamIdentity("Los Angeles Lakers")).toBe(teamIdentity("Lakers"));
    expect(teamIdentity("Golden State Warriors")).toBe(teamIdentity("Warriors"));
    expect(teamIdentity("Philadelphia 76ers")).toBe(teamIdentity("Sixers"));
    expect(teamIdentity("Oklahoma City Thunder")).toBe(teamIdentity("Seattle SuperSonics"));
  });

  it("can train one sport without creating ratings for another sport", () => {
    const fixtures: LearningFixture[] = Array.from({ length: 12 }, (_, index) => ({
      id: "nba-" + index, sport: "basketball",
      home: index % 2 ? "Boston Celtics" : "Los Angeles Lakers",
      away: index % 2 ? "Los Angeles Lakers" : "Boston Celtics",
      homeScore: 100 + index, awayScore: 90 + (index % 3),
      startsAt: new Date(Date.UTC(2024, 0, index + 1)).toISOString()
    }));
    const trained = trainEloModel(fixtures);
    expect(trained.ratings.length).toBeGreaterThan(0);
    expect(trained.ratings.every(row => row.sport === "basketball")).toBe(true);
    expect(Object.keys(trained.validationBySport).every(sport => sport === "basketball")).toBe(true);
  });
});

describe("M Football draw calibration", () => {
  it("retains a meaningful draw probability without forcing draws over the home side", () => {
    const probabilities = eloOutcomeProbabilities(1500, 1500, "football");
    expect(probabilities).toHaveLength(3);
    expect(probabilities[1]).toBeGreaterThan(0.2);
    expect(Math.abs(probabilities.reduce((sum, value) => sum + value, 0) - 1)).toBeLessThan(0.000001);
  });

  it("does not force a draw when one football team has a large Elo advantage", () => {
    const probabilities = eloOutcomeProbabilities(1800, 1200, "football");
    expect(probabilities[0]).toBeGreaterThan(probabilities[1]);
  });
});

describe("M Tennis neutral court calibration", () => {
  it("does not apply an artificial home advantage to either player", () => {
    expect(eloOutcomeProbabilities(1500, 1500, "tennis")).toEqual([0.5, 0.5]);
  });
});

describe("M Basketball margin-of-victory Elo", () => {
  it("uses larger score margins as stronger evidence but discounts mismatches", () => {
    const narrow = marginOfVictoryMultiplier(101, 100, 0);
    const blowout = marginOfVictoryMultiplier(120, 90, 0);
    const mismatched = marginOfVictoryMultiplier(120, 90, 400);
    expect(blowout).toBeGreaterThan(narrow);
    expect(mismatched).toBeLessThan(blowout);
  });

  it("returns a neutral multiplier when the score margin is zero", () => {
    expect(marginOfVictoryMultiplier(100, 100, 0)).toBe(1);
  });
});


describe("cross-sport Bayesian stability and outcome spaces", () => {
  it("shrinks low-sample ratings toward neutral and trusts mature ratings more", async () => {
    const { bayesianShrinkRating } = await import("./mSportsLearning");
    expect(bayesianShrinkRating(1900, 0, 8)).toBe(1500);
    expect(bayesianShrinkRating(1900, 8, 8)).toBe(1700);
    expect(bayesianShrinkRating(1900, 80, 8)).toBeGreaterThan(1830);
  });

  it("keeps probability calibration normalized and neutral at temperature one", async () => {
    const { calibrateProbabilities } = await import("./mSportsLearning");
    expect(calibrateProbabilities([0.2, 0.3, 0.5], 1)).toEqual([0.2, 0.3, 0.5]);
    const softened = calibrateProbabilities([0.02, 0.08, 0.9], 1.5);
    expect(softened.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 10);
    expect(softened[2]).toBeLessThan(0.9);
  });

  it("keeps cricket on its last validated two-outcome model until the draw-aware candidate is promoted", () => {
    expect(eloOutcomeProbabilities(1500, 1500, "hockey")).toHaveLength(3);
    expect(eloOutcomeProbabilities(1500, 1500, "cricket")).toHaveLength(2);
    expect(eloOutcomeProbabilities(1500, 1500, "motorsport")).toHaveLength(2);
  });
});


describe("all eight dedicated sport learners", () => {
  it("trains isolated ratings and validation diagnostics for every registered discipline", () => {
    for (const sport of Object.keys(SPORT_MODEL_REGISTRY)) {
      const allowsDraw = SPORT_MODEL_REGISTRY[sport].drawBase > 0;
      const fixtures: LearningFixture[] = Array.from({ length: 40 }, (_, index) => {
        const draw = allowsDraw && index % 9 === 0;
        return {
          id: sport + "-fixture-" + index, sport,
          home: sport + " Alpha", away: sport + " Beta",
          homeScore: draw ? 2 : 3 + (index % 3), awayScore: draw ? 2 : 1 + (index % 2),
          startsAt: new Date(Date.UTC(2025, 0, index + 1)).toISOString()
        };
      });
      const trained = trainEloModel(fixtures);
      expect(trained.sampleCount, sport).toBe(40);
      expect(trained.ratings.length, sport).toBe(2);
      expect(trained.ratings.every(row => row.sport === sport), sport).toBe(true);
      expect(trained.validationBySport[sport]?.sampleCount, sport).toBe(8);
    }
  });

  it("retains tied final scores only for sports with a valid draw outcome", () => {
    for (const [sport, profile] of Object.entries(SPORT_MODEL_REGISTRY)) {
      const tied: LearningFixture = {
        id: "tie-" + sport, sport, home: "Alpha", away: "Beta",
        homeScore: 1, awayScore: 1, startsAt: "2025-01-01T12:00:00.000Z"
      };
      expect(trainEloModel([tied]).sampleCount, sport).toBe(profile.drawBase > 0 ? 1 : 0);
    }
  });
});


describe("Neon model promotion safety", () => {
  it("promotes an existing model only after a large holdout beats the baseline", () => {
    expect(neonPromotionDecision({hasExistingRatings:true,validationCount:120,accuracyPct:62,baselineAccuracyPct:51,brierScore:0.48})).toBe("promote");
    expect(neonPromotionDecision({hasExistingRatings:true,validationCount:99,accuracyPct:62,baselineAccuracyPct:51,brierScore:0.48})).toBe("reject");
    expect(neonPromotionDecision({hasExistingRatings:true,validationCount:120,accuracyPct:49,baselineAccuracyPct:51,brierScore:0.48})).toBe("reject");
    expect(neonPromotionDecision({hasExistingRatings:true,validationCount:120,accuracyPct:62,baselineAccuracyPct:51,brierScore:0.75})).toBe("reject");
  });

  it("does not replace a stronger published reference with a weaker candidate", () => {
    expect(neonPromotionDecision({
      hasExistingRatings:true,validationCount:120,accuracyPct:51.04,baselineAccuracyPct:45.01,brierScore:0.6005,
      previousAccuracyPct:52.51,previousBrierScore:0.5905
    })).toBe("reject");
  });

  it("promotes only when a candidate beats baseline and does not regress against the published model", () => {
    expect(neonPromotionDecision({
      hasExistingRatings:true,validationCount:120,accuracyPct:63,baselineAccuracyPct:51,brierScore:0.47,
      previousAccuracyPct:62,previousBrierScore:0.48
    })).toBe("promote");
    expect(neonPromotionDecision({
      hasExistingRatings:true,validationCount:120,accuracyPct:63,baselineAccuracyPct:51,brierScore:0.49,
      previousAccuracyPct:62,previousBrierScore:0.48
    })).toBe("reject");
  });

  it("uses the same-holdout published football baseline when it is supplied", () => {
    expect(neonPromotionDecision({
      hasExistingRatings: true, validationCount: 120,
      accuracyPct: 52.2, baselineAccuracyPct: 45.1, brierScore: 0.589,
      previousAccuracyPct: 52.51, previousBrierScore: 0.5905,
      referenceAccuracyPct: 52.1, referenceBrierScore: 0.5895,
      referenceBalancedAccuracyPct: 44.2, candidateBalancedAccuracyPct: 44.3
    })).toBe("promote");
    expect(neonPromotionDecision({
      hasExistingRatings: true, validationCount: 120,
      accuracyPct: 52.2, baselineAccuracyPct: 45.1, brierScore: 0.589,
      referenceAccuracyPct: 52.1, referenceBrierScore: 0.5895,
      referenceBalancedAccuracyPct: 44.4, candidateBalancedAccuracyPct: 44.3
    })).toBe("reject");
  });

  it("allows a tightly bounded football accuracy tradeoff when Brier, balance and away/draw recall improve", () => {
    expect(neonPromotionDecision({
      hasExistingRatings: true, validationCount: 22427,
      accuracyPct: 52.16, baselineAccuracyPct: 45.11, brierScore: 0.5902,
      referenceAccuracyPct: 52.35, referenceBrierScore: 0.5916,
      referenceBalancedAccuracyPct: 44.05, candidateBalancedAccuracyPct: 44.61,
      referenceAwayRecallPct: 50.58, candidateAwayRecallPct: 52.38,
      referenceDrawRecallPct: 0, candidateDrawRecallPct: 3.25
    })).toBe("promote");
    expect(neonPromotionDecision({
      hasExistingRatings: true, validationCount: 22427,
      accuracyPct: 52.16, baselineAccuracyPct: 45.11, brierScore: 0.5902,
      referenceAccuracyPct: 52.35, referenceBrierScore: 0.5916,
      referenceBalancedAccuracyPct: 44.05, candidateBalancedAccuracyPct: 44.61,
      referenceAwayRecallPct: 50.58, candidateAwayRecallPct: 49.9,
      referenceDrawRecallPct: 0, candidateDrawRecallPct: 3.25
    })).toBe("reject");
  });

  it("allows a new sport to bootstrap provisionally without replacing an active model", () => {
    expect(neonPromotionDecision({hasExistingRatings:false,validationCount:30,accuracyPct:58,baselineAccuracyPct:50,brierScore:0.6})).toBe("provisional");
  });
});
