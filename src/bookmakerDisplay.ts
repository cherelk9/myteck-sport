import { oddsTeamNamesMatch } from "./oddsTeamMatching";

export type OddsSide = "home" | "draw" | "away";
export type OddsProbabilityBand = "green" | "orange" | "red" | "unknown";

export function normalizeOddsOutcome(value: unknown): string {
  return String(value ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
}

export function bookmakerMarketKind(label: string): "correct-score" | "three-way" | "totals" | "generic" {
  const value = normalizeOddsOutcome(bookmakerMarketLabel(label));
  if (/correct score|score correct|score exact/.test(value)) return "correct-score";
  if (/(^| )(1x2|match odds|match winner|winner|full time result|match result|first half result|1st half result|half time result|head to head|h2h|moneyline|money line|to win)( |$)/.test(value) || /resultat (premiere|deuxieme) mi temps/.test(value)) return "three-way";
  if (/over under|totals?|total goals|goals over|team total|corners|cards/.test(value)) return "totals";
  return "generic";
}

export function bookmakerMarketLabel(label: string): string {
  const raw = label.trim();
  if (!raw) return "Bookmaker Market";
  const value = normalizeOddsOutcome(raw);
  const known: Array<[RegExp, string]> = [
    [/score correct|score exact|score exact temps reglementaire/, "Correct Score"],
    [/handicap europeen/, "European Handicap"],
    [/plus moins|plus ou moins|total buts|buts totaux/, "Over/Under"],
    [/resultat premiere mi temps|resultat 1ere mi temps/, "1st Half Result"],
    [/resultat deuxieme mi temps|resultat seconde mi temps|resultat 2e mi temps/, "2nd Half Result"],
    [/premiere mi temps|1ere mi temps/, "1st Half"],
    [/deuxieme mi temps|seconde mi temps|2e mi temps/, "2nd Half"],
    [/temps reglementaire|resultat final|resultat du match/, "Full Time"],
    [/corners?/, "Corners"],
    [/cartons?/, "Cards"]
  ];
  for (const [pattern, english] of known) if (pattern.test(value)) {
    if (english === "Correct Score" && /temps reglementaire/.test(value)) return "Correct Score (Full Time)";
    return english;
  }
  return raw;
}

export function oddsOutcomeSide(label: unknown, homeTeam: string, awayTeam: string): OddsSide | null {
  const value = normalizeOddsOutcome(label);
  const home = normalizeOddsOutcome(homeTeam);
  const away = normalizeOddsOutcome(awayTeam);
  if (["draw", "tie", "x", "the draw", "match nul", "egalite"].includes(value)) return "draw";
  if (["1", "home", "home team", "home win", "w1"].includes(value)) return "home";
  if (["2", "away", "away team", "away win", "w2"].includes(value)) return "away";
  const matchesHome = home.length > 2 && oddsTeamNamesMatch(label, homeTeam);
  const matchesAway = away.length > 2 && oddsTeamNamesMatch(label, awayTeam);
  if (matchesHome === matchesAway) return null;
  return matchesHome ? "home" : "away";
}

export function sortBookmakerOutcomes<T extends { label: string }>(values: T[], home: string, away: string, marketLabel: string): T[] {
  if (bookmakerMarketKind(marketLabel) !== "three-way" || values.length !== 3) return values;
  const order: OddsSide[] = ["home", "draw", "away"];
  const mapped = values.map(value => ({ value, side: oddsOutcomeSide(value.label, home, away) }));
  if (order.some(side => !mapped.some(item => item.side === side))) return values;
  return order.map(side => mapped.find(item => item.side === side)!.value);
}

export function bookmakerSelectionLabel(label: string, home: string, away: string, marketLabel = ""): string {
  const kind = bookmakerMarketKind(marketLabel);
  if (kind === "correct-score") {
    const score = String(label).match(/(?:^|[^0-9])(\d{1,2})\s*[-:–]\s*(\d{1,2})(?:$|[^0-9])/);
    return score ? score[1] + " – " + score[2] : "Score unavailable";
  }
  const value = normalizeOddsOutcome(label);
  if (kind === "three-way") {
    const side = oddsOutcomeSide(label, home, away);
    if (side === "home") return "1 · " + home;
    if (side === "away") return "2 · " + away;
    if (side === "draw") return "X · Draw";
  }
  if (value === "yes") return /both teams to score|btts/i.test(marketLabel) ? "Yes · Both Teams To Score" : "Yes";
  if (value === "no") return /both teams to score|btts/i.test(marketLabel) ? "No · At Least One Team Fails To Score" : "No";
  // Keep bookmaker totals in their original language. Translating "Over 1.5"
  // without the exact period/metric can be misleading (especially first-half markets).
  if (bookmakerMarketKind(marketLabel) === "totals") return label;
  return label;
}

export function oddsProbabilityBand(probability: number | null | undefined): OddsProbabilityBand {
  if (probability == null || !Number.isFinite(probability) || probability < 0 || probability > 100) return "unknown";
  return probability >= 65 ? "green" : probability >= 45 ? "orange" : "red";
}

export function teamInitials(name: string): string {
  const ignored = new Set(["fc", "cf", "sc", "ac", "afc", "club", "de", "the"]);
  const words = String(name || "Équipe").trim().split(/\s+/).filter(word => !ignored.has(normalizeOddsOutcome(word)));
  const selected = words.length > 1 ? words.slice(0, 2) : [words[0] || "Équipe"];
  const initials = selected.length > 1 ? selected.map(word => Array.from(word)[0] ?? "").join("") : Array.from(selected[0]).slice(0, 2).join("");
  return initials.toUpperCase() || "É";
}
