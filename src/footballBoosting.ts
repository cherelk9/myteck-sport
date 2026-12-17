import { teamIdentity } from "./analysis";

export const FOOTBALL_BOOSTING_FEATURES = [
  "home_elo", "away_elo", "elo_diff",
  "home_form5", "away_form5", "home_form10", "away_form10",
  "home_gf5", "home_ga5", "away_gf5", "away_ga5",
  "home_matches", "away_matches",
  "home_rest_days", "away_rest_days",
  "home_home_form5", "away_away_form5",
  "home_draw_rate10", "away_draw_rate10",
  "home_home_draw_rate5", "away_away_draw_rate5",
  "home_total_goals5", "away_total_goals5",
  "home_goal_diff5", "away_goal_diff5",
  "home_scored_consistency5", "away_scored_consistency5",
  "home_conceded_consistency5", "away_conceded_consistency5",
  "strength_gap_abs", "combined_attack_proxy", "combined_defence_proxy"
] as const;

export type FootballBoostingArtifact = {
  schemaVersion: 1;
  modelFamily: "catboost-oblivious-ensemble";
  trainedAt: string;
  featureNames: string[];
  models: CatBoostJsonModel[];
  classLogitBias: [number, number, number];
  blendWeight: number;
};
export type CatBoostJsonModel = {
  oblivious_trees: Array<{
    splits: Array<{ float_feature_index: number; border: number; split_type?: string }>;
    leaf_values: number[] | number[][];
  }>;
  scale_and_bias?: [number, number[]];
};
export type FootballBoostingFixture = {
  home_team: string;
  away_team: string;
  home_score: number;
  away_score: number;
  starts_at: string;
  sport?: string;
};

function mean(rows: number[], fallback: number): number {
  return rows.length ? rows.reduce((sum, value) => sum + value, 0) / rows.length : fallback;
}
function std(rows: number[]): number {
  if (rows.length < 2) return 1;
  const avg = mean(rows, 0);
  return Math.sqrt(mean(rows.map(value => (value - avg) ** 2), 1));
}
export type FootballBoostingHistoryRow = {
  at: number;
  isHome: boolean;
  points: number;
  scored: number;
  conceded: number;
  draw: number;
};
export type FootballBoostingHistoryIndex = Map<string, FootballBoostingHistoryRow[]>;

/**
 * Index verified historical fixtures once per prediction batch. The old path
 * rescanned and sorted the entire archive for every match, exhausting Worker CPU
 * when the UI requested many football fixtures at once.
 */
export function buildFootballBoostingHistoryIndex(fixtures: FootballBoostingFixture[]): FootballBoostingHistoryIndex {
  const index: FootballBoostingHistoryIndex = new Map();
  const seenByTeam = new Map<string, Set<string>>();
  const add = (identity: string, key: string, row: FootballBoostingHistoryRow) => {
    if (!identity) return;
    const seen = seenByTeam.get(identity) ?? new Set<string>();
    if (seen.has(key)) return;
    seen.add(key);
    seenByTeam.set(identity, seen);
    const rows = index.get(identity) ?? [];
    rows.push(row);
    index.set(identity, rows);
  };
  for (const fixture of fixtures) {
    const at = Date.parse(fixture.starts_at);
    if (!Number.isFinite(at) || fixture.home_score < 0 || fixture.away_score < 0 ||
      !Number.isInteger(fixture.home_score) || !Number.isInteger(fixture.away_score)) continue;
    const homeIdentity = teamIdentity(fixture.home_team);
    const awayIdentity = teamIdentity(fixture.away_team);
    if (!homeIdentity || !awayIdentity || homeIdentity === awayIdentity) continue;
    const pair = [homeIdentity, awayIdentity].sort().join("|");
    const key = [fixture.sport ?? "football", pair, fixture.starts_at.slice(0, 10)].join("|");
    const homePoints = fixture.home_score > fixture.away_score ? 1 : fixture.home_score === fixture.away_score ? 0.5 : 0;
    const awayPoints = fixture.away_score > fixture.home_score ? 1 : fixture.home_score === fixture.away_score ? 0.5 : 0;
    const draw = fixture.home_score === fixture.away_score ? 1 : 0;
    add(homeIdentity, key, { at, isHome: true, points: homePoints, scored: fixture.home_score, conceded: fixture.away_score, draw });
    add(awayIdentity, key, { at, isHome: false, points: awayPoints, scored: fixture.away_score, conceded: fixture.home_score, draw });
  }
  for (const rows of index.values()) rows.sort((a, b) => b.at - a.at);
  return index;
}

