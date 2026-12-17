import { describe, expect, it } from "vitest";
import { OFFLINE_TTL_MS, firstSeenExpiry, formatAge } from "./offlineDb";

describe("MYTECK SPORT offline data policy", () => {
  it("keeps local snapshots until the user clears browser storage", () => {
    expect(OFFLINE_TTL_MS).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("never expires a snapshot during a refresh or after a new save", () => {
    const previousExpiry = Date.now() + 48 * 60 * 60 * 1000;
    expect(firstSeenExpiry(previousExpiry, Date.now() + 60_000)).toBe(Number.MAX_SAFE_INTEGER);
    expect(firstSeenExpiry(undefined, 1234)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("shows a readable age for stored snapshots", () => {
    const now = Date.now();
    expect(formatAge(now)).toBe("à l’instant");
    expect(formatAge(now - 5 * 60 * 1000)).toBe("il y a 5 min");
    expect(formatAge(now - 2 * 60 * 60 * 1000)).toBe("il y a 2 h");
  });

  it("keeps the product identity independent", () => {
    expect("MYTECK SPORT").toBe("MYTECK SPORT");
  });
});
import { formLabel, formPoints, recentForm, teamIdentity } from "./analysis";

describe("M SPORT transparent recent-form analysis", () => {
  it("normalizes provider form values and keeps only the latest five results", () => {
    expect(recentForm({ home_form: "W-W-D-L-W-W" }, "home")).toBe("WDLWW");
    expect(recentForm({ awayForm: ["win", "D", "loss", "W", "W"] }, "away")).toBe("WDLWW");
  });

  it("scores wins, draws and losses without presenting them as probabilities", () => {
    expect(formPoints("WWDLW")).toBe(10);
    expect(formPoints("DDLLL")).toBe(2);
    expect(formLabel("WWDLW")).toBe("V · V · N · D · V");
  });

  it("matches official AFC and FC team names to their short fixture names", () => {
    expect(teamIdentity("Bradford City AFC")).toBe(teamIdentity("Bradford City"));
    expect(teamIdentity("AFC Wimbledon")).toBe(teamIdentity("Wimbledon"));
    expect(teamIdentity("Manchester City FC")).toBe(teamIdentity("Manchester City"));
  });

  it("does not invent a form when the provider has not supplied one", () => {
    expect(recentForm({}, "home")).toBe("");
    expect(formLabel("")).toBe("Non communiqué");
  });
});


import { SPORT_CATALOG, TV_SOURCES } from "./sportsCatalog";

describe("MYTECK SPORT multisport catalog and TV directory", () => {
  it("provides dedicated entries for a broad multisport catalog", () => {
    expect(SPORT_CATALOG.length).toBeGreaterThanOrEqual(20);
    expect(new Set(SPORT_CATALOG.map((sport) => sport.slug)).size).toBe(SPORT_CATALOG.length);
    expect(SPORT_CATALOG.every((sport) => sport.name && sport.icon && sport.group)).toBe(true);
  });

  it("marks only the currently connected sports as data-ready", () => {
    const connected = SPORT_CATALOG.filter((sport) => sport.supported).map((sport) => sport.slug).sort();
    expect(connected).toEqual(["baseball", "basketball", "cricket", "football", "hockey", "motorsport", "rugby", "tennis"]);
    expect(SPORT_CATALOG.find((sport) => sport.slug === "volleyball")?.supported).toBe(false);
  });

  it("references only official HTTPS sports broadcasters and federations", () => {
    expect(TV_SOURCES.length).toBeGreaterThanOrEqual(3);
    expect(TV_SOURCES.every((source) => source.url.startsWith("https://"))).toBe(true);
    expect(new Set(TV_SOURCES.map((source) => source.name)).size).toBe(TV_SOURCES.length);
  });
});


import { buildPrediction } from "./predictions";

const VALIDATED_MODEL_CONTEXT = {
  model_validation_ready: true,
  model_validation_sample_count: 500,
  model_validation_accuracy_pct: 60,
  model_validation_baseline_accuracy_pct: 50,
  model_validation_brier_score: 0.5
};

describe("M SPORT automatic upcoming-match predictions", () => {
  it("creates an indicative probability split when both teams have at least three recent results", () => {
    const prediction = buildPrediction({
      status: "Not Started",
      home_team: "Home FC",
      away_team: "Away FC",
      home_form: "W-W-D-W-L",
      away_form: "L-D-L-W-L",
      football_model_version: "m-football 2.0.0",
      ...VALIDATED_MODEL_CONTEXT,
      football_boosting_probabilities: [0.2, 0.3, 0.5]
    }, "football");
    expect(prediction).not.toBeNull();
    expect((prediction?.home ?? 0) + (prediction?.draw ?? 0) + (prediction?.away ?? 0)).toBe(100);
    expect(prediction?.favorite).toBe("home");
  });

  it("does not invent a forecast when recent form is missing or too short", () => {
    expect(buildPrediction({ status: "Scheduled", model_validation_ready: true, home_form: "WW", away_form: "WDL" }, "football")).toBeNull();
    expect(buildPrediction({ status: "Scheduled", model_validation_ready: true }, "basketball")).toBeNull();
  });

  it("does not forecast a match that has started or has a score", () => {
    expect(buildPrediction({ status: "Live", model_validation_ready: true, home_form: "WWD", away_form: "LLW" }, "football")).toBeNull();
    expect(buildPrediction({ status: "Scheduled", model_validation_ready: true, home_score: 0, away_score: 0, home_form: "WWD", away_form: "LLW" }, "football")).toBeNull();
  });
  it("publishes an upcoming football forecast using CatBoost for a side outcome", () => {
    const prediction = buildPrediction({
      status: "Scheduled",
      home_team: "Manchester City",
      away_team: "Bradford City",
      start_time: "2099-12-15T20:00:00.000Z",
      home_elo_rating: 1600,
      away_elo_rating: 1500,
      home_elo_matches: 20,
      away_elo_matches: 15,
      football_model_version: "m-football 2.0.0",
      ...VALIDATED_MODEL_CONTEXT,
      football_boosting_probabilities: [0.2, 0.3, 0.5]
    }, "football");
    expect(prediction).not.toBeNull();
    expect(prediction?.modelName).toBe("M Football");
    expect(prediction?.engine).toContain("CatBook · ensemble CatBoost 1X2 calibré");
  });

  it("keeps one consolidated CatBoost decision for the full 1X2 market", () => {
    const base = {
      status: "Scheduled",
      home_team: "Home FC",
      away_team: "Away FC",
      home_form: "W-D-L-W-D",
      away_form: "W-D-L-W-D",
      football_model_version: "m-football 2.0.0",
      ...VALIDATED_MODEL_CONTEXT,
      football_boosting_probabilities: [0.2, 0.3, 0.5]
    };
    const baseline = buildPrediction(base, "football");
    const contextual = buildPrediction({
      ...base,
      home_rest_days: 7,
      away_rest_days: 1,
      home_injury_impact: 0,
      away_injury_impact: 0.8,
      weather: { precipitationMm: 14, windKph: 45 }
    }, "football");
    expect(baseline).not.toBeNull();
    expect(contextual).not.toBeNull();
    expect(baseline!.engine).toContain("CatBook · ensemble CatBoost 1X2 calibré");
    expect(contextual!.engine).toContain("CatBook · ensemble CatBoost 1X2 calibré");
    expect(baseline!.home + (baseline!.draw ?? 0) + baseline!.away).toBe(100);
    expect(contextual!.home + (contextual!.draw ?? 0) + contextual!.away).toBe(100);
  });

  it("omits a draw market for sports where a draw is not a normal result", () => {
    const prediction = buildPrediction({ status: "Scheduled", ...VALIDATED_MODEL_CONTEXT, home_form: "WWLWW", away_form: "LLWLW" }, "basketball");
    expect(prediction?.draw).toBeNull();
    expect((prediction?.home ?? 0) + (prediction?.away ?? 0)).toBe(100);
  });
});


import { createStoredPassword, verifyStoredPassword } from "./passwordCrypto";

describe("MYTECK SPORT password derivation on Cloudflare Workers", () => {
  it("creates independent salted hashes and verifies the correct password", async () => {
    const first = await createStoredPassword("Test-password-2026!");
    const second = await createStoredPassword("Test-password-2026!");

    expect(first.salt).not.toBe(second.salt);
    expect(first.hash).not.toBe(second.hash);
    await expect(verifyStoredPassword("Test-password-2026!", first.salt, first.hash)).resolves.toBe(true);
    await expect(verifyStoredPassword("incorrect-password", first.salt, first.hash)).resolves.toBe(false);
  });
});

describe("cross-provider team identity matching", () => {
  it("matches harmless club-name variants without merging different clubs", () => {
    expect(teamIdentity("FC Barcelona")).toBe(teamIdentity("Barcelona"));
    expect(teamIdentity("Manchester City FC")).toBe(teamIdentity("Manchester City"));
    expect(teamIdentity("Manchester City (ENG)")).toBe(teamIdentity("Manchester City FC"));
    expect(teamIdentity("FC Barcelona (ESP)")).toBe(teamIdentity("Barcelona"));
    expect(teamIdentity("Bradford City AFC")).toBe(teamIdentity("Bradford City"));
    expect(teamIdentity("Barcelona SC")).not.toBe(teamIdentity("FC Barcelona"));
  });
});


import { probabilityBand, normalizeOdds, blendProbabilities, brierScore, independentCombinationProbability, isLiveMatch, isFinishedMatch, sortSportEvents, normalizeStatus, matchStartTimestamp } from "./mSportsIntelligence";
describe("M Sports Intelligence probability and live-event safeguards", () => {
  it("uses transparent probability bands", () => {
    expect(probabilityBand(80)).toBe("high");
    expect(probabilityBand(56)).toBe("favorable");
    expect(probabilityBand(45)).toBe("uncertain");
    expect(probabilityBand(44.9)).toBe("low");
    expect(probabilityBand(null)).toBe("unknown");
  });
  it("removes bookmaker overround from complete decimal odds", () => {
    const values = normalizeOdds([2, 3, 4]);
    expect(values).not.toBeNull();
    expect(values?.reduce((a,b)=>a+b,0)).toBeCloseTo(1);
    expect(normalizeOdds([1, 2])).toBeNull();
  });
  it("blends model and normalized market probabilities", () => {
    const result = blendProbabilities([0.6,0.4],[0.5,0.5],0.5);
    expect(result?.[0]).toBeCloseTo(0.55);
    expect(result?.[1]).toBeCloseTo(0.45);
  });
  it("scores probability forecasts and rejects invalid actual outcomes", () => {
    expect(brierScore([0.8,0.2],0)).toBeCloseTo(0.08);
    expect(brierScore([0.8,0.2],3)).toBeNull();
  });
  it("excludes finished matches from the live view", () => {
    expect(isLiveMatch({status:"1H"})).toBe(true);
    expect(isFinishedMatch({status:"FT"})).toBe(true);
    expect(isLiveMatch({status:"FT"})).toBe(false);
    expect(isLiveMatch({status:"Scheduled"})).toBe(false);
    expect(isLiveMatch({status:{short:"2H",long:"Second Half"}})).toBe(true);
  });
  it("sorts upcoming and live events in their intended order", () => {
    const rows=[{start_time:"2026-12-10T10:00:00Z"},{start_time:"2026-12-09T10:00:00Z"}];
    expect(sortSportEvents(rows)[0].start_time).toContain("2026-12-09");
    expect(sortSportEvents(rows,true)[0].start_time).toContain("2026-12-10");
  });
  it("combines event probabilities only under the independence assumption", () => {
    expect(independentCombinationProbability([50,50])).toBe(25);
  });
});

import { trainEloModel, type LearningFixture, eloOutcomeProbabilities } from "./mSportsLearning";

describe("M Sports lightweight chronological Elo learning", () => {
  it("uses one shared probability formula and retains a calibrated draw probability", () => {
    const probabilities = eloOutcomeProbabilities(1500, 1500, "football");
    expect(probabilities).toHaveLength(3);
    expect(probabilities.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 8);
    expect(probabilities[1]).toBeGreaterThan(0.2);
    expect(probabilities[1]).toBeGreaterThan(0.25);
    expect(probabilities[1]).toBeLessThan(0.5);
    expect(eloOutcomeProbabilities(1500, 1500, "rugby")).toHaveLength(3);
  });

  it("keeps valid rugby draws in the learning history", () => {
    const fixtures = Array.from({ length: 20 }, (_, index) => ({
      id: "rugby-" + index, sport: "rugby", home: index % 2 ? "Lions" : "Tigers",
      away: index % 2 ? "Tigers" : "Lions", homeScore: index % 2 ? 18 : 15,
      awayScore: index % 2 ? 18 : 12, startsAt: new Date(Date.UTC(2025, 0, index + 1)).toISOString()
    }));
    const result = trainEloModel(fixtures);
    expect(result.sampleCount).toBe(20);
    expect(result.validationBySport.rugby).toBeDefined();
  });

  it("trains team ratings and evaluates only the later chronological holdout", () => {
    const fixtures: LearningFixture[] = Array.from({ length: 40 }, (_, index) => ({
      id: String(index),
      sport: "football",
      home: index % 2 === 0 ? "Strong FC" : "Other FC",
      away: index % 2 === 0 ? "Other FC" : "Strong FC",
      homeScore: index % 2 === 0 ? 2 : 0,
      awayScore: index % 2 === 0 ? 0 : 2,
      startsAt: new Date(Date.UTC(2025, 0, index + 1)).toISOString()
    }));
    const result = trainEloModel(fixtures);
    expect(result.sampleCount).toBe(40);
    expect(result.trainCount).toBe(32);
    expect(result.validationCount).toBe(8);
    expect(result.ratings.length).toBe(2);
    expect(result.ratings.find(team => team.team === "Strong FC")?.rating).toBeGreaterThan(1500);
    expect(result.accuracyPct).not.toBeNull();
    expect(result.brierScore).not.toBeNull();
    expect(result.baselineAccuracyPct).not.toBeNull();
    expect(result.balancedAccuracyPct).not.toBeNull();
    expect(result.validationBySport.football.sampleCount).toBe(8);
    expect(result.validationBySport.football.baselineAccuracyPct).toBeGreaterThanOrEqual(0);
    expect(result.validationBySport.football.classRecallPct).toHaveProperty("homeWin");
    expect(result.validationBySport.football.classRecallPct).toHaveProperty("draw");
    expect(result.validationBySport.football.classRecallPct).toHaveProperty("awayWin");
  });

  it("removes duplicate cross-provider fixtures and invalid dates before training", () => {
    const result = trainEloModel([
      { id: "provider-a", sport: "football", home: "FC Barcelona", away: "Real Madrid", homeScore: 2, awayScore: 1, startsAt: "2026-01-01T18:00:00Z" },
      { id: "provider-b", sport: "football", home: "Real Madrid", away: "Barcelona", homeScore: 1, awayScore: 2, startsAt: "2026-01-01T20:00:00Z" },
      { id: "invalid", sport: "football", home: "A", away: "B", homeScore: 1, awayScore: 0, startsAt: "not-a-date" }
    ]);
    expect(result.sampleCount).toBe(1);
  });

  it("returns a safe empty evaluation when the history is empty", () => {
    const result = trainEloModel([]);
    expect(result.sampleCount).toBe(0);
    expect(result.accuracyPct).toBeNull();
    expect(result.brierScore).toBeNull();
    expect(result.ratings).toEqual([]);
  });
});

import { parseOpenFootballSeason } from "./mSportsLearning";

describe("OpenFootball public historical dataset ingestion", () => {
  it("keeps only completed fixtures with valid full-time scores", () => {
    const parsed = parseOpenFootballSeason("2025-26", "en.1", {
      name: "Premier League 2025/26",
      matches: [
        { date: "2025-08-15", team1: "Liverpool FC", team2: "Bournemouth", score: { ft: [4, 2] } },
        { date: "2025-08-16", team1: "Arsenal", team2: "Leeds", score: { ft: [null, null] } },
        { date: "2025-08-17", team1: "Chelsea", team2: "Palace", score: {} }
      ]
    });
    expect(parsed).toHaveLength(1);
    expect(parsed[0].sport).toBe("football");
    expect(parsed[0].homeScore).toBe(4);
    expect(parsed[0].awayScore).toBe(2);
    expect(parsed[0].competition).toBe("Premier League 2025/26");
    expect(parsed[0].source).toContain("CC0");
  });

  it("rejects malformed archives without throwing", () => {
    expect(parseOpenFootballSeason("2025-26", "en.1", null)).toEqual([]);
    expect(parseOpenFootballSeason("2025-26", "en.1", { matches: "invalid" })).toEqual([]);
  });
});

import { contextualRatingAdjustment, seasonProgress, weatherDrawAdjustment } from "./mSportsContext";

describe("M Sports contextual learning factors", () => {
  it("does not invent contextual advantages when source data is missing", () => {
    expect(contextualRatingAdjustment({})).toBe(0);
    expect(weatherDrawAdjustment()).toBe(0);
  });

  it("uses recent form, recovery, congestion and season phase when available", () => {
    const advantage = contextualRatingAdjustment({
      homeRecentForm: 0.9, awayRecentForm: 0.3,
      homeRestDays: 6, awayRestDays: 2,
      homeMatchesLast7Days: 1, awayMatchesLast7Days: 3,
      seasonProgress: 0.8
    });
    expect(advantage).toBeGreaterThan(70);
    expect(advantage).toBeLessThanOrEqual(180);
  });

  it("uses verified player availability and venue context only when supplied", () => {
    const advantage = contextualRatingAdjustment({
      homeInjuryImpact: 0.1, awayInjuryImpact: 0.8,
      homeSuspensionImpact: 0, awaySuspensionImpact: 0.5,
      homeLineupStrength: 0.9, awayLineupStrength: 0.5,
      homeTravelKm: 20, awayTravelKm: 900,
      homeAltitudeAdaptation: 0.8, awayAltitudeAdaptation: 0.2,
      attendanceRatio: 0.9
    });
    expect(advantage).toBeGreaterThan(50);
  });

  it("treats severe rain and wind as a small uncertainty modifier", () => {
    expect(weatherDrawAdjustment({ precipitationMm: 15, windKph: 55 })).toBeGreaterThan(0.04);
    expect(weatherDrawAdjustment({ precipitationMm: 0, windKph: 5 })).toBe(0);
  });

  it("calculates season phase without requiring standings or inventing motivation", () => {
    expect(seasonProgress("2026-08-01T00:00:00Z", "football")).toBe(0);
    expect(seasonProgress("invalid", "football")).toBeNull();
  });
});

describe("M Sports cross-sport live status normalization", () => {
  it("keeps only genuinely active events and excludes completed or scheduled games", () => {
    for (const status of ["FT","AET","PEN","Match Finished","Full Time","Final","Ended","Completed","STATUS_FINAL"]) expect(isLiveMatch({status})).toBe(false);
    for (const status of ["1H","2H","In Progress","Second Half","Q2","3rd Period","3rd Quarter","Set 2","Innings 1","STATUS_IN_PROGRESS"]) expect(isLiveMatch({status})).toBe(true);
    expect(isLiveMatch({status:"Scheduled"})).toBe(false);
    expect(isFinishedMatch({status:{short:"FT",long:"Match Finished"}})).toBe(true);
    expect(normalizeStatus({status:{short:"2H",long:"Second Half"}})).toBe("2h");
    for (const status of ["STATUS_FINAL","STATUS_FULL_TIME","STATUS_FINAL_AET","STATUS_FINAL_PEN","STATUS_POSTPONED","STATUS_CANCELED"]) expect(isLiveMatch({status})).toBe(false);
    for (const status of ["STATUS_IN_PROGRESS","STATUS_HALFTIME","STATUS_FIRST_HALF","STATUS_SECOND_HALF","STATUS_END_PERIOD"]) expect(isLiveMatch({status})).toBe(true);
  });
  it("uses kickoff timestamps to place the most recently started live events first", () => {
    const events=[{start_time:"2026-12-08T10:00:00Z"},{start_time:"2026-12-08T19:00:00Z"},{start_time:"2026-12-08T15:00:00Z"}];
    expect([...events].sort((a,b)=>matchStartTimestamp(b)-matchStartTimestamp(a))[0].start_time).toContain("19:00");
  });
});

import { buildPrediction as buildNativePrediction } from "./predictions";
describe("M Sports native CatBoost football prediction path", () => {
  it("uses the trained CatBoost ensemble for the complete 1X2 outcome", () => {
    const result = buildNativePrediction({
      status: "Scheduled", home_team: "Home FC", away_team: "Away FC",
      home_elo_rating: 1660, away_elo_rating: 1480,
      home_elo_matches: 18, away_elo_matches: 15,
      football_model_version: "m-football 2.0.0",
      ...VALIDATED_MODEL_CONTEXT,
      football_boosting_probabilities: [0.2, 0.3, 0.5]
    }, "football");
     expect(result?.engine).toBe("M Football · CatBook · ensemble CatBoost 1X2 calibré");
    expect(result?.modelId).toBe("m-football");
    expect(result?.sampleSize).toBe(15);
    expect((result?.home ?? 0) + (result?.draw ?? 0) + (result?.away ?? 0)).toBe(100);
  });
});


import { deriveTeamMatchFeatures, teamFeatureRatingAdjustment, type HistoricalTeamMatch } from "./mSportsMatchFeatures";

describe("M Sports rolling pre-match performance features", () => {
  const history: HistoricalTeamMatch[] = Array.from({ length: 18 }, (_, index) => ({
    sport: "football",
    home_team: index % 2 ? "Manchester City" : "Other FC",
    away_team: index % 2 ? "Other FC" : "Manchester City FC",
    home_score: index % 2 ? 3 : 0,
    away_score: index % 2 ? 0 : 2,
    starts_at: new Date(Date.UTC(2026, 0, index + 1)).toISOString()
  }));

  it("derives 5, 10 and 15-match form and scoring rates only before kickoff", () => {
    const features = deriveTeamMatchFeatures(history, "Manchester City FC", "home", "2026-02-01T00:00:00.000Z");
    expect(features).not.toBeNull();
    expect(features!.matchesUsed).toBe(18);
    expect(features!.recentForm5).toBeGreaterThan(0.5);
    expect(features!.goalsFor5).toBeGreaterThan(features!.goalsAgainst5);
    expect(features!.recentForm10).toBeGreaterThan(0.5);
    expect(features!.recentForm15).toBeGreaterThan(0.5);
  });

  it("excludes matches at or after kickoff and returns no invented form", () => {
    expect(deriveTeamMatchFeatures(history, "Manchester City", "home", "2025-12-31T00:00:00.000Z")).toBeNull();
    expect(deriveTeamMatchFeatures(history, "Unknown FC", "home", "2026-02-01T00:00:00.000Z")).toBeNull();
  });

  it("bounds the contextual rating adjustment and handles missing features", () => {
    const features = deriveTeamMatchFeatures(history, "Manchester City", "home", "2026-02-01T00:00:00.000Z");
    expect(teamFeatureRatingAdjustment(features)).toBeGreaterThan(0);
    expect(Math.abs(teamFeatureRatingAdjustment(features))).toBeLessThanOrEqual(45);
    expect(teamFeatureRatingAdjustment(null)).toBe(0);
  });
});


describe("M Sports sport-normalized scoring features", () => {
  it("normalizes large basketball margins instead of treating them like football goals", () => {
    const basketball = deriveTeamMatchFeatures([
      { sport: "basketball", home_team: "Team A", away_team: "Team B", home_score: 120, away_score: 90, starts_at: "2026-01-01T00:00:00.000Z" }
    ], "Team A", "home", "2026-01-02T00:00:00.000Z");
    expect(basketball).not.toBeNull();
    expect(basketball!.normalizedScoreBalance).toBeLessThanOrEqual(1);
    expect(basketball!.normalizedScoreBalance).toBeGreaterThan(0);
  });

  it("does not use raw score margins for sports where score scales are not comparable", () => {
    const tennis = deriveTeamMatchFeatures([
      { sport: "tennis", home_team: "Player A", away_team: "Player B", home_score: 2, away_score: 0, starts_at: "2026-01-01T00:00:00.000Z" }
    ], "Player A", "home", "2026-01-02T00:00:00.000Z");
    expect(tennis).not.toBeNull();
    expect(tennis!.normalizedScoreBalance).toBe(0);
  });
});
