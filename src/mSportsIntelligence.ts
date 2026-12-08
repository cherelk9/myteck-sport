export type ProbabilityBand = "high" | "favorable" | "uncertain" | "low" | "unknown";
export function probabilityBand(value: number | null | undefined): ProbabilityBand {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) return "unknown";
  if (value >= 80) return "high";
  if (value >= 56) return "favorable";
  if (value >= 45) return "uncertain";
  return "low";
}
export function probabilityLabel(value: number | null | undefined): string {
  const band = probabilityBand(value);
  return band === "high" ? "Élevée" : band === "favorable" ? "Plutôt favorable" : band === "uncertain" ? "Incertaine" : band === "low" ? "Faible" : "Non calculée";
}
export function normalizeOdds(odds: number[]): number[] | null {
  if (odds.length < 2 || odds.some((odd) => !Number.isFinite(odd) || odd <= 1)) return null;
  const raw = odds.map((odd) => 1 / odd);
  const total = raw.reduce((sum, value) => sum + value, 0);
  return total > 0 ? raw.map((value) => value / total) : null;
}
export function blendProbabilities(model: number[], market: number[], marketWeight = 0.35): number[] | null {
  if (!model.length || model.length !== market.length || model.some(v => !Number.isFinite(v) || v < 0) || market.some(v => !Number.isFinite(v) || v < 0)) return null;
  const weight = Math.min(0.7, Math.max(0, marketWeight));
  const mt = model.reduce((a,b)=>a+b,0), kt = market.reduce((a,b)=>a+b,0);
  if (mt <= 0 || kt <= 0) return null;
  const values = model.map((v,i)=>(v/mt)*(1-weight)+(market[i]/kt)*weight);
  const total = values.reduce((a,b)=>a+b,0);
  return values.map(v=>v/total);
}
export function brierScore(probabilities: number[], actualIndex: number): number | null {
  if (!probabilities.length || !Number.isInteger(actualIndex) || actualIndex < 0 || actualIndex >= probabilities.length || probabilities.some(v=>!Number.isFinite(v)||v<0||v>1)) return null;
  return probabilities.reduce((sum,p,index)=>sum+(p-(index===actualIndex?1:0))**2,0)/probabilities.length;
}
export function independentCombinationProbability(values: number[]): number | null {
  if (!values.length || values.some(v=>!Number.isFinite(v)||v<0||v>100)) return null;
  return values.reduce((p,v)=>p*v/100,100);
}
export function normalizeStatus(match: Record<string, unknown>): string {
  const raw = match.status ?? match.state ?? match.strStatus ?? match.status_short ?? match.statusShort;
  if (raw && typeof raw === "object") {
    const status = raw as Record<string, unknown>;
    return String(status.short ?? status.long ?? status.name ?? status.description ?? "").trim();
  }
  return String(raw ?? "").trim();
}
export function isFinishedMatch(match: Record<string, unknown>): boolean {
  return /^(ft|aet|pen|finished|full.?time|ended|final|complete|completed|after.?extra.?time|termin[eé]|match termin[eé])$/i.test(normalizeStatus(match));
}
export function isLiveMatch(match: Record<string, unknown>): boolean {
  if (isFinishedMatch(match)) return false;
  return /^(live|in.?play|in.?progress|1h|2h|ht|et|bt|p|1st half|2nd half|half.?time|q[1-4]|quarter ?[1-4]|period ?[1-3]|ot|overtime|en cours|mi.?temps)$/i.test(normalizeStatus(match));
}
export function matchStartTimestamp(match: Record<string, unknown>): number {
  const raw = match.start_time ?? match.date ?? match.dateEvent ?? match.date_utc ?? match.kickoff;
  if (typeof raw === "number") return raw < 1e12 ? raw * 1000 : raw;
  const parsed = typeof raw === "string" ? Date.parse(raw) : NaN;
  return Number.isFinite(parsed) ? parsed : Number.MAX_SAFE_INTEGER;
}
export function sortSportEvents<T extends Record<string, unknown>>(events: T[], liveOnly = false): T[] {
  return [...events].sort((a,b)=>liveOnly ? matchStartTimestamp(b)-matchStartTimestamp(a) : matchStartTimestamp(a)-matchStartTimestamp(b));
}
