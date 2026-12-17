const AMBIGUOUS_SINGLE_TEAM_NAMES = new Set(["manchester", "city", "united", "real", "athletic", "inter", "national", "racing", "dynamo", "dinamo", "olympique", "olympic", "town", "rovers", "wanderers", "albion"]);

const GENERIC_TEAM_TOKENS = new Set([
  "fc", "sc", "afc", "cf", "cfc", "sfc", "fk", "sk", "ac", "as", "ssc",
  "club", "football", "soccer", "the", "al", "el", "de", "del", "of"
]);

function teamTokens(value: unknown): string[] {
  return String(value ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(token => token.length > 1 && !GENERIC_TEAM_TOKENS.has(token));
}

function initials(tokens: string[]): string {
  return tokens.map(token => token[0]).join("");
}

/** Match provider-specific club spellings without relying on one-off club aliases. */
export function oddsTeamNamesMatch(left: unknown, right: unknown): boolean {
  const a = teamTokens(left);
  const b = teamTokens(right);
  if (!a.length || !b.length) return false;

  const keyA = [...a].sort().join(" ");
  const keyB = [...b].sort().join(" ");
  if (keyA === keyB) return true;

  // Common provider short names: Bayern vs Bayern Munich, Kuwait vs Kuwait SC.
  if (a.length === 1 && a[0].length >= 4 && !AMBIGUOUS_SINGLE_TEAM_NAMES.has(a[0]) && b.some(token => token === a[0] || token.startsWith(a[0]))) return true;
  if (b.length === 1 && b[0].length >= 4 && !AMBIGUOUS_SINGLE_TEAM_NAMES.has(b[0]) && a.some(token => token === b[0] || token.startsWith(b[0]))) return true;

  // Initial-based names such as PSG vs Paris Saint-Germain.
  const acronymA = initials(a);
  const acronymB = initials(b);
  if ((acronymA.length >= 2 && acronymA === b.join("")) || (acronymB.length >= 2 && acronymB === a.join(""))) return true;

  // Accept reordered provider tokens only when every token on the shorter side
  // has a strong match; this avoids broad substring collisions between clubs.
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  const covered = shorter.every(token => longer.some(candidate =>
    candidate === token ||
    (token.length >= 4 && candidate.startsWith(token)) ||
    (candidate.length >= 4 && token.startsWith(candidate))
  ));
  return covered && shorter.some(token => token.length >= 4 && !AMBIGUOUS_SINGLE_TEAM_NAMES.has(token));
}