/** Build exactly the 32 strictly pre-match features used by the Python training pipeline. */
export function buildFootballBoostingFeaturesFromIndex(
  historyIndex: FootballBoostingHistoryIndex,
  input: {
    home: string; away: string; kickoff: string;
    homeElo?: number; awayElo?: number; homeMatches?: number; awayMatches?: number;
  }
): number[] | null {
  const kickoff = Date.parse(input.kickoff);
  const homeIdentity = teamIdentity(input.home);
  const awayIdentity = teamIdentity(input.away);
  if (!Number.isFinite(kickoff) || !homeIdentity || !awayIdentity || homeIdentity === awayIdentity) return null;
  const home = (historyIndex.get(homeIdentity) ?? []).filter(row => row.at < kickoff);
  const away = (historyIndex.get(awayIdentity) ?? []).filter(row => row.at < kickoff);
  // Cold-start teams still receive a CatBoost inference using neutral, training-aligned priors.
  // Returning null here silently removed every fixture involving a club absent from the archive.
  const h5 = home.slice(0, 5), h10 = home.slice(0, 10);
  const a5 = away.slice(0, 5), a10 = away.slice(0, 10);
  const hh5 = home.filter(row => row.isHome).slice(0, 5);
  const aa5 = away.filter(row => !row.isHome).slice(0, 5);
  const hElo = Number.isFinite(input.homeElo) ? input.homeElo! : 1500;
  const aElo = Number.isFinite(input.awayElo) ? input.awayElo! : 1500;
  const gf = (rows: typeof h5) => mean(rows.map(row => row.scored), 1.3);
  const ga = (rows: typeof h5) => mean(rows.map(row => row.conceded), 1.3);
  const form = (rows: typeof h5) => mean(rows.map(row => row.points), 0.5);
  const drawRate = (rows: typeof h5) => mean(rows.map(row => row.draw), 0.25);
  const totalGoals = (rows: typeof h5) => mean(rows.map(row => row.scored + row.conceded), 2.6);
  const goalDiff = (rows: typeof h5) => mean(rows.map(row => row.scored - row.conceded), 0);
  const rest = (rows: typeof h5) => rows.length ? Math.min(30, Math.max(0, (kickoff - rows[0].at) / 86400000)) : 7;
  const values = [
    hElo, aElo, hElo - aElo,
    form(h5), form(a5), form(h10), form(a10),
    gf(h5), ga(h5), gf(a5), ga(a5),
    Math.min(input.homeMatches ?? home.length, 40), Math.min(input.awayMatches ?? away.length, 40),
    rest(home), rest(away), form(hh5), form(aa5),
    drawRate(h10), drawRate(a10), drawRate(hh5), drawRate(aa5),
    totalGoals(h5), totalGoals(a5), goalDiff(h5), goalDiff(a5),
    std(h5.map(row => row.scored)), std(a5.map(row => row.scored)),
    std(h5.map(row => row.conceded)), std(a5.map(row => row.conceded)),
    Math.abs(hElo - aElo), gf(h5) + gf(a5), ga(h5) + ga(a5)
  ];
  return values.every(Number.isFinite) ? values : null;
}

export function buildFootballBoostingFeatures(input: {
  fixtures: FootballBoostingFixture[];
  home: string;
  away: string;
  kickoff: string;
  homeElo?: number;
  awayElo?: number;
  homeMatches?: number;
  awayMatches?: number;
}): number[] | null {
  const historyIndex = buildFootballBoostingHistoryIndex(input.fixtures);
  return buildFootballBoostingFeaturesFromIndex(historyIndex, input);
}

