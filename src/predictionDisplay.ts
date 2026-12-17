export type PredictionSelectionInput = {
  game: string;
  market: string;
  selection: string;
  sport?: string;
  homeTeam?: string | null;
  awayTeam?: string | null;
};

function key(value: unknown): string {
  return String(value ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function fixtureTeams(input: PredictionSelectionInput): { home: string; away: string } {
  if (input.homeTeam?.trim() && input.awayTeam?.trim()) {
    return { home: input.homeTeam.trim(), away: input.awayTeam.trim() };
  }
  const game = String(input.game ?? "").trim();
  const separators = /\s+(?:–|—|-|vs\.?|v)\s+/i;
  const parts = game.split(separators).map(value => value.trim()).filter(Boolean);
  if (parts.length >= 2) return { home: parts[0], away: parts[1] };
  // Some feeds format fixtures as "Away @ Home".
  const at = game.split(/\s+@\s+/).map(value => value.trim());
  if (at.length === 2) return { home: at[1], away: at[0] };
  return { home: "", away: "" };
}

/** Resolve provider/model aliases to the actual club names for 1X2-style picks. */
export function formatPredictionSelection(input: PredictionSelectionInput): string {
  const raw = String(input.selection ?? "").trim();
  if (!raw) return "";
  const market = key(input.market);
  const isResultMarket = /(^| )(1x2|match result|full time result|match winner|winner|moneyline|money line|head to head|h2h|three way|3 way)( |$)/.test(market);
  if (!isResultMarket) return raw;

  const { home, away } = fixtureTeams(input);
  const selected = key(raw);
  const homeKey = key(home), awayKey = key(away);

  if (["draw", "tie", "drawn", "x", "nul", "match nul", "egalite", "the draw"].includes(selected)) {
    return "N · Match nul";
  }
  if (["home", "home win", "home team", "1", "v1", "w1", "team 1"].includes(selected)) {
    return home ? "V1 · " + home : raw;
  }
  if (["away", "away win", "away team", "2", "v2", "w2", "team 2"].includes(selected)) {
    return away ? "V2 · " + away : raw;
  }
  if (homeKey && selected === homeKey) return home;
  if (awayKey && selected === awayKey) return away;
  return raw;
}
