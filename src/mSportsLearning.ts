import { teamIdentity } from "./analysis";
import { contextualRatingAdjustment, seasonProgress } from "./mSportsContext";
import { getSportModelProfile } from "./mSportsModels";

export type LearningFixture = {
  id: string;
  sport: string;
  home: string;
  away: string;
  homeScore: number;
  awayScore: number;
  startsAt: string;
};
export type OpenFootballTrainingFixture = LearningFixture & { competition: string; source: string };
export type TeamRating = { sport: string; team: string; rating: number; matches: number };
export type EloTrainingResult = {
  ratings: TeamRating[];
  sampleCount: number;
  trainCount: number;
  validationCount: number;
  accuracyPct: number | null;
  baselineAccuracyPct: number | null;
  balancedAccuracyPct: number | null;
  brierScore: number | null;
  validationBySport: Record<string, {
    sampleCount: number; accuracyPct: number; baselineAccuracyPct: number; balancedAccuracyPct: number;
    classRecallPct: Record<string, number | null>; brierScore: number;
    publishedBaseline?: { sampleCount: number; accuracyPct: number; balancedAccuracyPct: number; classRecallPct: Record<string, number | null>; brierScore: number };
  }>;
  trainedAt: string;
  contextualSamples: number;
  featureCoverage: { recentFormPct: number; restDaysPct: number; congestionPct: number; seasonPhasePct: number };
};
const START_RATING = 1500;
/** Bayesian shrinkage toward a neutral rating prevents tiny samples from producing extreme Elo gaps. */
export function bayesianShrinkRating(rating: number, matches: number, priorMatches = 8, priorRating = START_RATING): number {
  if (!Number.isFinite(rating) || !Number.isFinite(matches) || matches <= 0) return priorRating;
  const prior = Math.max(0, Number.isFinite(priorMatches) ? priorMatches : 8);
  const weight = matches / (matches + prior);
  return priorRating + (rating - priorRating) * weight;
}

/** Temperature scaling preserves the outcome space while making overconfident distributions softer. */
export function calibrateProbabilities(probabilities: number[], temperature = 1): number[] {
  if (!probabilities.length || probabilities.some(value => !Number.isFinite(value) || value < 0) ||
      !Number.isFinite(temperature) || temperature <= 0) return [];
  const powered = probabilities.map(value => Math.pow(Math.max(value, 1e-12), 1 / temperature));
  const total = powered.reduce((sum, value) => sum + value, 0);
  return total > 0 ? powered.map(value => value / total) : [];
}


export function parseOpenFootballSeason(season: string, league: string, payload: unknown): OpenFootballTrainingFixture[] {
  if (!payload || typeof payload !== "object") return [];
  const document = payload as { name?: unknown; matches?: unknown };
  if (!Array.isArray(document.matches)) return [];
  const competition = typeof document.name === "string" ? document.name : league;
  const parsed: OpenFootballTrainingFixture[] = [];
  for (const [index, raw] of document.matches.entries()) {
    if (!raw || typeof raw !== "object") continue;
    const match = raw as Record<string, unknown>;
    const teamsScore = match.score && typeof match.score === "object" ? (match.score as Record<string, unknown>).ft : null;
    if (!Array.isArray(teamsScore) || teamsScore.length < 2) continue;
    if (teamsScore[0] === null || teamsScore[0] === undefined || teamsScore[1] === null || teamsScore[1] === undefined || teamsScore[0] === "" || teamsScore[1] === "") continue;
    const homeScore = Number(teamsScore[0]);
    const awayScore = Number(teamsScore[1]);
    const date = typeof match.date === "string" ? match.date.slice(0, 10) : "";
    const home = typeof match.team1 === "string" ? match.team1.trim() : "";
    const away = typeof match.team2 === "string" ? match.team2.trim() : "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !home || !away ||
      !Number.isInteger(homeScore) || !Number.isInteger(awayScore) || homeScore < 0 || awayScore < 0) continue;
    const startsAt = new Date(date + "T12:00:00.000Z").toISOString();
    parsed.push({
      id: "openfootball:" + season + ":" + league + ":" + date + ":" + index + ":" + home + ":" + away,
      sport: "football", home, away, homeScore, awayScore, startsAt, competition, source: "OpenFootball · CC0"
    });
  }
  return parsed;
}

