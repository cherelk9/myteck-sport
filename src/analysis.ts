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
const TEAM_IDENTITY_ALIASES: Record<string, string> = {
  // Football club abbreviations are normalized to the same historical key.
  "man city": "manchester city", "manchester city": "manchester city",
  "man utd": "manchester united", "man united": "manchester united", "manchester united": "manchester united",
  "barca": "barcelona", "barcelona": "barcelona",
  "real madrid": "real madrid", "real madrid cf": "real madrid",
  "atletico madrid": "atletico madrid", "atletico de madrid": "atletico madrid",
  "psg": "paris saint germain", "paris sg": "paris saint germain", "paris saint germain": "paris saint germain",
  "bayern": "bayern munich", "bayern munich": "bayern munich",
  "dortmund": "borussia dortmund", "borussia dortmund": "borussia dortmund",
  "leverkusen": "bayer leverkusen", "bayer leverkusen": "bayer leverkusen",
  "juve": "juventus", "juventus": "juventus",
  "milan": "ac milan", "ac milan": "ac milan",
  "inter": "inter milan", "inter milan": "inter milan", "internazionale": "inter milan",
  "napoli": "napoli", "ssc napoli": "napoli",
  "tottenham": "tottenham hotspur", "tottenham hotspur": "tottenham hotspur",
  "newcastle": "newcastle united", "newcastle united": "newcastle united",
  "ajax": "ajax", "afc ajax": "ajax",
  "benfica": "benfica", "sl benfica": "benfica",
  "porto": "porto", "fc porto": "porto",
  "sporting lisbon": "sporting cp", "sporting cp": "sporting cp",
  "marseille": "marseille", "olympique marseille": "marseille",
  "lyon": "lyon", "olympique lyonnais": "lyon",
  "roma": "roma", "as roma": "roma",
  "atlanta hawks": "hawks", "st louis hawks": "hawks", "tri cities blackhawks": "hawks",
  "boston celtics": "celtics",
  "brooklyn nets": "nets", "new jersey nets": "nets", "new york nets": "nets",
  "charlotte bobcats": "hornets", "charlotte hornets": "hornets",
  "chicago bulls": "bulls", "cleveland cavaliers": "cavaliers",
  "dallas mavericks": "mavericks", "denver nuggets": "nuggets", "denver rockets": "nuggets",
  "detroit pistons": "pistons", "fort wayne pistons": "pistons",
  "golden state warriors": "warriors", "san francisco warriors": "warriors", "philadelphia warriors": "warriors",
  "houston rockets": "rockets", "san diego rockets": "rockets",
  "indiana pacers": "pacers", "los angeles clippers": "clippers", "san diego clippers": "clippers", "buffalo braves": "clippers",
  "los angeles lakers": "lakers", "minneapolis lakers": "lakers",
  "memphis grizzlies": "grizzlies", "vancouver grizzlies": "grizzlies",
  "miami heat": "heat", "milwaukee bucks": "bucks", "minnesota timberwolves": "timberwolves",
  "new orleans pelicans": "pelicans", "new orleans hornets": "pelicans",
  "new york knicks": "knicks", "oklahoma city thunder": "thunder", "seattle supersonics": "thunder",
  "orlando magic": "magic", "philadelphia 76ers": "76ers", "syracuse nationals": "76ers", "sixers": "76ers",
  "phoenix suns": "suns", "portland trail blazers": "trail blazers", "trailblazers": "trail blazers",
  "sacramento kings": "kings", "kansas city kings": "kings", "rochester royals": "kings",
  "san antonio spurs": "spurs", "san antonio chaparrals": "spurs", "dallas chaparrals": "spurs",
  "toronto raptors": "raptors", "utah jazz": "jazz", "new orleans jazz": "jazz",
  "washington wizards": "wizards", "washington bullets": "wizards",
  "hawks": "hawks", "celtics": "celtics", "nets": "nets", "hornets": "hornets",
  "bulls": "bulls", "cavaliers": "cavaliers", "mavericks": "mavericks", "nuggets": "nuggets",
  "pistons": "pistons", "warriors": "warriors", "rockets": "rockets", "pacers": "pacers",
  "clippers": "clippers", "lakers": "lakers", "grizzlies": "grizzlies", "heat": "heat",
  "bucks": "bucks", "timberwolves": "timberwolves", "pelicans": "pelicans", "knicks": "knicks",
  "thunder": "thunder", "magic": "magic", "76ers": "76ers", "suns": "suns",
  "trail blazers": "trail blazers", "kings": "kings", "spurs": "spurs", "raptors": "raptors",
  "jazz": "jazz", "wizards": "wizards"
};

export function teamIdentity(value: string): string {
  const normalized = value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    // Some historical archives append a three-letter country code to a club.
    // Remove only that terminal qualifier; do not collapse genuinely different teams.
    .replace(/\s*\([a-z]{2,3}\)\s*$/, "")
    .replace(/\b(association football club|football club|afc|fc|cf)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
  return TEAM_IDENTITY_ALIASES[normalized] ?? normalized;
}
