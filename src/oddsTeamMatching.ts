const CLUB_SUFFIXES = new Set(["fc","sc","afc","cf","club","football","soccer","sporting"]);
const ARTICLES = new Set(["the"]);
export function normalizeOddsTeamName(value: unknown): string {
  return String(value ?? "").toLowerCase().normalize("NFD").replace(/[\\u0300-\\u036f]/g, "")
    .replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim().split(/\\s+/)
    .filter(token => token && !CLUB_SUFFIXES.has(token) && !ARTICLES.has(token)).join(" ");
}
export function oddsTeamNamesMatch(left: unknown, right: unknown): boolean {
  const a=normalizeOddsTeamName(left), b=normalizeOddsTeamName(right);
  if(a.length<3||b.length<3) return false;
  if(a===b||a.includes(b)||b.includes(a)) return true;
  const at=a.split(" "), bt=b.split(" ");
  const meaningful=(tokens:string[])=>tokens.filter(token=>token.length>=3);
  const aa=meaningful(at), bb=meaningful(bt);
  if(!aa.length||!bb.length) return false;
  const overlap=aa.filter(token=>bb.includes(token)).length;
  // Require all tokens from the shorter name and at least 70% of the longer one.
  return overlap===Math.min(aa.length,bb.length) && overlap/Math.max(aa.length,bb.length)>=0.7;
}
