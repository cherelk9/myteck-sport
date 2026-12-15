export type OddsSide = "home" | "draw" | "away";
export type OddsProbabilityBand = "green" | "orange" | "red" | "unknown";

export function normalizeOddsOutcome(value: unknown): string {
  return String(value ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
}

export function bookmakerMarketKind(label: string): "correct-score" | "three-way" | "totals" | "generic" {
  const value = normalizeOddsOutcome(label);
  if (/correct score|score correct|score exact/.test(value)) return "correct-score";
  if (/(^| )(1x2|match winner|winner|full time result|match result|first half result|1st half result|half time result|head to head|h2h|moneyline|money line|to win)( |$)/.test(value) || /resultat (premiere|deuxieme) mi temps/.test(value)) return "three-way";
  if (/over under|totals?|total goals|goals over|team total|corners|cards/.test(value)) return "totals";
  return "generic";
}

export function bookmakerMarketLabel(label: string): string {
  const value = normalizeOddsOutcome(label);
  if (/correct score|score correct|score exact/.test(value)) return "Score exact · match entier";
  if (/first half result|1st half result|half time result|resultat premiere mi temps/.test(value)) return "Résultat · première mi-temps";
  if (/second half result|2nd half result|resultat deuxieme mi temps/.test(value)) return "Résultat · deuxième mi-temps";
  if (/full time result|match result|1x2|match winner|head to head|h2h|moneyline|money line/.test(value)) return "Résultat du match";
  if (/both teams to score|btts/.test(value)) return "Les deux équipes marquent";
  if (/double chance/.test(value)) return "Double chance";
  if (/draw no bet/.test(value)) return "Remboursé si nul";
  if (/corner/.test(value)) return "Total de corners";
  if (/card|booking/.test(value)) return "Total de cartons";
  if (/over under|totals?|total goals|goals over|team total/.test(value)) return "Total de buts";
  return label || "Marché bookmaker";
}

export function oddsOutcomeSide(label: unknown, homeTeam: string, awayTeam: string): OddsSide | null {
  const value = normalizeOddsOutcome(label);
  const home = normalizeOddsOutcome(homeTeam);
  const away = normalizeOddsOutcome(awayTeam);
  if (["draw", "tie", "x", "the draw", "match nul", "egalite"].includes(value)) return "draw";
  if (["1", "home", "home team", "home win"].includes(value) || (home.length > 2 && value === home)) return "home";
  if (["2", "away", "away team", "away win"].includes(value) || (away.length > 2 && value === away)) return "away";
  return null;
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
    return score ? score[1] + " – " + score[2] : "Score exact non communiqué";
  }
  const value = normalizeOddsOutcome(label);
  if (kind === "three-way") {
    const side = oddsOutcomeSide(label, home, away);
    if (side === "home") return "1 · " + home;
    if (side === "away") return "2 · " + away;
    if (side === "draw") return "X · Match nul";
  }
  if (value === "yes") return /both teams to score|btts/i.test(marketLabel) ? "Oui · les deux équipes marquent" : "Oui";
  if (value === "no") return /both teams to score|btts/i.test(marketLabel) ? "Non · au moins une équipe ne marque pas" : "Non";
  const total = value.match(/^(over|under|plus de|moins de)\s+(\d+(?:\s+\d+)?)(?:\s+(?:goals?|points?|corners?|cards?))?$/);
  const market = normalizeOddsOutcome(marketLabel);
  const unit = /corner/.test(market) ? "corners" : /card|booking/.test(market) ? "cartons" : /point|basket|total runs/.test(market) ? "points" : "buts";
  if (total) return (/^(over|plus de)$/.test(total[1]) ? "Plus de " : "Moins de ") + total[2].replace(/\s+/, ",") + " " + unit;
  if (value === "over") return "Plus de " + unit;
  if (value === "under") return "Moins de " + unit;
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