function expectedScore(difference: number): number {
  return 1 / (1 + Math.pow(10, -difference / 400));
}
function outcome(homeScore: number, awayScore: number): number {
  return homeScore > awayScore ? 1 : homeScore < awayScore ? 0 : 0.5;
}

/** Match the bounded recent-form, goal-balance and venue adjustment used at inference. */
function footballTeamFeatureAdjustment(
  rows: Array<{ at: number; result: number; scored: number; conceded: number; home: boolean }>,
  venue: boolean
): number {
  if (!rows.length) return 0;
  const recent5 = rows.slice(-5), recent10 = rows.slice(-10), recent15 = rows.slice(-15);
  const average = (items: typeof rows, field: "result" | "scored" | "conceded") =>
    items.length ? items.reduce((sum, row) => sum + row[field], 0) / items.length : 0;
  const normalizedBalance = (items: typeof rows) => items.length
    ? items.reduce((sum, row) => sum + Math.max(-1, Math.min(1, (row.scored - row.conceded) / 2)), 0) / items.length
    : 0;
  const form = average(recent5, "result") * 0.5 + average(recent10, "result") * 0.3 + average(recent15, "result") * 0.2;
  const goalBalance = normalizedBalance(recent5) * 0.5 + normalizedBalance(recent10) * 0.3 + normalizedBalance(recent15) * 0.2;
  const venueRows = rows.filter(row => row.home === venue).slice(-10);
  const venueRate = venueRows.length ? average(venueRows, "result") : 0.5;
  const adjustment = (form - 0.5) * 80 + Math.max(-2, Math.min(2, goalBalance)) * 12 + (venueRate - 0.5) * 24;
  return Math.round(Math.max(-45, Math.min(45, adjustment * 0.5)) * 100) / 100;
}

/** FiveThirtyEight-style margin-of-victory multiplier for basketball Elo updates. */
export function marginOfVictoryMultiplier(homeScore: number, awayScore: number, ratingDifference: number): number {
  const margin = Math.abs(homeScore - awayScore);
  if (!Number.isFinite(margin) || !Number.isFinite(ratingDifference) || margin <= 0) return 1;
  return Math.log(margin + 1) * (2.2 / (2.2 + 0.001 * Math.abs(ratingDifference)));
}
function poissonProbability(goals: number, expectedGoals: number): number {
  let value = Math.exp(-expectedGoals);
  for (let index = 1; index <= goals; index += 1) value *= expectedGoals / index;
  return value;
}

/**
 * Football scoreline model: independent Poisson goal rates with a Dixon-Coles
 * low-score correction. Unlike the former capped-draw heuristic, this derives
 * 1X2 probabilities from a score distribution, so draws can genuinely be the
 * most likely outcome for tight, low-scoring fixtures.
 */
export function footballDixonColesProbabilities(ratingDifference: number): number[] {
  if (!Number.isFinite(ratingDifference)) return [];
  const boundedDifference = Math.max(-500, Math.min(500, ratingDifference));
  const strengthScale = Math.log(1.35) / 400;
  const homeLambda = Math.max(0.2, Math.min(3.8, 1.48 * Math.exp(boundedDifference * strengthScale)));
  const awayLambda = Math.max(0.2, Math.min(3.8, 1.16 * Math.exp(-boundedDifference * strengthScale)));
  return footballScorelineProbabilities(homeLambda, awayLambda);
}

