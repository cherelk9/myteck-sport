import { teamIdentity } from "./analysis";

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
  brierScore: number | null;
  trainedAt: string;
};
const START_RATING = 1500;
const K_FACTOR = 24;
const HOME_ADVANTAGE = 55;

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
function probabilities(homeRating: number, awayRating: number, sport: string): number[] {
  const home = expectedScore(homeRating + (sport === "football" ? HOME_ADVANTAGE : 0) - awayRating);
  if (sport !== "football") return [home, 1 - home];
  const draw = Math.min(0.38, 0.28 * Math.exp(-Math.abs(homeRating + HOME_ADVANTAGE - awayRating) / 650));
  return [home * (1 - draw), draw, (1 - home) * (1 - draw)];
}
export function trainEloModel(fixtures: LearningFixture[]): EloTrainingResult {
  const ordered = fixtures.filter((f) =>
    f.sport && f.home && f.away && Number.isFinite(f.homeScore) && Number.isFinite(f.awayScore) &&
    f.homeScore >= 0 && f.awayScore >= 0 && teamIdentity(f.home) !== teamIdentity(f.away) &&
    (f.sport === "football" || f.homeScore !== f.awayScore)
  ).sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  const split = Math.max(1, Math.floor(ordered.length * 0.8));
  const ratings = new Map<string, number>();
  const counts = new Map<string, number>();
  const names = new Map<string, string>();
  const key = (sport: string, team: string) => sport + "|" + teamIdentity(team);
  const get = (sport: string, team: string) => ratings.get(key(sport, team)) ?? START_RATING;
  let correct = 0;
  let scored = 0;
  let brierTotal = 0;
  let brierMatches = 0;
  ordered.forEach((fixture, index) => {
    const homeKey = key(fixture.sport, fixture.home);
    const awayKey = key(fixture.sport, fixture.away);
    const homeRating = get(fixture.sport, fixture.home);
    const awayRating = get(fixture.sport, fixture.away);
    names.set(homeKey, names.get(homeKey) ?? fixture.home);
    names.set(awayKey, names.get(awayKey) ?? fixture.away);
    const probs = probabilities(homeRating, awayRating, fixture.sport);
    const actual = fixture.sport === "football"
      ? fixture.homeScore > fixture.awayScore ? 0 : fixture.homeScore === fixture.awayScore ? 1 : 2
      : fixture.homeScore > fixture.awayScore ? 0 : 1;
    if (index >= split) {
      const predicted = probs.indexOf(Math.max(...probs));
      if (predicted === actual) correct += 1;
      scored += 1;
      probs.forEach((p, i) => { brierTotal += (p - (i === actual ? 1 : 0)) ** 2; });
      brierMatches += 1;
    }
    const actualHome = outcome(fixture.homeScore, fixture.awayScore);
    const expectedHome = expectedScore(homeRating + (fixture.sport === "football" ? HOME_ADVANTAGE : 0) - awayRating);
    const delta = K_FACTOR * (actualHome - expectedHome);
    ratings.set(homeKey, homeRating + delta);
    ratings.set(awayKey, awayRating - delta);
    counts.set(homeKey, (counts.get(homeKey) ?? 0) + 1);
    counts.set(awayKey, (counts.get(awayKey) ?? 0) + 1);
  });
  const ratingRows: TeamRating[] = [];
  for (const [identity, rating] of ratings) {
    const separator = identity.indexOf("|");
    ratingRows.push({ sport: identity.slice(0, separator), team: names.get(identity) ?? identity.slice(separator + 1), rating: Math.round(rating * 100) / 100, matches: counts.get(identity) ?? 0 });
  }
  return {
    ratings: ratingRows.sort((a, b) => a.sport.localeCompare(b.sport) || a.team.localeCompare(b.team)),
    sampleCount: ordered.length,
    trainCount: Math.min(split, ordered.length),
    validationCount: scored,
    accuracyPct: scored ? Math.round(correct / scored * 10000) / 100 : null,
    brierScore: brierMatches ? Math.round(brierTotal / brierMatches * 10000) / 10000 : null,
    trainedAt: new Date().toISOString()
  };
}
