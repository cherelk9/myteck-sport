type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : {};
}

/** Normalize one finished OddsPapi football fixture and its period scores. */
export function parseOddsPapiTrainingResult(fixtureValue: unknown, scoreValue: unknown) {
  const fixture = record(fixtureValue);
  const statusId = Number(fixture.statusId);
  const statusName = String(fixture.statusName ?? "").trim();
  if (statusId !== 2 && !/^(finished|ended|full.?time|final)$/i.test(statusName)) return null;

  const scoreRoot = record(record(scoreValue).scores);
  const periods = record(scoreRoot.periods ?? scoreRoot);
  // For football, fulltime is the 90-minute score; result can include extra time.
  const score = record(periods.fulltime ?? periods.result ?? periods["90"]);
  const homeScore = Number(score.participant1Score);
  const awayScore = Number(score.participant2Score);
  const home = String(fixture.participant1Name ?? fixture.participant1ShortName ?? "").trim();
  const away = String(fixture.participant2Name ?? fixture.participant2ShortName ?? "").trim();
  const startsAt = String(fixture.startTime ?? "").trim();
  if (!home || !away || home.toLowerCase() === away.toLowerCase() ||
      !Number.isInteger(homeScore) || !Number.isInteger(awayScore) ||
      homeScore < 0 || awayScore < 0 || !Number.isFinite(Date.parse(startsAt))) return null;

  return {
    id: String(fixture.fixtureId ?? "").trim(),
    home_team: home,
    away_team: away,
    home_score: homeScore,
    away_score: awayScore,
    competition: String(fixture.tournamentName ?? fixture.categoryName ?? "Football").trim(),
    start_time: startsAt,
    status: "finished",
    provider: "OddsPapi"
  };
}
