const GENERIC_TEAM_TOKENS = new Set([
  "fc", "sc", "afc", "cf", "cfc", "sfc", "fk", "sk", "ac", "as", "ssc",
  "club", "football", "soccer", "the", "al", "el", "de", "del", "of", "cp"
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

const TEAM_NAME_ALIASES: Record<string, string> = {
  "bayern": "bayern munich",
  "bayern munich": "bayern munich",
  "bayern munchen": "bayern munich",
  "inter": "inter milan",
  "inter milan": "inter milan",
  "internazionale": "inter milan",
  "kuwait": "kuwait",
  "kazma": "kazma",
  "sporting": "sporting",
  "sporting lisbon": "sporting",
  "paris saint germain": "paris saint germain",
  "psg": "paris saint germain",
  "man utd": "manchester united",
  "manchester utd": "manchester united"
};

const TEAM_NAME_VARIANTS: Record<string, string[]> = {
  "kuwait": ["kuwait", "kuwait sc", "al kuwait", "al-kuwait", "al kuwait club", "al-kuwait club"],
  "kazma": ["kazma", "kazma sc", "kazma sporting club"],
  "bayern munich": ["bayern", "bayern munich", "bayern münchen", "bayern munchen"],
  "inter milan": ["inter", "inter milan", "internazionale", "inter milano"],
  "sporting": ["sporting", "sporting cp", "sporting lisbon"],
  "paris saint germain": ["psg", "paris saint germain", "paris saint-germain"],
  "manchester united": ["man utd", "manchester utd", "manchester united"]
};

/** Match provider-specific spellings conservatively; never equate a city-only label with a distinct club. */
export function oddsTeamNamesMatch(left: unknown, right: unknown): boolean {
  const a = teamTokens(left);
  const b = teamTokens(right);
  if (!a.length || !b.length) return false;

  const keyA = [...a].sort().join(" ");
  const keyB = [...b].sort().join(" ");
  if (keyA === keyB) return true;

  // Curated short-name exceptions. Generic one-token prefix matching caused
  // false positives such as Paris FC being matched to Paris Saint-Germain.
  const aliasA = TEAM_NAME_ALIASES[a.join(" ")] ?? a.join(" ");
  const aliasB = TEAM_NAME_ALIASES[b.join(" ")] ?? b.join(" ");
  if (aliasA === aliasB) return true;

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
  return shorter.length >= 2 && covered && shorter.some(token => token.length >= 4);
}

 
/** Raw lowercase provider spellings suitable for indexed SQL equality filters. */
export function oddsTeamNameVariants(value: unknown): string[] {
  const raw = String(value ?? "").trim().toLocaleLowerCase();
  const ascii = raw.normalize("NFD").replace(/[\\u0300-\\u036f]/g, "");
  const key = teamTokens(value).join(" ");
  const canonical = TEAM_NAME_ALIASES[key] ?? key;
  const aliases = Object.entries(TEAM_NAME_ALIASES)
    .filter(([, target]) => target === canonical)
    .map(([alias]) => alias);
  const candidates = [
    raw,
    ascii,
    key,
    canonical,
    ...aliases,
    ...(TEAM_NAME_VARIANTS[canonical] ?? [])
  ];
  return [...new Set(candidates.flatMap(candidate => {
    const normalized = candidate.trim().toLocaleLowerCase();
    return normalized ? [normalized, normalized.replace(/\\s+/g, "-")] : [];
  }))];
}
