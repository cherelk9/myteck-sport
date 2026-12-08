export type MatchRecord = Record<string, unknown>;
export function recentForm(match: MatchRecord, side: "home" | "away"): string {
  const candidates = side === "home"
    ? [match.home_form, match.homeForm, match.form_home, match.formHome, match.home_last_5, match.homeLast5]
    : [match.away_form, match.awayForm, match.form_away, match.formAway, match.away_last_5, match.awayLast5];
  const value = candidates.find((item) => typeof item === "string" || Array.isArray(item));
  if (Array.isArray(value)) return value.map((item) => String(item ?? "").toUpperCase()).join("").replace(/[^WDL]/g, "").slice(-5);
  return typeof value === "string" ? value.toUpperCase().replace(/[^WDL]/g, "").slice(-5) : "";
}
export function formPoints(form: string): number {
  return [...form].reduce((total, result) => total + (result === "W" ? 3 : result === "D" ? 1 : 0), 0);
}
export function formLabel(form: string): string {
  return form ? [...form].map((result) => result === "W" ? "V" : result === "D" ? "N" : "D").join(" · ") : "Non communiqué";
}

/**
 * Stable cross-provider team key. Removes harmless club prefixes/suffixes,
 * accents and punctuation without collapsing distinct city/team names.
 */
export function teamIdentity(value: string): string {
  return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\b(football club|fc|cf|sc|afc|ac|club de futbol|club)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}