/** Scoreline-to-result aggregation with a Dixon-Coles low-score correction. */
export function footballScorelineProbabilities(homeLambda: number, awayLambda: number): number[] {
  if (![homeLambda, awayLambda].every(value => Number.isFinite(value) && value > 0)) return [];
  const homeRate = Math.max(0.2, Math.min(3.8, homeLambda));
  const awayRate = Math.max(0.2, Math.min(3.8, awayLambda));
  const rho = -0.08;
  let homeWin = 0, draw = 0, awayWin = 0, total = 0;
  for (let homeGoals = 0; homeGoals <= 10; homeGoals += 1) {
    const homeProbability = poissonProbability(homeGoals, homeRate);
    for (let awayGoals = 0; awayGoals <= 10; awayGoals += 1) {
      let probability = homeProbability * poissonProbability(awayGoals, awayRate);
      if (homeGoals === 0 && awayGoals === 0) probability *= 1 - homeRate * awayRate * rho;
      else if (homeGoals === 0 && awayGoals === 1) probability *= 1 + homeRate * rho;
      else if (homeGoals === 1 && awayGoals === 0) probability *= 1 + awayRate * rho;
      else if (homeGoals === 1 && awayGoals === 1) probability *= 1 - rho;
      if (homeGoals > awayGoals) homeWin += probability;
      else if (homeGoals === awayGoals) draw += probability;
      else awayWin += probability;
      total += probability;
    }
  }
  if (!Number.isFinite(total) || total <= 0) return [];
  return [homeWin / total, draw / total, awayWin / total];
}

/** Blend venue-specific attack/defence rates with Elo strength for football 1X2. */
/** Elo win/loss split with a Dixon-Coles draw signal from venue scoring rates. */
export function footballConditionalEloProbabilities(
  homeRating: number, awayRating: number,
  homeGoalsFor: number, homeGoalsAgainst: number,
  awayGoalsFor: number, awayGoalsAgainst: number
): number[] {
  const profile = getSportModelProfile("football");
  if (!profile) return [];
  const goalProbabilities = footballGoalRateProbabilities(
    homeRating, awayRating, homeGoalsFor, homeGoalsAgainst, awayGoalsFor, awayGoalsAgainst
  );
  if (goalProbabilities.length !== 3) return [];
  const difference = homeRating + profile.homeAdvantage - awayRating;
  const home = expectedScore(difference);
  const baseDraw = Math.min(profile.drawCap, profile.drawBase * Math.exp(-Math.abs(difference) / profile.drawDecay));
  // Use the score model only to condition draw likelihood. Elo retains the
  // home/away win split, avoiding the home bias of a raw Poisson 1X2 classifier.
  const draw = Math.max(0.15, Math.min(0.42, baseDraw + (goalProbabilities[1] - 0.27) * 0.9));
  return [home * (1 - draw), draw, (1 - home) * (1 - draw)];
}

export function footballGoalRateProbabilities(
  homeRating: number, awayRating: number,
  homeGoalsFor: number, homeGoalsAgainst: number,
  awayGoalsFor: number, awayGoalsAgainst: number
): number[] {
  const values = [homeRating, awayRating, homeGoalsFor, homeGoalsAgainst, awayGoalsFor, awayGoalsAgainst];
  if (values.some(value => !Number.isFinite(value) || value < 0)) return [];
  const profile = getSportModelProfile("football");
  if (!profile) return [];
  // Venue baselines already encode home advantage; adding the Elo home-advantage
  // constant here would count the same effect twice and over-favour home wins.
  const difference = Math.max(-350, Math.min(350, homeRating - awayRating));
  const homeBase = 1.45, awayBase = 1.15;
  const homeAttackDefence = Math.sqrt(Math.max(0.15, homeGoalsFor) / homeBase * Math.max(0.15, awayGoalsAgainst) / homeBase);
  const awayAttackDefence = Math.sqrt(Math.max(0.15, awayGoalsFor) / awayBase * Math.max(0.15, homeGoalsAgainst) / awayBase);
  const strengthFactor = Math.exp(difference * 0.00035);
  const homeLambda = Math.max(0.2, Math.min(3.8, homeBase * homeAttackDefence * strengthFactor));
  const awayLambda = Math.max(0.2, Math.min(3.8, awayBase * awayAttackDefence / strengthFactor));
  return footballScorelineProbabilities(homeLambda, awayLambda);
}