function softmax(scores: number[]): number[] {
  const max = Math.max(...scores);
  const exps = scores.map(value => Math.exp(value - max));
  const total = exps.reduce((sum, value) => sum + value, 0);
  return exps.map(value => value / total);
}
function predictOne(model: CatBoostJsonModel, features: number[]): number[] | null {
  if (!Array.isArray(model.oblivious_trees) || model.oblivious_trees.length === 0) return null;
  const scores = [0, 0, 0];
  for (const tree of model.oblivious_trees) {
    if (!Array.isArray(tree.splits) || !Array.isArray(tree.leaf_values)) return null;
    if (tree.splits.length > 16) return null;
    let leafIndex = 0;
    for (let depth = 0; depth < tree.splits.length; depth++) {
      const split = tree.splits[depth];
      const featureIndex = split.float_feature_index;
      if (!Number.isInteger(featureIndex) || featureIndex < 0 || featureIndex >= features.length ||
        split.split_type && split.split_type !== "FloatFeature" || !Number.isFinite(split.border)) return null;
      const feature = features[featureIndex];
      if (!Number.isFinite(feature)) return null;
      if (feature > split.border) leafIndex |= (1 << depth);
    }
    const leafCount = 1 << tree.splits.length;
    const leaves = tree.leaf_values;
    const nestedLeaves = Array.isArray(leaves[0]);
    if (nestedLeaves ? leaves.length !== leafCount : leaves.length !== leafCount * 3) return null;
    for (let klass = 0; klass < 3; klass++) {
      const value = nestedLeaves
        ? Number((leaves as number[][])[leafIndex]?.[klass])
        : Number((leaves as number[])[leafIndex * 3 + klass]);
      if (!Number.isFinite(value)) return null;
      scores[klass] += value;
    }
  }
  const scale = Number(model.scale_and_bias?.[0] ?? 1);
  const bias = model.scale_and_bias?.[1] ?? [0, 0, 0];
  if (!Number.isFinite(scale) || !Array.isArray(bias) || bias.length !== 3 || bias.some(value => !Number.isFinite(Number(value)))) return null;
  return softmax(scores.map((value, index) => value * scale + Number(bias[index])));
}

/** Output order is [away, draw, home], matching the Python training labels. */
export function predictFootballBoosting(
  artifact: FootballBoostingArtifact | null,
  features: number[] | null
): number[] | null {
  if (!artifact || !Array.isArray(features) || !Array.isArray(artifact.featureNames) || !Array.isArray(artifact.models) || artifact.schemaVersion !== 1 ||
    artifact.modelFamily !== "catboost-oblivious-ensemble" ||
    features.length !== FOOTBALL_BOOSTING_FEATURES.length ||
    artifact.featureNames.length !== FOOTBALL_BOOSTING_FEATURES.length ||
    !FOOTBALL_BOOSTING_FEATURES.every((name, index) => artifact.featureNames[index] === name) ||
    artifact.models.length === 0 ||
    !Number.isFinite(artifact.blendWeight) || artifact.blendWeight < 0 || artifact.blendWeight > 1 ||
    !Array.isArray(artifact.classLogitBias) || artifact.classLogitBias.length !== 3 ||
    artifact.classLogitBias.some(value => !Number.isFinite(Number(value)))) return null;
  const memberProbabilities = artifact.models.map(model => predictOne(model, features));
  if (memberProbabilities.some(value => value === null)) return null;
  const boosted = [0, 1, 2].map(index =>
    mean(memberProbabilities.map(value => value![index]), 0)
  );
  // Match the Python training pipeline exactly: CatBoost probabilities are blended
  // with the same chronological football strength prior before class calibration.
  const homeElo = features[0];
  const awayElo = features[1];
  const eloDifference = homeElo + 45 - awayElo;
  const homeWin = 1 / (1 + 10 ** (-eloDifference / 400));
  const draw = Math.min(0.35, 0.32 * Math.exp(-Math.abs(eloDifference) / 650));
  const historicalPrior = [(1 - homeWin) * (1 - draw), draw, homeWin * (1 - draw)];
  const weight = artifact.blendWeight;
  const blended = boosted.map((value, index) =>
    weight * value + (1 - weight) * historicalPrior[index]
  );
  const logit = blended.map((value, index) =>
    Math.log(Math.max(1e-9, value)) + Number(artifact.classLogitBias[index] ?? 0)
  );
  return softmax(logit);
}