/** Legacy published football classifier, retained until a candidate passes promotion. */
export function legacyFootballEloProbabilities(homeRating: number, awayRating: number): number[] {
  const difference = homeRating + 45 - awayRating;
  const home = expectedScore(difference);
  const draw = Math.min(0.35, 0.32 * Math.exp(-Math.abs(difference) / 650));
  return [home * (1 - draw), draw, (1 - home) * (1 - draw)];
}

export function eloOutcomeProbabilities(homeRating: number, awayRating: number, sport: string): number[] {
  const profile = getSportModelProfile(sport);
  if (!profile) return [];
  // The same sport-owned probability model is used by training and production inference.
  const difference = homeRating + profile.homeAdvantage - awayRating;
  const home = expectedScore(difference);
  if (profile.drawBase <= 0) return [home, 1 - home];
  const draw = Math.min(profile.drawCap, profile.drawBase * Math.exp(-Math.abs(difference) / profile.drawDecay));
  return [home * (1 - draw), draw, (1 - home) * (1 - draw)];
}
export function trainEloModel(fixtures: LearningFixture[]): EloTrainingResult {
  const seenFixtures = new Set<string>();
  const ordered = fixtures.filter((f) => {
    const at = Date.parse(f.startsAt);
    if (!getSportModelProfile(f.sport) || !f.home?.trim() || !f.away?.trim() || !Number.isFinite(at) ||
      !Number.isFinite(f.homeScore) || !Number.isFinite(f.awayScore) ||
      f.homeScore < 0 || f.awayScore < 0 || teamIdentity(f.home) === teamIdentity(f.away) ||
      (!(getSportModelProfile(f.sport)?.drawBase ?? 0) && f.homeScore === f.awayScore)) return false;
    // Cross-provider imports can contain the same event under different IDs or reversed team order.
    const teams = [teamIdentity(f.home), teamIdentity(f.away)].sort();
    const kickoff = new Date(at).toISOString();
    // Preserve same-day doubleheaders for every sport, while tolerating small
    // kickoff-time differences between providers when identifying duplicate events.
    const hourBucket = Math.floor(new Date(at).getUTCHours() / 3) * 3;
    const timeKey = kickoff.slice(0, 10) + "T" + String(hourBucket).padStart(2, "0");
    const identity = f.sport + "|" + teams.join("|") + "|" + timeKey;
    // Provider event IDs are only unique inside their sport/provider namespace.
    const key = f.id ? f.sport + "|" + f.id : identity;
    if (seenFixtures.has(identity) || seenFixtures.has(key)) return false;
    seenFixtures.add(identity);
    seenFixtures.add(key);
    return true;
  }).sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
  const split = Math.max(1, Math.floor(ordered.length * 0.8));
  const ratings = new Map<string, number>();
  const counts = new Map<string, number>();
  // A separate walk-forward copy of the published 1.1.2 rating updates gives
  // an apples-to-apples baseline on the exact same outer validation fixtures.
  const publishedRatings = new Map<string, number>();
  const publishedCounts = new Map<string, number>();
  const names = new Map<string, string>();
  const prior = new Map<string, Array<{ at: number; result: number; scored: number; conceded: number; home: boolean }>>();
  const key = (sport: string, team: string) => sport + "|" + teamIdentity(team);
  const get = (sport: string, team: string) => ratings.get(key(sport, team)) ?? START_RATING;
  const getPublished = (teamKey: string) => publishedRatings.get(teamKey) ?? START_RATING;
  const form = (rows: Array<{ at: number; result: number; scored: number; conceded: number; home: boolean }>): number | undefined => {
    const recent = rows.slice(-5);
    if (!recent.length) return undefined;
    let weighted = 0;
    let total = 0;
    recent.forEach((row, index) => { const weight = index + 1; weighted += row.result * weight; total += weight; });
    return total ? weighted / total : undefined;
  };
  const restDays = (rows: Array<{ at: number; result: number; scored: number; conceded: number; home: boolean }>, at: number): number | undefined => {
    const last = rows[rows.length - 1];
    return last ? Math.max(0, Math.min(30, (at - last.at) / 86400000)) : undefined;
  };
  const matchesLast7 = (rows: Array<{ at: number; result: number; scored: number; conceded: number; home: boolean }>, at: number): number | undefined => {
    if (!rows.length) return undefined;
    return rows.filter(row => at - row.at >= 0 && at - row.at <= 7 * 86400000).length;
  };
  let correct = 0;
  let baselineCorrect = 0;
  let balancedAccuracyPct: number | null = null;
  let scored = 0;
  let brierTotal = 0;
  let brierMatches = 0;
  const classCount = (sport: string) => (getSportModelProfile(sport)?.drawBase ?? 0) > 0 ? 3 : 2;
  const actualClass = (fixture: LearningFixture) => (getSportModelProfile(fixture.sport)?.drawBase ?? 0) > 0
    ? fixture.homeScore > fixture.awayScore ? 0 : fixture.homeScore === fixture.awayScore ? 1 : 2
    : fixture.homeScore > fixture.awayScore ? 0 : 1;
  const baselineCounts = new Map<string, number[]>();
  for (const fixture of ordered.slice(0, split)) {
    const counts = baselineCounts.get(fixture.sport) ?? Array(classCount(fixture.sport)).fill(0);
    counts[actualClass(fixture)] += 1;
    baselineCounts.set(fixture.sport, counts);
  }
  const baselineChoice = new Map<string, number>();
  for (const [sport, counts] of baselineCounts) baselineChoice.set(sport, counts.indexOf(Math.max(...counts)));
  const sportValidation = new Map<string, { count: number; correct: number; baselineCorrect: number; brier: number; classCounts: number[]; classCorrect: number[] }>();
  const publishedFootballValidation = { count: 0, correct: 0, brier: 0, classCounts: [0, 0, 0], classCorrect: [0, 0, 0] };
  let contextualSamples = 0;
  let formSamples = 0;
  let restSamples = 0;
  let congestionSamples = 0;
  let seasonSamples = 0;
  ordered.forEach((fixture, index) => {
    const homeKey = key(fixture.sport, fixture.home);
    const awayKey = key(fixture.sport, fixture.away);
    const at = Date.parse(fixture.startsAt);
    const homeRating = get(fixture.sport, fixture.home);
    const awayRating = get(fixture.sport, fixture.away);
    const homeHistory = prior.get(homeKey) ?? [];
    const awayHistory = prior.get(awayKey) ?? [];
    const homeForm = form(homeHistory);
    const awayForm = form(awayHistory);
    const homeRest = restDays(homeHistory, at);
    const awayRest = restDays(awayHistory, at);
    const homeLoad = matchesLast7(homeHistory, at);
    const awayLoad = matchesLast7(awayHistory, at);
    const progress = seasonProgress(fixture.startsAt, fixture.sport);
    if (homeForm !== undefined && awayForm !== undefined) formSamples += 1;
    if (homeRest !== undefined && awayRest !== undefined) restSamples += 1;
    if (homeLoad !== undefined && awayLoad !== undefined) congestionSamples += 1;
    if (progress !== null) seasonSamples += 1;
    if (homeForm !== undefined || awayForm !== undefined || homeRest !== undefined || awayRest !== undefined) contextualSamples += 1;
    const adjustment = contextualRatingAdjustment({
      homeRecentForm: fixture.sport === "football" ? undefined : homeForm,
      awayRecentForm: fixture.sport === "football" ? undefined : awayForm,
      homeRestDays: homeRest, awayRestDays: awayRest,
      homeMatchesLast7Days: homeLoad, awayMatchesLast7Days: awayLoad,
      seasonProgress: progress ?? undefined
    });
    names.set(homeKey, names.get(homeKey) ?? fixture.home);
    names.set(awayKey, names.get(awayKey) ?? fixture.away);
    const profile = getSportModelProfile(fixture.sport)!;
    const homeFeatureAdjustment = fixture.sport === "football" ? footballTeamFeatureAdjustment(homeHistory, true) : 0;
    const awayFeatureAdjustment = fixture.sport === "football" ? footballTeamFeatureAdjustment(awayHistory, false) : 0;
    const adjustedHomeRating = bayesianShrinkRating(homeRating + adjustment + homeFeatureAdjustment, counts.get(homeKey) ?? 0, profile.priorMatches);
    const adjustedAwayRating = bayesianShrinkRating(awayRating + awayFeatureAdjustment, counts.get(awayKey) ?? 0, profile.priorMatches);
    const publishedHomeRating = fixture.sport === "football" ? getPublished(homeKey) : 0;
    const publishedAwayRating = fixture.sport === "football" ? getPublished(awayKey) : 0;
    const publishedPredictionHome = fixture.sport === "football"
      ? bayesianShrinkRating(publishedHomeRating + adjustment + homeFeatureAdjustment, publishedCounts.get(homeKey) ?? 0, profile.priorMatches) : 0;
    const publishedPredictionAway = fixture.sport === "football"
      ? bayesianShrinkRating(publishedAwayRating + awayFeatureAdjustment, publishedCounts.get(awayKey) ?? 0, profile.priorMatches) : 0;
    const publishedProbabilities = fixture.sport === "football"
      ? calibrateProbabilities(legacyFootballEloProbabilities(publishedPredictionHome, publishedPredictionAway), profile.calibrationTemperature)
      : [];
    const publishedUpdateAdjustment = fixture.sport === "football"
      ? contextualRatingAdjustment({
          homeRecentForm: homeForm, awayRecentForm: awayForm,
          homeRestDays: homeRest, awayRestDays: awayRest,
          homeMatchesLast7Days: homeLoad, awayMatchesLast7Days: awayLoad,
          seasonProgress: progress ?? undefined
        })
      : 0;
    const venueAverage = (rows: Array<{ at: number; result: number; scored: number; conceded: number; home: boolean }>,
      venue: boolean, field: "scored" | "conceded", baseline: number): number => {
      const selected = rows.filter(row => row.home === venue).slice(-10);
      const priorMatches = 5;
      return (selected.reduce((sum, row) => sum + row[field], 0) + baseline * priorMatches) / (selected.length + priorMatches);
    };
    const rawProbabilities = fixture.sport === "football"
      ? footballConditionalEloProbabilities(
          adjustedHomeRating, adjustedAwayRating,
          venueAverage(homeHistory, true, "scored", 1.45),
          venueAverage(homeHistory, true, "conceded", 1.15),
          venueAverage(awayHistory, false, "scored", 1.15),
          venueAverage(awayHistory, false, "conceded", 1.45)
        )
      : eloOutcomeProbabilities(adjustedHomeRating, adjustedAwayRating, fixture.sport);
    const probs = calibrateProbabilities(rawProbabilities, profile.calibrationTemperature);
    const actual = (getSportModelProfile(fixture.sport)?.drawBase ?? 0) > 0
      ? fixture.homeScore > fixture.awayScore ? 0 : fixture.homeScore === fixture.awayScore ? 1 : 2
      : fixture.homeScore > fixture.awayScore ? 0 : 1;
    if (index >= split) {
      const predicted = probs.indexOf(Math.max(...probs));
      const sportCount = classCount(fixture.sport);
      const metrics = sportValidation.get(fixture.sport) ?? {
        count: 0, correct: 0, baselineCorrect: 0, brier: 0,
        classCounts: Array(sportCount).fill(0), classCorrect: Array(sportCount).fill(0)
      };
      if (predicted === actual) { correct += 1; metrics.correct += 1; metrics.classCorrect[actual] += 1; }
      if (baselineChoice.get(fixture.sport) === actual) { baselineCorrect += 1; metrics.baselineCorrect += 1; }
      metrics.count += 1;
      metrics.classCounts[actual] += 1;
      scored += 1;
      probs.forEach((p, i) => {
        const loss = (p - (i === actual ? 1 : 0)) ** 2;
        brierTotal += loss;
        metrics.brier += loss;
      });
      brierMatches += 1;
      sportValidation.set(fixture.sport, metrics);
      if (fixture.sport === "football") {
        const publishedPredicted = publishedProbabilities.indexOf(Math.max(...publishedProbabilities));
        if (publishedPredicted === actual) {
          publishedFootballValidation.correct += 1;
          publishedFootballValidation.classCorrect[actual] += 1;
        }
        publishedFootballValidation.count += 1;
        publishedFootballValidation.classCounts[actual] += 1;
        publishedProbabilities.forEach((probability, classIndex) => {
          publishedFootballValidation.brier += (probability - (classIndex === actual ? 1 : 0)) ** 2;
        });
      }
    }
    const actualHome = outcome(fixture.homeScore, fixture.awayScore);
    const expectedHome = expectedScore(homeRating + adjustment + profile.homeAdvantage - awayRating);
    const experience = Math.min(counts.get(homeKey) ?? 0, counts.get(awayKey) ?? 0);
    const adaptiveK = Math.max(profile.kFactor * 0.82, profile.kFactor - Math.min(20, experience) * 0.2);
    const marginMultiplier = fixture.sport === "basketball"
      ? marginOfVictoryMultiplier(fixture.homeScore, fixture.awayScore, homeRating - awayRating)
      : 1;
    const delta = adaptiveK * marginMultiplier * (actualHome - expectedHome);
    ratings.set(homeKey, homeRating + delta);
    ratings.set(awayKey, awayRating - delta);
    counts.set(homeKey, (counts.get(homeKey) ?? 0) + 1);
    counts.set(awayKey, (counts.get(awayKey) ?? 0) + 1);
    if (fixture.sport === "football") {
      const publishedExpectedHome = expectedScore(publishedHomeRating + publishedUpdateAdjustment + 45 - publishedAwayRating);
      const publishedExperience = Math.min(publishedCounts.get(homeKey) ?? 0, publishedCounts.get(awayKey) ?? 0);
      const publishedAdaptiveK = Math.max(20 * 0.82, 20 - Math.min(20, publishedExperience) * 0.2);
      const publishedDelta = publishedAdaptiveK * (actualHome - publishedExpectedHome);
      publishedRatings.set(homeKey, publishedHomeRating + publishedDelta);
      publishedRatings.set(awayKey, publishedAwayRating - publishedDelta);
      publishedCounts.set(homeKey, (publishedCounts.get(homeKey) ?? 0) + 1);
      publishedCounts.set(awayKey, (publishedCounts.get(awayKey) ?? 0) + 1);
    }
    const homeRows = prior.get(homeKey) ?? [];
    const awayRows = prior.get(awayKey) ?? [];
    homeRows.push({ at, result: actualHome, scored: fixture.homeScore, conceded: fixture.awayScore, home: true });
    awayRows.push({ at, result: 1 - actualHome, scored: fixture.awayScore, conceded: fixture.homeScore, home: false });
    if (homeRows.length > 60) homeRows.shift();
    if (awayRows.length > 60) awayRows.shift();
    prior.set(homeKey, homeRows);
    prior.set(awayKey, awayRows);
  });
  const ratingRows: TeamRating[] = [];
  for (const [identity, rating] of ratings) {
    const separator = identity.indexOf("|");
    ratingRows.push({ sport: identity.slice(0, separator), team: names.get(identity) ?? identity.slice(separator + 1), rating: Math.round(rating * 100) / 100, matches: counts.get(identity) ?? 0 });
  }
  const pct = (count: number) => ordered.length ? Math.round(count / ordered.length * 1000) / 10 : 0;
  const validationBySport: EloTrainingResult["validationBySport"] = {};
  const publishedRecalls = publishedFootballValidation.classCounts.map((count, index) =>
    count ? publishedFootballValidation.classCorrect[index] / count : null
  ).filter((value): value is number => value !== null);
  const publishedBalanced = publishedRecalls.length
    ? publishedRecalls.reduce((sum, value) => sum + value, 0) / publishedRecalls.length * 100 : 0;
  const publishedClassRecallPct = Object.fromEntries(
    publishedFootballValidation.classCounts.map((count, index) => [
      ["homeWin", "draw", "awayWin"][index],
      count ? Math.round(publishedFootballValidation.classCorrect[index] / count * 10000) / 100 : null
    ])
  );
  const publishedBaseline = publishedFootballValidation.count ? {
    sampleCount: publishedFootballValidation.count,
    accuracyPct: Math.round(publishedFootballValidation.correct / publishedFootballValidation.count * 10000) / 100,
    balancedAccuracyPct: Math.round(publishedBalanced * 100) / 100,
    classRecallPct: publishedClassRecallPct,
    brierScore: Math.round(publishedFootballValidation.brier / publishedFootballValidation.count * 10000) / 10000
  } : undefined;
  const balancedScores: Array<{ score: number; count: number }> = [];
  for (const [sport, metrics] of sportValidation) {
    const recalls = metrics.classCounts.map((count, index) => count ? metrics.classCorrect[index] / count : null).filter((value): value is number => value !== null);
    const balanced = recalls.length ? recalls.reduce((sum, value) => sum + value, 0) / recalls.length * 100 : 0;
    balancedScores.push({ score: balanced, count: metrics.count });
    const classNames = (getSportModelProfile(sport)?.drawBase ?? 0) > 0 ? ["homeWin", "draw", "awayWin"] : ["homeWin", "awayWin"];
    const classRecallPct = Object.fromEntries(metrics.classCounts.map((count, index) => [
      classNames[index],
      count ? Math.round(metrics.classCorrect[index] / count * 10000) / 100 : null
    ]));
    validationBySport[sport] = {
      sampleCount: metrics.count,
      accuracyPct: Math.round(metrics.correct / metrics.count * 10000) / 100,
      baselineAccuracyPct: Math.round(metrics.baselineCorrect / metrics.count * 10000) / 100,
      balancedAccuracyPct: Math.round(balanced * 100) / 100,
      classRecallPct,
      brierScore: Math.round(metrics.brier / metrics.count * 10000) / 10000,
      ...(sport === "football" && publishedBaseline ? { publishedBaseline } : {})
    };
  }
  const balancedSampleCount = balancedScores.reduce((sum, item) => sum + item.count, 0);
  balancedAccuracyPct = balancedSampleCount
    ? Math.round(balancedScores.reduce((sum, item) => sum + item.score * item.count, 0) / balancedSampleCount * 100) / 100
    : null;
  return {
    ratings: ratingRows.sort((a, b) => a.sport.localeCompare(b.sport) || a.team.localeCompare(b.team)),
    sampleCount: ordered.length,
    trainCount: Math.min(split, ordered.length),
    validationCount: scored,
    accuracyPct: scored ? Math.round(correct / scored * 10000) / 100 : null,
    baselineAccuracyPct: scored ? Math.round(baselineCorrect / scored * 10000) / 100 : null,
    balancedAccuracyPct,
    brierScore: brierMatches ? Math.round(brierTotal / brierMatches * 10000) / 10000 : null,
    validationBySport,
    trainedAt: new Date().toISOString(),
    contextualSamples,
    featureCoverage: { recentFormPct: pct(formSamples), restDaysPct: pct(restSamples), congestionPct: pct(congestionSamples), seasonPhasePct: pct(seasonSamples) }
  };
}
