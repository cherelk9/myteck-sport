import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { bookmakerMarketKind, bookmakerMarketLabel, bookmakerSelectionLabel, normalizeOddsOutcome, oddsOutcomeSide, oddsProbabilityBand, sortBookmakerOutcomes, type OddsSide } from "./bookmakerDisplay";
import { formatPredictionSelection } from "./predictionDisplay";
import { buildOutcomeTicketCards, buildOutcomeTicketGroups, combinedBookmakerQuote } from "./outcomeTickets";
import { summarizePredictionBilan } from "./predictionBilan";
import { formatAge, pruneExpiredSnapshots, readDaySnapshot, saveDaySnapshot } from "./offlineDb";
import { archivePredictions, buildSportsPdf, clearLocalDocuments, createCompleteTicketSnapshots, createTicketSnapshots, deliverPdf, deleteLocalDocument, listArchivedPredictions, listLocalDocuments, listModelSnapshots, readArchivedPredictions, saveLocalDocument, saveModelSnapshot, type LocalDocument, type PredictionArchive, type TicketSnapshot } from "./localArchive";
import { formLabel, formPoints, recentForm, teamIdentity } from "./analysis";
import { clearOfflineAccessGrant, clearOfflineSession, findOfflineAccessGrantEmail, findOfflineCredentialEmail, readOfflineSession, saveOfflineAccessGrant, saveOfflineCredential, saveOfflineSession, verifyOfflineCredential } from "./offlineAuth";
import { buildPrediction } from "./predictions";
import { getSportModelProfile, SUPPORTED_PREDICTION_SPORTS } from "./mSportsModels";
import { isFinishedMatch, isLiveMatch, matchStartTimestamp, probabilityBand, probabilityLabel } from "./mSportsIntelligence";
import { SPORT_CATALOG } from "./sportsCatalog";

type Sport = "Tous" | string;
const sports: Sport[] = ["Tous", ...SPORT_CATALOG.map((sport) => sport.name)];
const sportKeys: Record<string, string> = Object.fromEntries(SPORT_CATALOG.map((sport) => [sport.name, sport.slug]));
const DAILY_AI_SPORTS = SUPPORTED_PREDICTION_SPORTS;
// AI prediction and daily-analysis selectors only offer registered model
// sports. Every catalogue discipline remains visible in the general match tracker.
const LOCAL_PREDICTION_SPORTS = SUPPORTED_PREDICTION_SPORTS;
type Match = Record<string, unknown>;
type FootballPrediction = { label:string; home:number; draw:number|null; away:number; favorite:"home"|"draw"|"away"; confidence:"faible"|"modérée"|"bonne"; explanation:string; engine:string; modelId:string; modelName:string; modelVersion:string };
function footballPredictionKey(home:string,away:string,kickoff:string):string {
  return ["football",teamIdentity(home),teamIdentity(away),String(kickoff).slice(0,16)].join("|");
}
type MatchResponse = { matches?: Match[]; events?: Match[]; data?: Match[]; fetchedAt?: string; provider?: string; attribution?: string; error?: string; notice?: string; fallbackRange?: boolean };
type Saved = { payload: MatchResponse; savedAt: number };
type SportNotification = { id: string; title: string; message: string; href: string; kind: "goal" | "live" | "fixture" | "news" | "analysis" | "prediction"; createdAt: number; read: boolean };
type NewsArticle = { title: string; link: string; description: string; source: string; publishedAt: string; image?: string; video?: string };
type ChatMessage = { role: "user" | "assistant"; content: string };
type ModelCompetitionInsight = {name:string;matches:number;homeWins:number;draws:number;awayWins:number;scoreSum:number;averageScorePerMatch:number};
type ModelPredictionInsight = {id:string;sport:string;game:string;competition:string;startsAt:string;homePct:number;drawPct:number|null;awayPct:number;favorite:string;confidence:string;explanation:string;modelName?:string;modelId?:string};
type MModelInsights = {sport:string;modelName:string;modelId:string;modelVersion:string;algorithm:string;dataSources:string;generatedAt:string;periodDays:number;summary:{finishedMatches:number;upcomingMatches:number;teamsRated:number;competitions:number;averageScorePerMatch:number|null;homeWinPct:number|null;drawPct:number|null;awayWinPct:number|null};predictionSummary:{computed:number;averageTopProbability:number|null;highConfidence:number};validation:{sampleCount:number;accuracyPct:number;baselineAccuracyPct:number;balancedAccuracyPct:number;brierScore:number}|null;validationSampleCount:number;validationMinimumSampleCount:number;topTeams:Array<{name:string;sport:string;rating:number;matches:number}>;competitions:ModelCompetitionInsight[];predictions:ModelPredictionInsight[];notice:string};
type ModelValidationMetric = {sampleCount:number;accuracyPct:number;baselineAccuracyPct:number;balancedAccuracyPct:number;baselineBalancedAccuracyPct?:number;classRecallPct?:Record<string,number|null>;brierScore:number};
function predictionValidationContext(metric?:ModelValidationMetric) {
  if(!metric || metric.sampleCount<100) return {model_validation_ready:false,model_validation_sample_count:metric?.sampleCount??0};
  return {
    model_validation_ready:true,
    model_validation_sample_count:metric.sampleCount,
    model_validation_accuracy_pct:metric.accuracyPct,
    model_validation_baseline_accuracy_pct:metric.baselineAccuracyPct,
    model_validation_balanced_accuracy_pct:metric.balancedAccuracyPct,
    model_validation_baseline_balanced_accuracy_pct:metric.baselineBalancedAccuracyPct,
    model_validation_brier_score:metric.brierScore
  };
}
type InstallPromptEvent = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: "accepted" | "dismissed" }> };
type Competition = { sport: string; slug: string; name: string };
const competitions: Competition[] = [
  { sport: "football", slug: "premier-league", name: "Premier League" },
  { sport: "football", slug: "la-liga", name: "La Liga" },
  { sport: "football", slug: "uefa-champions-league", name: "Ligue des champions" },
  { sport: "basketball", slug: "nba", name: "NBA" }
];
function text(value: unknown, fallback = "—"): string {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (value && typeof value === "object") {
    const item = value as Record<string, unknown>;
    return text(item.name ?? item.title ?? item.displayName, fallback);
  }
  return fallback;
}
function normalizeMatches(data: MatchResponse): Match[] {
  const live = Array.isArray(data.matches) ? data.matches : [];
  const fixtures = Array.isArray(data.events) ? data.events : Array.isArray(data.data) ? data.data : [];
  const seen = new Set<string>();
  return [...live, ...fixtures].filter((item) => {
    const identity = item.id ?? item.eventId ?? item.idEvent ?? item.fixture_id;
    const teams = matchTeams(item);
    const kickoff = text(item.start_time ?? item.date ?? item.dateEvent ?? item.date_utc, "").slice(0, 10);
    const competition = text(item.competition ?? item.league ?? item.strLeague, "").toLowerCase();
    const teamKey = (teams.home + "|" + teams.away + "|" + kickoff + "|" + competition).toLowerCase();
    const key = teams.home !== "Équipe à confirmer" && teams.away !== "Équipe à confirmer"
      ? teamKey
      : identity !== undefined && identity !== null ? String(identity).toLowerCase() : teamKey;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
function matchTeams(match: Match) {
  return {
    home: text(match.home_team ?? match.homeTeam ?? match.strHomeTeam ?? match.home ?? match.team1, "Équipe à confirmer"),
    away: text(match.away_team ?? match.awayTeam ?? match.strAwayTeam ?? match.away ?? match.team2, "Équipe à confirmer")
  };
}
function teamLogo(match: Match, side: "home" | "away"): string {
  const keys = side === "home"
    ? ["home_team_logo", "home_team_logo_url", "homeTeamLogo", "homeTeamLogoUrl", "home_logo", "homeLogo", "strHomeTeamBadge", "homeBadge", "home_team_badge", "team1Badge", "team1Logo", "team_A_logo_url", "team_a_logo_url"]
    : ["away_team_logo", "away_team_logo_url", "awayTeamLogo", "awayTeamLogoUrl", "away_logo", "awayLogo", "strAwayTeamBadge", "awayBadge", "away_team_badge", "team2Badge", "team2Logo", "team_B_logo_url", "team_b_logo_url"];
  const candidates: unknown[] = keys.map((key) => match[key]);
  const nestedKeys = side === "home" ? ["home_team", "homeTeam", "home", "team1"] : ["away_team", "awayTeam", "away", "team2"];
  for (const key of nestedKeys) {
    const nested = match[key];
    if (nested && typeof nested === "object") {
      const item = nested as Record<string, unknown>;
      candidates.push(item.logo, item.logo_url, item.logoUrl, item.image, item.image_url, item.imageUrl, item.badge, item.crest, item.team_logo, item.teamLogo);
    }
  }
  for (const value of candidates) {
    if (typeof value === "string" && /^https?:\/\//i.test(value)) return value;
    if (value && typeof value === "object") {
      const item = value as Record<string, unknown>;
      const url = item.url ?? item.logo ?? item.image ?? item.badge ?? item.src;
      if (typeof url === "string" && /^https?:\/\//i.test(url)) return url;
    }
  }
  return "";
}
function SidebarIcon({ slug }: { slug: string }) {
  const paths: Record<string, string> = {
    home:"M3 10.5 12 3l9 7.5M5.5 9v11h13V9",spark:"m12 3 1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3z M19 16l1 2.5 2.5 1-2.5 1L19 23l-1-2.5-2.5-1 2.5-1L19 16z",
    stats:"M4 19V5M4 19h17M8 16v-4M13 16V7M18 16v-7",news:"M5 3h10l4 4v14H5z M14 3v5h5M8 12h8M8 16h8",
    football:"M12 3 19 7v10l-7 4-7-4V7l7-4z M7 7l10 10M17 7 7 17M12 3v18",
    basketball:"M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z M3 12h18M12 3c4 4 4 14 0 18M12 3c-4 4-4 14 0 18",
    tennis:"M5 19 19 5M8 5l11 11M5 8l11 11M4 4l16 16",cricket:"M7 3l10 18M5 6l5-3M14 21l5-3",
    rugby:"M4 15C4 8 8 4 15 4c3 0 5 2 5 5 0 7-4 11-11 11-3 0-5-2-5-5z M8 16l8-8",
    volleyball:"M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z M12 3c-1 5 1 8 6 10M4 8c5 0 8 2 9 7M7 19c1-4 4-7 9-8",
    handball:"M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z M12 3v18M3 12h18",
    baseball:"M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z M7 5c4 3 4 11 0 14M17 5c-4 3-4 11 0 14",
    motorsport:"M3 14l2-6h14l2 6v5h-3v-2H6v2H3z M7 8l2-4h6l2 4M7 13h.01M17 13h.01",
    boxing:"M7 11V7a3 3 0 0 1 6 0v3M13 10V6a3 3 0 0 1 6 0v7l-4 7H8l-4-6v-4a3 3 0 0 1 3-3z",
    mma:"M4 8l4-4 4 4 4-4 4 4-2 11H6z",cycling:"M6 17a3 3 0 1 0 0 .01M18 17a3 3 0 1 0 0 .01M6 17l4-8 4 8H6l5-5h4l3 5",
    athletics:"M13 5a2 2 0 1 0 0 .01M11 8l-3 4 4 2 2 5M8 12l-4 2M12 14l4-4 4 2",
    swimming:"M3 16c2-2 4-2 6 0s4 2 6 0 4-2 6 0M3 20c2-2 4-2 6 0s4 2 6 0 4-2 6 0M14 7a2 2 0 1 0 0 .01M5 11l5-2 4 2",
    golf:"M12 21V3l7 4-7 4M4 21h16",hockey:"M4 18 17 5M15 3l5 5M3 20h7",
    "table-tennis":"M5 19 19 5M8 5l11 11M5 8l11 11M4 4l16 16",badminton:"M12 4a4 4 0 1 0 0 .01M12 8l-4 5M12 8l4 5M8 13l-3 7M16 13l3 7",
    esports:"M5 8h14l2 10-4 2-3-4h-4l-3 4-4-2z M8 12h4M10 10v4M16 12h.01",ski:"M4 20 20 4M3 15l6 6M15 3l6 6M8 3l13 13"
  };
  return <svg className="sidebar-icon" viewBox="0 0 24 24" aria-hidden="true"><path d={paths[slug] || paths.football}/></svg>;
}
function TeamBadge({ src, sport }: { src: string; sport: string }) {
  const [failed, setFailed] = useState(false);
  return <span className="team-badge" aria-hidden="true">
    {src && !failed ? <img src={src} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} /> : <span className="team-crest-fallback">{sport === "football" ? "⚽" : sport === "basketball" ? "🏀" : "🏅"}</span>}
  </span>;
}
// Code-only bookmaker UI release; no D1 schema change is required.
const bookmakerBadgeCache = new Map<string, string>();

function bookmakerTeamKey(name: string): string {
  return normalizeOddsOutcome(name).replace(/\b(fc|cf|sc|ac|afc|club|deportivo|football club)\b/g, " ").replace(/\s+/g, " ").trim();
}

function normalizeClubSearch(value: string | null | undefined): string {
  // Provider catalogues can omit optional display names; a missing label must
  // never crash the React render while the user types a club search.
  const normalized = teamIdentity(typeof value === "string" ? value : "");
  const aliases: Record<string, string> = {
    "man city": "manchester city", "manchester city": "manchester city",
    "barca": "barcelona", "barcelona": "barcelona",
    "man utd": "manchester united", "man united": "manchester united", "man u": "manchester united",
    "psg": "paris saint germain", "paris sg": "paris saint germain", "atleti": "atletico madrid"
  };
  return aliases[normalized] || normalized;
}

function bookmakerMarketSection(label: string): string {
  const value = normalizeOddsOutcome(bookmakerMarketLabel(label));
  if (/correct score|score correct|score exact/.test(value)) return "Correct Score";
  if (/first half result|1st half result|resultat premiere mi temps|resultat 1ere mi temps/.test(value)) return "First Half Result";
  if (/first half|1st half|premiere mi temps|1ere mi temps/.test(value)) return "Goals · First Half";
  if (/second half result|2nd half result|resultat deuxieme mi temps|resultat seconde mi temps|resultat 2e mi temps/.test(value)) return "Second Half Result";
  if (/second half|2nd half|deuxieme mi temps|seconde mi temps|2e mi temps/.test(value)) return "Goals · Second Half";
  if (/corner/.test(value)) return "Corners";
  if (/card/.test(value)) return "Cards";
  if (/handicap/.test(value)) return "Handicap";
  if (/over under|total goals|goals|team total|btts|both teams to score/.test(value)) return "Goals · Full Match";
  if (/full time|match result|match winner|1x2|moneyline|money line|winner/.test(value)) return "Full Time Result";
  return "Other Markets";
}

function bookmakerSelectionTeamSide(selection: string, market: string, home: string, away: string): OddsSide | null {
  const outcome = oddsOutcomeSide(selection, home, away);
  if (outcome) return outcome;
  const marketValue = normalizeOddsOutcome(market);
  const selectionValue = normalizeOddsOutcome(selection);
  const combined = marketValue + " " + selectionValue;
  const homeKey = bookmakerTeamKey(home);
  const awayKey = bookmakerTeamKey(away);
  if (homeKey.length > 2 && (" " + combined + " ").includes(" " + homeKey + " ")) return "home";
  if (awayKey.length > 2 && (" " + combined + " ").includes(" " + awayKey + " ")) return "away";
  if (/\b(home|home team)\b/.test(combined) && /(team total|team goals|team corners|to score|to win)/.test(combined)) return "home";
  if (/\b(away|away team)\b/.test(combined) && /(team total|team goals|team corners|to score|to win)/.test(combined)) return "away";
  return null;
}

function BookmakerTeamCrest({ name, sport, logo }: { name: string; sport: string; logo?: string }) {
  const [src, setSrc] = useState(logo || "");
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    const key = bookmakerTeamKey(name);
    setFailed(false);
    if (logo && (logo.startsWith("https://") || logo.startsWith("http://"))) { setSrc(logo); return () => { active = false; }; }
    const supplied = bookmakerBadgeCache.get(key);
    if (supplied) { setSrc(supplied); return () => { active = false; }; }
    try {
      const stored = localStorage.getItem("myteck-sport-team-badges-v1");
      const cache = stored ? JSON.parse(stored) as Record<string, string> : {};
      if (Object.prototype.hasOwnProperty.call(cache, key)) {
        const cached = cache[key] || "";
        bookmakerBadgeCache.set(key, cached);
        setSrc(cached);
        return () => { active = false; };
      }
    } catch {}
    setSrc("");
    if (sport !== "football" || !key) return () => { active = false; };
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch("https://www.thesportsdb.com/api/v1/json/123/searchteams.php?t=" + encodeURIComponent(name), { signal: AbortSignal.timeout(6500), cache: "force-cache" });
        if (!response.ok) throw new Error("Team badge lookup unavailable");
        const payload = await response.json() as { teams?: Array<{ strTeam?: string; strBadge?: string; strTeamBadge?: string }> | null };
        const requested = bookmakerTeamKey(name);
        const match = (payload.teams || []).find(team => bookmakerTeamKey(team.strTeam || "") === requested);
        const badge = match?.strBadge || match?.strTeamBadge || "";
        if (!active) return;
        bookmakerBadgeCache.set(key, badge);
        try {
          const stored = localStorage.getItem("myteck-sport-team-badges-v1");
          const cache = stored ? JSON.parse(stored) as Record<string, string> : {};
          cache[key] = badge;
          const entries = Object.entries(cache).slice(-250);
          localStorage.setItem("myteck-sport-team-badges-v1", JSON.stringify(Object.fromEntries(entries)));
        } catch {}
        setSrc(badge);
      } catch { if (active) setFailed(true); }
    }, 120);
    return () => { active = false; window.clearTimeout(timer); };
  }, [name, sport, logo]);
  return <span className="bookmaker-team-crest" aria-hidden="true">
    {src && !failed
      ? <img src={src} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
      : <span className="bookmaker-team-crest-fallback">{sport === "football" ? "⚽" : sport === "basketball" ? "🏀" : "🏅"}</span>}
  </span>;
}

function matchStatus(match: Match) {
  return text(match.status ?? match.state ?? match.strStatus ?? match.status_short, "Programmé");
}
function matchScore(match: Match) {
  const home = match.home_score ?? match.homeScore ?? match.intHomeScore ?? match.score_home;
  const away = match.away_score ?? match.awayScore ?? match.intAwayScore ?? match.score_away;
  return home == null && away == null ? "VS" : text(home, "0") + " – " + text(away, "0");
}
function matchTime(match: Match) {
  return text(match.start_time ?? match.date ?? match.dateEvent ?? match.time ?? match.strTime, "Horaire à confirmer");
}
function upcomingKickoff(match: Match): string {
  const raw = text(match.start_time ?? match.strTimestamp ?? match.date_utc ?? match.date ?? match.dateEvent, "");
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const time = text(match.strTime ?? match.time, "");
    if (/^\d{2}:\d{2}/.test(time)) return raw + "T" + time.slice(0, 8);
  }
  return raw;
}
function isUpcomingFixture(match: Match, now = Date.now()): boolean {
  const kickoff = upcomingKickoff(match);
  if (!kickoff) return false;
  const status = text(match.status ?? match.state ?? match.strStatus ?? match.status_short, "").toLowerCase();
  if (/finished|ended|final|postponed|cancelled|canceled|terminé|annulé|abandoned/i.test(status)) return false;
  if (/^\d{4}-\d{2}-\d{2}$/.test(kickoff)) return kickoff >= dateKey(0);
  const timestamp = Date.parse(kickoff);
  return Number.isFinite(timestamp) && timestamp >= now;
}
function findRows(value: unknown, depth = 0): Match[] {
  if (depth > 4 || !value || typeof value !== "object") return [];
  if (Array.isArray(value)) return value.filter((row): row is Match => Boolean(row) && typeof row === "object" && !Array.isArray(row));
  const record = value as Record<string, unknown>;
  for (const key of ["standings", "table", "rows", "data", "results", "entries", "response"]) {
    const found = findRows(record[key], depth + 1);
    if (found.length) return found;
  }
  return [];
}
function rowField(row: Match, keys: string[], fallback = "—"): string {
  for (const key of keys) if (row[key] !== undefined && row[key] !== null) return text(row[key], fallback);
  return fallback;
}

function extractMatchStatistics(value: unknown): Array<{ label: string; home: string; away: string }> {
  const rows: Array<{ label: string; home: string; away: string }> = [];
  const seen = new Set<string>();
  const isRecord = (item: unknown): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item);
  const add = (label: unknown, home: unknown, away: unknown) => {
    if (label == null || (home == null && away == null)) return;
    const name = text(label, "");
    const left = text(home, "");
    const right = text(away, "");
    const key = (name + "|" + left + "|" + right).toLowerCase();
    if (!name || (!left && !right) || seen.has(key)) return;
    seen.add(key);
    rows.push({ label: name, home: left || "—", away: right || "—" });
  };
  const visit = (node: unknown, depth = 0, parentKey = "") => {
    if (depth > 6 || node == null) return;
    if (Array.isArray(node)) {
      for (const item of node) {
        if (!isRecord(item)) continue;
        const label = item.name ?? item.label ?? item.title ?? item.key ?? item.type;
        const home = item.home ?? item.home_value ?? item.homeValue ?? item.team1 ?? item.value_home;
        const away = item.away ?? item.away_value ?? item.awayValue ?? item.team2 ?? item.value_away;
        if (label != null && (home != null || away != null)) add(label, home, away);
        else visit(item, depth + 1, parentKey);
      }
      return;
    }
    if (!isRecord(node)) return;
    const home = node.home ?? node.home_value ?? node.homeValue ?? node.team1 ?? node.value_home;
    const away = node.away ?? node.away_value ?? node.awayValue ?? node.team2 ?? node.value_away;
    if (/(stat|metric)/i.test(parentKey) && (home != null || away != null)) {
      add(node.name ?? node.label ?? node.title ?? node.key ?? parentKey, home, away);
    }
    for (const [key, child] of Object.entries(node)) {
      if (/(statistics|stats|teamstats|matchstats|periods|groups|items)/i.test(key)) visit(child, depth + 1, key);
      else if (isRecord(child) || Array.isArray(child)) visit(child, depth + 1, key);
    }
  };
  visit(value);
  return rows.slice(0, 32);
}

function extractMatchEvents(value: unknown): Match[] {
  const found: Match[] = [];
  const visit = (node: unknown, depth = 0, parentKey = "") => {
    if (depth > 6 || node == null) return;
    if (Array.isArray(node)) {
      if (/(events|timeline|incidents|plays|commentary)/i.test(parentKey)) {
        for (const item of node) if (item && typeof item === "object" && !Array.isArray(item)) found.push(item as Match);
      } else for (const item of node) visit(item, depth + 1, parentKey);
      return;
    }
    if (typeof node !== "object") return;
    for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
      if (/(events|timeline|incidents|plays|commentary)/i.test(key)) visit(child, depth + 1, key);
      else if (child && typeof child === "object") visit(child, depth + 1, key);
    }
  };
  visit(value);
  return found.slice(0, 24);
}

function pickOutcomeLabel(pick: { game: string; market: string; selection: string; homeTeam?:string; awayTeam?:string }, sport: string): string {
  return formatPredictionSelection({ ...pick, sport });
}

function playSportNotificationSound() {
  try {
    const AudioContextConstructor = window.AudioContext || (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioContextConstructor) return;
    const context = new AudioContextConstructor();
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = "sine";
    oscillator.frequency.setValueAtTime(880, context.currentTime);
    oscillator.frequency.setValueAtTime(1174, context.currentTime + 0.11);
    gain.gain.setValueAtTime(0.0001, context.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.12, context.currentTime + 0.025);
    gain.gain.exponentialRampToValueAtTime(0.0001, context.currentTime + 0.32);
    oscillator.connect(gain); gain.connect(context.destination);
    oscillator.start(); oscillator.stop(context.currentTime + 0.34);
    oscillator.onended = () => { void context.close(); };
  } catch { /* audio can be blocked until the user interacts with the page */ }
}

function base64UrlToBytes(value: string): Uint8Array {
  const padded = value + "=".repeat((4 - value.length % 4) % 4);
  const binary = atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}
function dateKey(offset = 0, timestamp = Date.now()) {
  const now = new Date(timestamp);
  now.setDate(now.getDate() + offset);
  return now.getFullYear() + "-" + String(now.getMonth() + 1).padStart(2, "0") + "-" + String(now.getDate()).padStart(2, "0");
}
async function refreshOfflineAccessGrant(emailInput: string): Promise<boolean> {
  const email = emailInput.trim().toLowerCase();
  try {
    const response = await fetch("/api/auth/offline-grant", { method: "POST", cache: "no-store" });
    if (!response.ok) return false;
    const payload = await response.json() as { granted?: boolean; email?: string; ticket?: string; expiresAt?: number };
    if (!payload.granted || payload.email?.trim().toLowerCase() !== email || !payload.ticket || !payload.expiresAt) return false;
    await saveOfflineAccessGrant(email, payload.ticket, payload.expiresAt);
    return true;
  } catch { return false; }
}
export default function App() {
  const [active, setActive] = useState<Sport>("Tous");
  const [activePage, setActivePage] = useState<"home" | "sport" | "analysis" | "stats" | "news" | "picks" | "ai-center" | "profile" | "catalog" | "upcoming" | "selections" | "bilan" | "laboratory" | "dialogue" | "pronostic-ia" | "downloads">("home");
  const [selectedCatalogSport, setSelectedCatalogSport] = useState("football");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [upcomingMatches, setUpcomingMatches] = useState<Array<{match:Match;sport:string}>>([]);
  const [upcomingLoading, setUpcomingLoading] = useState(false);
  const [upcomingError, setUpcomingError] = useState("");
  const [upcomingSport, setUpcomingSport] = useState("all");
  const [upcomingDay, setUpcomingDay] = useState("all");
  const [upcomingPredictionOpen, setUpcomingPredictionOpen] = useState<string | null>(null);
  const [upcomingOddsNotice, setUpcomingOddsNotice] = useState("Les cotes des bookmakers ne sont pas disponibles pour le moment. Les estimations affichées restent indicatives.");

  const [notifications, setNotifications] = useState<SportNotification[]>([]);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [notificationAction, setNotificationAction] = useState(false);
  const [historySport, setHistorySport] = useState("football");
  const [historyCompetitions, setHistoryCompetitions] = useState<Array<{id:string;name:string;country:string|null;fixtureCount:number}>>([]);
  const [historyCompetition, setHistoryCompetition] = useState("all");
  const [historyTeam, setHistoryTeam] = useState("all");
  const [historyCompetitionsLoading, setHistoryCompetitionsLoading] = useState(false);
  const [compareTeamA, setCompareTeamA] = useState("");
  const [compareTeamB, setCompareTeamB] = useState("");
  const [historyMatches, setHistoryMatches] = useState<Array<{id:string;date:string;competition:string;home:string;away:string;homeScore:number;awayScore:number;status:string}>>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [historyProvider, setHistoryProvider] = useState("");
  const [historyCoverage, setHistoryCoverage] = useState<{from:string;to:string;requestedDays:number;coverageDays:number}>({from:"",to:"",requestedDays:90,coverageDays:0});
  const [aiCenterTab, setAiCenterTab] = useState<"stats"|"picks">("stats");
  const [aiCenterSport, setAiCenterSport] = useState("football");
  const [mModelInsights, setMModelInsights] = useState<MModelInsights | null>(null);
  const [mModelInsightsLoading, setMModelInsightsLoading] = useState(false);
  const [mModelInsightsError, setMModelInsightsError] = useState("");
  const [aiCenterStats, setAiCenterStats] = useState<{total:number;upcoming:number;bySport:Array<{sport:string;total:number;upcoming:number}>;note:string}|null>(null);
  const [aiCenterPicks, setAiCenterPicks] = useState<Array<{id:string;sport:string;league:string;game:string;gameTimeUtc:string;market:string;selection:string;modelProbabilityPct:number|null;fairOdds:number|null;bookmakerOdds?:number|null;bookmakerName?:string|null;bookmakerProbabilityPct?:number|null;valueEdgePct?:number|null;expectedValuePct?:number|null;oddsProvider?:string|null;valueSignal?:string;confidence:string;verdict:string;provider:string}>>([]);
  const [aiCenterHistory, setAiCenterHistory] = useState<Array<{id:string;sport:string;league:string;game:string;gameTimeUtc:string|null;market:string;selection:string;modelProbabilityPct:number|null;fairOdds:number|null;bookmakerOdds?:number|null;bookmakerName?:string|null;bookmakerProbabilityPct?:number|null;valueEdgePct?:number|null;expectedValuePct?:number|null;oddsProvider?:string|null;oddsUpdatedAt?:string|null;confidence:string;verdict:string;provider:string;modelVersion:string;resultStatus:string;predictionResult:string|null;actualOutcome:string|null;actualHomeScore:number|null;actualAwayScore:number|null}>>([]);
  const [aiCenterError, setAiCenterError] = useState("");
  const [aiCenterLoading, setAiCenterLoading] = useState(false);
  const [aiCenterRefreshMessage, setAiCenterRefreshMessage] = useState("");
  const [aiBilanPeriod, setAiBilanPeriod] = useState("all");
  const [aiBilanResult, setAiBilanResult] = useState("all");
  const [aiBilanSearch, setAiBilanSearch] = useState("");
  const [downloadKind, setDownloadKind] = useState<"predictions"|"statistics"|"combined"|"basic-statistics"|"bilan"|"analysis">("predictions");
  const [downloadMenuOpen, setDownloadMenuOpen] = useState(false);
  const [downloadStage, setDownloadStage] = useState<"kind"|"sport"|"period"|"outcome">("kind");
  const [downloadPeriod, setDownloadPeriod] = useState<"today"|"3days"|"week">("today");
  const [downloadOutcome, setDownloadOutcome] = useState<"all"|"matches"|"draws"|"wins"|"mixed">("all");
  const [downloadDone, setDownloadDone] = useState(false);
  const [downloadSport, setDownloadSport] = useState("all");
  const [downloadProgress, setDownloadProgress] = useState<number | null>(null);
  const [downloadMessage, setDownloadMessage] = useState("");
  const [localDocuments, setLocalDocuments] = useState<LocalDocument[]>([]);
  const [localPredictionArchives, setLocalPredictionArchives] = useState<PredictionArchive[]>([]);
  const [mSportsStatus, setMSportsStatus] = useState<{model?:string;algorithm?:string;status?:string;modelVersion?:string;activeModelVersion?:string|null;versionMatches?:boolean|null;sampleCount?:number;trainCount?:number;validationCount?:number;accuracyPct?:number|null;baselineAccuracyPct?:number|null;balancedAccuracyPct?:number|null;validationBySport?:Record<string,ModelValidationMetric>;brierScore?:number|null;teamCount?:number;finishedFixtureCount?:number;trainedAt?:string|null;lastAttemptAt?:string|null;lastError?:string|null;note?:string;contextualSamples?:number;featureCoverage?:{recentFormPct?:number;restDaysPct?:number;congestionPct?:number;seasonPhasePct?:number};activeFactors?:string[];awaitingFactors?:string[];bookmakerOdds?:{provider?:string;configured?:boolean;freePlan?:boolean;dailyRequestLimit?:number;note?:string};weatherProvider?:{provider?:string;apiKeyRequired?:boolean};providers?:Array<{provider:string;lastSuccessAt?:string;status?:string;errorMessage?:string}>;openFootballFixtureCount?:number;trainingFixtureCount?:number;recentRuns?:Array<{id:string;startedAt:string;completedAt?:string|null;source:string;sampleCount:number;trainCount:number;validationCount:number;accuracyPct:number|null;brierScore:number|null;status:string;errorMessage?:string|null}>;trainingDataBySport?:Array<{sport:string;sampleCount:number;recentYearCount:number;teams:number;firstMatchAt:string|null;lastMatchAt:string|null;daysSinceLastMatch:number|null}>}|null>(null);
  const [trainingNow, setTrainingNow] = useState(false);
  const [trainingMessage, setTrainingMessage] = useState("");
  const [labSport, setLabSport] = useState("football");
  const [labHome, setLabHome] = useState("");
  const [labAway, setLabAway] = useState("");
  const [labCompetition, setLabCompetition] = useState("");
  const [labStartsAt, setLabStartsAt] = useState(dateKey(1) + "T18:00");
  const [labLoading, setLabLoading] = useState(false);
  const [labError, setLabError] = useState("");
  const [labResult, setLabResult] = useState<{
    model:string; modelVersion:string; dataQuality:{level:string;homeMatches:number;awayMatches:number;matchesUsed:number;freshnessDays:number|null;warnings:string[]};
    teams:{home:{matchesUsed:number;recentForm5:number;recentForm10:number;goalsFor5:number;goalsAgainst5:number;homeWinRate:number|null;awayWinRate:number|null}|null;away:{matchesUsed:number;recentForm5:number;recentForm10:number;goalsFor5:number;goalsAgainst5:number;homeWinRate:number|null;awayWinRate:number|null}|null};
    scenarios:{homeWinPct:number;drawPct:number|null;awayWinPct:number;favorite:string;confidence:string;explanation:string;engine:string}|null;notice:string
  }|null>(null);

  const [pushState, setPushState] = useState("Activer");
  const [installPrompt, setInstallPrompt] = useState<InstallPromptEvent | null>(null);
  const [installHelpOpen, setInstallHelpOpen] = useState(false);
  const [isInstalled, setIsInstalled] = useState(false);
  const [toast, setToast] = useState<SportNotification | null>(null);
  const [sportGender, setSportGender] = useState("Tous");
  const [sportAge, setSportAge] = useState("Tous");
  const [sportCompetition, setSportCompetition] = useState("Toutes");
  const [online, setOnline] = useState(navigator.onLine);
  const onlineRef = useRef(navigator.onLine);
  const [reconnectNonce, setReconnectNonce] = useState(0);
  const [dayOffset, setDayOffset] = useState(0);
  const [items, setItems] = useState<Record<string, Saved>>({});
  const refreshRequestRef = useRef<{ key: string; controller: AbortController } | null>(null);
  const lastRefreshSuccessRef = useRef<Record<string, number>>({});
  const notificationSyncStartedRef = useRef(false);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState("");
  const [clock, setClock] = useState(() => Date.now());
  const [competitionIndex, setCompetitionIndex] = useState(0);
  const [analysisSport, setAnalysisSport] = useState("football");
  const [dailyAnalysis, setDailyAnalysis] = useState<{ date: string; sport: string; provider: string; matchCount: number; analysis: string; generatedAt: string } | null>(null);
  const [dailyAnalysisLoading, setDailyAnalysisLoading] = useState(false);
  const [dailyAnalysisError, setDailyAnalysisError] = useState("");
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [chatLoading, setChatLoading] = useState(false);
  const [chatError, setChatError] = useState("");
  const [newsQuery, setNewsQuery] = useState("");
  const [newsSearchTerm, setNewsSearchTerm] = useState("");
  const [newsArticles, setNewsArticles] = useState<NewsArticle[]>([]);
  const [newsLoading, setNewsLoading] = useState(false);
  const [newsError, setNewsError] = useState("");
  const [newsNotice, setNewsNotice] = useState("");
  const [newsProvider, setNewsProvider] = useState("");
  const [newsSportFilter, setNewsSportFilter] = useState("all");
  const [newsCompetitionFilter, setNewsCompetitionFilter] = useState("all");
  const [standingsPayload, setStandingsPayload] = useState<unknown>(null);
  const [standingsLoading, setStandingsLoading] = useState(false);
  const [standingsError, setStandingsError] = useState("");
  const [scorersPayload, setScorersPayload] = useState<unknown>(null);
  const [scorersLoading, setScorersLoading] = useState(false);
  const [scorersError, setScorersError] = useState("");
  const [entityDetail, setEntityDetail] = useState<{ kind: "team" | "player"; slug: string; payload: unknown } | null>(null);
  const [entityDetailLoading, setEntityDetailLoading] = useState(false);
  const [entityDetailError, setEntityDetailError] = useState("");
  const [query, setQuery] = useState("");
  const [liveOnly, setLiveOnly] = useState(false);
  const [modelRatings, setModelRatings] = useState<Record<string,{rating:number;matches:number}>>({});
  const [footballPredictions, setFootballPredictions] = useState<Record<string,FootballPrediction>>({});
  const [selectedMatch, setSelectedMatch] = useState<Match | null>(null);
  const [selectedSport, setSelectedSport] = useState("football");
  const [aiAnswer, setAiAnswer] = useState("");
  const [aiError, setAiError] = useState("");
  const [aiLoading, setAiLoading] = useState(false);
  const [picksSport, setPicksSport] = useState("football");
  const [activeOutcomeTab, setActiveOutcomeTab] = useState<"draws"|"wins"|"mixed">("draws");
  const [aiTicketPeriod, setAiTicketPeriod] = useState<"today"|"3days"|"week">(() => { if (typeof window === "undefined") return "week"; const requested = new URLSearchParams(window.location.search).get("period"); return requested === "today" || requested === "3days" || requested === "week" ? requested : "week"; });
  const [picksLeague, setPicksLeague] = useState("all");
  const [picksCompetitions, setPicksCompetitions] = useState<Array<{id:string;name:string;country:string|null;fixtureCount:number}>>([]);
  const [picksCompetitionsLoading, setPicksCompetitionsLoading] = useState(false);
  const [picks, setPicks] = useState<Array<{ id:string; game: string; competition?: string; gameTimeUtc: string | null; sport?:string; market: string; selection: string; line: number | null; modelProbabilityPct: number | null; fairOdds: number | null; bookmakerOdds?:number|null; bookmakerName?:string|null; bookmakerMarket?:string|null; bookmakerProbabilityPct?:number|null; valueEdgePct?:number|null; expectedValuePct?:number|null; oddsProvider?:string|null; oddsUpdatedAt?:string|null; valueSignal?:string; confidence: string; verdict: string; leanOnly: boolean; homeTeam?:string; awayTeam?:string; providerFixtureId?:string|null; fixtureProvider?:string; drawExpected?:boolean; modelVersion?:string; modelName?:string; modelId?:string; marketProbabilities?:{home:number;draw:number|null;away:number}; eloMarketProbabilities?:{home:number;draw:number|null;away:number}|null; bookmakerMarketProbabilities?:{home:number;draw:number;away:number}|null }>>([]);
  const currentModelPicks = (sport: string, rows: typeof picks): typeof picks => sport === "football" ? rows.filter(pick => pick.modelVersion === "2.0.0") : rows;
  const getPicksCacheKey = (sport: string, league: string) => "myteck-sport:picks:" + (sport === "football" ? "hybrid-v3:" : "") + sport + ":" + league;
  const picksCacheKeyRef = useRef<string | null>(null);
  const picksLastSuccessRef = useRef<Record<string, number>>({});
  const skipNextPicksLoadRef = useRef(false);
  const [picksWatchlist, setPicksWatchlist] = useState<Array<{id:string;game:string;gameTimeUtc:string;competition:string;reason:string}>>([]);
  const [marketMatches,setMarketMatches] = useState<Array<{id:string;sport:string;game:string;homeTeam:string;awayTeam:string;gameTimeUtc:string;competition:string;providerFixtureId:string|null;fixtureProvider:string;modelled:boolean;modelProbabilityPct:number|null;fairOdds:number|null;confidence:string;verdict:string;marketProbabilities?:{home:number;draw:number|null;away:number}|null;eloMarketProbabilities?:{home:number;draw:number|null;away:number}|null;bookmakerMarketProbabilities?:{home:number;draw:number;away:number}|null;bookmakerOdds?:number|null;bookmakerName?:string|null}>>([]);
  const [oddsCoverage,setOddsCoverage] = useState<{apiFootballConfigured:boolean;theOddsApiConfigured:boolean;oddsPapiConfigured:boolean;realOddsAvailable:number;scope:string}|null>(null);
  const picksInFlightRef = useRef<Record<string, Promise<{picks?:typeof picks;watchlist?:typeof picksWatchlist;marketMatches?:typeof marketMatches;oddsCoverage?:typeof oddsCoverage;error?:string;stale?:boolean;updatedAt?:string}>>>({});
  const [marketMatchesPage,setMarketMatchesPage] = useState(0);
  const [marketTeamQuery,setMarketTeamQuery] = useState("");
  const [picksTab, setPicksTab] = useState<"predictions"|"odds">("predictions");
  const [bookmakerDetailMatch, setBookmakerDetailMatch] = useState<{game:string;gameTimeUtc:string|null;competition?:string;sport:string;homeTeam:string;awayTeam:string;homeLogo?:string;awayLogo?:string;providerFixtureId?:string|null;fixtureProvider?:string;marketProbabilities?:{home:number;draw:number|null;away:number}}|null>(null);
  const [bookmakerDetail, setBookmakerDetail] = useState<{available?:boolean;stale?:boolean;message?:string;error?:string;provider?:string;fetchedAt?:string;providers?:Array<{provider:string;status:string;detail?:string}>;bookmakers?:Array<{id?:string|number|null;name:string;bets:Array<{id?:string|number|null;name:string;updatedAt?:string;values:Array<{label:string;odd:number;suspended?:boolean;modelProbabilityPct?:number|null;marketProbabilityPct?:number|null;valueEdgePct?:number|null;expectedValuePct?:number|null;modelMethod?:string|null}>;modelStatus?:string}>}>}|null>(null);
  const [bookmakerDetailLoading, setBookmakerDetailLoading] = useState(false);
  const [bookmakerDetailError, setBookmakerDetailError] = useState("");
  const [picksLoading, setPicksLoading] = useState(false);
  const [picksError, setPicksError] = useState("");
  const [pickAiAnswers, setPickAiAnswers] = useState<Record<string,string>>({});
  const [pickAiLoading, setPickAiLoading] = useState<string | null>(null);
  const [pickAiError, setPickAiError] = useState<Record<string,string>>({});
  const [profile, setProfile] = useState({ fullName: "", bio: "", city: "", phone: "", betPowerPhone: "", favoriteSports: "Football" });
  const [profileSaved, setProfileSaved] = useState(false);
  const [profileEditing, setProfileEditing] = useState(false);
  const [dialogueMessages, setDialogueMessages] = useState<ChatMessage[]>(() => { try { return JSON.parse(localStorage.getItem("myteck-sport-dialogue-v1") || "[]") as ChatMessage[]; } catch { return []; } });
  const [dialogueInput, setDialogueInput] = useState("");
  const [dialogueLoading, setDialogueLoading] = useState(false);
  const [dialogueError, setDialogueError] = useState("");
  const [authStatus, setAuthStatus] = useState<"loading" | "authenticated" | "offline-authenticated" | "anonymous" | "unconfigured" | "unavailable">("loading");
  const [authRetry, setAuthRetry] = useState(0);
  const [authEmail, setAuthEmail] = useState("");
  const [loginEmail, setLoginEmail] = useState("");
  const [loginPassword, setLoginPassword] = useState("");
  const [loginError, setLoginError] = useState("");
  const [loginLoading, setLoginLoading] = useState(false);
  const [setupToken] = useState(() => new URLSearchParams(window.location.search).get("setup") || "");
  const [setupEmailOne] = useState("ongouda.lionel.cherel@gmail.com");
  const [setupEmailTwo] = useState("cherel.elembe@facsciences-uy1.cm");
  const [setupPassword, setSetupPassword] = useState("");
  const [setupPasswordConfirm, setSetupPasswordConfirm] = useState("");
  const [setupError, setSetupError] = useState("");
  const [setupLoading, setSetupLoading] = useState(false);
  const [soundEnabled, setSoundEnabled] = useState(false);
  const day = dateKey(dayOffset, clock);
  const profileStorageKey = authEmail ? "myteck-sport-profile-v1:" + authEmail.toLowerCase() : "myteck-sport-profile-v1";

  useEffect(() => {
    try { setNotifications(JSON.parse(localStorage.getItem("myteck-sport-notifications-v1") || "[]") as SportNotification[]); } catch { setNotifications([]); }
    setSoundEnabled(localStorage.getItem("myteck-sport-sound-enabled") === "true");
    let connectivityTimer = 0;
    let connectivityConfirmTimer = 0;
    const update = () => {
      // iOS Safari can emit several online/offline events during a radio handoff.
      // Cancel BOTH pending samples: an older confirmation must not overwrite a
      // newer event and trigger unnecessary data reloads while a page is open.
      window.clearTimeout(connectivityTimer);
      window.clearTimeout(connectivityConfirmTimer);
      connectivityTimer = window.setTimeout(() => {
        const firstSample = navigator.onLine;
        connectivityConfirmTimer = window.setTimeout(() => {
          const connected = navigator.onLine;
          if (firstSample !== connected || onlineRef.current === connected) return;
          onlineRef.current = connected;
          setOnline(connected);
          if (connected) setReconnectNonce((value) => value + 1);
        }, 1200);
      }, 4500);
    };
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" }).then(async (registration) => {
        await navigator.serviceWorker.ready;
        // Do not force a service-worker update while a user is working in the app.
        // The browser will pick up the new worker on its normal update lifecycle.
        if (!("Notification" in window) || !("PushManager" in window)) {
          setPushState("Non pris en charge");
          return;
        }
        if (Notification.permission === "granted") {
          const subscription = await registration.pushManager.getSubscription().catch(() => null);
          if (subscription) {
            // Reconcile the browser's local subscription with D1 on every launch.
            // A local subscription alone does not mean the server can reach this device.
            const saved = await fetch("/api/push/subscribe", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(subscription.toJSON()),
              cache: "no-store"
            });
            if (!saved.ok) throw new Error("Enregistrement serveur indisponible");
            setPushState("Alertes activées");
          } else {
            setPushState("Réactiver les alertes");
          }
        } else if (Notification.permission === "denied") {
          setPushState("Autorisation refusée · Réglages");
        } else {
          setPushState("Activer les alertes");
        }
      }).catch((error) => {
        console.warn("Push registration reconciliation failed", error);
        setPushState("Réessayer l’activation");
      });
    }
    pruneExpiredSnapshots().catch(() => undefined);
    if ("storage" in navigator && navigator.storage.persist) navigator.storage.persist().catch(() => false);
    return () => {
      window.clearTimeout(connectivityTimer);
      window.clearTimeout(connectivityConfirmTimer);
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);

  // Update the calendar date once at local midnight; no minute-by-minute app rerenders.
  useEffect(() => {
    let timer = 0;
    const scheduleNextMidnight = () => {
      const now = new Date();
      const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1);
      timer = window.setTimeout(() => { setClock(Date.now()); scheduleNextMidnight(); }, Math.max(1000, next.getTime() - now.getTime()));
    };
    scheduleNextMidnight();
    return () => window.clearTimeout(timer);
  }, []);

  const refresh = async (force = false) => {
    if (!navigator.onLine || dayOffset < -2 || dayOffset > 7) return;
    const requestKey = active + "|" + day;
    const existing = refreshRequestRef.current;
    if (existing?.key === requestKey && !force) return;
    // Avoid repeating the same daily feed request after rapid route/connectivity
    // state changes. The visible refresh button still bypasses this cooldown.
    if (!force && Date.now() - (lastRefreshSuccessRef.current[requestKey] ?? 0) < 45000) return;
    if (existing) existing.controller.abort();
    const controller = new AbortController();
    refreshRequestRef.current = { key: requestKey, controller };
    const entries: Array<[string, string]> = active === "Tous" ? Object.entries(sportKeys) : [[active, sportKeys[active as Exclude<Sport, "Tous">]]];
    if (!entries.some(([, key]) => Boolean(items[key]))) setLoading(true);
    setMessage("");
    const updates: Record<string, { payload: MatchResponse; savedAt: number }> = {};
    let hadError = false;
    let allSucceeded = true;
    try {
      for (let offset = 0; offset < entries.length; offset += 4) {
        if (controller.signal.aborted) return;
        const batch = entries.slice(offset, offset + 4);
        await Promise.all(batch.map(async ([, key]) => {
          try {
            const response = await fetch("/api/matches?sport=" + key + "&date=" + day + (active === "Tous" ? "" : "&range=7") + (force ? "&refresh=1" : ""), { cache: "no-store", signal: controller.signal });
            if (!response.ok) throw new Error("Source indisponible");
            const payload = await response.json() as MatchResponse;
            if (controller.signal.aborted || refreshRequestRef.current?.controller !== controller) return;
            const hasFreshRecords = Boolean(payload.matches?.length || payload.events?.length || payload.data?.length);
            if (hasFreshRecords) {
              const savedAt = Date.now();
              await saveDaySnapshot(key, day, payload);
              updates[key] = { payload, savedAt };
            } else {
              const cached = await readDaySnapshot<Match>(key, day).catch(() => null);
              if (controller.signal.aborted || refreshRequestRef.current?.controller !== controller) return;
              if (cached) updates[key] = { payload: cached.payload as MatchResponse, savedAt: cached.savedAt };
              else updates[key] = { payload: { ...payload, notice: payload.notice || "Aucun événement récent n’est disponible pour le moment." }, savedAt: Date.now() };
            }
          } catch (error) {
            if (controller.signal.aborted || (error instanceof DOMException && error.name === "AbortError")) return;
            allSucceeded = false;
            const cached = await readDaySnapshot<Match>(key, day).catch(() => null);
            if (controller.signal.aborted || refreshRequestRef.current?.controller !== controller) return;
            if (cached) updates[key] = { payload: cached.payload as MatchResponse, savedAt: cached.savedAt };
            else hadError = true;
          }
        }));
      }
      if (!controller.signal.aborted && refreshRequestRef.current?.controller === controller) {
        if (Object.keys(updates).length) setItems(old => ({ ...old, ...updates }));
        if (allSucceeded) lastRefreshSuccessRef.current[requestKey] = Date.now();
        if (hadError) setMessage("Aucune copie locale récente pour une ou plusieurs disciplines. Connecte-toi pour les synchroniser.");
      }
    } finally {
      if (refreshRequestRef.current?.controller === controller) { refreshRequestRef.current = null; setLoading(false); }
    }
  };

  useEffect(() => () => { refreshRequestRef.current?.controller.abort(); }, []);


  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const entries: Array<[string, string]> = active === "Tous"
        ? Object.entries(sportKeys)
        : [[active, sportKeys[active as Exclude<Sport, "Tous">]]];
      const cachedItems: Record<string, { payload: MatchResponse; savedAt: number }> = {};
      for (const [, key] of entries) {
        const cached = await readDaySnapshot<Match>(key, day).catch(() => null);
        if (!cancelled && cached) cachedItems[key] = { payload: cached.payload as MatchResponse, savedAt: cached.savedAt };
      }
      if (!cancelled && Object.keys(cachedItems).length) setItems(old => ({ ...old, ...cachedItems }));
      if (!cancelled && navigator.onLine && dayOffset >= -2 && dayOffset <= 7) void refresh();
    };
    void load();
    return () => {
      cancelled = true;
      const current = refreshRequestRef.current;
      if (current?.key === active + "|" + day) { current.controller.abort(); refreshRequestRef.current = null; setLoading(false); }
    };
  }, [active, day, dayOffset, online]);


  useEffect(() => {
    if (!online) {
      setStandingsError("Les classements détaillés nécessitent une connexion. Les rencontres déjà enregistrées restent accessibles hors ligne.");
      setStandingsPayload(null);
      return;
    }
    let cancelled = false;
    const selected = competitions[competitionIndex];
    setStandingsLoading(true);
    setStandingsError("");
    fetch("/api/standings?sport=" + selected.sport + "&slug=" + selected.slug, { cache: "no-store" })
      .then(async (response) => {
        const payload = await response.json() as Record<string, unknown>;
        if (!response.ok) throw new Error(text(payload.error, "Classement indisponible."));
        return payload;
      })
      .then((payload) => { if (!cancelled) setStandingsPayload(payload); })
      .catch((error: unknown) => { if (!cancelled) setStandingsError(error instanceof Error ? error.message : "Classement indisponible."); })
      .finally(() => { if (!cancelled) setStandingsLoading(false); });
    return () => { cancelled = true; };
  }, [competitionIndex, online]);

  useEffect(() => {
    if (!["home","sport","picks","upcoming"].includes(activePage)) return;
    let cancelled = false;
    const applyRatings = (rows: Array<{sport:string;team:string;rating:number;matches:number}>) => {
      const next:Record<string,{rating:number;matches:number}>={};
      for(const row of rows) next[row.sport+"|"+teamIdentity(row.team)]={rating:row.rating,matches:row.matches};
      setModelRatings(next);
    };
    const restore = async () => {
      const rows = await listModelSnapshots("ratings").catch(() => []);
      const cached = rows.find(row => row.sport === "all");
      if (!cancelled && cached && Array.isArray(cached.payload)) applyRatings(cached.payload as Array<{sport:string;team:string;rating:number;matches:number}>);
    };
    if (!online) { void restore(); return () => { cancelled = true; }; }
    fetch("/api/intelligence/ratings", { cache: "no-store" }).then(async response => response.ok ? await response.json() as {ratings?:Array<{sport:string;team:string;rating:number;matches:number}>} : null)
      .then(payload => { if(cancelled||!Array.isArray(payload?.ratings)) return; applyRatings(payload.ratings); void saveModelSnapshot("ratings","all",payload.ratings).catch(error=>console.warn("Model ratings archive unavailable",error)); })
      .catch(()=>{ if(!cancelled) void restore(); });
    return()=>{cancelled=true;};
  }, [activePage, online]);

  useEffect(() => {
    if (activePage !== "stats") return;
    let cancelled = false;
    const restoreLocal = async (notice: string) => {
      const rows = await listModelSnapshots("history").catch(() => []);
      const cached = rows.find(row => row.sport === historySport);
      if (!cached || cancelled) return false;
      const payload = cached.payload as {matches?:typeof historyMatches;provider?:string;from?:string;to?:string;requestedDays?:number;coverageDays?:number};
      setHistoryMatches(payload.matches ?? []); setHistoryProvider(payload.provider ?? "Archive locale");
      setHistoryCoverage({from:payload.from??"",to:payload.to??"",requestedDays:payload.requestedDays??90,coverageDays:payload.coverageDays??0});
      setHistoryError(notice + " · copie locale du " + new Date(cached.savedAt).toLocaleString("fr-FR") + ".");
      return true;
    };
    const load = async () => {
      setHistoryLoading(true); setHistoryError("");
      if (!online) {
        const restored = await restoreLocal("Mode hors ligne");
        if (!restored && !cancelled) setHistoryError("Aucun historique de cette discipline n’a encore été enregistré sur cet appareil.");
        if (!cancelled) setHistoryLoading(false);
        return;
      }
      try {
        const response = await fetch("/api/stats/history?sport=" + encodeURIComponent(historySport) + "&days=90", {cache:"no-store"});
        const payload = await response.json() as {matches?:typeof historyMatches;provider?:string;from?:string;to?:string;requestedDays?:number;coverageDays?:number;error?:string};
        if (!response.ok) throw new Error(payload.error || "Historique indisponible.");
        if (cancelled) return;
        setHistoryMatches(payload.matches ?? []); setHistoryProvider(payload.provider ?? "");
        setHistoryCoverage({from:payload.from??"",to:payload.to??"",requestedDays:payload.requestedDays??90,coverageDays:payload.coverageDays??0});
        void saveModelSnapshot("history",historySport,payload).catch(error=>console.warn("Historical statistics archive unavailable",error));
      } catch (error) {
        const restored = await restoreLocal("D1 ou la source distante indisponible");
        if (!restored && !cancelled) { setHistoryMatches([]); setHistoryError(error instanceof Error ? error.message : "Historique indisponible."); }
      } finally { if (!cancelled) setHistoryLoading(false); }
    };
    void load();
    return () => { cancelled = true; };
  }, [activePage, historySport, online]);

  useEffect(() => {
    if (activePage !== "stats") return;
    let cancelled = false;
    setHistoryCompetition("all");
    setHistoryTeam("all");
    setHistoryCompetitionsLoading(true);
    fetch("/api/picks/competitions?sport=" + encodeURIComponent(historySport), { cache: "no-store" })
      .then(async response => {
        const payload = await response.json() as {competitions?:Array<{id:string;name:string;country:string|null;fixtureCount:number}>};
        if (!response.ok) throw new Error("Répertoire des championnats indisponible");
        if (!cancelled) setHistoryCompetitions(payload.competitions ?? []);
      })
      .catch(() => { if (!cancelled) setHistoryCompetitions([]); })
      .finally(() => { if (!cancelled) setHistoryCompetitionsLoading(false); });
    return () => { cancelled = true; };
  }, [activePage, historySport, online]);

  useEffect(() => {
    if (activePage !== "ai-center" || aiCenterTab !== "stats") return;
    let cancelled = false;
    const restoreLocal = async (notice: string) => {
      const rows = await listModelSnapshots("statistics").catch(() => []);
      const cached = rows.find(row => row.sport === aiCenterSport);
      if (!cached || cancelled) return false;
      setMModelInsights(cached.payload as MModelInsights);
      setMModelInsightsError(notice + " · données locales du " + new Date(cached.savedAt).toLocaleString("fr-FR") + ".");
      return true;
    };
    const load = async () => {
      setMModelInsightsLoading(true); setMModelInsightsError("");
      if (!online) {
        const restored = await restoreLocal("Mode hors ligne");
        if (!restored && !cancelled) setMModelInsightsError("Aucune statistique IA enregistrée localement pour cette discipline.");
        if (!cancelled) setMModelInsightsLoading(false);
        return;
      }
      try {
        const response = await fetch("/api/intelligence/insights?sport=" + encodeURIComponent(aiCenterSport), { cache: "no-store" });
        const payload = await response.json() as MModelInsights & {error?:string};
        if (!response.ok) throw new Error(payload.error || "Statistiques du modèle indisponibles.");
        if (cancelled) return;
        setMModelInsights(payload);
        void saveModelSnapshot("statistics",aiCenterSport,payload).catch(error=>console.warn("Statistics archive unavailable",error));
      } catch (error) {
        const restored = await restoreLocal("D1 ou le service IA indisponible");
        if (!restored && !cancelled) setMModelInsightsError(error instanceof Error ? error.message : "Statistiques du modèle indisponibles.");
      } finally { if (!cancelled) setMModelInsightsLoading(false); }
    };
    void load();
    return () => { cancelled = true; };
  }, [activePage, aiCenterTab, aiCenterSport, online]);

  useEffect(() => {
    if (activePage !== "ai-center" && activePage !== "bilan") return;
    let cancelled = false;
    const view = activePage === "bilan" ? "history" : aiCenterTab === "picks" ? "picks" : "stats";
    const snapshotKind = view === "history" ? "bilan" : view === "picks" ? "predictions" : "overview";
    const restoreLocal = async (notice: string) => {
      const rows = await listModelSnapshots(snapshotKind).catch(() => []);
      const cached = rows.find(row => row.sport === aiCenterSport);
      if (!cached || cancelled) return false;
      if (view === "history") setAiCenterHistory(Array.isArray(cached.payload) ? cached.payload as typeof aiCenterHistory : []);
      else if (view === "stats") setAiCenterStats(cached.payload as typeof aiCenterStats);
      else setAiCenterPicks(Array.isArray(cached.payload) ? cached.payload as typeof aiCenterPicks : []);
      setAiCenterError(notice + " · copie locale du " + new Date(cached.savedAt).toLocaleString("fr-FR") + ".");
      return true;
    };
    const load = async () => {
      setAiCenterLoading(true); setAiCenterError("");
      if (!online) {
        const restored = await restoreLocal("Mode hors ligne");
        if (!restored && !cancelled) setAiCenterError("Aucun résultat de ce modèle n’est encore enregistré sur cet appareil.");
        if (!cancelled) setAiCenterLoading(false);
        return;
      }
      try {
        let generationFailure = "";
        if (view === "picks") {
          // M Predictions reads its durable list from Neon. Generate the selected
          // sport first so the active model is invoked and current picks are mirrored.
          const generationSports = aiCenterSport === "all"
            ? SPORT_CATALOG.filter(sport => getSportModelProfile(sport.slug)).map(sport => sport.slug)
            : [aiCenterSport];
          for (const generationSport of generationSports) {
            try {
              const generationResponse = await fetch("/api/picks?sport=" + encodeURIComponent(generationSport) + "&league=all", {cache:"no-store"});
              const generationPayload = await generationResponse.json() as {error?:string;coverage?:{fixtures?:number;predicted?:number}};
              if (!generationResponse.ok) {
                generationFailure ||= generationPayload.error || "Le calcul des pronostics " + generationSport + " a échoué.";
              } else if ((generationPayload.coverage?.fixtures ?? 0) > 0 && (generationPayload.coverage?.predicted ?? 0) === 0) {
                generationFailure ||= "Le moteur " + generationSport + " n’a produit aucun pronostic malgré des rencontres disponibles.";
              }
            } catch (error) {
              generationFailure ||= error instanceof Error ? error.message : "Le calcul des pronostics " + generationSport + " est indisponible.";
            }
          }
        }
        const response = await fetch("/api/ai-predictions?view=" + view + "&sport=" + encodeURIComponent(aiCenterSport) + (view === "history" ? "&refresh=1" : ""), {cache:"no-store"});
        const payload = await response.json() as {total?:number;upcoming?:number;bySport?:Array<{sport:string;total:number;upcoming:number}>;predictions?:typeof aiCenterPicks;history?:typeof aiCenterHistory;note?:string;error?:string};
        if (!response.ok) throw new Error(payload.error || "Données sportives indisponibles.");
        if (cancelled) return;
        if (view === "history") {
          const rows = payload.history ?? []; setAiCenterHistory(rows);
          void saveModelSnapshot("bilan",aiCenterSport,rows).catch(error=>console.warn("Prediction history archive unavailable",error));
        } else if (view === "stats") {
          const overview = {total:payload.total ?? 0,upcoming:payload.upcoming ?? 0,bySport:payload.bySport ?? [],note:payload.note ?? ""};
          setAiCenterStats(overview);
          void saveModelSnapshot("overview",aiCenterSport,overview).catch(error=>console.warn("Model overview archive unavailable",error));
        } else {
          const rows = payload.predictions ?? [];
          if (rows.length === 0 && generationFailure) throw new Error(generationFailure);
          setAiCenterPicks(rows);
          void saveModelSnapshot("predictions",aiCenterSport,rows).catch(error=>console.warn("Model predictions archive unavailable",error));
        }
      } catch (error) {
        const restored = await restoreLocal("D1 ou le service IA indisponible");
        if (!restored && !cancelled) setAiCenterError(error instanceof Error ? error.message : "Données sportives indisponibles.");
      } finally { if (!cancelled) setAiCenterLoading(false); }
    };
    void load();
    return () => { cancelled = true; };
  }, [activePage, aiCenterTab, aiCenterSport, online]);

  useEffect(() => {
    const shouldRefreshHistory = activePage === "bilan";
    const shouldRefreshInsights = activePage === "ai-center" && aiCenterTab === "stats";
    if ((!shouldRefreshHistory && !shouldRefreshInsights) || !online || authStatus !== "authenticated") return;
    let cancelled = false;
    const refreshVisibleMetrics = async () => {
      try {
        if (shouldRefreshHistory) {
          const response = await fetch("/api/ai-predictions?view=history&sport=" + encodeURIComponent(aiCenterSport), { cache: "no-store" });
          const payload = await response.json() as { history?: typeof aiCenterHistory; error?: string };
          if (!response.ok) throw new Error(payload.error || "Historique momentanément indisponible.");
          if (cancelled || !Array.isArray(payload.history)) return;
          setAiCenterHistory(payload.history);
          void saveModelSnapshot("bilan", aiCenterSport, payload.history).catch(error => console.warn("Prediction history archive unavailable", error));
        }
        if (shouldRefreshInsights) {
          const response = await fetch("/api/intelligence/insights?sport=" + encodeURIComponent(aiCenterSport) + "&refresh=1", { cache: "no-store" });
          const payload = await response.json() as MModelInsights & { error?: string };
          if (!response.ok) throw new Error(payload.error || "Statistiques momentanément indisponibles.");
          if (cancelled) return;
          setMModelInsights(payload);
          void saveModelSnapshot("statistics", aiCenterSport, payload).catch(error => console.warn("Statistics archive unavailable", error));
        }
      } catch (error) {
        if (!cancelled) console.warn("Automatic M Sports performance refresh deferred", error);
      }
    };
    const timer = window.setInterval(() => void refreshVisibleMetrics(), 5 * 60 * 1000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [activePage, aiCenterTab, aiCenterSport, online, authStatus]);

  useEffect(() => {
    let cancelled = false;
    const restore = async () => {
      const rows = await listModelSnapshots("model-status").catch(() => []);
      const cached = rows.find(row => row.sport === (activePage === "bilan" ? aiCenterSport : "all"));
      if (!cancelled && cached) setMSportsStatus(cached.payload as NonNullable<typeof mSportsStatus>);
    };
    if (!online) { void restore(); return () => { cancelled = true; }; }
    if (authStatus !== "authenticated") return () => { cancelled = true; };
    fetch("/api/intelligence/status" + (activePage === "bilan" ? "?sport=" + encodeURIComponent(aiCenterSport) : ""), { cache: "no-store" })
      .then(async response => {
        const payload = await response.json() as NonNullable<typeof mSportsStatus> & {error?:string};
        if (!response.ok) throw new Error(payload.error || "État du moteur indisponible.");
        if (!cancelled) {
          setMSportsStatus(payload);
          void saveModelSnapshot("model-status",activePage === "bilan" ? aiCenterSport : "all",payload).catch(error=>console.warn("Model status archive unavailable",error));
        }
      })
      .catch(() => { if (!cancelled) void restore(); });
    return () => { cancelled = true; };
  }, [activePage, aiCenterSport, online, authStatus]);

  useEffect(() => {
    if (activePage !== "analysis") return;
    if (!DAILY_AI_SPORTS.has(analysisSport)) {
      setDailyAnalysis(null);
      setDailyAnalysisError("Les analyses automatiques ne sont pas encore disponibles pour cette discipline. M Hello peut répondre aux questions générales sur le sport.");
      return;
    }
    let cancelled = false;
    const restoreLocal = async (notice: string) => {
      const rows = await listModelSnapshots("analysis").catch(() => []);
      const cached = rows.find(row => row.sport === analysisSport);
      if (!cached || cancelled) return false;
      setDailyAnalysis(cached.payload as NonNullable<typeof dailyAnalysis>);
      setDailyAnalysisError(notice + " · analyse locale du " + new Date(cached.savedAt).toLocaleString("fr-FR") + ".");
      return true;
    };
    const load = async () => {
      setDailyAnalysisLoading(true); setDailyAnalysisError("");
      if (!online) {
        const restored = await restoreLocal("Mode hors ligne");
        if (!restored && !cancelled) setDailyAnalysisError("Aucune analyse M Sports n’a encore été enregistrée localement pour cette discipline.");
        if (!cancelled) setDailyAnalysisLoading(false);
        return;
      }
      try {
        const response = await fetch("/api/analyses?sport=" + analysisSport + "&date=" + dateKey(0), { cache: "no-store" });
        const payload = await response.json() as { analyses?: Array<{ date: string; sport: string; provider: string; matchCount: number; analysis: string; generatedAt: string }>; error?: string };
        if (!response.ok) throw new Error(payload.error || "Analyse quotidienne indisponible.");
        if (cancelled) return;
        const generated=payload.analyses?.[0] ?? null; setDailyAnalysis(generated);
        if(generated) void saveModelSnapshot("analysis",generated.sport,generated).catch(error=>console.warn("Analysis archive unavailable",error));
      } catch (error) {
        const restored = await restoreLocal("D1 ou le service d’analyse indisponible");
        if (!restored && !cancelled) setDailyAnalysisError(error instanceof Error ? error.message : "Analyse quotidienne indisponible.");
      } finally { if (!cancelled) setDailyAnalysisLoading(false); }
    };
    void load();
    return () => { cancelled = true; };
  }, [activePage, analysisSport, online]);

  useEffect(() => {
    const standalone = window.matchMedia("(display-mode: standalone)").matches || Boolean((navigator as Navigator & { standalone?: boolean }).standalone);
    setIsInstalled(standalone);
    const onInstallPrompt = (event: Event) => {
      event.preventDefault();
      setInstallPrompt(event as InstallPromptEvent);
    };
    const onInstalled = () => { setIsInstalled(true); setInstallPrompt(null); setInstallHelpOpen(false); };
    window.addEventListener("beforeinstallprompt", onInstallPrompt);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", onInstallPrompt);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);

  useEffect(() => {
    const syncHashRoute = () => {
      const params = new URLSearchParams(window.location.search);
      const page = params.get("page");
      const sport = params.get("sport");
      if (page === "picks") { setActivePage("picks"); if (sport && SPORT_CATALOG.some((item) => item.slug === sport)) setPicksSport(sport); } else if (page === "selections") { setActivePage("selections"); if (sport && SPORT_CATALOG.some((item) => item.slug === sport)) setPicksSport(sport); } else if (page === "pronostic-ia") { setActivePage("pronostic-ia"); if (sport && SPORT_CATALOG.some((item) => item.slug === sport)) setPicksSport(sport); } else if (page === "stats") { setActivePage("stats"); if (sport && SPORT_CATALOG.some((item) => item.slug === sport)) setHistorySport(sport); const teamA = params.get("teamA"); const teamB = params.get("teamB"); if (teamA) setCompareTeamA(teamA); if (teamB) setCompareTeamB(teamB); } else if (page === "profile") { setActivePage("profile"); } else if (page === "news") {
        setActivePage("news");
        const query = params.get("q");
        if (query) { setNewsQuery(query); setNewsSearchTerm(query); }
      } else if (page === "analysis") {
        setActivePage("analysis");
        if (sport && SPORT_CATALOG.some((item) => item.slug === sport)) setAnalysisSport(sport);
      } else if (page && ["home","catalog","upcoming","ai-center","bilan","laboratory","dialogue","downloads"].includes(page)) {
        setActivePage(page as typeof activePage);
      } else if (sport && SPORT_CATALOG.some((item) => item.slug === sport)) {
        const selected = SPORT_CATALOG.find((item) => item.slug === sport)!;
        setSelectedCatalogSport(sport);
        setActive(selected.name as Sport);
        setActivePage("sport");
      } else if (window.location.hash === "#news") setActivePage("news");
      else if (window.location.hash === "#scores") setActivePage("home");
    };
    syncHashRoute();
    window.addEventListener("hashchange", syncHashRoute);
    window.addEventListener("popstate", syncHashRoute);
    return () => { window.removeEventListener("hashchange", syncHashRoute); window.removeEventListener("popstate", syncHashRoute); };
  }, []);

  useEffect(() => {
    if (activePage !== "upcoming" || !online) return;
    let cancelled = false;
    const load = async () => {
      setUpcomingLoading(true);
      setUpcomingError("");
      try {
        const from = dateKey(0);
        const to = dateKey(6);
        const response = await fetch("/api/upcoming?from=" + from + "&to=" + to + "&sport=all", { cache: "no-store" });
        const payload = await response.json() as { matches?: Array<Match & { sport?: string }>; error?: string };
        if (!response.ok) throw new Error(payload.error || "Agenda sportive indisponible.");
        if (cancelled) return;
        const results = (payload.matches || []).filter((match) => isUpcomingFixture(match)).map((match) => ({
          match,
          sport: match.sport || "football",
        }));
        setUpcomingMatches(results.sort((a, b) => Date.parse(upcomingKickoff(b.match)) - Date.parse(upcomingKickoff(a.match))));
        if (!results.length) {
          setUpcomingError("Aucune rencontre confirmée n’est disponible pour cette période. Réessaie ultérieurement ou consulte une autre discipline.");
        }
      } catch (error) {
        if (!cancelled) {
          setUpcomingError(error instanceof Error ? error.message : "Agenda sportive indisponible. Les dernières rencontres chargées restent affichées.");
        }
      } finally {
        if (!cancelled) setUpcomingLoading(false);
      }
    };
    void load();
    return () => { cancelled = true; };
  }, [activePage, online]);
  useEffect(() => {
    if (activePage !== "upcoming" || !online) return;
    const footballRows = upcomingMatches.filter(item => item.sport === "football").map(item => {
      const teams = matchTeams(item.match);
      const kickoff = upcomingKickoff(item.match);
      return { id: footballPredictionKey(teams.home, teams.away, kickoff), home: teams.home, away: teams.away, kickoff };
    }).filter(row => row.home !== "Équipe à confirmer" && row.away !== "Équipe à confirmer" && Number.isFinite(Date.parse(row.kickoff)));
    if (!footballRows.length) return;
    let cancelled = false;
    const load = async () => {
      for (let offset = 0; offset < footballRows.length; offset += 10) {
        if (cancelled) return;
        const batch = footballRows.slice(offset, offset + 10);
        try {
          const response = await fetch("/api/intelligence/football-predictions", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ matches: batch.map(row => ({ id: row.id, home: row.home, away: row.away, kickoff: row.kickoff })) }),
            cache: "no-store"
          });
          const payload = await response.json() as { predictions?: Array<{ id:string; prediction?: FootballPrediction }> };
          if (!response.ok || cancelled) continue;
          setFootballPredictions(previous => {
            const next = { ...previous };
            for (const row of payload.predictions ?? []) if (row.prediction) next[row.id] = row.prediction;
            return next;
          });
        } catch (error) {
          if (!cancelled) console.warn("Avenir CatBoost batch prediction unavailable", error);
        }
      }
    };
    void load();
    return () => { cancelled = true; };
  }, [activePage, online, upcomingMatches]);

  useEffect(() => {
    if (activePage !== "news" || !online) return;
    let cancelled = false;
    setNewsLoading(true);
    setNewsError("");
    setNewsNotice("");
    fetch("/api/news?q=" + encodeURIComponent(newsSearchTerm), { cache: "no-store" })
      .then(async (response) => {
        const payload = await response.json() as { articles?: NewsArticle[]; error?: string; notice?: string; provider?: string };
        if (!response.ok) throw new Error(payload.error || "Actualités indisponibles.");
        return payload;
      })
      .then((payload) => {
        if (cancelled) return;
        setNewsArticles(payload.articles ?? []);
        setNewsNotice(payload.notice || "");
        setNewsProvider(payload.provider || "");
      })
      .catch((error: unknown) => { if (!cancelled) { setNewsArticles([]); setNewsError(error instanceof Error ? error.message : "Actualités indisponibles."); } })
      .finally(() => { if (!cancelled) setNewsLoading(false); });
    return () => { cancelled = true; };
  }, [activePage, newsSearchTerm, online]);

  useEffect(() => {
    if (activePage !== "picks" && activePage !== "selections" && activePage !== "pronostic-ia" || !online) return;
    let cancelled = false;
    setPicksCompetitionsLoading(true);
    fetch("/api/picks/competitions?sport=" + encodeURIComponent(picksSport), { cache: "no-store" })
      .then(async response => { const payload = await response.json() as {competitions?:typeof picksCompetitions;error?:string}; if (!response.ok) throw new Error(payload.error || "Compétitions indisponibles."); return payload; })
      .then(payload => { if (!cancelled) setPicksCompetitions(payload.competitions ?? []); })
      .catch(() => { if (!cancelled) setPicksCompetitions([]); })
      .finally(() => { if (!cancelled) setPicksCompetitionsLoading(false); });
    return () => { cancelled = true; };
  }, [activePage, picksSport, online]);



  useEffect(() => {
    let cancelled = false;
    const restoreLocalAccess = async () => {
      const localEmail = await findOfflineAccessGrantEmail(readOfflineSession()) || await findOfflineCredentialEmail(readOfflineSession());
      if (cancelled) return Boolean(localEmail);
      if (localEmail) {
        setAuthEmail(localEmail);
        setAuthStatus("offline-authenticated");
        setLoginError(navigator.onLine
          ? "Session locale conservée. Vérification du serveur en arrière-plan."
          : "Mode hors ligne : accès local autorisé. Les vérifications serveur reprendront automatiquement au retour d’Internet.");
        return true;
      }
      return false;
    };

    // Avoid waiting for a network timeout when the device is already offline.
    if (!navigator.onLine) {
      void restoreLocalAccess().then((restored) => {
        if (!cancelled && !restored) {
          setAuthStatus("anonymous");
          setLoginError("Aucune session locale vérifiée sur cet appareil. Une première connexion en ligne est nécessaire pour préparer l’accès hors ligne.");
        }
      });
      return () => { cancelled = true; };
    }

    fetch("/api/auth/session", { cache: "no-store" })
      .then(async response => {
        const payload = await response.json() as { authenticated?: boolean; configured?: boolean; email?: string };
        if (!response.ok) throw new Error("Auth status unavailable");
        if (cancelled) return;
        if (payload.authenticated) {
          const acceptedEmail = (payload.email || "").trim().toLowerCase();
          if (acceptedEmail) {
            saveOfflineSession(acceptedEmail);
            setAuthEmail(acceptedEmail);
            setAuthStatus("authenticated");
            setLoginError("");
            void refreshOfflineAccessGrant(acceptedEmail);
            return;
          }
        }
        const restored = await restoreLocalAccess();
        if (!restored && !cancelled) {
          setAuthStatus(payload.configured ? "anonymous" : "unconfigured");
          setLoginError("");
        }
      })
      .catch(async () => {
        if (cancelled) return;
        const restored = await restoreLocalAccess();
        if (!restored && !cancelled) {
          setAuthStatus(navigator.onLine ? "unavailable" : "anonymous");
          if (!navigator.onLine) setLoginError("Aucune session locale vérifiée. Connecte-toi une première fois en ligne pour activer l’accès hors ligne.");
        }
      });
    return () => { cancelled = true; };
  }, [authRetry, reconnectNonce]);

  // Quietly re-check the server session after connectivity returns. A failed
  // remote check never closes the locally authenticated workspace.
  useEffect(() => {
    if (authStatus !== "offline-authenticated" || !online || !authEmail) return;
    let cancelled = false;
    const verifyRemoteSession = async () => {
      try {
        const response = await fetch("/api/auth/session", { cache: "no-store" });
        if (!response.ok) return;
        const payload = await response.json() as { authenticated?: boolean; email?: string };
        const remoteEmail = (payload.email || "").trim().toLowerCase();
        if (!cancelled && payload.authenticated && remoteEmail === authEmail.trim().toLowerCase()) {
          saveOfflineSession(remoteEmail);
          await refreshOfflineAccessGrant(remoteEmail);
          setAuthStatus("authenticated");
          setLoginError("");
        }
      } catch { /* Keep local access and retry quietly. */ }
    };
    void verifyRemoteSession();
    return () => { cancelled = true; };
  }, [authStatus, authEmail, online, reconnectNonce]);

  useEffect(() => {
    if (authStatus === "loading" || authStatus === "anonymous" || authStatus === "unavailable") return;
    try {
      const saved = localStorage.getItem(profileStorageKey);
      if (saved) setProfile((current) => ({ ...current, ...JSON.parse(saved) }));
      else setProfile({ fullName: "", bio: "", city: "", phone: "", betPowerPhone: "", favoriteSports: "Football" });
    } catch { /* keep empty local profile */ }
  }, [authEmail, authStatus]);

  useEffect(() => {
    if (activePage !== "picks" && activePage !== "selections" && activePage !== "pronostic-ia") return;
    // Opening a bookmaker sheet from another prediction page changes the
    // active route, but must not trigger a second full prediction fetch.
    if (skipNextPicksLoadRef.current || bookmakerDetailMatch) {
      skipNextPicksLoadRef.current = false;
      return;
    }
    let cancelled = false;
    const cacheKey = getPicksCacheKey(picksSport,picksLeague);
    const recentlyLoadedAt = picksLastSuccessRef.current[cacheKey] || 0;
    const restoreCachedPicks = (): string | null => {
      try {
        const raw = localStorage.getItem(cacheKey);
        if (!raw) return null;
        const cached = JSON.parse(raw) as { picks?: typeof picks; watchlist?: typeof picksWatchlist; marketMatches?:typeof marketMatches; oddsCoverage?:typeof oddsCoverage; savedAt?: string };
        if (Array.isArray(cached.picks)) { const currentPicks = currentModelPicks(picksSport,cached.picks); setPicks(currentPicks); void archivePredictions(picksSport,picksLeague,currentPicks,cached.watchlist ?? [],aiTicketPeriod).catch(error=>console.warn("Local prediction archive migration unavailable",error)); }
        if (Array.isArray(cached.watchlist)) setPicksWatchlist(cached.watchlist);
        if (Array.isArray(cached.marketMatches)) setMarketMatches(cached.marketMatches);
        if (cached.oddsCoverage) setOddsCoverage(cached.oddsCoverage);
        return cached.savedAt ?? null;
      } catch { return null; }
    };
    if (online && recentlyLoadedAt && Date.now() - recentlyLoadedAt < 45_000) {
      // Navigation back to this page is not a reason to reload a fresh result set.
      // The explicit Actualiser button remains available for an immediate refresh.
      restoreCachedPicks();
      setPicksLoading(false);
      setPicksError("");
      return () => { cancelled = true; };
    }
    if (!online) {
      // Keep the last verified fixture catalogue and bookmaker coverage visible
      // during temporary iOS network changes; reconnecting must not blank the page.
      setPicksLoading(false);
      const savedAt = restoreCachedPicks();
      if (savedAt) {
        setPicksError("Connexion indisponible : dernières données enregistrées le " + new Date(savedAt).toLocaleString("fr-FR") + ". Elles peuvent être périmées.");
      } else {
        void readArchivedPredictions(picksSport,picksLeague,aiTicketPeriod).then(archive=>{
          if (!archive) { if (!cancelled) setPicksError("Connexion indisponible. Aucun pronostic vérifié n'a encore été enregistré sur cet appareil."); return; }
          if (!cancelled) { setPicks(currentModelPicks(picksSport,archive.picks as typeof picks)); setPicksWatchlist([]); setPicksError("Mode hors ligne · archive locale du "+new Date(archive.savedAt).toLocaleString("fr-FR")+"."); }
        }).catch(()=>{ if (!cancelled) setPicksError("Connexion indisponible. L’archive locale n’a pas pu être lue."); });
      }
      return () => { cancelled = true; };
    }
    let firstLoad = true;
    let requestInFlight = false;
    const loadPicks = async () => {
      if (cancelled || requestInFlight) return;
      requestInFlight = true;
      if (firstLoad) {
        let restoredCache = false;
        if (picksCacheKeyRef.current !== cacheKey) {
          const savedAt = restoreCachedPicks();
          restoredCache = Boolean(savedAt);
          if (!savedAt) { setPicks([]); setPicksWatchlist([]); setMarketMatches([]); setOddsCoverage(null); }
          setMarketMatchesPage(0);
          picksCacheKeyRef.current = cacheKey;
        }
        setPicksLoading(!restoredCache && picks.length === 0 && marketMatches.length === 0);
        setPicksError("");
      }
      try {
        let sharedRequest = picksInFlightRef.current[cacheKey];
        if (!sharedRequest) {
          sharedRequest = fetch("/api/picks?sport=" + encodeURIComponent(picksSport) + "&league=" + encodeURIComponent(picksLeague), { cache: "no-store" })
            .then(async response => {
              const payload = await response.json() as { picks?: typeof picks; watchlist?: typeof picksWatchlist; marketMatches?:typeof marketMatches; oddsCoverage?:typeof oddsCoverage; error?: string; stale?: boolean; updatedAt?: string };
              if (!response.ok) throw new Error(payload.error || "Pronostics indisponibles.");
              return payload;
            })
            .finally(() => {
              if (picksInFlightRef.current[cacheKey] === sharedRequest) delete picksInFlightRef.current[cacheKey];
            });
          picksInFlightRef.current[cacheKey] = sharedRequest;
        }
        const payload = await sharedRequest;
        if (cancelled) return;
        const nextPicks = currentModelPicks(picksSport,payload.picks ?? []);
        const nextWatchlist = payload.watchlist ?? [];
        const nextMarketMatches = payload.marketMatches ?? [];
        const next = { picks: nextPicks, watchlist: nextWatchlist, marketMatches:nextMarketMatches, oddsCoverage:payload.oddsCoverage??null, savedAt: payload.stale && payload.updatedAt ? payload.updatedAt : new Date().toISOString() };
        setPicks(nextPicks);
        setPicksWatchlist(nextWatchlist);
        setMarketMatches(nextMarketMatches);
        setOddsCoverage(payload.oddsCoverage??null);
        setPicksError(payload.stale ? "Mode secours : dernières données du " + new Date(payload.updatedAt || next.savedAt).toLocaleString("fr-FR") + " ; elles peuvent être périmées." : "");
        picksLastSuccessRef.current[cacheKey] = Date.now();
        // Keep the current odds page stable after data refreshes; reset only when filters change.
        try { localStorage.setItem(cacheKey, JSON.stringify(next)); } catch { /* storage may be full or disabled */ }
        void archivePredictions(picksSport, picksLeague, nextPicks, nextWatchlist, aiTicketPeriod).catch(error=>console.warn("Local prediction archive unavailable",error));

        // Establish a quiet baseline on first use, then notify only for genuinely new model picks.
        if (activePage === "pronostic-ia") {
          const knownKey = "myteck-sport:known-ai-picks:v1:" + picksSport;
          const currentIds = nextPicks.map(pick => [picksSport, pick.game, pick.gameTimeUtc || "", pick.market, pick.selection].join("|"));
          let known: string[] | null = null;
          try {
            const rawKnown = localStorage.getItem(knownKey);
            known = rawKnown === null ? null : JSON.parse(rawKnown) as string[];
            if (known !== null && !Array.isArray(known)) known = null;
          } catch { known = null; }
          if (known === null) {
            try { localStorage.setItem(knownKey, JSON.stringify(currentIds)); } catch { /* local storage may be unavailable */ }
          } else {
            const knownSet = new Set(known);
            const freshPicks = nextPicks.filter(pick => !knownSet.has([picksSport, pick.game, pick.gameTimeUtc || "", pick.market, pick.selection].join("|")));
            if (freshPicks.length) {
              const sportName = SPORT_CATALOG.find(sport => sport.slug === picksSport)?.name || picksSport;
              const freshNotifications: SportNotification[] = freshPicks.map(pick => {
                const identity = [picksSport, pick.game, pick.gameTimeUtc || "", pick.market, pick.selection].join("|");
                return {
                  id: "ai-pick-" + encodeURIComponent(identity),
                  title: "Nouveau pronostic " + sportName,
                  message: "Un nouveau pronostic " + sportName + " est disponible ici.",
                  href: "/?page=pronostic-ia&sport=" + encodeURIComponent(picksSport) + "&period=week",
                  kind: "prediction",
                  createdAt: Date.now(),
                  read: false
                };
              });
              let savedNotifications: SportNotification[] = [];
              let deletedNotificationIds: string[] = [];
              try { savedNotifications = JSON.parse(localStorage.getItem("myteck-sport-notifications-v1") || "[]") as SportNotification[]; } catch { savedNotifications = []; }
              try { deletedNotificationIds = JSON.parse(localStorage.getItem("myteck-sport-notification-tombstones-v1") || "[]") as string[]; } catch { deletedNotificationIds = []; }
              savedNotifications = savedNotifications.filter(item => !deletedNotificationIds.includes(item.id));
              const byId = new Set(savedNotifications.map(item => item.id));
              const merged = [...freshNotifications.filter(item => !byId.has(item.id)), ...savedNotifications].slice(0, 60);
              try { localStorage.setItem("myteck-sport-notifications-v1", JSON.stringify(merged)); } catch { /* keep in-memory notifications */ }
              setNotifications(merged);
              if (freshNotifications.length) {
                const newest = freshNotifications[0];
                setToast(newest);
                if (localStorage.getItem("myteck-sport-sound-enabled") === "true") playSportNotificationSound();
                window.setTimeout(() => setToast(current => current?.id === newest.id ? null : current), 6500);
              }
            }
            try { localStorage.setItem(knownKey, JSON.stringify([...new Set([...known, ...currentIds])].slice(-1000))); } catch { /* local storage may be unavailable */ }
          }
        }
      } catch (error) {
        if (cancelled) return;
        if (firstLoad) {
          const savedAt = restoreCachedPicks();
          if (!savedAt) {
            const archive = await readArchivedPredictions(picksSport,picksLeague,aiTicketPeriod).catch(() => null);
            if (archive && !cancelled) {
              setPicks(currentModelPicks(picksSport,archive.picks as typeof picks)); setPicksWatchlist([]);
              setPicksError("D1 indisponible · copie locale du " + new Date(archive.savedAt).toLocaleString("fr-FR") + " ; vérifie la date des rencontres.");
              return;
            }
          }
          setPicksError(savedAt
            ? (error instanceof Error ? error.message : "Pronostics indisponibles.") + " Dernières données enregistrées le " + new Date(savedAt).toLocaleString("fr-FR") + " ; elles peuvent être périmées."
            : error instanceof Error ? error.message : "Pronostics indisponibles.");
        }
      } finally {
        firstLoad = false;
        requestInFlight = false;
        if (!cancelled) setPicksLoading(false);
      }
    };
    void loadPicks();
    // Keep prediction lists stable while users inspect bookmaker markets. Refresh is user-driven.
    return () => { cancelled = true; };
  }, [activePage, picksSport, picksLeague, online]);

  const standingsRows = useMemo(() => findRows(standingsPayload), [standingsPayload]);

  useEffect(() => {
    const selected = competitions[competitionIndex];
    if (!online || selected.sport !== "football") {
      setScorersPayload(null);
      setScorersError(selected.sport === "football" ? "Les buteurs détaillés nécessitent une connexion." : "Le classement des buteurs est actuellement disponible pour les compétitions de football.");
      return;
    }
    let cancelled = false;
    setScorersLoading(true);
    setScorersError("");
    fetch("/api/topscorers?sport=football&slug=" + selected.slug + "&limit=10&stat=goals", { cache: "no-store" })
      .then(async (response) => {
        const payload = await response.json() as Record<string, unknown>;
        if (!response.ok) throw new Error(text(payload.error, "Buteurs indisponibles."));
        return payload;
      })
      .then((payload) => { if (!cancelled) setScorersPayload(payload); })
      .catch((error: unknown) => { if (!cancelled) setScorersError(error instanceof Error ? error.message : "Buteurs indisponibles."); })
      .finally(() => { if (!cancelled) setScorersLoading(false); });
    return () => { cancelled = true; };
  }, [competitionIndex, online]);

  const scorerRows = useMemo(() => findRows(scorersPayload), [scorersPayload]);

  useEffect(() => {
    if (!online) { notificationSyncStartedRef.current = false; return; }
    if (notificationSyncStartedRef.current && !notificationsOpen) return;
    notificationSyncStartedRef.current = true;
    let cancelled = false;
    const syncNotifications = async () => {
      try {
        const response = await fetch("/api/notifications", { cache: "no-store" });
        if (!response.ok) return;
        const payload = await response.json() as { notifications?: Array<{ id: string; sport: string; kind: string; title: string; message: string; href: string; createdAt: string }> };
        if (cancelled || !Array.isArray(payload.notifications)) return;
        const clearBefore = Number(localStorage.getItem("myteck-sport-notification-clear-before-v1") || 0);
        const serverItems: SportNotification[] = payload.notifications.map((item) => ({
          id: item.id, title: item.title, message: item.message, href: item.href || "/#scores",
          kind: (item.kind === "goal" || item.kind === "live" || item.kind === "news" || item.kind === "analysis" || item.kind === "prediction" ? item.kind : "fixture") as SportNotification["kind"],
          createdAt: Date.parse(item.createdAt) || Date.now(), read: false
        })).filter(item => item.createdAt > clearBefore);
        let localItems: SportNotification[] = [];
        let deletedNotificationIds: string[] = [];
        try { localItems = JSON.parse(localStorage.getItem("myteck-sport-notifications-v1") || "[]"); } catch { localItems = []; }
        try { deletedNotificationIds = JSON.parse(localStorage.getItem("myteck-sport-notification-tombstones-v1") || "[]"); } catch { deletedNotificationIds = []; }
        const deletedIds = new Set(deletedNotificationIds);
        localItems = localItems.filter(item => !deletedIds.has(item.id) && item.createdAt > clearBefore);
        const visibleServerItems = serverItems.filter(item => !deletedIds.has(item.id));
        const localById = new Map(localItems.map((item) => [item.id, item]));
        const fresh = visibleServerItems.filter((item) => !localById.has(item.id));
        const mergedServer = visibleServerItems.map((item) => ({ ...item, read: localById.get(item.id)?.read ?? false }));
        const merged = [...mergedServer, ...localItems].filter((item, index, all) => all.findIndex((candidate) => candidate.id === item.id) === index).slice(0, 60);
        const mergedJson = JSON.stringify(merged);
        if (localStorage.getItem("myteck-sport-notifications-v1") !== mergedJson) {
          localStorage.setItem("myteck-sport-notifications-v1", mergedJson);
          setNotifications(merged);
        }
        if (fresh.length) {
          if (localStorage.getItem("myteck-sport-sound-enabled") === "true") playSportNotificationSound();
          setToast(fresh[0]);
          window.setTimeout(() => setToast((current) => current?.id === fresh[0].id ? null : current), 6500);
        }
      } catch { /* keep cached notifications available offline */ }
    };
    void syncNotifications();
    return () => { cancelled = true; };
  }, [online, notificationsOpen]);


  const shown = useMemo(() => Object.entries(items).flatMap(([key, saved]) => {
    const sportLabel = Object.entries(sportKeys).find(([, value]) => value === key)?.[0] ?? key;
    if (activePage === "home" && active !== "Tous" && sportLabel !== active) return [];
    if (activePage === "sport" && sportKeys[sportLabel] !== selectedCatalogSport) return [];
    return normalizeMatches(saved.payload).map((match, index) => ({
      match, key: key + "-" + index, sportLabel, savedAt: saved.savedAt,
      provider: saved.payload.provider ?? "Source sportive"
    }));
  }), [items, active, activePage, selectedCatalogSport]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const targetId = params.get("match");
    if (!targetId) return;
    const found = shown.find(({ match }) => String(match.id ?? match.eventId ?? match.idEvent ?? match.fixture_id ?? "") === targetId);
    if (found) {
      setSelectedSport(sportKeys[found.sportLabel] || "football");
      setSelectedMatch(found.match);
    }
  }, [shown]);

  const filteredShown = useMemo(() => shown.filter(({ match, sportLabel }) => {
    const teams = matchTeams(match);
    const haystack = [teams.home, teams.away, text(match.competition ?? match.league ?? match.strLeague, sportLabel), sportLabel].join(" ").toLocaleLowerCase();
    const normalizedQuery = normalizeClubSearch(query);
    const teamMatch = !query.trim() || [teams.home, teams.away].some(name => {
      const normalizedName = normalizeClubSearch(name);
      return normalizedName.includes(normalizedQuery) || normalizedQuery.includes(normalizedName);
    });
    const isLive = isLiveMatch(match) && !isFinishedMatch(match);
    const competition = text(match.competition ?? match.league ?? match.strLeague, sportLabel).toLocaleLowerCase();
    const gender = text(match.gender ?? match.sex ?? match.category_gender, "").toLocaleLowerCase();
    const age = text(match.age_group ?? match.ageCategory ?? match.category_age, "").toLocaleLowerCase();
    const genderMatch = sportGender === "Tous" || !gender || gender.includes(sportGender.toLocaleLowerCase());
    const ageMatch = sportAge === "Tous" || !age || age.includes(sportAge.toLocaleLowerCase());
    const competitionMatch = sportCompetition === "Toutes" || competition.includes(sportCompetition.toLocaleLowerCase());
    return (!query.trim() || haystack.includes(query.trim().toLocaleLowerCase()) || teamMatch) && (!liveOnly || (isLive && !isFinishedMatch(match))) && (activePage !== "sport" || (genderMatch && ageMatch && competitionMatch));
  }).sort((a,b)=>matchStartTimestamp(b.match)-matchStartTimestamp(a.match)), [shown, query, liveOnly, activePage, sportGender, sportAge, sportCompetition]);

  useEffect(() => {
    if (!online) return;
    const targets = new Map<string,{id:string;home:string;away:string;kickoff:string}>();
    const add = (home:string,away:string,kickoff:string) => {
      if (!home || !away || !kickoff || !Number.isFinite(Date.parse(kickoff)) || Date.parse(kickoff) < Date.now() - 60_000) return;
      const id = footballPredictionKey(home,away,kickoff);
      targets.set(id,{id,home,away,kickoff});
    };
    for (const item of upcomingMatches) {
      if (item.sport !== "football") continue;
      const teams = matchTeams(item.match);
      add(teams.home,teams.away,upcomingKickoff(item.match));
    }
    for (const item of filteredShown) {
      const sport = sportKeys[item.sportLabel as Exclude<Sport,"Tous">] || "football";
      if (sport !== "football" || isLiveMatch(item.match) || isFinishedMatch(item.match)) continue;
      const teams = matchTeams(item.match);
      add(teams.home,teams.away,upcomingKickoff(item.match));
    }
    const matches = [...targets.values()].slice(0,50);
    if (!matches.length) return;
    const controller = new AbortController();
    setFootballPredictions(previous => {
      const next = { ...previous };
      for (const match of matches) delete next[match.id];
      return next;
    });
    void (async () => {
      // Keep each Worker request below the CatBoost CPU budget while still
      // covering every visible/upcoming fixture in this 50-match window.
      for (let offset = 0; offset < matches.length; offset += 10) {
        if (controller.signal.aborted) return;
        const chunk = matches.slice(offset, offset + 10);
        try {
          const response = await fetch("/api/intelligence/football-predictions",{
            method:"POST",headers:{"Content-Type":"application/json"},
            body:JSON.stringify({matches:chunk}),signal:controller.signal,cache:"no-store"
          });
          const payload = await response.json() as {predictions?:Array<{id:string;prediction:FootballPrediction}>;error?:string};
          if (!response.ok) throw new Error(payload.error || "Pronostics CatBoost indisponibles.");
          const next:Record<string,FootballPrediction> = {};
          for (const row of payload.predictions ?? []) if (row?.id && row.prediction) next[row.id] = row.prediction;
          if (!controller.signal.aborted) setFootballPredictions(previous=>({...previous,...next}));
        } catch (error) {
          if (controller.signal.aborted) return;
          console.warn("Football CatBoost prediction batch unavailable", {offset, error});
        }
      }
    })();
    return () => controller.abort();
  }, [online,upcomingMatches,filteredShown]);

  const filteredMarketMatches = useMemo(() => {
    const normalizedQuery = normalizeClubSearch(marketTeamQuery.trim());
    if (!normalizedQuery) return marketMatches;
    return marketMatches.filter(match => {
      const home = normalizeClubSearch(match.homeTeam);
      const away = normalizeClubSearch(match.awayTeam);
      const competition = normalizeClubSearch(match.competition);
      return [home, away].some(name => name.includes(normalizedQuery) || normalizedQuery.includes(name))
        || competition.includes(normalizedQuery)
        || normalizeClubSearch(match.game).includes(normalizedQuery);
    });
  }, [marketMatches, marketTeamQuery]);

  const submitPrivateSetup = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (setupLoading || !setupToken) return;
    if (setupPassword !== setupPasswordConfirm) { setSetupError("Les deux mots de passe ne correspondent pas."); return; }
    setSetupLoading(true); setSetupError("");
    try {
      const response = await fetch("/api/auth/setup", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: setupToken, emails: [setupEmailOne.trim(), setupEmailTwo.trim()], password: setupPassword }) });
      const payload = await response.json() as { configured?: boolean; error?: string; code?: string };
      if (!response.ok || !payload.configured) throw new Error(payload.code ? `${payload.error || "Configuration impossible."} (étape : ${payload.code})` : payload.error || "Configuration impossible.");
      window.location.href = "/";
    } catch (error) {
      setSetupError(error instanceof Error ? error.message : "Configuration impossible.");
    } finally { setSetupLoading(false); }
  };

  const submitLogin = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (loginLoading) return;
    setLoginLoading(true);
    setLoginError("");
    const email = loginEmail.trim().toLowerCase();

    // If the browser already knows it is offline, do not issue a doomed
    // network request. Authenticate only against this device's saved verifier.
    if (!navigator.onLine) {
      try {
        const grantedEmail = await findOfflineAccessGrantEmail(email);
        if (grantedEmail === email) {
          setAuthEmail(email);
          saveOfflineSession(email);
          setLoginPassword("");
          setAuthStatus("offline-authenticated");
          setLoginError("");
        } else {
          const locallyVerified = await verifyOfflineCredential(email, loginPassword);
          if (locallyVerified) {
            setAuthEmail(email);
            saveOfflineSession(email);
            setLoginPassword("");
            setAuthStatus("offline-authenticated");
            setLoginError("");
          } else {
            setLoginError("Aucune autorisation hors ligne valide n’est encore synchronisée pour ce compte sur cet appareil. Connecte-toi une fois à Internet pour la récupérer automatiquement.");
          }
        }
      } catch {
        setLoginError("Le stockage sécurisé local est inaccessible sur cet appareil. Réessaie dans le navigateur habituel, sans navigation privée.");
      } finally {
        setLoginLoading(false);
      }
      return;
    }

    try {
      const response = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password: loginPassword })
      });
      const payload = await response.json() as { authenticated?: boolean; email?: string; error?: string };
      if (!response.ok || !payload.authenticated) {
        throw new Error(payload.error || (response.status >= 500
          ? "Service d’authentification temporairement indisponible."
          : "Adresse e-mail ou mot de passe incorrect."));
      }
      const acceptedEmail = (payload.email || email).trim().toLowerCase();
      saveOfflineSession(acceptedEmail);
      // The authenticated server session provisions a local grant; no password hash is copied.
      const grantSaved = await refreshOfflineAccessGrant(acceptedEmail);
      if (!grantSaved) console.warn("Offline access grant could not be synchronized yet.");
      setAuthEmail(acceptedEmail);
      setLoginPassword("");
      setAuthStatus("authenticated");
      setLoginError("");
    } catch (error) {
      // Safari can report a lost connection as TypeError("Load failed") even
      // while navigator.onLine remains true. Try the local verifier regardless.
      const networkFailure = error instanceof TypeError
        || /load failed|failed to fetch|networkerror|network request failed/i.test(error instanceof Error ? error.message : String(error));
      if (networkFailure) {
        try {
          const grantedEmail = await findOfflineAccessGrantEmail(email);
          if (grantedEmail === email) {
            setAuthEmail(email);
            saveOfflineSession(email);
            setLoginPassword("");
            setAuthStatus("offline-authenticated");
            setLoginError("");
            return;
          }
          const locallyVerified = await verifyOfflineCredential(email, loginPassword);
          if (locallyVerified) {
            setAuthEmail(email);
            saveOfflineSession(email);
            setLoginPassword("");
            setAuthStatus("offline-authenticated");
            setLoginError("");
            return;
          }
          setLoginError("Aucune autorisation hors ligne valide n’est encore synchronisée pour ce compte sur cet appareil. Connecte-toi une fois en ligne pour la récupérer automatiquement.");
        } catch {
          setLoginError("Internet est inaccessible et le stockage sécurisé local ne peut pas être lu. Réessaie dans le navigateur où tu as déjà utilisé MYTECK SPORT.");
        }
      } else {
        setLoginError(error instanceof Error ? error.message : "Connexion impossible. Vérifie ton adresse et ton mot de passe.");
      }
    } finally {
      setLoginLoading(false);
    }
  };

  const logout = async () => {
    clearOfflineSession();
    await clearOfflineAccessGrant().catch(() => undefined);
    try { await fetch("/api/auth/logout", { method: "POST" }); } catch { /* cookie expires on server if the request reaches it */ }
    window.location.reload();
  };

  const installApp = async () => {
    if (installPrompt) {
      await installPrompt.prompt();
      const choice = await installPrompt.userChoice;
      if (choice.outcome === "accepted") setIsInstalled(true);
      setInstallPrompt(null);
      return;
    }
    setInstallHelpOpen(true);
  };

  const enablePushNotifications = async () => {
    if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
      setPushState("Non pris en charge");
      return;
    }
    try {
      const keyResponse = await fetch("/api/push/public-key", { cache: "no-store" });
      const keyPayload = await keyResponse.json() as { publicKey?: string; error?: string };
      if (!keyResponse.ok || !keyPayload.publicKey) throw new Error(keyPayload.error || "Configuration push serveur en attente.");
      const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent);
      const installed = Boolean((navigator as Navigator & { standalone?: boolean }).standalone) || window.matchMedia("(display-mode: standalone)").matches;
      if (isIOS && !installed) {
        setPushState("Installe l’application pour activer les alertes");
        setInstallHelpOpen(true);
        return;
      }
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        setPushState(permission === "denied" ? "Autorisation refusée" : "À autoriser");
        return;
      }
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.getSubscription() || await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: base64UrlToBytes(keyPayload.publicKey) as BufferSource
      });
      const saved = await fetch("/api/push/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(subscription.toJSON())
      });
      if (!saved.ok) {
        const error = await saved.json() as { error?: string };
        throw new Error(error.error || "Enregistrement push impossible.");
      }
      const test = await fetch("/api/push/test", { method: "POST", cache: "no-store" });
      const testPayload = await test.json() as { ok?: boolean; error?: string; sent?: number };
      if (!test.ok || !testPayload.ok) {
        throw new Error(testPayload.error || "L’abonnement est enregistré, mais le test de notification distante a échoué.");
      }
      setPushState("Alertes activées");
    } catch (error) {
      setPushState(error instanceof Error ? error.message : "Activation impossible");
    }
  };

  const analyzePickWithAI = async (pick: (typeof picks)[number], key: string) => {
    if (!online || pickAiLoading) return;
    setPickAiLoading(key);
    setPickAiError((current) => ({ ...current, [key]: "" }));
    try {
      const response = await fetch("/api/m-sport/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sport: picksSport,
          question: "Explique cette estimation de façon prudente. Distingue la probabilité du modèle, la cote équitable et, si elle existe, la cote réelle du bookmaker. Signale les marchés que le modèle n'évalue pas encore. Explique les limites, sans conseiller de mise ni garantir le résultat.",
          context: JSON.stringify({ competition: picksLeague, game: pick.game, kickoff: pick.gameTimeUtc, market: pick.market, selection: pick.selection, modelProbabilityPct: pick.modelProbabilityPct, fairOdds: pick.fairOdds, bookmakerOdds: pick.bookmakerOdds, bookmakerName: pick.bookmakerName, bookmakerMarket: pick.bookmakerMarket, bookmakerProbabilityPct: pick.bookmakerProbabilityPct, confidence: pick.confidence, verdict: pick.verdict })
        })
      });
      const payload = await response.json() as { answer?: string; error?: string };
      if (!response.ok) throw new Error(payload.error || "Analyse M Sports indisponible.");
      setPickAiAnswers((current) => ({ ...current, [key]: payload.answer || "Aucune analyse retournée." }));
    } catch (error) {
      setPickAiError((current) => ({ ...current, [key]: error instanceof Error ? error.message : "Analyse M Sports indisponible." }));
    } finally {
      setPickAiLoading(null);
    }
  };

  const bookmakerRequestRef = useRef<{controller:AbortController;id:number}|null>(null);
  const bookmakerRequestIdRef = useRef(0);
  const closeBookmakerOdds = () => {
    bookmakerRequestIdRef.current += 1;
    bookmakerRequestRef.current?.controller.abort();
    bookmakerRequestRef.current = null;
    setBookmakerDetailMatch(null);
    setBookmakerDetail(null);
    setBookmakerDetailError("");
    setBookmakerDetailLoading(false);
    const routeUrl = new URL(window.location.href);
    ["odds","oddsGame","oddsHome","oddsAway","oddsTime","oddsCompetition","oddsFixture","oddsFixtureProvider","oddsProb"].forEach(key=>routeUrl.searchParams.delete(key));
    window.history.replaceState({}, "", routeUrl.pathname + routeUrl.search + routeUrl.hash);
  };
  const navigateToPage = (page: typeof activePage, hash = "") => {
    if (bookmakerDetailMatch) closeBookmakerOdds();
    const routeUrl = new URL(window.location.href);
    ["odds","oddsGame","oddsHome","oddsAway","oddsTime","oddsCompetition","oddsFixture","oddsFixtureProvider","oddsProb"].forEach(key => routeUrl.searchParams.delete(key));
    if (page === "home") {
      routeUrl.searchParams.delete("page");
      routeUrl.searchParams.delete("sport");
    } else {
      routeUrl.searchParams.set("page", page);
    }
    routeUrl.hash = hash;
    window.history.replaceState(window.history.state, "", routeUrl.pathname + routeUrl.search + routeUrl.hash);
    setActivePage(page);
    setSidebarOpen(false);
  };
  const openBookmakerOdds = async (match: {game:string;gameTimeUtc:string|null;competition?:string;sport?:string;homeTeam?:string;awayTeam?:string;homeLogo?:string;awayLogo?:string;providerFixtureId?:string|null;fixtureProvider?:string;marketProbabilities?:{home:number;draw:number|null;away:number}}, forceRefresh = false) => {
    bookmakerRequestRef.current?.controller.abort();
    const requestId = ++bookmakerRequestIdRef.current;
    const controller = new AbortController();
    bookmakerRequestRef.current = {controller,id:requestId};
    const teams = match.game.split(/\s+[–—-]\s+/);
    const homeTeam = match.homeTeam || teams[0] || "Équipe à confirmer";
    const awayTeam = match.awayTeam || teams.slice(1).join(" – ") || "Équipe à confirmer";
    const selected = { ...match, sport: match.sport || picksSport, homeTeam, awayTeam };
    if (activePage !== "picks" || picksSport !== selected.sport) skipNextPicksLoadRef.current = true;
    setActivePage("picks");
    setPicksSport(selected.sport);
    setBookmakerDetailMatch(selected);
    const routeUrl = new URL(window.location.href);
    routeUrl.searchParams.set("page", "picks");
    routeUrl.searchParams.set("sport", selected.sport);
    ["odds","oddsGame","oddsHome","oddsAway","oddsTime","oddsCompetition","oddsFixture","oddsFixtureProvider","oddsProb"].forEach(key=>routeUrl.searchParams.delete(key));
    window.history.replaceState({}, "", routeUrl.pathname + routeUrl.search + routeUrl.hash);
    setBookmakerDetail(null);
    setBookmakerDetailError("");
    setBookmakerDetailLoading(true);
    const timeout = window.setTimeout(()=>controller.abort(),40000);
    try {
      if (!selected.gameTimeUtc) throw new Error("Aucune cote disponible pour cet événement.");
      const params = new URLSearchParams({ sport: selected.sport, home: homeTeam, away: awayTeam, startsAt: selected.gameTimeUtc, competition: selected.competition || "" });
      // Resolve this card against the shared fixture/prediction/score archive first.
      // This keeps odds lookup attached to the same canonical match as M Sports.
      let archivedOdds: {decimal:number;bookmaker:string|null;market:string|null;updatedAt:string|null}|null = null;
      try {
        const centerParams = new URLSearchParams({sport:selected.sport,home:homeTeam,away:awayTeam,startsAt:selected.gameTimeUtc});
        const centerResponse = await fetch("/api/match-center?"+centerParams.toString(),{cache:"no-store",signal:controller.signal});
        if (centerResponse.ok) {
          const center = await centerResponse.json() as {
            fixture?:{competition?:string;providerFixtureId?:string|null;provider?:string};
            odds?:{decimal:number;bookmaker:string|null;market:string|null;updatedAt:string|null}|null;
          };
          if (center.fixture?.competition && !selected.competition) params.set("competition",center.fixture.competition);
          if (center.fixture?.providerFixtureId && center.fixture?.provider) {
            selected.providerFixtureId = center.fixture.providerFixtureId;
            selected.fixtureProvider = String(center.fixture.provider);
          }
          if (center.odds && Number.isFinite(center.odds.decimal) && center.odds.decimal > 1) archivedOdds = center.odds;
        }
      } catch (centerError) {
        if (controller.signal.aborted) throw centerError;
        console.warn("Shared match center unavailable; continuing with live providers",centerError);
      }
      // Always request a fresh hybrid football prediction for a match opened by the user,
      // including fixtures that were not part of the precomputed picks batch.
      if (selected.sport === "football") {
        try {
          const predictionResponse = await fetch("/api/intelligence/football-predictions", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ matches: [{ id: selected.providerFixtureId || selected.game, home: homeTeam, away: awayTeam, kickoff: selected.gameTimeUtc }] }),
            cache: "no-store", signal: controller.signal
          });
          if (predictionResponse.ok) {
            const predictionPayload = await predictionResponse.json() as { predictions?: Array<{ prediction?: { home?: number; draw?: number | null; away?: number } }> };
            const prediction = predictionPayload.predictions?.[0]?.prediction;
            if (prediction && Number.isFinite(prediction.home) && Number.isFinite(prediction.draw) && Number.isFinite(prediction.away) && prediction.draw !== null) {
              params.set("modelProb", [prediction.home, prediction.draw, prediction.away].join(","));
            }
          }
        } catch (predictionError) {
          if (controller.signal.aborted) throw predictionError;
          console.warn("On-demand hybrid football prediction unavailable for bookmaker analysis", predictionError);
        }
      }
      if (!params.has("modelProb") && selected.marketProbabilities && selected.marketProbabilities.draw !== null) params.set("modelProb", [selected.marketProbabilities.home,selected.marketProbabilities.draw,selected.marketProbabilities.away].join(","));
      if (selected.sport==="football" && selected.providerFixtureId && /^[0-9]{1,12}$/.test(selected.providerFixtureId) && /API[- ]?(SPORTS|FOOTBALL)/i.test(selected.fixtureProvider || "")) params.set("fixture", selected.providerFixtureId);
       if (forceRefresh) params.set("refresh","1");
      if (selected.fixtureProvider === "OddsPapi" && selected.providerFixtureId) {
         const oddsFixtureId = String(selected.providerFixtureId).replace(new RegExp("^" + selected.sport + ":"), "");
         if (/^[A-Za-z0-9_-]{1,64}$/.test(oddsFixtureId)) params.set("oddsFixture", oddsFixtureId);
       }
      const response = await fetch("/api/bookmaker-odds?" + params.toString(), { cache: "no-store", signal: controller.signal });
      const raw = await response.text();
      let payload: NonNullable<typeof bookmakerDetail> & {error?:string};
      try { payload = JSON.parse(raw) as NonNullable<typeof bookmakerDetail> & {error?:string}; }
      catch { throw new Error("Aucune cote disponible pour cet événement."); }
      if (requestId !== bookmakerRequestIdRef.current) return;
      const providerDetails = payload.providers?.map(item=>item.provider+" : "+item.status+(item.detail?" ("+item.detail+")":"")).join(" · ");
       if (!response.ok) throw new Error([payload.error || payload.message || ("Le service de cotes répond avec le statut HTTP " + response.status + "."),providerDetails].filter(Boolean).join(" · "));
      if (!payload.available || !payload.bookmakers?.some(book=>book.bets?.some(bet=>bet.values?.some(value=>Number.isFinite(value.odd)&&value.odd>1)))) {
        if (archivedOdds) {
          setBookmakerDetail({
            available:true,
            provider:"Archive M Sports",
            fetchedAt:archivedOdds.updatedAt||undefined,
            message:"Dernière cote enregistrée pour cette rencontre. Elle peut être ancienne ; vérifie sa disponibilité auprès du bookmaker.",
            bookmakers:[{name:archivedOdds.bookmaker||"Bookmaker enregistré",bets:[{name:archivedOdds.market||"Marché enregistré",values:[{label:"Sélection M Sports",odd:archivedOdds.decimal}]}]}]
          });
          return;
        }
        setBookmakerDetail(null);
        setBookmakerDetailError([payload.message || "Aucun bookmaker ne publie actuellement de marché exploitable pour cette rencontre.",payload.providers?.map(item=>item.provider+" : "+item.status+(item.detail?" ("+item.detail+")":"")).join(" · ")].filter(Boolean).join(" · "));
        return;
      }
      setBookmakerDetail(payload);
    } catch (error) {
      if (requestId !== bookmakerRequestIdRef.current) return;
      setBookmakerDetail(null);
      setBookmakerDetailError(error instanceof Error
        ? (error.name === "AbortError" ? "La recherche des cotes a dépassé le délai autorisé. Vérifie ta connexion puis réessaie." : error.message)
        : "Impossible de joindre le service de cotes. Réessaie dans quelques instants.");
    } finally {
      window.clearTimeout(timeout);
      if (requestId === bookmakerRequestIdRef.current) {
        setBookmakerDetailLoading(false);
        bookmakerRequestRef.current = null;
      }
    }
  };
  useEffect(() => {
    if (!bookmakerDetailMatch) return;
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") closeBookmakerOdds(); };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [bookmakerDetailMatch]);

  useEffect(() => {
    if (!bookmakerDetailMatch) return;
    const scrollY = window.scrollY;
    const body = document.body;
    const previous = { position: body.style.position, top: body.style.top, width: body.style.width, overflow: body.style.overflow };
    body.classList.add("bookmaker-dialog-open");
    body.style.position = "fixed";
    body.style.top = `-${scrollY}px`;
    body.style.width = "100%";
    body.style.overflow = "hidden";
    return () => {
      body.style.position = previous.position;
      body.style.top = previous.top;
      body.style.width = previous.width;
      body.style.overflow = previous.overflow;
      body.classList.remove("bookmaker-dialog-open");
      window.requestAnimationFrame(() => window.scrollTo(0, scrollY));
    };
  }, [bookmakerDetailMatch]);
  useEffect(() => {
    if (bookmakerDetailMatch && activePage !== "picks") closeBookmakerOdds();
  }, [activePage, bookmakerDetailMatch]);

  const loadEntityDetails = async (kind: "team" | "player", slug: string) => {
    if (!online || !slug) return;
    setEntityDetailLoading(true);
    setEntityDetailError("");
    setEntityDetail(null);
    try {
      const sport = competitions[competitionIndex].sport;
      const response = await fetch("/api/" + kind + "?sport=" + encodeURIComponent(sport) + "&slug=" + encodeURIComponent(slug), { cache: "no-store" });
      const payload = await response.json() as Record<string, unknown>;
      if (!response.ok) throw new Error(text(payload.error, "Fiche indisponible auprès de la source."));
      setEntityDetail({ kind, slug, payload });
    } catch (error) {
      setEntityDetailError(error instanceof Error ? error.message : "Fiche indisponible.");
    } finally {
      setEntityDetailLoading(false);
    }
  };

  const refreshAiTickets = async () => {
    if (!online || picksLoading) return;
    setPicksLoading(true); setPicksError("");
    try {
      const response = await fetch("/api/picks?sport=" + encodeURIComponent(picksSport) + "&league=all", { cache: "no-store" });
      const payload = await response.json() as { picks?: typeof picks; watchlist?: typeof picksWatchlist; error?: string };
      if (!response.ok) throw new Error(payload.error || "Impossible d’actualiser les tickets.");
      const next = { picks: currentModelPicks(picksSport,payload.picks ?? []), watchlist: payload.watchlist ?? [], savedAt: new Date().toISOString() };
      setPicks(next.picks); setPicksWatchlist(next.watchlist);
      try { localStorage.setItem(getPicksCacheKey(picksSport,"all"), JSON.stringify(next)); } catch { /* storage may be unavailable */ }
      void archivePredictions(picksSport,"all",next.picks,next.watchlist,aiTicketPeriod).catch(error=>console.warn("Local prediction archive unavailable",error));
    } catch (error) {
      setPicksError(error instanceof Error ? error.message : "Impossible d’actualiser les tickets.");
    } finally { setPicksLoading(false); }
  };

  const refreshLocalArchive = async () => {
    try {
      const [documents, archives] = await Promise.all([listLocalDocuments(), listArchivedPredictions()]);
      setLocalDocuments(documents);
      setLocalPredictionArchives(archives);
    } catch (error) {
      setDownloadMessage(error instanceof Error ? error.message : "Archive locale indisponible.");
    }
  };

  const removeLocalPdf = async (document:LocalDocument) => {
    if(!window.confirm("Supprimer « "+document.name+" » de Mes documents sur cet appareil ?"))return;
    try{await deleteLocalDocument(document.id);await refreshLocalArchive();setDownloadMessage("PDF supprimé de Mes documents. Si tu l’avais aussi enregistré dans Fichiers ou Téléchargements de ton iPhone, cette copie reste indépendante.");}
    catch(error){setDownloadMessage(error instanceof Error?error.message:"Impossible de supprimer ce PDF.");}
  };

  const removeAllLocalPdfs = async () => {
    if(!localDocuments.length)return;
    if(!window.confirm("Supprimer les "+localDocuments.length+" PDF de Mes documents sur cet appareil ? Cette action est définitive pour la bibliothèque MyTeck Sport."))return;
    try{await clearLocalDocuments();await refreshLocalArchive();setDownloadMessage("Tous les PDF ont été supprimés de la bibliothèque MyTeck Sport sur cet appareil.");}
    catch(error){setDownloadMessage(error instanceof Error?error.message:"Impossible de supprimer les PDF.");}
  };

  const exportLocalReport = async (options?: {kind?: typeof downloadKind; sport?: string; period?: "today"|"3days"|"week"; outcome?: "all"|"matches"|"draws"|"wins"|"mixed"}) => {
    if (downloadProgress !== null) return;
    const activeDownloadKind=options?.kind??downloadKind;
    const activeDownloadSport=options?.sport??downloadSport;
    const activeDownloadPeriod=options?.period??downloadPeriod;
    const activeDownloadOutcome=options?.outcome??downloadOutcome;
    setDownloadKind(activeDownloadKind);setDownloadSport(activeDownloadSport);setDownloadPeriod(activeDownloadPeriod);setDownloadOutcome(activeDownloadOutcome);
    setDownloadMenuOpen(false);setDownloadDone(false);
    setDownloadProgress(3); setDownloadMessage("Préparation du document…");
    try {
      const sportName=(sport:string)=>SPORT_CATALOG.find(item=>item.slug===sport)?.name??sport;
      const selectedSport=activeDownloadSport==="all"?null:activeDownloadSport;
      let groups:Array<{sport:string;tickets:TicketSnapshot[]}>|undefined;
      let sections:Array<{title:string;lines:string[];chart?:{title:string;items:Array<{label:string;value:number;display?:string}>};tables?:Array<{title:string;headers:string[];rows:string[][]}>}>|undefined;
      const sportLabel=selectedSport?sportName(selectedSport):"Tous les sports";
      const refreshPredictionArchiveForExport=async()=>{
        if(!online)return;
        const sports=selectedSport?[selectedSport]:Array.from(LOCAL_PREDICTION_SPORTS);
        // Serialize per-sport model requests to avoid concurrent Worker CPU spikes.
        for(const sport of sports){
          try{
            const response=await fetch("/api/picks?sport="+encodeURIComponent(sport)+"&league=all",{cache:"no-store"});
            if(!response.ok)continue;
            const payload=await response.json() as {picks?:PredictionArchive["picks"];watchlist?:unknown[]};
            if(Array.isArray(payload.picks))await archivePredictions(sport,"all",currentModelPicks(sport,payload.picks as typeof picks),payload.watchlist??[],activeDownloadPeriod);
          }catch(error){console.warn("Prediction archive refresh deferred for",sport,error);}
        }
      };
      const getHistorySection=(sport:string,payload:{matches?:Array<{date:string;competition:string;home:string;away:string;homeScore:number;awayScore:number}>;provider?:string;from?:string;to?:string;coverageDays?:number})=>{
        const matches=Array.isArray(payload.matches)?payload.matches:[];
        const teams=new Map<string,{name:string;played:number;won:number;drawn:number;lost:number;scored:number;conceded:number}>();
        for(const match of matches){
          for(const side of [{name:match.home,scored:Number(match.homeScore),conceded:Number(match.awayScore)},{name:match.away,scored:Number(match.awayScore),conceded:Number(match.homeScore)}]){
            const key=teamIdentity(side.name)||side.name.toLowerCase();
            const row=teams.get(key)??{name:side.name,played:0,won:0,drawn:0,lost:0,scored:0,conceded:0};
            row.played++;row.scored+=Number.isFinite(side.scored)?side.scored:0;row.conceded+=Number.isFinite(side.conceded)?side.conceded:0;
            if(side.scored>side.conceded)row.won++;else if(side.scored===side.conceded)row.drawn++;else row.lost++;
            teams.set(key,row);
          }
        }
        return {title:sportName(sport),chart:{title:"Volume de rencontres par équipe",items:[...teams.values()].sort((a,b)=>b.played-a.played).slice(0,8).map(row=>({label:row.name,value:row.played,display:row.played+" matchs"}))},tables:[
          {title:"Performance par équipe",headers:["Équipe","MJ","V","N","D","BP","BC"],rows:[...teams.values()].sort((a,b)=>b.played-a.played).map(row=>[row.name,String(row.played),String(row.won),String(row.drawn),String(row.lost),String(row.scored),String(row.conceded)])},
          {title:"Rencontres archivées",headers:["Date","Compétition","Rencontre","Score"],rows:matches.map(match=>[match.date,match.competition,match.home+" – "+match.away,match.homeScore+" – "+match.awayScore])}
        ],lines:[
          "Source : "+(payload.provider||"Historique sportif chargé"),
          "Période couverte : "+(payload.from||"non précisée")+" → "+(payload.to||"non précisée"),
          "Durée couverte : "+(payload.coverageDays??"non précisée")+" jour(s)",
          "Rencontres terminées analysées : "+matches.length,
          "Équipes évaluées : "+teams.size,
          "Données détaillées présentées dans les tableaux ci-dessous."
        ]};
      };
      if(activeDownloadKind==="predictions"){
        await refreshPredictionArchiveForExport();
        const archives=await listArchivedPredictions();
        const selected=archives.filter(item=>(!selectedSport||item.sport===selectedSport)&&item.period===activeDownloadPeriod);
        if(!selected.length)throw new Error("Aucun pronostic IA archivé pour cette sélection. Ouvre d’abord la page Pronostic IA et laisse charger les tickets.");
        const periodStart=Date.now();
        const periodEnd=activeDownloadPeriod==="today"?(()=>{const end=new Date();end.setHours(24,0,0,0);return end.getTime();})():periodStart+(activeDownloadPeriod==="3days"?3:7)*86400000;
        const isInsideSelectedPeriod=(pick:TicketSnapshot["items"][number])=>{const stamp=pick.gameTimeUtc?Date.parse(pick.gameTimeUtc):NaN;return Number.isFinite(stamp)&&stamp>=periodStart&&stamp<periodEnd;};
        const picksBySportPeriod=new Map<string,{sport:string;period:"today"|"3days"|"week";tickets:Map<string,TicketSnapshot>}>();
        for(const archive of selected){
          const period=archive.period==="3days"||archive.period==="week"?archive.period:"today";
          const key=archive.sport+"::"+period;
          const group=picksBySportPeriod.get(key)??{sport:archive.sport,period,tickets:new Map<string,TicketSnapshot>()};
          const wantedIds=activeDownloadOutcome==="all"?["safe","balanced","ambitious","strategy"]:activeDownloadOutcome==="matches"?["matches"]:[activeDownloadOutcome];
          const sourceTickets:TicketSnapshot[]=activeDownloadOutcome==="matches"
            ? [{id:"matches",name:"Toutes les rencontres",tag:"LISTE COMPLÈTE",description:"Pronostics disponibles pour chaque rencontre de la période choisie.",items:(archive.picks??[]).filter(isInsideSelectedPeriod)}]
            : (archive.tickets??[]).filter(ticket=>wantedIds.includes(ticket.id));
          for(const ticket of sourceTickets){
            const previous=group.tickets.get(ticket.id)??{...ticket,items:[]};
            const merged=new Map(previous.items.map(pick=>[pick.game+"::"+(pick.gameTimeUtc||"")+"::"+pick.market+"::"+pick.selection,pick]));
            for(const pick of ticket.items??[])if(isInsideSelectedPeriod(pick))merged.set(pick.game+"::"+(pick.gameTimeUtc||"")+"::"+pick.market+"::"+pick.selection,pick);
            group.tickets.set(ticket.id,{...previous,items:[...merged.values()]});
          }
          if(!sourceTickets.length&&activeDownloadOutcome==="all"){
            const fallback=createCompleteTicketSnapshots((archive.picks??[]).filter(isInsideSelectedPeriod)).filter(ticket=>ticket.id!=="all");
            for(const ticket of fallback)group.tickets.set(ticket.id,ticket);
          }
          picksBySportPeriod.set(key,group);
        }
        groups=[...picksBySportPeriod.values()].map(group=>({
          sport:sportName(group.sport),
          period:group.period,
          tickets:(activeDownloadOutcome==="all"?["safe","balanced","ambitious","strategy"]:[activeDownloadOutcome==="matches"?"matches":activeDownloadOutcome]).map(id=>group.tickets.get(id)??({id,name:id==="draws"?"Matchs nuls":id==="wins"?"Pronostics victoire":id==="mixed"?"Ticket mixte":id==="matches"?"Toutes les rencontres":id==="safe"?"Ticket prudent":id==="balanced"?"Ticket équilibré":id==="ambitious"?"Ticket ambitieux":"Ticket stratégique",tag:id==="draws"?"MATCH NUL":id==="wins"?"VICTOIRE":id==="mixed"?"MIXTE":id==="matches"?"RENCONTRES":id==="safe"?"SÉCURITÉ":id==="balanced"?"ÉQUILIBRE":id==="ambitious"?"AUDACE":"STRATÉGIE",description:"Aucune sélection disponible pour cette catégorie et cette période.",items:[]} as TicketSnapshot))
            .map(ticket=>({...ticket,items:activeDownloadOutcome==="matches"?ticket.items:ticket.items.slice(0,10)}))
        })).filter(group=>group.tickets.some(ticket=>ticket.items.length>0));
        if(!groups.length)throw new Error("Aucun ticket ne contient de sélection fiable pour les périodes archivées. Aucun pronostic vide ne sera ajouté au PDF.");
        if(activeDownloadOutcome==="matches"&&groups.length){
          sections=groups.map(group=>({title:group.sport,lines:["Rencontres disponibles : "+(group.tickets[0]?.items.length??0),"Période : "+(activeDownloadPeriod==="today"?"Aujourd’hui":activeDownloadPeriod==="3days"?"3 jours":"7 jours"),"Liste exhaustive des pronostics archivés pour la période sélectionnée."],tables:[{title:"Rencontres et pronostics M Sports",headers:["Date","Rencontre","Marché / sélection","Probabilité","Confiance","Cote réelle"],rows:(group.tickets[0]?.items??[]).map(pick=>[pick.gameTimeUtc?new Date(pick.gameTimeUtc).toLocaleString("fr-FR"):"—",pick.game,[pick.market,pick.selection].filter(Boolean).join(" · "),pick.modelProbabilityPct==null?"—":Number(pick.modelProbabilityPct).toFixed(1)+" %",pick.confidence||"—",pick.bookmakerOdds==null?"—":Number(pick.bookmakerOdds).toFixed(2)+(pick.bookmakerName?" · "+pick.bookmakerName:"")])}]}));
          groups=undefined;
        }
      }else if(activeDownloadKind==="statistics"||activeDownloadKind==="combined"||activeDownloadKind==="basic-statistics"){

        const snapshots=activeDownloadKind==="basic-statistics"?[]:await listModelSnapshots("statistics");
        let selected=snapshots.filter(row=>!selectedSport||row.sport===selectedSport);
        if(activeDownloadKind!=="basic-statistics"&&online&&selectedSport){
          try{
            const response=await fetch("/api/intelligence/insights?sport="+encodeURIComponent(selectedSport),{cache:"no-store"});
            const payload=await response.json() as MModelInsights&{error?:string};
            if(response.ok&&payload.summary&&Array.isArray(payload.topTeams)&&Array.isArray(payload.competitions)&&Array.isArray(payload.predictions)){
              selected=[{id:"live-statistics",sport:selectedSport,kind:"statistics",savedAt:new Date().toISOString(),payload}];
              void saveModelSnapshot("statistics",selectedSport,payload).catch(error=>console.warn("Statistics archive unavailable",error));
            }
          }catch{/* use saved model/history data below */}
        }
        if(selected.length){
          sections=selected.map((row):{title:string;lines:string[];chart?:{title:string;items:Array<{label:string;value:number;display?:string}>};tables?:Array<{title:string;headers:string[];rows:string[][]}>}|null=>{
            const data=row.payload as MModelInsights;
            if(!data?.summary)return null;
            return {title:sportName(row.sport),chart:{title:"Repères visuels des performances",items:[
              {label:"Matchs terminés",value:Number(data.summary.finishedMatches)||0},
              {label:"Matchs à venir",value:Number(data.summary.upcomingMatches)||0},
              {label:"Équipes évaluées",value:Number(data.summary.teamsRated)||0},
              {label:"Compétitions",value:Number(data.summary.competitions)||0},
              ...(data.validation?[{label:"Précision du modèle",value:Number(data.validation.accuracyPct)||0,display:(Number(data.validation.accuracyPct)||0).toFixed(1)+" %"},{label:"Référence de base",value:Number(data.validation.baselineAccuracyPct)||0,display:(Number(data.validation.baselineAccuracyPct)||0).toFixed(1)+" %"}]:[]),
              ...(data.summary.homeWinPct==null?[]:[{label:"Victoire domicile",value:Number(data.summary.homeWinPct),display:Number(data.summary.homeWinPct).toFixed(1)+" %"}]),
              ...(data.summary.drawPct==null?[]:[{label:"Match nul",value:Number(data.summary.drawPct),display:Number(data.summary.drawPct).toFixed(1)+" %"}]),
              ...(data.summary.awayWinPct==null?[]:[{label:"Victoire extérieur",value:Number(data.summary.awayWinPct),display:Number(data.summary.awayWinPct).toFixed(1)+" %"}])
            ]},tables:[
              {title:"Équipes les mieux évaluées",headers:["Équipe","Note M","Matchs"],rows:data.topTeams.map(team=>[team.name,String(team.rating),String(team.matches)])},
              {title:"Répartition par compétition",headers:["Compétition","Matchs","Moyenne"],rows:data.competitions.map(comp=>[comp.name,String(comp.matches),String(comp.averageScorePerMatch)])},
              {title:"Pronostics du modèle",headers:["Rencontre","1","N","2"],rows:data.predictions.map(pred=>[pred.game,String(pred.homePct)+"%",pred.drawPct==null?"—":String(pred.drawPct)+"%",String(pred.awayPct)+"%"])}
            ],lines:[
              "Modèle : "+(data.modelName||"M Sports")+" · "+(data.modelVersion||"version disponible"),
              "Algorithme : "+(data.algorithm||"non précisé"),
              "Généré le : "+(data.generatedAt?new Date(data.generatedAt).toLocaleString("fr-FR"):"date non précisée"),
              "Période analysée : "+(data.periodDays??"—")+" jours",
              "Matchs terminés : "+(data.summary.finishedMatches??0),
              "Matchs à venir : "+(data.summary.upcomingMatches??0),
              "Équipes évaluées : "+(data.summary.teamsRated??0),
              "Compétitions couvertes : "+(data.summary.competitions??0),
              ...(data.summary.averageScorePerMatch==null?[]:["Moyenne de buts/points : "+data.summary.averageScorePerMatch]),
              ...(data.validation?["Précision de validation : "+data.validation.accuracyPct+"%","Échantillon de validation : "+data.validation.sampleCount,"Score Brier : "+data.validation.brierScore]:[]),
              "Les équipes, compétitions et pronostics sont détaillés dans les tableaux ci-dessous."
            ]};
          }).filter((section):section is {title:string;lines:string[];chart?:{title:string;items:Array<{label:string;value:number;display?:string}>};tables?:Array<{title:string;headers:string[];rows:string[][]}>}=>Boolean(section&&(section.lines.length||section.tables?.some(table=>table.rows.length))));
        }
        if(!sections?.length){
          const history=await listModelSnapshots("history");
          let historyRows=history.filter(row=>!selectedSport||row.sport===selectedSport);
          if(online&&selectedSport&&!historyRows.length){
            try{
              const response=await fetch("/api/stats/history?sport="+encodeURIComponent(selectedSport)+"&days=90",{cache:"no-store"});
              const payload=await response.json() as {matches?:Array<{date:string;competition:string;home:string;away:string;homeScore:number;awayScore:number}>;provider?:string;from?:string;to?:string;coverageDays?:number;error?:string};
              if(response.ok&&payload.matches?.length){
                historyRows=[{id:"live-history",sport:selectedSport,kind:"history",savedAt:new Date().toISOString(),payload}];
                void saveModelSnapshot("history",selectedSport,payload).catch(error=>console.warn("Historical statistics archive unavailable",error));
              }
            }catch{/* no remote fallback */}
          }
          if(!historyRows.length&&historyMatches.length&&(!selectedSport||selectedSport===historySport)){
            historyRows=[{id:"current-history",sport:historySport,kind:"history",savedAt:new Date().toISOString(),payload:{matches:historyMatches,provider:historyProvider,from:historyCoverage.from,to:historyCoverage.to,coverageDays:historyCoverage.coverageDays}}];
          }
          sections=historyRows.map(row=>getHistorySection(row.sport,row.payload as {matches?:Array<{date:string;competition:string;home:string;away:string;homeScore:number;awayScore:number}>;provider?:string;from?:string;to?:string;coverageDays?:number})).filter(section=>section.lines.length>5);
        }
        // Include current period tickets in combined exports; fall back to the local archive offline.
        if(activeDownloadKind==="combined"){
        await refreshPredictionArchiveForExport();
        const predictionArchives=await listArchivedPredictions();
        const periodStart=Date.now();
        const periodEnd=activeDownloadPeriod==="today"?(()=>{const end=new Date();end.setHours(24,0,0,0);return end.getTime();})():periodStart+(activeDownloadPeriod==="3days"?3:7)*86400000;
        const isInsideSelectedPeriod=(pick:TicketSnapshot["items"][number])=>{const stamp=pick.gameTimeUtc?Date.parse(pick.gameTimeUtc):NaN;return Number.isFinite(stamp)&&stamp>=periodStart&&stamp<periodEnd;};
        const predictionGroups=new Map<string,{sport:string;period:"today"|"3days"|"week";tickets:Map<string,TicketSnapshot>}>();
        for(const archive of predictionArchives.filter(item=>(!selectedSport||item.sport===selectedSport)&&item.period===activeDownloadPeriod)){
          const period=archive.period;
          const key=archive.sport+"::"+period;
          const group=predictionGroups.get(key)??{sport:archive.sport,period,tickets:new Map<string,TicketSnapshot>()};
          const combinedSourceTickets:TicketSnapshot[]=activeDownloadOutcome==="matches"
            ? [{id:"all",name:"Toutes les rencontres",tag:"LISTE COMPLÈTE",description:"Pronostics disponibles pour chaque rencontre de la période choisie.",items:(archive.picks??[]).filter(isInsideSelectedPeriod)}]
            : (archive.tickets??[]).filter(ticket=>activeDownloadOutcome==="all"?["safe","balanced","ambitious","strategy"].includes(ticket.id):ticket.id===activeDownloadOutcome);
          for(const ticket of combinedSourceTickets){
            const previous=group.tickets.get(ticket.id)??{...ticket,items:[]};
            const merged=new Map(previous.items.map(pick=>[pick.game+"::"+(pick.gameTimeUtc||"")+"::"+pick.market+"::"+pick.selection,pick]));
            for(const pick of ticket.items??[])if(isInsideSelectedPeriod(pick))merged.set(pick.game+"::"+(pick.gameTimeUtc||"")+"::"+pick.market+"::"+pick.selection,pick);
            group.tickets.set(ticket.id,{...previous,items:[...merged.values()]});
          }
          predictionGroups.set(key,group);
        }
        const periodTicketGroups=[...predictionGroups.values()].map(group=>({
          sport:sportName(group.sport),
          period:group.period,
          tickets:(activeDownloadOutcome==="all"?["safe","balanced","ambitious","strategy"]:[activeDownloadOutcome==="matches"?"all":activeDownloadOutcome]).map(id=>group.tickets.get(id)??({id,name:id==="draws"?"Matchs nuls":id==="wins"?"Pronostics victoire":id==="mixed"?"Ticket mixte":id==="all"?"Toutes les rencontres":id==="safe"?"Ticket prudent":id==="balanced"?"Ticket équilibré":id==="ambitious"?"Ticket ambitieux":"Ticket stratégique",tag:id==="draws"?"MATCH NUL":id==="wins"?"VICTOIRE":id==="mixed"?"MIXTE":id==="all"?"RENCONTRES":id==="safe"?"SÉCURITÉ":id==="balanced"?"ÉQUILIBRE":id==="ambitious"?"AUDACE":"STRATÉGIE",description:"Aucune sélection disponible pour cette catégorie et cette période.",items:[]} as TicketSnapshot))
            .map(ticket=>({...ticket,items:ticket.items.slice(0,activeDownloadOutcome==="matches"?50:10)}))
        })).filter(group=>group.tickets.some(ticket=>ticket.items.length>0));
        if(periodTicketGroups.length)groups=periodTicketGroups;
        if(activeDownloadOutcome==="matches"&&periodTicketGroups.length){
          const matchSections=periodTicketGroups.map(group=>({title:group.sport,lines:["Rencontres disponibles : "+(group.tickets[0]?.items.length??0),"Période : "+(activeDownloadPeriod==="today"?"Aujourd’hui":activeDownloadPeriod==="3days"?"3 jours":"7 jours"),"Liste des pronostics archivés pour la période sélectionnée."],tables:[{title:"Rencontres et pronostics M Sports",headers:["Date","Rencontre","Marché / sélection","Probabilité","Confiance","Cote réelle"],rows:(group.tickets[0]?.items??[]).map(pick=>[pick.gameTimeUtc?new Date(pick.gameTimeUtc).toLocaleString("fr-FR"):"—",pick.game,[pick.market,pick.selection].filter(Boolean).join(" · "),pick.modelProbabilityPct==null?"—":Number(pick.modelProbabilityPct).toFixed(1)+" %",pick.confidence||"—",pick.bookmakerOdds==null?"—":Number(pick.bookmakerOdds).toFixed(2)+(pick.bookmakerName?" · "+pick.bookmakerName:"")])}]}));
          sections=[...(sections??[]),...matchSections];groups=undefined;
        }
        }
        if(!sections?.length&&!groups?.length)throw new Error("Aucune statistique ni aucun pronostic archivé n’est encore disponible pour ce sport. Ouvre d’abord M Statistics ou Pronostic IA, puis réessaie.");
      }else if(activeDownloadKind==="bilan"){
        const historySnapshots=await listModelSnapshots("bilan");
        let rows=historySnapshots.filter(row=>!selectedSport||row.sport===selectedSport).flatMap(row=>Array.isArray(row.payload)?row.payload as typeof aiCenterHistory:[]);
        if(!rows.length&&aiCenterHistory.length&&(!selectedSport||aiCenterHistory.some(row=>row.sport===selectedSport))){
          rows=aiCenterHistory.filter(row=>!selectedSport||row.sport===selectedSport);
        }
        const fetchSport=selectedSport??aiCenterSport;
        if(!rows.length&&online){
          try{
            const response=await fetch("/api/ai-predictions?view=history&sport="+encodeURIComponent(fetchSport),{cache:"no-store"});
            const payload=await response.json() as {history?:typeof aiCenterHistory;error?:string};
            if(response.ok&&Array.isArray(payload.history)){
              rows=payload.history;
              void saveModelSnapshot("bilan",fetchSport,rows).catch(error=>console.warn("Prediction history archive unavailable",error));
            }
          }catch{/* use local archive only */}
        }
        const uniqueRows=[...new Map(rows.map(row=>[row.id||[row.sport,row.game,row.gameTimeUtc,row.market,row.selection].join("::"),row])).values()];
        if(!uniqueRows.length)throw new Error("Aucun bilan de pronostics n’est encore disponible pour cette discipline. Ouvre la page Bilans et actualise l’historique, puis relance l’export.");
        const grouped=new Map<string,typeof uniqueRows>();
        uniqueRows.forEach(row=>grouped.set(row.sport||fetchSport,[...(grouped.get(row.sport||fetchSport)??[]),row]));
        sections=[...grouped.entries()].map(([sport,items])=>{
          const settled=items.filter(item=>item.predictionResult==="won"||item.predictionResult==="lost");
          const wins=settled.filter(item=>item.predictionResult==="won").length;
          const losses=settled.length-wins,pending=items.length-settled.length;
          return {title:sportName(sport),chart:{title:"Répartition des résultats des pronostics",items:[{label:"Réussis",value:wins,display:String(wins)},{label:"Échoués",value:losses,display:String(losses)},{label:"En attente",value:pending,display:String(pending)}]},tables:[{title:"Historique détaillé des pronostics",headers:["Date","Rencontre","Marché","Sélection","Probabilité","Résultat","Score"],rows:items.map(item=>[item.gameTimeUtc?new Date(item.gameTimeUtc).toLocaleDateString("fr-FR"):"—",item.game,item.market,item.selection,item.modelProbabilityPct==null?"—":item.modelProbabilityPct+"%",item.predictionResult==="won"?"Réussi":item.predictionResult==="lost"?"Échoué":"En attente",item.actualHomeScore==null?"—":item.actualHomeScore+" - "+item.actualAwayScore])}],lines:[
            "Pronostics historisés : "+items.length,
            "Résultats confirmés : "+settled.length,
            "Réussis : "+wins,
            "Échoués : "+losses,
            "En attente : "+pending,
            ...(settled.length?["Taux de réussite confirmé : "+(wins/settled.length*100).toFixed(1)+"%"]:["Taux de réussite : en attente de résultats confirmés"]),
            "Le diagramme présente les résultats confirmés et les pronostics encore en attente."
          ]};
        });
      }else{
        const snapshots=await listModelSnapshots("analysis");
        const selected=snapshots.filter(row=>!selectedSport||row.sport===selectedSport);
        if(!selected.length)throw new Error("Aucune analyse M Sports n’a encore été archivée localement.");
        sections=selected.map(row=>{
          const data=row.payload as {date:string;sport:string;provider:string;matchCount:number;analysis:string;generatedAt:string};
          return {title:sportName(row.sport),lines:["Date : "+data.date,"Source : "+data.provider,"Rencontres analysées : "+data.matchCount,"Généré le : "+new Date(data.generatedAt).toLocaleString("fr-FR"),...String(data.analysis||"").split(/\n+/).filter(Boolean)]};
        });
      }
      const outcomeTitle=activeDownloadOutcome==="draws"?" · Matchs nuls":activeDownloadOutcome==="wins"?" · Victoires":activeDownloadOutcome==="mixed"?" · Tickets mixtes":activeDownloadOutcome==="matches"?" · Toutes les rencontres":"";
      const title=(activeDownloadKind==="predictions"?"Pronostics IA":activeDownloadKind==="statistics"?"Statistiques IA":activeDownloadKind==="combined"?"Pronostics et statistiques":activeDownloadKind==="basic-statistics"?"Statistiques simples":activeDownloadKind==="bilan"?"Bilan des pronostics":"Analyses M Sports")+(activeDownloadKind==="predictions"||activeDownloadKind==="combined"?outcomeTitle:"");
      if(!groups&&(!sections||!sections.some(section=>section.lines.length)))throw new Error("Aucune donnée réelle disponible pour ce document.");
      const blob=await buildSportsPdf({title,subtitle:"Rapport MyTeck Sport · résultats, indicateurs et historiques réellement disponibles.",sport:sportLabel,period:activeDownloadKind==="predictions"||activeDownloadKind==="combined"?"PÉRIODE SÉLECTIONNÉE : PRONOSTICS "+(activeDownloadPeriod==="today"?"DU JOUR":activeDownloadPeriod==="3days"?"DES 3 JOURS":"DE LA SEMAINE")+" · Généré le "+new Date().toLocaleString("fr-FR"):"Statistiques disponibles · Généré le "+new Date().toLocaleString("fr-FR"),sections,ticketGroups:groups},setDownloadProgress);
      const periodSuffix=activeDownloadKind==="predictions"||activeDownloadKind==="combined"?"_"+activeDownloadPeriod:"";
      const filename=title.normalize("NFD").replace(/[\\u0300-\\u036f]/g,"").replace(/[^a-z0-9]+/gi,"_").replace(/^_|_$/g,"")+periodSuffix+"_"+(activeDownloadSport==="all"?"Tous_Sports":activeDownloadSport)+"_"+new Date().toISOString().slice(0,10)+".pdf";
      const document:LocalDocument={id:crypto.randomUUID(),name:filename,kind:activeDownloadKind,sport:activeDownloadSport,createdAt:new Date().toISOString(),blob,size:blob.size};
      await saveLocalDocument(document);await refreshLocalArchive();setDownloadMessage("Document prêt. Enregistrement ou partage du PDF…");await deliverPdf(blob,filename);setDownloadMessage("PDF prêt et conservé dans Mes documents sur cet appareil.");setDownloadDone(true);window.setTimeout(()=>setDownloadDone(false),1450);
    }catch(error){setDownloadMessage(error instanceof Error?error.message:"La génération du document a échoué.");}
    finally{window.setTimeout(()=>setDownloadProgress(null),900);}
  };

  const sendMDialogue = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); const question = dialogueInput.trim();
    if (!question || dialogueLoading || !online) return;
    const previous = dialogueMessages.slice(-12);
    const next = [...dialogueMessages, { role: "user" as const, content: question }];
    setDialogueMessages(next); try { localStorage.setItem("myteck-sport-dialogue-v1", JSON.stringify(next)); } catch { /* storage unavailable */ }
    setDialogueInput(""); setDialogueError(""); setDialogueLoading(true);
    try {
      const response = await fetch("/api/m-dialogue/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ question, sport: analysisSport, history: previous }) });
      const payload = await response.json() as { answer?: string; error?: string };
      if (!response.ok) throw new Error(payload.error || "M Dialogue est momentanément indisponible.");
      const answer = payload.answer || "Je n’ai pas pu formuler de réponse.";
      setDialogueMessages(current => [...current, { role: "assistant", content: "" }]);
      for (let offset = 0; offset < answer.length; offset += 4) {
        await new Promise(resolve => window.setTimeout(resolve, 14));
        const partial = answer.slice(0, offset + 4);
        setDialogueMessages(current => { const updated = [...current]; const last = updated.length - 1; if (last >= 0 && updated[last].role === "assistant") updated[last] = { ...updated[last], content: partial }; return updated; });
      }
      setDialogueMessages(current => { try { localStorage.setItem("myteck-sport-dialogue-v1", JSON.stringify(current)); } catch { /* storage unavailable */ } return current; });
    } catch (error) { setDialogueError(error instanceof Error ? error.message : "Impossible de joindre M Dialogue."); }
    finally { setDialogueLoading(false); }
  };
  const sendMChat = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const question = chatInput.trim();
    if (!question || chatLoading || !online) return;
    const userMessage: ChatMessage = { role: "user", content: question };
    const previousMessages = chatMessages.slice(-8);
    setChatMessages((current) => [...current, userMessage]);
    setChatInput("");
    setChatError("");
    setChatLoading(true);
    try {
      const response = await fetch("/api/m-sport/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question, sport: analysisSport, context: dailyAnalysis?.analysis ?? "", history: previousMessages })
      });
      const payload = await response.json() as { answer?: string; error?: string };
      if (!response.ok) throw new Error(payload.error || "M Hello ne peut pas répondre pour le moment.");
      setChatMessages((current) => [...current, { role: "assistant", content: payload.answer || "Je n'ai pas de réponse pour le moment." }]);
    } catch (error) {
      setChatError(error instanceof Error ? error.message : "Connexion à M Hello impossible.");
    } finally {
      setChatLoading(false);
    }
  };

  const askMSport = async (matchArg?: Match, sportArg?: string) => {
    const targetMatch = matchArg ?? selectedMatch;
    if (!targetMatch || !online) return;
    const teams = matchTeams(targetMatch);
    setAiLoading(true);
    setAiError("");
    setAiAnswer("");
    try {
      const response = await fetch("/api/m-sport", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          match: {
            sport: sportArg ?? selectedSport,
            competition: text(targetMatch.competition ?? targetMatch.league ?? targetMatch.strLeague, sportArg ?? selectedSport),
            homeTeam: teams.home,
            awayTeam: teams.away,
            status: matchStatus(targetMatch),
            score: matchScore(targetMatch),
            startTime: matchTime(targetMatch),
            homeRecentForm: recentForm(targetMatch, "home"),
            awayRecentForm: recentForm(targetMatch, "away")
          }
        })
      });
      const payload = await response.json() as { answer?: string; error?: string; quota?: { dailyLimit: number; used: number } };
      if (!response.ok) throw new Error(payload.error || "Analyse indisponible.");
      setAiAnswer(payload.answer || "");
    } catch (error) {
      setAiError(error instanceof Error ? error.message : "M Hello est momentanément indisponible.");
    } finally {
      setAiLoading(false);
    }
  };

  if (authStatus === "loading") return <main className="auth-shell"><div className="auth-loading"><span className="football-loader" aria-hidden="true">⚽</span><strong>MYTECK SPORT</strong><span>Préparation de ton espace…</span></div></main>;
  if (authStatus === "unavailable") return <main className="auth-shell"><section className="auth-card login-card"><div className="login-hero"><div className="login-brand-mark"><img src="/icons/myteck-sport-emblem.svg?v=7" alt="" /></div><span className="login-kicker">VÉRIFICATION SÉCURISÉE</span><h1>MYTECK<br/><span>SPORT</span></h1><p>Ton espace privé et ses comptes autorisés ne sont pas remis en cause.</p><span className="login-hero-ball">⚽</span></div><div className="login-form-area"><div className="login-form-heading"><div className="eyebrow">SERVICE TEMPORAIREMENT INDISPONIBLE</div><h2>Vérification en pause</h2><p>Nous ne parvenons pas à vérifier ta session auprès de la base sécurisée. Cela ne signifie pas que tes comptes ont été supprimés ou que la configuration doit être recommencée.</p></div><button type="button" onClick={()=>{setAuthStatus("loading");setAuthRetry(value=>value+1);}}>Réessayer la vérification</button><div className="login-private-note"><span>●</span> Accès privé conservé · Aucun compte recréé</div></div></section></main>;

  if (authStatus === "unconfigured" && setupToken) return <main className="auth-shell"><section className="auth-card"><img src="/icons/myteck-sport-emblem.svg?v=7" alt="MYTECK SPORT" /><div className="eyebrow">PREMIÈRE CONFIGURATION · LIEN UNIQUE</div><h1>Créer les deux <span>comptes privés</span></h1><p>Définis les deux adresses autorisées et un mot de passe commun. Le mot de passe sera haché avant stockage ; il ne sera pas enregistré en clair.</p><form onSubmit={(event)=>void submitPrivateSetup(event)}><label>Compte 1<input type="email" value={setupEmailOne} readOnly autoComplete="username"/></label><label>Compte 2<input type="email" value={setupEmailTwo} readOnly autoComplete="username"/></label><label>Nouveau mot de passe<input type="password" value={setupPassword} onChange={e=>setSetupPassword(e.target.value)} required minLength={8} maxLength={256} autoComplete="new-password"/></label><label>Confirmer le mot de passe<input type="password" value={setupPasswordConfirm} onChange={e=>setSetupPasswordConfirm(e.target.value)} required minLength={8} maxLength={256} autoComplete="new-password"/></label><button type="submit" disabled={setupLoading}>{setupLoading?"Création sécurisée…":"Créer les deux comptes"}</button>{setupError&&<small className="auth-error">{setupError}</small>}</form><small className="auth-foot">Ce lien ne peut être utilisé qu'une seule fois et expire automatiquement.</small></section></main>;

  if (authStatus === "unconfigured" && !setupToken) return <main className="auth-shell"><section className="auth-card login-card setup-pending-card"><div className="login-hero"><div className="login-brand-mark"><img src="/icons/myteck-sport-emblem.svg?v=7" alt="" /></div><span className="login-kicker">ESPACE SPORTIF PERSONNEL</span><h1>MYTECK<br/><span>SPORT</span></h1><p>Ton espace privé est prêt. Il reste à activer les deux comptes autorisés.</p><span className="login-hero-ball">⚽</span></div><div className="login-form-area"><div className="login-form-heading"><div className="eyebrow">CONFIGURATION SÉCURISÉE</div><h2>Dernière étape</h2><p>La création des comptes doit être finalisée avec le lien de configuration à usage unique. L'accès aux données reste fermé jusque-là.</p></div><section className="setup-access-panel" aria-label="Comptes autorisés"><div className="setup-access-heading"><div><span className="setup-access-kicker">ACCÈS RESTREINT</span><h3>Comptes habilités</h3></div><span className="setup-access-count">02 <small>comptes</small></span></div><p className="setup-access-description">Seules ces deux adresses peuvent accéder à MYTECK SPORT.</p><div className="setup-account-list"><div className="setup-account-row"><span className="setup-account-number">01</span><div className="setup-account-details"><span className="setup-account-label">Compte principal</span><b>ongouda.lionel.cherel@gmail.com</b></div><span className="setup-account-check" aria-label="Autorisé">✓</span></div><div className="setup-account-divider"/><div className="setup-account-row"><span className="setup-account-number">02</span><div className="setup-account-details"><span className="setup-account-label">Second compte</span><b>cherel.elembe@facsciences-uy1.cm</b></div><span className="setup-account-check" aria-label="Autorisé">✓</span></div></div><div className="setup-access-foot"><span>●</span> Aucun autre compte ne sera accepté.</div></section><div className="login-private-note"><span>●</span> Aucun autre compte ne peut accéder à l'application.</div></div></section></main>;

  if (authStatus === "anonymous") return <main className="auth-shell"><section className="auth-card login-card"><div className="login-hero"><div className="login-brand-mark"><img src="/icons/myteck-sport-emblem.svg?v=7" alt="" /></div><span className="login-kicker">TON UNIVERS SPORTIF PRIVÉ</span><h1>Le sport.<br/><span>À ton rythme.</span></h1><p>Scores, analyses et émotions sportives réunis dans ton espace personnel.</p><div className="login-orbit orbit-one"/><div className="login-orbit orbit-two"/><span className="login-hero-ball">⚽</span></div><div className="login-form-area"><div className="login-form-heading"><div className="eyebrow">ACCÈS SÉCURISÉ</div><h2>Heureux de te revoir</h2><p>Connecte-toi pour retrouver ton espace MYTECK SPORT.</p></div><form onSubmit={(event)=>void submitLogin(event)}><label>Adresse e-mail<input type="email" autoComplete="username" placeholder="nom@exemple.com" value={loginEmail} onChange={event=>setLoginEmail(event.target.value)} required /></label><label>Mot de passe<input type="password" autoComplete="current-password" placeholder="Ton mot de passe" value={loginPassword} onChange={event=>setLoginPassword(event.target.value)} required /></label><button type="submit" disabled={loginLoading}>{loginLoading?<><span className="button-ball">⚽</span> Connexion…</>:"Entrer dans mon espace"}</button>{loginError&&<small className="auth-error">{loginError}</small>}</form><div className="login-private-note"><span>●</span> Espace privé · Deux comptes autorisés uniquement</div></div></section></main>;

  return (
    <main className="shell">
      <header className="topbar">
        <button className="menu-toggle" aria-label="Ouvrir le menu des sports" aria-expanded={sidebarOpen} onClick={() => { if (bookmakerDetailMatch) { closeBookmakerOdds(); setSidebarOpen(true); } else setSidebarOpen((value) => !value); }}>☰</button>
        <a className="brand" href="/" onClick={(event) => { event.preventDefault(); navigateToPage("home"); }} aria-label="MYTECK SPORT accueil"><img className="brand-logo" src="/icons/myteck-sport-emblem.svg?v=7" alt="" /><span>MYTECK <b>SPORT</b></span></a>
        <nav className="top-nav" aria-label="Navigation principale"><a href="#scores" onClick={event => { event.preventDefault(); navigateToPage("home", "#scores"); }}>Scores</a><button onClick={() => navigateToPage("catalog")}>Sports</button><button onClick={() => navigateToPage("picks")}>Pronostics</button><button onClick={() => navigateToPage("stats")}>Statistiques</button><button onClick={() => {navigateToPage("ai-center");setAiCenterTab("stats");}}>M Statistics</button><button onClick={() => navigateToPage("news")}>Infos</button><button onClick={() => navigateToPage("analysis")}>M SPORT</button></nav>
        <div className="topbar-tools">
          <span className={"profile-presence " + (online ? "is-online" : "is-offline")} title={online ? "Connecté à Internet" : "Hors connexion"} aria-label={online ? "En ligne" : "Hors ligne"}></span>
          <button className={notificationsOpen ? "notification-bell active" : "notification-bell"} aria-label="Ouvrir les notifications" aria-expanded={notificationsOpen} onClick={() => {setNotificationsOpen(value=>!value);setDownloadMenuOpen(false);}}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 9a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/></svg>{notifications.some((item) => !item.read) && <i>{notifications.filter((item) => !item.read).length > 99 ? "99+" : notifications.filter((item) => !item.read).length}</i>}</button>
          <button type="button" className={"download-hub-button"+(downloadMenuOpen?" is-open":"")+(downloadProgress!==null?" is-downloading":"")+(downloadDone?" is-done":"")} style={downloadProgress!==null?{background:`conic-gradient(var(--accent) ${downloadProgress}%, #e5eee8 0)`}:undefined} aria-label="Centre de téléchargement" aria-expanded={downloadMenuOpen} title={downloadDone?"Téléchargement terminé":downloadProgress!==null?"Téléchargement en cours":"Télécharger"} onClick={()=>{setDownloadMenuOpen(value=>!value);setDownloadStage("kind");setNotificationsOpen(false);void refreshLocalArchive();}}>
            {downloadDone?<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4.5 4.5L19 7"/></svg>:<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 17v4h16v-4"/></svg>}
          </button>
          <button className="profile-button" aria-label="Ouvrir mon profil" onClick={() => navigateToPage("profile")}><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8" r="3.5"/><path d="M4.5 20c.5-4 3.1-6 7.5-6s7 2 7.5 6"/></svg></button>
          <span className={online ? "status online" : "status offline"}><i /> {online ? "En ligne" : "Hors connexion"}</span>
          {downloadMenuOpen && createPortal(<section className="download-hub-menu" role="dialog" aria-label="Centre de téléchargement">
            <div className="download-hub-head"><div><span>MYTECK SPORT</span><b>{downloadStage==="kind"?"Centre de téléchargement":downloadStage==="sport"?"Choisir une discipline":downloadStage==="period"?"Choisir une période":"Choisir le contenu du PDF"}</b></div><button type="button" aria-label="Fermer" onClick={()=>setDownloadMenuOpen(false)}>×</button></div>
            {downloadStage==="kind" && <div className="download-hub-options">
              <button type="button" onClick={()=>{setDownloadKind("predictions");setDownloadStage("sport");}}><i>✦</i><span><b>Pronostics IA</b><small>Tickets et sélections par période</small></span><em>›</em></button>
              <button type="button" onClick={()=>{setDownloadKind("statistics");setDownloadStage("sport");}}><i>▥</i><span><b>Statistiques IA</b><small>Indicateurs et performances des modèles</small></span><em>›</em></button>
              <button type="button" onClick={()=>{setDownloadKind("combined");setDownloadStage("sport");}}><i>▤</i><span><b>Pronostics et statistiques</b><small>Un rapport complet dans un seul PDF</small></span><em>›</em></button>
              <button type="button" onClick={()=>{setDownloadKind("basic-statistics");setDownloadStage("sport");}}><i>▦</i><span><b>Statistiques simples</b><small>Résultats et chiffres, sans analyse IA</small></span><em>›</em></button>
            </div>}
            {downloadStage==="sport" && <div className="download-hub-options download-hub-sports"><button type="button" className="download-hub-back" onClick={()=>setDownloadStage("kind")}>‹ Retour</button><button type="button" onClick={()=>{if(downloadKind==="predictions"||downloadKind==="combined"){setDownloadSport("all");setDownloadStage("period");}else void exportLocalReport({kind:downloadKind,sport:"all"});}}><i>◎</i><span><b>Tous les sports</b><small>Regrouper les disciplines disponibles</small></span><em>›</em></button>{SPORT_CATALOG.map(sport=><button type="button" key={sport.slug} onClick={()=>{setDownloadSport(sport.slug);if(downloadKind==="predictions"||downloadKind==="combined")setDownloadStage("period");else void exportLocalReport({kind:downloadKind,sport:sport.slug});}}><i className="download-sport-mark">{sport.name.slice(0,1)}</i><span><b>{sport.name}</b><small>Créer le rapport pour {sport.name}</small></span><em>›</em></button>)}</div>}
            {downloadStage==="period" && <div className="download-hub-options"><button type="button" className="download-hub-back" onClick={()=>setDownloadStage("sport")}>‹ Retour</button>{([{id:"today",label:"Aujourd'hui",hint:"Pronostics du jour",icon:"1"},{id:"3days",label:"3 jours",hint:"Pronostics sur trois jours",icon:"3"},{id:"week",label:"7 jours",hint:"Pronostics de la semaine",icon:"7"}] as const).map(period=><button key={period.id} type="button" onClick={()=>{setDownloadPeriod(period.id);if(downloadKind==="predictions"||downloadKind==="combined")setDownloadStage("outcome");else void exportLocalReport({kind:downloadKind,sport:downloadSport,period:period.id});}}><i>{period.icon}</i><span><b>{period.label}</b><small>{period.hint}</small></span><em>›</em></button>)}</div>}
            {downloadStage==="outcome" && <div className="download-hub-options"><button type="button" className="download-hub-back" onClick={()=>setDownloadStage("period")}>‹ Retour</button><button type="button" onClick={()=>void exportLocalReport({kind:downloadKind,sport:downloadSport,period:downloadPeriod,outcome:"matches"})}><i>▤</i><span><b>Toutes les rencontres</b><small>Chaque pronostic disponible, sans regroupement</small></span><em>›</em></button><button type="button" onClick={()=>void exportLocalReport({kind:downloadKind,sport:downloadSport,period:downloadPeriod,outcome:"draws"})}><i>N</i><span><b>Matchs nuls</b><small>Uniquement les sélections Match nul</small></span><em>›</em></button><button type="button" onClick={()=>void exportLocalReport({kind:downloadKind,sport:downloadSport,period:downloadPeriod,outcome:"wins"})}><i>1/2</i><span><b>Victoires</b><small>Pronostics victoire domicile ou extérieur</small></span><em>›</em></button><button type="button" onClick={()=>void exportLocalReport({kind:downloadKind,sport:downloadSport,period:downloadPeriod,outcome:"mixed"})}><i>✦</i><span><b>Tickets mixtes</b><small>Meilleure issue estimée pour chaque rencontre</small></span><em>›</em></button><button type="button" onClick={()=>void exportLocalReport({kind:downloadKind,sport:downloadSport,period:downloadPeriod,outcome:"all"})}><i>▦</i><span><b>4 profils de tickets IA</b><small>Prudent, équilibré, ambitieux et stratégique</small></span><em>›</em></button></div>}
            {downloadProgress!==null && <div className="download-hub-status"><div className="download-hub-progress"><span style={{width:downloadProgress+"%"}}/></div><b>{downloadProgress}%</b><small>{downloadMessage||"Préparation du PDF…"}</small></div>}
            <button type="button" className="download-hub-library" onClick={()=>{setDownloadMenuOpen(false);setActivePage("downloads");void refreshLocalArchive();}}>Voir mes documents enregistrés ↗</button>
          </section>, document.body)}
        </div>
      </header>
      {(() => {
        const waiting = ((activePage === "home" || activePage === "sport") && loading && Object.keys(items).length === 0)
          || (activePage === "picks" && picksLoading && picks.length === 0 && marketMatches.length === 0)
          || (activePage === "news" && newsLoading && newsArticles.length === 0)
          || (activePage === "stats" && standingsLoading && !standingsPayload)
         
          || (activePage === "analysis" && dailyAnalysisLoading && !dailyAnalysis);
        if (!waiting) return null;
        const label = activePage === "picks" ? "Analyse des rencontres et probabilités…"
          : activePage === "news" ? "Actualisation des informations sportives…"
          : activePage === "stats" ? "Chargement des statistiques…"
          : activePage === "analysis" ? "M Hello prépare la réponse…"
          : "Synchronisation des rencontres…";
        return <div className="page-loading-overlay" role="status" aria-live="polite"><div className="page-loading-card"><span className="football-loader" aria-hidden="true">⚽</span><b>{label}</b><small>MYTECK SPORT · Chargement</small></div></div>;
      })()}
      {installHelpOpen && <section className="install-help-panel" role="dialog" aria-label="Installer MYTECK SPORT"><button className="install-help-close" onClick={() => setInstallHelpOpen(false)} aria-label="Fermer">×</button><div className="eyebrow">APPLICATION MYTECK SPORT</div><h2>Installer sur cet appareil</h2><p><b>iPhone / iPad :</b> ouvre le menu Partager de Safari, puis choisis « Sur l’écran d’accueil » et « Ajouter ».</p><p><b>Android :</b> ouvre le menu du navigateur puis choisis « Installer l’application » ou « Ajouter à l’écran d’accueil ».</p><p><b>Ordinateur :</b> utilise l’icône d’installation affichée dans la barre d’adresse, si ton navigateur la propose.</p><small>Une fois installée, l’application peut fonctionner hors ligne et recevoir les alertes si les notifications sont autorisées et configurées.</small></section>}
      {notificationsOpen && <section className="notification-center" aria-label="Centre de notifications">
        <div className="notification-center-head">
          <div className="notification-title-wrap"><div className="eyebrow">MYTECK SPORT · ALERTES</div><h2>Notifications <span className="notification-count">{notifications.length}</span></h2><p>{notifications.filter(item=>!item.read).length ? notifications.filter(item=>!item.read).length+" nouvelle(s) à consulter" : "Tu es à jour."}</p></div>
          <button className="notification-close" aria-label="Fermer les notifications" onClick={()=>setNotificationsOpen(false)}>×</button>
        </div>
        <div className="notification-toolbar">
          <button className={soundEnabled?"notification-tool active":"notification-tool"} onClick={()=>{const next=!soundEnabled;setSoundEnabled(next);localStorage.setItem("myteck-sport-sound-enabled",String(next));if(next)playSportNotificationSound();}}>{soundEnabled?"♫ Son activé":"♫ Activer le son"}</button>
          <button className="notification-tool" disabled={!notifications.some(item=>!item.read)} onClick={()=>{const updated=notifications.map(item=>({...item,read:true}));setNotifications(updated);localStorage.setItem("myteck-sport-notifications-v1",JSON.stringify(updated));}}>Tout lire</button>
          { "Notification" in window && pushState !== "Alertes activées" && <button className="notification-tool" onClick={()=>void enablePushNotifications()}>{pushState || "Activer les alertes"}</button>}
          <button className="notification-tool danger" disabled={notificationAction||!notifications.length} onClick={async()=>{setNotificationAction(true);const clearBefore=Date.now();try{localStorage.setItem("myteck-sport-notification-clear-before-v1",String(clearBefore));}catch{}const currentIds=notifications.map(item=>item.id);let previous:string[]=[];try{previous=JSON.parse(localStorage.getItem("myteck-sport-notification-tombstones-v1")||"[]");}catch{}const deletedIds=[...new Set([...previous,...currentIds])].slice(-1000);try{localStorage.setItem("myteck-sport-notification-tombstones-v1",JSON.stringify(deletedIds));localStorage.setItem("myteck-sport-notifications-v1","[]");}catch{}setNotifications([]);setToast(null);try{const response=await fetch("/api/notifications",{method:"DELETE",cache:"no-store"});if(!response.ok)console.warn("Remote notification cleanup deferred; local deletion is retained.");}catch(error){console.warn("Remote notification cleanup deferred.",error);}finally{setNotificationAction(false);}}}>{notificationAction?"Suppression…":"Tout effacer"}</button>
        </div>
        <div className="notification-list">
          {notifications.length ? notifications.map(item=><article key={item.id} className={item.read?"notification-item":"notification-item unread"}>
            <span className={"notification-kind "+item.kind}>{item.kind==="goal"?"⚽":item.kind==="live"?"●":item.kind==="news"?"▤":item.kind==="analysis"?"✦":item.kind==="prediction"?"✧":"▣"}</span>
            <button className="notification-open" onClick={()=>{const updated=notifications.map(entry=>entry.id===item.id?{...entry,read:true}:entry);setNotifications(updated);localStorage.setItem("myteck-sport-notifications-v1",JSON.stringify(updated));setNotificationsOpen(false);window.location.href=item.href;}}>
              <span className="notification-item-heading"><b>{item.title}</b>{!item.read&&<i>Nouveau</i>}</span><span>{item.message}</span><small>{new Date(item.createdAt).toLocaleString("fr-FR",{dateStyle:"medium",timeStyle:"short"})}</small>
            </button>
            <button className="notification-delete" aria-label={"Supprimer "+item.title} disabled={notificationAction} onClick={async event=>{event.stopPropagation();setNotificationAction(true);let deletedIds:string[]=[];try{deletedIds=JSON.parse(localStorage.getItem("myteck-sport-notification-tombstones-v1")||"[]");}catch{}if(!deletedIds.includes(item.id))deletedIds.push(item.id);try{localStorage.setItem("myteck-sport-notification-tombstones-v1",JSON.stringify(deletedIds.slice(-1000)));}catch{}const updated=notifications.filter(entry=>entry.id!==item.id);setNotifications(updated);try{localStorage.setItem("myteck-sport-notifications-v1",JSON.stringify(updated));}catch{}if(toast?.id===item.id)setToast(null);try{if(/^[a-f0-9-]{16,64}$/i.test(item.id)){const response=await fetch("/api/notifications?id="+encodeURIComponent(item.id),{method:"DELETE",cache:"no-store"});if(!response.ok)console.warn("Remote notification cleanup deferred; local deletion is retained.");}}catch(error){console.warn("Remote notification cleanup deferred.",error);}finally{setNotificationAction(false);}}}>×</button>
          </article>) : <div className="notification-empty-state"><span>✓</span><b>Aucune notification</b><p>Les alertes de scores, de matchs et d’analyses apparaîtront ici.</p></div>}
        </div>
      </section>}
      {toast && <aside className={"live-notification-toast sport-toast " + toast.kind} role="status" aria-live="polite">
        <span className="live-notification-icon">{toast.kind === "goal" ? "⚽" : toast.kind === "news" ? "📰" : toast.kind === "analysis" ? "✳" : toast.kind === "prediction" ? "✧" : toast.kind === "live" ? "🔴" : "🏟️"}</span>
        <span className="live-notification-copy"><b>{toast.title}</b><small>{toast.message}</small></span>
        <a className="live-notification-action" href={toast.href} onClick={event => { if (toast.kind === "prediction") { event.preventDefault(); const updated = notifications.map(item => item.id === toast.id ? { ...item, read: true } : item); setNotifications(updated); try { localStorage.setItem("myteck-sport-notifications-v1", JSON.stringify(updated)); } catch { /* keep the in-memory read state */ } const target = new URL(toast.href, window.location.origin); const sport = target.searchParams.get("sport"); if (sport && SPORT_CATALOG.some(item => item.slug === sport)) setPicksSport(sport); setActivePage("pronostic-ia"); window.history.pushState({}, "", toast.href); window.scrollTo({ top: 0, behavior: "smooth" }); } setToast(null); }}>Ouvrir ↗</a>
        <button className="live-notification-close" aria-label="Fermer la notification" onClick={() => setToast(null)}>×</button>
      </aside>}
      <aside className={sidebarOpen ? "sports-sidebar is-open" : "sports-sidebar"} aria-label="Navigation sportive">
        <div className="sidebar-drawer-head">
          <div className="sidebar-drawer-brand"><img className="sidebar-logo" src="/icons/myteck-sport-emblem.svg?v=7" alt="MYTECK SPORT" /><div><small>MYTECK SPORT</small><h2>Navigation</h2><p>Accès rapide à tous les sports</p></div></div>
          <button className="sidebar-close" onClick={() => setSidebarOpen(false)} aria-label="Fermer le menu">×</button>
        </div>
        <div className="sidebar-install-card"><span className="sidebar-action-icon">⇩</span><div><b>Installer MYTECK SPORT</b><small>{isInstalled ? "Application installée" : "Accès rapide sur votre écran d’accueil"}</small></div><button onClick={() => void installApp()} disabled={isInstalled}>{isInstalled ? "Installée" : "Installer"}</button></div>
        <button className="sidebar-push-action" onClick={() => void enablePushNotifications()}><span className="sidebar-action-icon">♧</span><div><b>Alertes sportives</b><small>{pushState || "Recevoir les buts, matchs et actualités"}</small></div><i>{pushState === "Alertes activées" ? "ON" : "ACTIVER"}</i></button>
        <button className={activePage === "profile" ? "sidebar-link selected" : "sidebar-link"} onClick={() => { navigateToPage("profile"); }}><span className="drawer-icon"><SidebarIcon slug="home" /></span><div><b>Mon profil</b><small>Mes informations personnelles</small></div></button>
        <button className={activePage === "dialogue" ? "sidebar-link selected" : "sidebar-link"} onClick={() => { navigateToPage("dialogue"); }}><span className="drawer-icon"><SidebarIcon slug="spark" /></span><div><b>M Dialogue</b><small>Assistant conversationnel indépendant</small></div></button>
         <p className="sidebar-group-label">DÉCOUVRIR</p>
        <button className={activePage === "home" ? "sidebar-link selected" : "sidebar-link"} onClick={() => { navigateToPage("home"); }}><span className="drawer-icon"><SidebarIcon slug="home" /></span><div><b>Accueil & scores</b><small>Rencontres et résultats sportifs</small></div></button>
        <button className={activePage === "upcoming" ? "sidebar-link selected" : "sidebar-link"} onClick={() => { navigateToPage("upcoming"); }}><span className="drawer-icon"><SidebarIcon slug="stats" /></span><div><b>À venir</b><small>Calendrier multisport · 7 prochains jours</small></div></button>
        <button className={activePage === "picks" ? "sidebar-link selected" : "sidebar-link"} onClick={() => { navigateToPage("picks"); }}><span className="drawer-icon"><SidebarIcon slug="spark" /></span><div><b>Pronostics & cotes</b><small>Probabilités et cotes équitables du modèle</small></div></button>
        <button className={activePage === "selections" ? "sidebar-link selected" : "sidebar-link"} onClick={() => { setPicksSport("football"); setPicksLeague("all"); navigateToPage("selections"); }}><span className="drawer-icon"><SidebarIcon slug="spark" /></span><div><b>M Predictions</b><small>Marchés sportifs classés par probabilité</small></div></button>
        <button className={activePage === "pronostic-ia" ? "sidebar-link selected" : "sidebar-link"} onClick={() => { setPicksLeague("all"); navigateToPage("pronostic-ia"); }}><span className="drawer-icon"><SidebarIcon slug="spark" /></span><div><b>Pronostic IA</b><small>Tickets intelligents · jour, 3 jours et semaine</small></div>{notifications.filter(item => item.kind === "prediction" && !item.read).length > 0 && <span className="sidebar-count">{notifications.filter(item => item.kind === "prediction" && !item.read).length > 99 ? "99+" : notifications.filter(item => item.kind === "prediction" && !item.read).length}</span>}</button>
        <button className={activePage === "bilan" ? "sidebar-link selected" : "sidebar-link"} onClick={() => { navigateToPage("bilan"); }}><span className="drawer-icon"><SidebarIcon slug="stats" /></span><div><b>M Predictions · Bilan</b><small>Pronostics archivés et résultats vérifiés</small></div></button>
        <button className={activePage === "laboratory" ? "sidebar-link selected" : "sidebar-link"} onClick={() => { navigateToPage("laboratory"); }}><span className="drawer-icon"><SidebarIcon slug="spark" /></span><div><b>M Sports · Laboratoire</b><small>Performances, apprentissage et qualité des données</small></div></button>
         <button className={activePage === "analysis" ? "sidebar-link selected" : "sidebar-link"} onClick={() => { navigateToPage("analysis"); }}><span className="drawer-icon"><SidebarIcon slug="spark" /></span><div><b>Analyses M Sports</b><small>Rapports quotidiens et M Hello</small></div></button>
        <button className={activePage === "stats" ? "sidebar-link selected" : "sidebar-link"} onClick={() => { navigateToPage("stats"); }}><span className="drawer-icon"><SidebarIcon slug="stats" /></span><div><b>Statistiques sportives</b><small>Résultats et performances sur 7 jours</small></div></button>
        <button className={activePage === "ai-center" ? "sidebar-link selected" : "sidebar-link"} onClick={() => { setAiCenterTab("stats"); navigateToPage("ai-center"); }}><span className="drawer-icon"><SidebarIcon slug="spark" /></span><div><b>M Statistics & Predictions</b><small>Historique des analyses et rencontres à venir</small></div></button>
        <button className={activePage === "downloads" ? "sidebar-link selected" : "sidebar-link"} onClick={() => { navigateToPage("downloads"); void refreshLocalArchive(); }}><span className="drawer-icon"><SidebarIcon slug="stats" /></span><div><b>Téléchargements</b><small>Rapports PDF et archives hors ligne</small></div></button>
        <button className={activePage === "news" ? "sidebar-link selected" : "sidebar-link"} onClick={() => { navigateToPage("news"); }}><span className="drawer-icon"><SidebarIcon slug="news" /></span><div><b>Informations</b><small>Actualités, blessures et transferts</small></div></button>
        <button className={activePage === "catalog" ? "sidebar-link selected" : "sidebar-link"} onClick={() => { navigateToPage("catalog"); }}><span className="drawer-icon"><SidebarIcon slug="football" /></span><div><b>Explorer les sports</b><small>Choisir parmi 20 disciplines</small></div></button>
        <p className="sidebar-group-label">SPORTS · 20 DISCIPLINES</p>
        {["Sports collectifs","Sports de raquette","Sports de combat","Sports individuels","Sports mécaniques","E-sport"].map((group) => <div className="sidebar-group" key={group}><span>{group}</span>{SPORT_CATALOG.filter((sport) => sport.group === group).map((sport) => <button key={sport.slug} className={activePage === "sport" && selectedCatalogSport === sport.slug ? "sidebar-link selected" : "sidebar-link"} onClick={() => { setSelectedCatalogSport(sport.slug); navigateToPage("sport"); setActive(sport.slug in sportKeys ? (sport.name as Sport) : "Tous"); setSportGender("Tous"); setSportAge("Tous"); setSportCompetition("Toutes"); setSidebarOpen(false); }}><span className="drawer-icon"><SidebarIcon slug={sport.slug} /></span><div><b>{sport.name}</b><small>{sport.description}</small></div><em>{sport.supported ? "LIVE" : "AGENDA"}</em></button>)}</div>)}
        <div className="sidebar-foot">MYTECK SPORT <span>Multisport · Gratuit</span></div>
      </aside>
      {sidebarOpen && <button className="sidebar-scrim" aria-label="Fermer le menu" onClick={() => setSidebarOpen(false)} />}
      {activePage === "downloads" && <section className="local-downloads-page section">
        <div className="local-downloads-hero"><div className="eyebrow">MYTECK SPORT · ARCHIVE PERSONNELLE</div><h1>Téléchargements <span>& documents</span></h1><p>Retrouve tes pronostics et rapports enregistrés sur cet appareil, même sans connexion.</p><div className="local-downloads-status"><i/> Stockage local PWA · {localPredictionArchives.length} archive(s) · {localDocuments.length} document(s)</div></div>
        <div className="local-documents-card"><header><div><div className="eyebrow">BIBLIOTHÈQUE LOCALE</div><h2>Mes documents</h2><p>Les PDF déjà créés sur cet appareil.</p></div><div className="local-documents-actions"><button onClick={()=>void refreshLocalArchive()}>↻ Actualiser</button><button className="local-documents-delete-all" disabled={!localDocuments.length} onClick={()=>void removeAllLocalPdfs()}>Tout supprimer</button></div></header>{downloadMessage&&<p className="local-documents-feedback" role="status">{downloadMessage}</p>}{localDocuments.length?localDocuments.map(document=><article key={document.id}><span className="local-pdf-icon">PDF</span><div><b>{document.name}</b><small>{new Date(document.createdAt).toLocaleString("fr-FR")} · {(document.size/1024/1024).toFixed(2)} Mo</small></div><div className="local-document-item-actions"><button aria-label={"Télécharger "+document.name} title="Télécharger" onClick={()=>void deliverPdf(document.blob,document.name)}>↓</button><button className="local-document-delete" aria-label={"Supprimer "+document.name} title="Supprimer" onClick={()=>void removeLocalPdf(document)}>×</button></div></article>):<div className="empty-state">Aucun PDF enregistré pour le moment. Tes rapports apparaîtront ici.</div>}<small className="local-documents-note">La suppression concerne la bibliothèque MyTeck Sport sur cet appareil. Les copies déjà enregistrées dans Fichiers ou Téléchargements restent indépendantes.</small></div>
      </section>}
      {activePage === "upcoming" && <section className="upcoming-page section">
        <div className="upcoming-hero"><div className="eyebrow">MYTECK SPORT · AGENDA MULTISPORT</div><h1>À <span>venir</span></h1><p>Les prochaines rencontres et grands rendez-vous sportifs des sept prochains jours.</p><div className="upcoming-meta">{upcomingMatches.length} rencontre(s) vérifiée(s) · actualisation toutes les 5 minutes</div></div>
        <div className="upcoming-filters"><label>Discipline<select value={upcomingSport} onChange={e=>setUpcomingSport(e.target.value)}><option value="all">Tous les sports</option>{SPORT_CATALOG.map(s=><option key={s.slug} value={s.slug}>{s.name}</option>)}</select></label><label>Jour<select value={upcomingDay} onChange={e=>setUpcomingDay(e.target.value)}><option value="all">Toute la semaine</option>{Array.from({length:7},(_,i)=><option key={i} value={dateKey(i)}>{new Date(dateKey(i)+"T12:00:00").toLocaleDateString("fr-FR",{weekday:"long",day:"numeric",month:"short"})}</option>)}</select></label></div>
        {upcomingLoading&&<div className="empty-state">Recherche des calendriers sportifs et vérification des rencontres…</div>}
        {upcomingError&&<div className="empty-state">{upcomingError}</div>}
        <div className="upcoming-grid">{upcomingMatches.filter(item=>(upcomingSport==="all"||item.sport===upcomingSport)&&(upcomingDay==="all"||text(item.match.start_time??item.match.date??item.match.dateEvent??item.match.date_utc,"").slice(0,10)===upcomingDay)).map((item,index)=>{
          const teams=matchTeams(item.match);const kickoff=upcomingKickoff(item.match);const league=text(item.match.competition??item.match.league??item.match.strLeague,SPORT_CATALOG.find(s=>s.slug===item.sport)?.name||item.sport);const id=[item.sport,teams.home,teams.away,kickoff.slice(0,16)].join("|");
          const homeModel=modelRatings[item.sport+"|"+teamIdentity(teams.home)];const awayModel=modelRatings[item.sport+"|"+teamIdentity(teams.away)];const nativePrediction=item.sport==="football"?(footballPredictions[footballPredictionKey(teams.home,teams.away,kickoff)]??null):buildPrediction({...predictionValidationContext(mSportsStatus?.validationBySport?.[item.sport]),...item.match,home_elo_rating:homeModel?.rating,away_elo_rating:awayModel?.rating,home_elo_matches:homeModel?.matches,away_elo_matches:awayModel?.matches},item.sport);
          return <article className="upcoming-card" key={id}><div className="upcoming-card-top"><span>{SPORT_CATALOG.find(s=>s.slug===item.sport)?.icon} {SPORT_CATALOG.find(s=>s.slug===item.sport)?.name}</span><small>{league}</small></div><div className="upcoming-date">{kickoff?new Date(kickoff).toLocaleString("fr-FR",{weekday:"short",day:"numeric",month:"short",hour:"2-digit",minute:"2-digit"}):"Horaire non communiqué"}</div><div className="upcoming-teams"><b>{teams.home}</b><span>VS</span><b>{teams.away}</b></div><button className="upcoming-prediction-toggle" onClick={()=>{setHistorySport(item.sport);setCompareTeamA(teams.home);setCompareTeamB(teams.away);setActivePage("stats");window.history.pushState({}, "", "/?page=stats&sport="+encodeURIComponent(item.sport)+"&teamA="+encodeURIComponent(teams.home)+"&teamB="+encodeURIComponent(teams.away));window.scrollTo({top:0,behavior:"smooth"});}}>Comparer les statistiques ↗</button><button className="upcoming-prediction-toggle" onClick={()=>setUpcomingPredictionOpen(upcomingPredictionOpen===id?null:id)}>{upcomingPredictionOpen===id?"Masquer":"Prévisions M Sports ↓"}</button><button className="upcoming-prediction-toggle" onClick={()=>void openBookmakerOdds({game:teams.home+" – "+teams.away,gameTimeUtc:kickoff||null,competition:league,sport:item.sport,homeTeam:teams.home,awayTeam:teams.away,providerFixtureId:text(item.match.id??item.match.eventId??item.match.fixture_id,""),fixtureProvider:text(item.match.provider??item.match.source,"")})}>Cotes & marchés ↗</button>{upcomingPredictionOpen===id&&<div className="upcoming-prediction">{nativePrediction?<><b>{nativePrediction.label}</b><span>{nativePrediction.home}% domicile{nativePrediction.draw===null?"":" · "+nativePrediction.draw+"% nul"} · {nativePrediction.away}% extérieur</span><small>{nativePrediction.engine} · Confiance des données : {nativePrediction.confidence}</small><small>{nativePrediction.explanation}</small></>:<p>Le modèle M Sports ne dispose pas encore d’un historique suffisant pour les deux équipes. Aucun pourcentage n’est inventé.</p>}</div>}<div className="upcoming-bookmakers"><b>Cotes bookmakers</b><p>Non disponibles : aucun flux de cotes bookmaker authentifié et vérifié n'est actuellement connecté.</p></div></article>;
        })}</div>
        <div className="upcoming-disclaimer">La disponibilité des rencontres varie selon les compétitions. Les prévisions sont indicatives et ne constituent pas des cotes de bookmaker.</div>
      </section>}
      {activePage === "sport" && (() => {
        const sport = SPORT_CATALOG.find((item) => item.slug === selectedCatalogSport) ?? SPORT_CATALOG[0];
        return <section className="sport-page section">
          <div className="sport-page-kicker">ESPACE SPORTIF DÉDIÉ · MYTECK SPORT</div>
          <div className="sport-page-title"><span>{sport.icon}</span><div><div className="eyebrow">{sport.group.toUpperCase()}</div><h1>{sport.name}</h1><p>{sport.description}</p></div><span className={sport.supported ? "coverage-badge connected" : "coverage-badge"}>{sport.supported ? "LIVE + CALENDRIER" : "CALENDRIER · LIVE NON DISPONIBLE"}</span></div>
          <div className="sport-filter-grid">
            <label>Championnat<select value={sportCompetition} onChange={(event) => setSportCompetition(event.target.value)}>{["Toutes", ...sport.competitions].map((value) => <option key={value}>{value}</option>)}</select></label>
            <label>Catégorie<select value={sportGender} onChange={(event) => setSportGender(event.target.value)}>{["Tous", ...sport.genders].map((value) => <option key={value}>{value}</option>)}</select></label>
            <label>Âge<select value={sportAge} onChange={(event) => setSportAge(event.target.value)}>{["Tous", ...sport.ageGroups].map((value) => <option key={value}>{value}</option>)}</select></label>
          </div>
          <div className="sport-tabs" aria-label="Navigation de l'espace sportif">
            <button className="active" onClick={() => { setActivePage("sport"); setDayOffset(0); setLiveOnly(false); document.getElementById("scores")?.scrollIntoView({ behavior: "smooth" }); }}>Rencontres</button>
            <button onClick={() => { setActivePage("sport"); setDayOffset(0); setLiveOnly(true); document.getElementById("scores")?.scrollIntoView({ behavior: "smooth" }); }}>En direct</button>
            <button onClick={() => { setActivePage("sport"); setDayOffset(-1); setLiveOnly(false); document.getElementById("scores")?.scrollIntoView({ behavior: "smooth" }); }}>Résultats</button>
            <button onClick={() => { setActivePage("stats"); document.getElementById("classements")?.scrollIntoView({ behavior: "smooth" }); }}>Classements</button>
            <button onClick={() => { setActivePage("stats"); document.getElementById("classements")?.scrollIntoView({ behavior: "smooth" }); }}>Statistiques</button>
          </div>
          <div className="sport-data-banner"><b>{sport.supported ? "Scores en direct et calendrier disponibles selon la compétition." : "Le calendrier est consulté ; aucun flux live fiable n’est encore disponible pour cette discipline."}</b><span>Les événements, scores, classements et statistiques sont affichés uniquement lorsque les données sont confirmées. La couverture peut varier selon les compétitions.</span></div>
          <div className="sport-live-preview"><div><div className="eyebrow">CENTRE DE RENCONTRES</div><h2>{sportCompetition === "Toutes" ? "Toutes les compétitions" : sportCompetition}</h2></div><span>{filteredShown.length} rencontre(s) trouvée(s)</span></div>
        </section>;
      })()}
      {activePage === "catalog" && <section className="catalog-page section">
        <div className="catalog-hero"><div className="eyebrow">UN SEUL ESPACE · 20 DISCIPLINES</div><h1>Choisis ton <span>sport.</span></h1><p>Explore les disciplines, retrouve les compétitions disponibles et ouvre un espace dédié à chaque sport. Les badges indiquent le niveau réel de connexion des données.</p></div>
        {["Sports collectifs","Sports de raquette","Sports de combat","Sports individuels","Sports mécaniques","E-sport"].map(group=><section className="catalog-group" key={group}><div className="catalog-group-head"><h2>{group}</h2><span>{SPORT_CATALOG.filter(s=>s.group===group).length} discipline(s)</span></div><div className="catalog-grid">{SPORT_CATALOG.filter(s=>s.group===group).map(s=><button className="catalog-sport" key={s.slug} onClick={()=>{setSelectedCatalogSport(s.slug);setActive(s.slug in sportKeys?s.name as Sport:"Tous");setActivePage("sport");setSportGender("Tous");setSportAge("Tous");setSportCompetition("Toutes");}}><span className="catalog-sport-icon">{s.icon}</span><span className="catalog-sport-copy"><b>{s.name}</b><small>{s.description}</small></span><span className={s.supported?"catalog-state ready":"catalog-state"}>{s.supported?"DONNÉES CONNECTÉES":"À CONNECTER"}</span><span className="catalog-arrow">↗</span></button>)}</div></section>)}
      </section>}
      {activePage === "selections" && <section className="daily-analysis-page section intelligence-page">
        <div className="daily-analysis-hero"><div className="eyebrow">M PREDICTIONS · RADAR DES RENCONTRES</div><h1>Sélections <span>M Predictions</span></h1><p>Choisis une discipline pour consulter les marchés sportifs disponibles et leur probabilité estimée.</p></div>
         <div className="daily-analysis-sports picks-sport-chips">{SPORT_CATALOG.filter(sport=>LOCAL_PREDICTION_SPORTS.has(sport.slug)).map(sport=><button key={sport.slug} className={picksSport===sport.slug?"daily-sport-chip active":"daily-sport-chip"} onClick={()=>{setPicksSport(sport.slug);setPicksLeague("all");setPicks([]);setPicksWatchlist([]);}}><i>{sport.icon}</i>{sport.name}</button>)}</div>
           <label>Championnat / compétition<select value={picksLeague} onChange={event=>setPicksLeague(event.target.value)}><option value="all">Toutes les compétitions disponibles</option>{picksCompetitions.map(competition=><option key={competition.id} value={competition.id}>{competition.name}{competition.country?" · "+competition.country:""}</option>)}</select>{picksCompetitionsLoading&&<small>Chargement des championnats…</small>}{!picksCompetitionsLoading&&!picksCompetitions.length&&<small>Les compétitions apparaîtront dès que les calendriers seront synchronisés.</small>}</label>
        <div className="intelligence-legend"><span><i className="signal-dot high"/> ≥ 80 % · Élevée</span><span><i className="signal-dot favorable"/> 56–79 % · Favorable</span><span><i className="signal-dot uncertain"/> 45–55 % · Incertaine</span><span><i className="signal-dot low"/> &lt; 45 % · Faible</span></div>
        <div className="intelligence-summary"><b>Radar des opportunités</b><span>{picks.filter(p=>probabilityBand(p.modelProbabilityPct)==="high").length} estimation(s) élevées · {picks.length} sélection(s) disponibles</span></div>
        {picksLoading&&<div className="empty-state">Récupération des sélections…</div>}{picksError&&<div className="empty-state">{picksError}</div>}
        {!picksLoading&&!picksError&&!picks.length&&<div className="empty-state">Aucune prédiction chiffrée n'est encore suffisamment documentée. Les rencontres connues restent visibles dans la liste de suivi ci-dessous.</div>}
        {!picks.length && picksWatchlist.length>0 && <div className="intelligence-picks"><article className="intelligence-pick"><h3>Rencontres suivies par M SPORT</h3><p>Le moteur connaît ces rencontres, mais attend davantage de résultats historiques vérifiés avant de calculer des probabilités.</p>{picksWatchlist.map(item=><p key={item.id}><b>{item.game}</b> · {item.competition} · {item.gameTimeUtc?new Date(item.gameTimeUtc).toLocaleString("fr-FR"):"Horaire à confirmer"}<br/><small>{item.reason}</small></p>)}</article></div>}
        <div className="intelligence-picks">{picks.map((pick,index)=>{const band=probabilityBand(pick.modelProbabilityPct);return <article className="intelligence-pick" key={pick.game+"-"+pick.market+"-"+index}><div className="intelligence-pick-top"><span>{pick.gameTimeUtc?new Date(pick.gameTimeUtc).toLocaleString("fr-FR",{dateStyle:"medium",timeStyle:"short"}):"Horaire non communiqué"}</span><span className={"signal-pill "+band}><i className={"signal-dot "+band}/>{probabilityLabel(pick.modelProbabilityPct)}</span></div><h3>{pick.game}</h3><div className="intelligence-market"><span>{pick.market}</span><b>{pickOutcomeLabel(pick,picksSport)}</b></div><div className="intelligence-values"><div><b>{pick.modelProbabilityPct===null?"—":pick.modelProbabilityPct.toFixed(1)+" %"}</b><small>Probabilité M Sports</small></div><div><b>{pick.fairOdds===null?"—":pick.fairOdds.toFixed(2)}</b><small>Cote équitable</small></div><div><b>{pick.bookmakerOdds==null?"—":pick.bookmakerOdds.toFixed(2)}</b><small>Cote bookmaker réelle</small></div><div><b>{pick.confidence||"—"}</b><small>Confiance source</small></div></div><p>{pick.verdict}</p>{pick.bookmakerOdds!=null?<small className="intelligence-source">Bookmaker : {pick.bookmakerName||pick.oddsProvider} · Écart : {pick.valueEdgePct==null?"—":pick.valueEdgePct.toFixed(2)+" pts"} · EV : {pick.expectedValuePct==null?"—":pick.expectedValuePct.toFixed(2)+" %"}</small>:<small className="intelligence-source">Aucune cotation réelle reçue pour cette rencontre ; aucune cote n’est inventée.</small>}</article>})}</div>
        <p className="data-note">La cote équitable est calculée par M Sports. La cote bookmaker, le bookmaker, l'écart de probabilité et l'espérance théorique ne sont affichés que lorsqu'une cotation réelle et horodatée a été reçue. Un signal positif n'est jamais une garantie.</p>
      </section>}
      {activePage === "pronostic-ia" && (() => {
        const now = Date.now();
        const days = aiTicketPeriod === "today" ? 1 : aiTicketPeriod === "3days" ? 3 : 7;
        const end = aiTicketPeriod === "today" ? (()=>{const midnight=new Date();midnight.setHours(24,0,0,0);return midnight.getTime();})() : now + days * 86400000;
        const periodPicks = picks.filter(pick => { const stamp=pick.gameTimeUtc?Date.parse(pick.gameTimeUtc):NaN; return Number.isFinite(stamp)&&stamp>=now&&stamp<end&&pick.modelProbabilityPct!==null&&pick.modelProbabilityPct>0; });
        const outcomeTickets=buildOutcomeTicketGroups(periodPicks);
        const confidenceRank=(value:string)=>value==="bonne"?3:value==="modérée"?2:1;
        const sorted=[...periodPicks].sort((a,b)=>(b.modelProbabilityPct??0)-(a.modelProbabilityPct??0));
        // Tickets are composed only from actual, successful model predictions.
        // Profiles rank the same verified model output differently; no hard probability
        // cut-off can silently turn an analysed slate into four empty tickets.
        const ticketDefinitions=outcomeTickets.groups;
        const activeTicketGroup=outcomeTickets.groups.find(group=>group.id===activeOutcomeTab)??outcomeTickets.groups[0];
        const ticketCards=buildOutcomeTicketCards(activeTicketGroup);
        const sportName=SPORT_CATALOG.find(s=>s.slug===picksSport)?.name??picksSport;
        return <section className="ai-ticket-page section">
          <div className="ai-ticket-hero"><div><div className="eyebrow">MYTECK SPORT · SÉLECTION AUTOMATIQUE</div><h1>Pronostic <span>IA</span></h1><p>Choisis une catégorie puis un profil de ticket. Chaque ticket peut réunir jusqu’à dix rencontres réelles, selon les données disponibles et le niveau de confiance du modèle.</p></div><div className="ai-ticket-hero-mark">M<span>✦</span></div></div>
          <div className="ai-ticket-controls"><div><span className="ai-ticket-control-label">CHOISIR UN SPORT</span><div className="daily-analysis-sports">{SPORT_CATALOG.filter(s=>LOCAL_PREDICTION_SPORTS.has(s.slug)).map(s=><button key={s.slug} className={picksSport===s.slug?"daily-sport-chip active":"daily-sport-chip"} onClick={()=>{setPicksSport(s.slug);setPicksLeague("all");setPicks([]);setPicksWatchlist([]);}}><i>{s.icon}</i>{s.name}</button>)}</div></div><div><span className="ai-ticket-control-label">PÉRIODE DES RENCONTRES</span><div className="ai-ticket-periods"><button className={aiTicketPeriod==="today"?"active":""} onClick={()=>setAiTicketPeriod("today")}>Aujourd’hui</button><button className={aiTicketPeriod==="3days"?"active":""} onClick={()=>setAiTicketPeriod("3days")}>3 jours</button><button className={aiTicketPeriod==="week"?"active":""} onClick={()=>setAiTicketPeriod("week")}>7 jours</button></div><button className="ai-ticket-refresh" onClick={()=>void refreshAiTickets()} disabled={!online||picksLoading}>{picksLoading?"Analyse en cours…":"↻ Actualiser les tickets"}</button><button type="button" className="ai-ticket-refresh" onClick={()=>{setDownloadKind("predictions");setDownloadSport(picksSport);setDownloadPeriod(aiTicketPeriod);setDownloadOutcome("all");setDownloadStage("outcome");setDownloadMenuOpen(true);setNotificationsOpen(false);void refreshLocalArchive();}}>↓ Télécharger les pronostics PDF</button></div></div>
          <div className="ai-ticket-overview"><div><small>SPORT SÉLECTIONNÉ</small><b>{sportName}</b></div><div><small>RENCONTRES ANALYSÉES</small><b>{periodPicks.length}</b></div><div><small>CATÉGORIES DISPONIBLES</small><b>{ticketDefinitions.filter(t=>t.items.length>0).length} / 3</b></div><div><small>HORIZON</small><b>{aiTicketPeriod==="today"?"Aujourd’hui":aiTicketPeriod==="3days"?"3 jours":"7 jours"}</b></div></div>
          {picksLoading&&<div className="empty-state">M Sports analyse les rencontres et construit les tickets…</div>}{picksError&&<div className="empty-state">{picksError}</div>}
          {!picksLoading&&!picksError&&periodPicks.length===0&&<div className="ai-ticket-empty"><span>◷</span><h2>Aucune sélection fiable pour cette période</h2><p>Il n’y a pas encore assez de rencontres à venir avec des données historiques exploitables pour {sportName}. Essaie une période plus longue ou un autre sport. Aucun match ni aucune cote ne seront inventés pour compléter les tickets.</p></div>}
          {!picksLoading&&!picksError&&<>
            <div className="ai-outcome-tabs" role="tablist" aria-label="Types de tickets IA">
              <button type="button" role="tab" aria-selected={activeOutcomeTab==="draws"} className={activeOutcomeTab==="draws"?"active":""} onClick={()=>setActiveOutcomeTab("draws")}><span>Match nul</span><small>{outcomeTickets.groups.find(group=>group.id==="draws")?.items.length??0} sélections</small></button>
              <button type="button" role="tab" aria-selected={activeOutcomeTab==="wins"} className={activeOutcomeTab==="wins"?"active":""} onClick={()=>setActiveOutcomeTab("wins")}><span>Victoire</span><small>{outcomeTickets.groups.find(group=>group.id==="wins")?.items.length??0} sélections</small></button>
              <button type="button" role="tab" aria-selected={activeOutcomeTab==="mixed"} className={activeOutcomeTab==="mixed"?"active":""} onClick={()=>setActiveOutcomeTab("mixed")}><span>Mixte</span><small>Meilleures issues 1X2</small></button>
            </div>
            <div className="ai-outcome-section-heading"><div><span className="eyebrow">{activeTicketGroup.tag}</span><h2>{activeTicketGroup.name}</h2><p>{activeTicketGroup.description} Quatre profils de tickets, jusqu’à dix rencontres par ticket. Le profil prudent peut en contenir moins si les critères de confiance ne sont pas réunis.</p></div><span className="ai-outcome-ticket-total">{ticketCards.length} profils</span></div>
            <div className="ai-ticket-rail" aria-label={"Profils de tickets "+activeTicketGroup.name}><div className="ai-ticket-track">{ticketCards.map((ticket,index)=>{const combinedQuote=combinedBookmakerQuote(ticket.items);const realOddsCount=ticket.items.filter(pick=>pick.bookmakerOdds!=null&&pick.bookmakerOdds>1).length;const combinedProbability=ticket.items.reduce((total,pick)=>total*((pick.modelProbabilityPct??0)/100),1)*100;return <article className={"ai-ticket-card ai-ticket-"+activeTicketGroup.id} key={ticket.id}><header><div><span className="ai-ticket-tag">{activeTicketGroup.tag} · PROFIL {String(index+1).padStart(2,"0")}</span><h2>{ticket.name}</h2><p>{ticket.description}</p></div><div className="ai-ticket-count"><b>{ticket.items.length}</b><small>/ 10 matchs</small></div></header>{ticket.items.length===0?<div className="ai-ticket-no-picks">Aucune rencontre ne satisfait les critères de ce profil pour le moment. Les autres profils restent disponibles.</div>:<><div className="ai-ticket-match-list">{ticket.items.map((pick,matchIndex)=><div className="ai-ticket-match" key={pick.id}><div className="ai-ticket-match-index">{String(matchIndex+1).padStart(2,"0")}</div><div className="ai-ticket-match-main"><b>{pick.game}</b><small>{pick.competition||"Compétition non précisée"} · {pick.gameTimeUtc?new Date(pick.gameTimeUtc).toLocaleString("fr-FR",{dateStyle:"medium",timeStyle:"short"}):"Horaire non communiqué"}</small><div><span>{pick.market}</span><strong>{pickOutcomeLabel(pick,picksSport)}</strong></div><details className="ai-ticket-reason"><summary>Pourquoi cette sélection ?</summary><p>{pick.verdict||"Les facteurs détaillés ne sont pas disponibles pour cette rencontre."}</p></details></div><div className="ai-ticket-match-metrics"><b>{pick.modelProbabilityPct?.toFixed(1)}%</b><small>{pick.modelSource||"Probabilité M Sports"}</small><b>{pick.bookmakerOdds?.toFixed(2)??"—"}</b><small>Cote réelle · {pick.bookmakerName||"non reçue"}</small>{pick.bookmakerOddsUpdatedAt&&<small>Relevée {new Date(pick.bookmakerOddsUpdatedAt).toLocaleString("fr-FR",{dateStyle:"short",timeStyle:"short"})}</small>}<b>{pick.fairOdds?.toFixed(2)??"—"}</b><small>Cote équitable M Sports</small></div></div>)}</div><footer className="ai-ticket-totals"><div><small>{combinedQuote?"COMBINÉ RÉEL · "+combinedQuote.bookmakerName:"COMBINÉ RÉEL INDISPONIBLE"}</small><b>{combinedQuote?combinedQuote.odds.toFixed(2):"—"}</b><small>{combinedQuote?"Même bookmaker sur toutes les sélections":"Cotes absentes ou aucun bookmaker commun"}</small>{combinedQuote?.updatedAt&&<small>Cotes relevées : {new Date(combinedQuote.updatedAt).toLocaleString("fr-FR",{dateStyle:"short",timeStyle:"short"})}</small>}</div><div><small>PROBABILITÉ COMBINÉE SIMPLIFIÉE</small><b>{combinedProbability.toFixed(3)}%</b></div><span>{realOddsCount}/{ticket.items.length} cotes réelles · {ticket.items.length}/10 sélections</span></footer></>}</article>})}</div></div>
          </>}
          {!ticketDefinitions.some(ticket=>ticket.items.length>0) && periodPicks.length>0 && <section className="picks-list ai-ticket-fallback-list"><h2>Toutes les estimations calculées</h2><p>Toutes les estimations calculées par M Sports restent consultables ici.</p>{sorted.map(pick=><article className="pick-row" key={pick.id}><div className="pick-match"><b>{pick.game}</b><small>{pick.competition||"Compétition non précisée"} · {pick.gameTimeUtc?new Date(pick.gameTimeUtc).toLocaleString("fr-FR",{dateStyle:"medium",timeStyle:"short"}):"Horaire non communiqué"}</small></div><div className="pick-market"><span>{pick.market}</span><b>{pickOutcomeLabel(pick,picksSport)}</b></div><div className="pick-values"><b>{pick.modelProbabilityPct?.toFixed(1)??"—"} %</b><small>Probabilité M Sports</small></div><div className="pick-odds"><b>{pick.fairOdds?.toFixed(2)??"—"}</b><small>Cote équitable</small></div><p>{pick.verdict}</p></article>)}</section>}
          {outcomeTickets.additional.length>0&&<section className="ai-other-outcomes"><div className="ai-other-outcomes-heading"><div><span className="eyebrow">ANALYSES COMPLÉMENTAIRES</span><h2>Autres pronostics</h2><p>Issues 1X2 complémentaires, non retenues dans le ticket Mixte. Une carte entière à la fois : balaie horizontalement pour consulter la suivante.</p></div><span>{outcomeTickets.additional.length} issues</span></div><div className="ai-other-outcomes-rail" aria-label="Autres pronostics complémentaires">{outcomeTickets.additional.map((pick,index)=><article className="ai-ticket-card ai-ticket-additional-card" key={pick.id}><header><div><span className="ai-ticket-tag">AUTRE PRONOSTIC · N° {index+1}</span><h2>{pick.suggestionType}</h2><p>Issue alternative proposée par le modèle M Sports.</p></div><div className="ai-ticket-count"><b>{pick.modelProbabilityPct?.toFixed(1)??"—"}%</b><small>probabilité</small></div></header><div className="ai-ticket-match-list"><div className="ai-ticket-match"><div className="ai-ticket-match-index">{String(index+1).padStart(2,"0")}</div><div className="ai-ticket-match-main"><b>{pick.game}</b><small>{pick.competition||"Compétition non précisée"} · {pick.gameTimeUtc?new Date(pick.gameTimeUtc).toLocaleString("fr-FR",{dateStyle:"medium",timeStyle:"short"}):"Horaire non communiqué"}</small><div><span>{pick.market}</span><strong>{pickOutcomeLabel(pick,picksSport)}</strong></div><details className="ai-ticket-reason"><summary>Pourquoi cette sélection ?</summary><p>{pick.verdict||"Les facteurs détaillés ne sont pas disponibles pour cette rencontre."}</p></details></div><div className="ai-ticket-match-metrics"><b>{pick.modelProbabilityPct?.toFixed(1)??"—"}%</b><small>Probabilité M Sports</small><b>{pick.bookmakerOdds?.toFixed(2)??"—"}</b><small>Cote réelle · {pick.bookmakerName||"non reçue"}</small><b>{pick.fairOdds?.toFixed(2)??"—"}</b><small>Cote équitable M Sports</small></div></div></div><footer className="ai-ticket-totals"><div><small>STATUT</small><b>Analyse complémentaire</b></div><span>Issue non retenue dans le ticket Mixte</span></footer></article>)}</div></section>}
          <div className="ai-ticket-disclaimer"><b>À savoir sur les cotes</b><p>Seules les cotations réelles reçues d’un bookmaker sont affichées comme telles, avec leur source. La cote équitable M Sports reste une estimation distincte. Le combiné réel n’est calculé que si un même bookmaker propose une cote vérifiée pour chaque sélection ; sinon aucun total bookmaker n’est affiché. La probabilité combinée suppose une indépendance simplifiée entre événements et ne garantit aucun résultat.</p></div>
        </section>;
      })()}
      {activePage === "bilan" && (() => {
        const now = Date.now();
        const filtered = aiCenterHistory.filter(pick => {
          const settled = pick.predictionResult === "won" || pick.predictionResult === "lost";
          const stamp = pick.gameTimeUtc ? Date.parse(pick.gameTimeUtc) : NaN;
          const withinPeriod = aiBilanPeriod === "all" || (Number.isFinite(stamp) && stamp >= now - Number(aiBilanPeriod) * 86400000);
          const resultMatch = aiBilanResult === "all" || (aiBilanResult === "pending" ? !settled : pick.predictionResult === aiBilanResult);
          const query = aiBilanSearch.trim().toLowerCase();
          const searchMatch = !query || [pick.game, pick.league, pick.market, pick.selection, pick.provider, pick.bookmakerName, pick.oddsProvider].some(value => String(value || "").toLowerCase().includes(query));
          return withinPeriod && resultMatch && searchMatch;
        });
        const resolved = filtered.filter(p => p.predictionResult === "won" || p.predictionResult === "lost");
        const wins = resolved.filter(p => p.predictionResult === "won").length;
        const losses = resolved.length - wins;
        const hitRate = resolved.length ? Math.round(wins / resolved.length * 100) : null;
        const pending = filtered.length - resolved.length;
        const outcomeBilan = summarizePredictionBilan(filtered);
        const latest = aiCenterSport === "all" ? "Consulte chaque modèle séparément" : mSportsStatus?.versionMatches === false ? "Version active " + (mSportsStatus.activeModelVersion || "non publiée") + " · validation à compléter" : mSportsStatus?.trainedAt ? new Date(mSportsStatus.trainedAt).toLocaleString("fr-FR") : "Pas encore entraîné";
        return <section className="daily-analysis-page section intelligence-page bilan-page">
          <div className="bilan-hero"><div><div className="eyebrow">M PREDICTIONS · CENTRE DE PERFORMANCE</div><h1>Bilan <span>M Predictions</span></h1><p>Mesure les prédictions confrontées aux résultats réels et suis la progression du moteur M Sports. Les données non confirmées ne sont jamais comptées comme des succès.</p></div><button className="bilan-refresh" type="button" disabled={aiCenterLoading} aria-busy={aiCenterLoading} onClick={async()=>{setAiCenterError("");setAiCenterRefreshMessage("");setAiCenterLoading(true);const query="sport="+encodeURIComponent(aiCenterSport)+"&refresh=1";const requestJson=async<T,>(url:string,label:string):Promise<T>=>{const controller=new AbortController();const timer=window.setTimeout(()=>controller.abort(),45000);try{const response=await fetch(url,{cache:"no-store",headers:{"Accept":"application/json"},signal:controller.signal});const raw=await response.text();let payload:Record<string,unknown>;try{payload=raw?JSON.parse(raw) as Record<string,unknown>:{};}catch{throw new Error(label+": réponse serveur illisible (HTTP "+response.status+").");}if(!response.ok)throw new Error(label+": "+String(payload.error||payload.message||"HTTP "+response.status));return payload as T;}catch(error){if(error instanceof DOMException&&error.name==="AbortError")throw new Error(label+": délai dépassé après 45 secondes.");throw error instanceof Error?error:new Error(label+": erreur réseau.");}finally{window.clearTimeout(timer);}};try{const tasks=await Promise.allSettled([requestJson<{history?:typeof aiCenterHistory}>("/api/ai-predictions?view=history&"+query,"Historique"),requestJson<MModelInsights>("/api/intelligence/insights?"+query,"Bilan statistique"),requestJson<NonNullable<typeof mSportsStatus>>("/api/intelligence/status?sport="+encodeURIComponent(aiCenterSport)+"&refresh=1","État du modèle")]);const labels=["Historique","Bilan statistique","État du modèle"];const failures:string[]=[];let successes=0;tasks.forEach((task,index)=>{if(task.status==="rejected"){failures.push(task.reason instanceof Error?task.reason.message:labels[index]+": échec inconnu");return;}successes++;if(index===0){const rows=(task.value as {history?:typeof aiCenterHistory}).history??[];setAiCenterHistory(rows);void saveModelSnapshot("bilan",aiCenterSport,rows).catch(error=>console.warn("Prediction history archive unavailable",error));}else if(index===1){const insights=task.value as MModelInsights;setMModelInsights(insights);void saveModelSnapshot("statistics",aiCenterSport,insights).catch(error=>console.warn("Statistics archive unavailable",error));}else setMSportsStatus(task.value as NonNullable<typeof mSportsStatus>);});if(failures.length){setAiCenterError((successes?"Actualisation partielle. ":"Actualisation impossible. ")+failures.join(" · "));}else{setAiCenterRefreshMessage("Bilan actualisé avec les dernières données disponibles.");}}finally{setAiCenterLoading(false);}}}>{aiCenterLoading?"Actualisation…":"↻ Actualiser"}</button></div>
          {(aiCenterRefreshMessage||aiCenterError)&&<div className={aiCenterError?"bilan-refresh-feedback error":"bilan-refresh-feedback"} role={aiCenterError?"alert":"status"} aria-live="polite">{aiCenterError||aiCenterRefreshMessage}</div>}
          <div className="bilan-model-banner"><div className="bilan-model-mark">M<span>·</span></div><div className="bilan-model-copy"><span className="bilan-live-status"><i/> {mSportsStatus?.status==="multisport"?"MODÈLES INDÉPENDANTS":mSportsStatus?.status==="trained"||mSportsStatus?.status==="completed"?"MODÈLE VALIDÉ":mSportsStatus?.status==="needs_validation"?"VALIDATION À COMPLÉTER":mSportsStatus?.status==="provisional"?"VALIDATION PARTIELLE":mSportsStatus?.status==="insufficient_data"?"COLLECTE EN COURS":"INITIALISATION DU MOTEUR"}</span><h2>{mSportsStatus?.model || "M Sports · Initialisation"}</h2><p>{mSportsStatus?.algorithm || "CatBoost pour le football, modèles indépendants pour les autres disciplines et validation chronologique sur les résultats vérifiés."}</p></div><div className="bilan-model-updated"><small>{mSportsStatus?.versionMatches===false?"Version active · validation à compléter":"Dernier entraînement"}</small><b>{mSportsStatus?.versionMatches===false?(mSportsStatus.activeModelVersion||"non publiée"):latest}</b></div></div>
          <div className="bilan-filter-row"><div className="daily-analysis-sports"><button className={aiCenterSport==="all"?"daily-sport-chip active":"daily-sport-chip"} onClick={()=>setAiCenterSport("all")}>Tous</button>{SPORT_CATALOG.filter(s=>getSportModelProfile(s.slug)).map(s=><button key={s.slug} className={aiCenterSport===s.slug?"daily-sport-chip active":"daily-sport-chip"} onClick={()=>setAiCenterSport(s.slug)}><i>{s.icon}</i>{s.name}</button>)}</div>
            <div className="bilan-controls"><label>Période<select value={aiBilanPeriod} onChange={e=>setAiBilanPeriod(e.target.value)}><option value="all">Depuis le début</option><option value="7">7 derniers jours</option><option value="30">30 derniers jours</option><option value="90">90 derniers jours</option></select></label><label>Résultat<select value={aiBilanResult} onChange={e=>setAiBilanResult(e.target.value)}><option value="all">Tous</option><option value="won">Réussis</option><option value="lost">Échoués</option><option value="pending">En attente</option></select></label><input value={aiBilanSearch} onChange={e=>setAiBilanSearch(e.target.value)} placeholder="Équipe, compétition, marché…" aria-label="Rechercher dans le bilan"/></div>
          </div>
          {aiCenterLoading&&<div className="empty-state">Synchronisation des résultats et des prédictions…</div>}
          {!aiCenterLoading&&!aiCenterError&&<>
            <div className="bilan-kpi-grid"><article><small>PRÉDICTIONS AFFICHÉES</small><b>{filtered.length}</b><span>Dans la période et les filtres choisis</span></article><article><small>RÉSULTATS ÉVALUÉS</small><b>{resolved.length}</b><span>{wins} réussie(s) · {losses} échouée(s)</span></article><article className="bilan-kpi-highlight"><small>TAUX DE RÉUSSITE OBSERVÉ</small><b>{hitRate===null?"—":hitRate+" %"}</b><span>{resolved.length?"Calculé sur "+resolved.length+" résultats vérifiés":"Pas encore assez de résultats vérifiés"}</span></article><article><small>EN ATTENTE</small><b>{pending}</b><span>Résultat absent ou marché non comparable</span></article></div><div className="bilan-outcome-grid">
              <article className="bilan-outcome-card draw"><div className="bilan-outcome-head"><span className="bilan-outcome-symbol">X</span><div><small>CATÉGORIE 01</small><h3>Matchs nuls</h3></div><b>{outcomeBilan.draws.accuracyPct===null?"—":outcomeBilan.draws.accuracyPct+"%"}</b></div><div className="bilan-outcome-kpis"><div><small>Pronostics</small><b>{outcomeBilan.draws.total}</b></div><div><small>Réussis</small><b>{outcomeBilan.draws.won}</b></div><div><small>Échoués</small><b>{outcomeBilan.draws.lost}</b></div><div><small>En attente</small><b>{outcomeBilan.draws.pending}</b></div></div><div className="bilan-outcome-foot"><span>{outcomeBilan.draws.evaluated} résultat(s) vérifié(s)</span><span>{outcomeBilan.draws.unrated} non évalué(s)</span></div></article>
              <article className="bilan-outcome-card wins"><div className="bilan-outcome-head"><span className="bilan-outcome-symbol">1·2</span><div><small>CATÉGORIE 02</small><h3>Victoires</h3></div><b>{outcomeBilan.wins.accuracyPct===null?"—":outcomeBilan.wins.accuracyPct+"%"}</b></div><div className="bilan-outcome-kpis"><div><small>Pronostics</small><b>{outcomeBilan.wins.total}</b></div><div><small>Réussis</small><b>{outcomeBilan.wins.won}</b></div><div><small>Échoués</small><b>{outcomeBilan.wins.lost}</b></div><div><small>En attente</small><b>{outcomeBilan.wins.pending}</b></div></div><div className="bilan-outcome-split"><span><b>{outcomeBilan.wins.home.total}</b> domicile</span><span><b>{outcomeBilan.wins.away.total}</b> extérieur</span></div><div className="bilan-outcome-foot"><span>{outcomeBilan.wins.evaluated} résultat(s) vérifié(s)</span><span>{outcomeBilan.wins.unrated} non évalué(s)</span></div></article>
              <article className="bilan-outcome-card mixed"><div className="bilan-outcome-head"><span className="bilan-outcome-symbol">1X2</span><div><small>CATÉGORIE 03</small><h3>Mixte</h3></div><b>{outcomeBilan.mixed.accuracyPct===null?"—":outcomeBilan.mixed.accuracyPct+"%"}</b></div><div className="bilan-outcome-kpis"><div><small>Pronostics</small><b>{outcomeBilan.mixed.total}</b></div><div><small>Réussis</small><b>{outcomeBilan.mixed.won}</b></div><div><small>Échoués</small><b>{outcomeBilan.mixed.lost}</b></div><div><small>En attente</small><b>{outcomeBilan.mixed.pending}</b></div></div><div className="bilan-outcome-foot"><span>Matchs nuls + victoires</span><span>{outcomeBilan.mixed.unrated} non évalué(s)</span></div></article>
            </div>
            
            <section className="bilan-performance"><div className="bilan-section-heading"><div><div className="eyebrow">RÉSULTATS CONTRÔLÉS</div><h2>Performance des prédictions</h2></div><span>{resolved.length} évaluation(s)</span></div><div className="bilan-progress"><div className="bilan-progress-track"><i style={{width:(hitRate??0)+"%"}}/></div><div><span>✓ {wins} réussies</span><span>✕ {losses} échouées</span></div></div>
              <div className="bilan-model-stats"><article><small>Cotes bookmaker archivées</small><b>{filtered.filter(p=>p.bookmakerOdds!=null).length}</b><span>Observations réelles conservées avec leur source</span></article><article><small>Précision de validation du modèle</small><b>{aiCenterSport==="all"?"Voir par sport":mSportsStatus?.accuracyPct==null?(mSportsStatus?.status==="needs_validation"?"Validation à compléter":mSportsStatus?.status==="trained"||mSportsStatus?.status==="completed"?"Validation insuffisante":"En collecte"):mSportsStatus.accuracyPct.toFixed(1)+" %"}</b><span>Test chronologique séparé de l'entraînement</span></article><article><small>Score de Brier</small><b>{aiCenterSport==="all"?"Voir par sport":mSportsStatus?.brierScore==null?"—":mSportsStatus.brierScore.toFixed(4)}</b><span>Plus bas = probabilités mieux calibrées</span></article><article><small>Matchs utilisés</small><b>{aiCenterSport==="all"?"—":mSportsStatus?.sampleCount??0}</b><span>{aiCenterSport==="all"?"Échantillons propres à chaque modèle":(mSportsStatus?.trainCount??0)+" entraînement · "+(mSportsStatus?.validationCount??0)+" validation"}</span></article><article><small>Équipes notées</small><b>{mSportsStatus?.teamCount??0}</b><span>{mSportsStatus?.trainingFixtureCount??mSportsStatus?.openFootballFixtureCount??0} résultats historiques · {mSportsStatus?.finishedFixtureCount??0} résultats API</span></article></div>
            </section>
            <div className="bilan-list-heading"><div><div className="eyebrow">JOURNAL DES PRÉDICTIONS</div><h2>Historique détaillé</h2></div><span>{filtered.length} ligne(s)</span></div>
            <div className="bilan-history-list">{filtered.map(pick=><article className="bilan-history-card" key={pick.id}><div className="bilan-history-top"><span>{pick.gameTimeUtc?new Date(pick.gameTimeUtc).toLocaleString("fr-FR",{dateStyle:"medium",timeStyle:"short"}):"Date non communiquée"}</span><span className={"signal-pill "+(pick.predictionResult==="won"?"high":pick.predictionResult==="lost"?"low":"unknown")}>{pick.predictionResult==="won"?"✓ Réussi":pick.predictionResult==="lost"?"✕ Échoué":pick.resultStatus==="settled"?"Score reçu · non évalué":"En attente"}</span></div><div className="bilan-history-main"><div><h3>{pick.game}</h3><p>{pick.league} · {pick.market}</p></div><div className="bilan-pick-choice"><small>SÉLECTION</small><b>{pickOutcomeLabel(pick,pick.sport)}</b></div></div><div className="bilan-scoreline"><div><small>Probabilité annoncée</small><b>{pick.modelProbabilityPct===null?"—":pick.modelProbabilityPct.toFixed(1)+" %"}</b></div><div><small>Résultat réel</small><b>{pick.actualOutcome==="home"?"Domicile":pick.actualOutcome==="draw"?"Nul":pick.actualOutcome==="away"?"Extérieur":pick.actualOutcome||"—"}</b></div><div><small>Score final</small><b>{pick.actualHomeScore===null||pick.actualAwayScore===null?"—":pick.actualHomeScore+" – "+pick.actualAwayScore}</b></div></div><div className="bilan-history-foot"><span>Modèle : {pick.modelVersion||"version historique inconnue"} · {pick.predictionResult==="won"?"Résultat rapproché et sélection gagnante":pick.predictionResult==="lost"?"Résultat rapproché et sélection perdante":pick.resultStatus==="settled"?"Score connu, marché non pris en charge":"Aucune correspondance officielle fiable"}</span><span>{pick.bookmakerOdds!=null?"Cote observée : "+pick.bookmakerOdds.toFixed(2)+" · "+(pick.bookmakerName||pick.oddsProvider||"Bookmaker"):"Aucune cote bookmaker archivée"}</span><span>{pick.bookmakerProbabilityPct==null?"Probabilité de marché : —":"Probabilité implicite corrigée : "+pick.bookmakerProbabilityPct.toFixed(2)+" %"} · {pick.valueEdgePct==null?"Écart : —":"Écart M Sports : "+(pick.valueEdgePct>0?"+":"")+pick.valueEdgePct.toFixed(2)+" pts"} · {pick.expectedValuePct==null?"EV : —":"EV théorique : "+(pick.expectedValuePct>0?"+":"")+pick.expectedValuePct.toFixed(2)+" %"}</span><span>{pick.oddsUpdatedAt?"Cotes relevées le "+new Date(pick.oddsUpdatedAt).toLocaleString("fr-FR"):"Cotation non horodatée"}</span></div></article>)}</div>
            {!filtered.length&&<div className="empty-state">Aucune prédiction ne correspond à ces filtres. Essaie une autre période ou une autre recherche.</div>}
          </>}
          <div className="bilan-transparency"><b>Comment lire ce tableau ?</b><p>Le taux de réussite du journal concerne uniquement les prédictions dont le résultat a été rapproché d'un match terminé. La précision du modèle est une mesure distincte calculée sur un échantillon chronologique de validation. Elle ne garantit pas les prochains résultats. Les données historiques sont collectées progressivement depuis les API publiques disponibles ; aucune collecte illimitée de tout Internet n'est possible ni autorisée.</p></div>
        </section>;
      })()}
      {activePage === "laboratory" && <section className="daily-analysis-page section lab-clean-page">
        <header className="lab-clean-hero">
          <div><div className="eyebrow">M SPORTS · INTELLIGENCE</div><h1>Laboratoire <span>M Sports</span></h1><p>Analyse les rencontres, consulte les performances des modèles et suis leur apprentissage.</p></div>
          <div className="lab-clean-model-mark"><span>FOOTBALL</span><b>{mSportsStatus?.model || "M Football"}</b><small>{mSportsStatus?.trainedAt ? "Actualisé le " + new Date(mSportsStatus.trainedAt).toLocaleDateString("fr-FR") : "Initialisation du modèle"}</small></div>
        </header>

        <section className="lab-clean-panel">
          <div className="lab-clean-heading"><div><div className="eyebrow">ANALYSE PRÉ-MATCH</div><h2>Étudier une rencontre</h2><p>Les probabilités ne sont affichées que si le modèle et l’historique sont disponibles.</p></div><span className="lab-clean-live">8 modèles dédiés</span></div>
          <form className="lab-clean-form" onSubmit={async event=>{
            event.preventDefault();setLabLoading(true);setLabError("");setLabResult(null);
            try{
              const params=new URLSearchParams({sport:labSport,home:labHome.trim(),away:labAway.trim(),competition:labCompetition.trim(),startsAt:new Date(labStartsAt).toISOString()});
              const response=await fetch("/api/intelligence/match-analysis?"+params.toString(),{cache:"no-store"});
              const payload=await response.json() as typeof labResult & {error?:string};
              if(!response.ok)throw new Error(payload.error||"Analyse indisponible.");
              setLabResult(payload as NonNullable<typeof labResult>);
            }catch(error){setLabError(error instanceof Error?error.message:"Impossible d’analyser cette rencontre.");}
            finally{setLabLoading(false);}
          }}>
            <label>Sport<select value={labSport} onChange={event=>{setLabSport(event.target.value);setLabResult(null);}}>{SPORT_CATALOG.filter(item=>["football","basketball","tennis","baseball","cricket","hockey","rugby","motorsport"].includes(item.slug)).map(item=><option key={item.slug} value={item.slug}>{item.name}</option>)}</select></label>
            <label>Équipe à domicile<input required value={labHome} onChange={event=>setLabHome(event.target.value)} maxLength={120} placeholder="Ex. Manchester City"/></label>
            <label>Équipe extérieure<input required value={labAway} onChange={event=>setLabAway(event.target.value)} maxLength={120} placeholder="Ex. Arsenal"/></label>
            <label>Compétition<input value={labCompetition} onChange={event=>setLabCompetition(event.target.value)} maxLength={160} placeholder="Facultatif"/></label>
            <label>Date et heure<input type="datetime-local" required value={labStartsAt} onChange={event=>setLabStartsAt(event.target.value)}/></label>
            <button type="submit" disabled={labLoading||!online||!labHome.trim()||!labAway.trim()}>{labLoading?"Analyse en cours…":"Analyser la rencontre"}</button>
          </form>
          {!online&&<p className="lab-clean-notice">Une connexion Internet est nécessaire pour consulter l’archive.</p>}
          {labError&&<p className="ai-error" role="alert">{labError}</p>}
          {labResult&&<>
            <div className="lab-clean-result-head"><div><small>MODÈLE UTILISÉ</small><b>{labResult.model}</b><span>{labResult.scenarios?.engine || "Analyse historique"} · version {labResult.modelVersion}</span></div><span className={"lab-clean-quality "+(labResult.dataQuality.level==="high"?"good":labResult.dataQuality.level==="medium"?"medium":"limited")}>{labResult.dataQuality.level==="high"?"Données solides":labResult.dataQuality.level==="medium"?"Données correctes":labResult.dataQuality.level==="limited"?"Données limitées":"Historique insuffisant"}</span></div>
            {labResult.scenarios?<><div className="lab-clean-probabilities">{[["Domicile",labResult.scenarios.homeWinPct],...(labResult.scenarios.drawPct===null?[]:[["Nul",labResult.scenarios.drawPct] as [string,number]]),["Extérieur",labResult.scenarios.awayWinPct]].map(([label,value])=><div key={String(label)}><span>{String(label)}</span><b>{Number(value).toFixed(1)}<small> %</small></b><i><em style={{width:Number(value)+"%"}}/></i></div>)}</div><p className="lab-clean-notice">{labResult.scenarios.explanation}</p></>:<p className="lab-clean-notice">{labResult.notice}</p>}
            <div className="lab-clean-teams">{[{name:labHome,features:labResult.teams.home,label:"Domicile"},{name:labAway,features:labResult.teams.away,label:"Extérieur"}].map((team,index)=><article key={index}><div><b>{team.name}</b><small>{team.label} · {team.features?.matchesUsed??0} matchs</small></div><p>Forme récente <strong>{team.features?Math.round(team.features.recentForm5*100)+" %":"—"}</strong></p><p>Buts marqués / encaissés <strong>{team.features?team.features.goalsFor5.toFixed(2)+" / "+team.features.goalsAgainst5.toFixed(2):"—"}</strong></p><p>Réussite sur ce terrain <strong>{(index===0?team.features?.homeWinRate:team.features?.awayWinRate)==null?"—":Math.round((index===0?team.features?.homeWinRate??0:team.features?.awayWinRate??0)*100)+" %"}</strong></p></article>)}</div>
            <details className="lab-clean-details"><summary>Qualité et limites des données</summary><div className="lab-clean-data-grid"><div><small>Historique domicile</small><b>{labResult.dataQuality.homeMatches}</b></div><div><small>Historique extérieur</small><b>{labResult.dataQuality.awayMatches}</b></div><div><small>Dernière donnée</small><b>{labResult.dataQuality.freshnessDays===null?"—":labResult.dataQuality.freshnessDays+" j"}</b></div></div>{labResult.dataQuality.warnings.map((warning,index)=><p key={index}>{warning}</p>)}<p>{labResult.notice} Source : archive historique Neon. Les scénarios ne garantissent aucun résultat.</p></details>
          </>}
        </section>

        <section className="lab-clean-training">
          <div className="lab-clean-training-head"><div><div className="eyebrow">APPRENTISSAGE</div><h2>État des modèles</h2><p>Actualise les modèles multisports et leurs notes historiques. CatBoost football suit un entraînement dédié et n’est promu qu’après validation indépendante.</p></div><button type="button" disabled={trainingNow||!online||authStatus!=="authenticated"} onClick={async()=>{setTrainingNow(true);setTrainingMessage("");try{const response=await fetch("/api/intelligence/train",{method:"POST",headers:{"Content-Type":"application/json"}});const payload=await response.json() as {queued?:boolean;sports?:string[];message?:string;error?:string};if(!response.ok)throw new Error(payload.error||"Entraînement impossible.");const stateResponse=await fetch("/api/intelligence/status",{cache:"no-store"});if(stateResponse.ok)setMSportsStatus(await stateResponse.json() as NonNullable<typeof mSportsStatus>);setTrainingMessage(payload.queued?"Les modèles multisports ont été mis en file. Le traitement et la validation se font progressivement.":payload.message||"Cycle d’entraînement demandé.");}catch(error){setTrainingMessage(error instanceof Error?error.message:"Impossible de lancer l’entraînement.");}finally{setTrainingNow(false);}}}>{trainingNow?"Mise en file…":"Actualiser l’apprentissage"}</button></div>
          {trainingMessage&&<p className="lab-clean-status" role="status">{trainingMessage}</p>}
          <div className="lab-clean-kpis"><div><small>MODÈLE ACTIF</small><b>{mSportsStatus?.model||"Initialisation"}</b></div><div><small>RENCONTRES HISTORIQUES</small><b>{(mSportsStatus?.sampleCount??0).toLocaleString("fr-FR")}</b></div><div><small>ÉQUIPES SUIVIES</small><b>{(mSportsStatus?.teamCount??0).toLocaleString("fr-FR")}</b></div><div><small>PRÉCISION ÉQUILIBRÉE</small><b>{mSportsStatus?.balancedAccuracyPct==null?"—":mSportsStatus.balancedAccuracyPct.toFixed(1)+" %"}</b></div></div>
          <details className="lab-clean-details"><summary>Validation des modèles par discipline</summary>{Object.entries(mSportsStatus?.validationBySport??{}).length?Object.entries(mSportsStatus?.validationBySport??{}).sort((a,b)=>b[1].sampleCount-a[1].sampleCount).map(([sport,metric])=><p key={sport}><b>{SPORT_CATALOG.find(item=>item.slug===sport)?.name??sport}</b> · {metric.sampleCount.toLocaleString("fr-FR")} matchs · précision {metric.accuracyPct.toFixed(1)} % · référence {metric.baselineAccuracyPct.toFixed(1)} % · équilibrée {metric.balancedAccuracyPct.toFixed(1)} % · Brier {metric.brierScore.toFixed(4)}</p>):<p>Les métriques apparaîtront après une validation suffisante.</p>}</details>
          <details className="lab-clean-details"><summary>Historique des entraînements</summary>{(mSportsStatus?.recentRuns??[]).length?(mSportsStatus?.recentRuns??[]).map(run=><p key={run.id}><b>{run.status==="completed"?"Terminé":run.status==="running"?"En cours":run.status==="insufficient_data"?"Données insuffisantes":run.status==="not_promoted"?"Non promu":"Échec"}</b> · {new Date(run.startedAt).toLocaleString("fr-FR")} · {run.sampleCount.toLocaleString("fr-FR")} matchs · {run.trainCount} apprentissage / {run.validationCount} validation · {run.accuracyPct==null?"précision non publiée":run.accuracyPct.toFixed(2)+" %"} · Brier {run.brierScore==null?"—":run.brierScore.toFixed(4)}{run.errorMessage?" · "+run.errorMessage:""}</p>):<p>Aucun entraînement enregistré.</p>}</details>
          <details className="lab-clean-details"><summary>Couverture des archives</summary>{(mSportsStatus?.trainingDataBySport??[]).map(item=><p key={item.sport}><b>{SPORT_CATALOG.find(sport=>sport.slug===item.sport)?.name??item.sport}</b> · {item.sampleCount.toLocaleString("fr-FR")} résultats · {item.teams} équipes · {item.recentYearCount.toLocaleString("fr-FR")} sur 12 mois · {item.firstMatchAt?new Date(item.firstMatchAt).toLocaleDateString("fr-FR"):"—"} → {item.lastMatchAt?new Date(item.lastMatchAt).toLocaleDateString("fr-FR"):"—"}{item.daysSinceLastMatch===null||item.daysSinceLastMatch>90||item.recentYearCount<20?" · couverture récente limitée":" · couverture récente correcte"}</p>)}<p>Sources enrichies : PuckAPI, DunkAPI, FastballAPI et AcesAPI, selon les disciplines et les licences applicables.</p></details>
          <details className="lab-clean-details"><summary>Variables utilisées et données attendues</summary><p>Variables intégrées : force historique, avantage domicile/extérieur, forme récente, buts marqués et encaissés, repos, charge des sept derniers jours et phase de saison.</p><p>Les blessures, suspensions, compositions, météo, déplacements, altitude, affluence et état de la pelouse ne sont utilisés que lorsqu’une source datée et fiable les confirme.</p><p>Couverture des facteurs : forme {mSportsStatus?.featureCoverage?.recentFormPct??0} % · repos {mSportsStatus?.featureCoverage?.restDaysPct??0} % · charge {mSportsStatus?.featureCoverage?.congestionPct??0} % · phase de saison {mSportsStatus?.featureCoverage?.seasonPhasePct??0} % · {mSportsStatus?.contextualSamples??0} rencontres contextuelles.</p></details>
          <p className="lab-clean-footnote">Dernier entraînement : {mSportsStatus?.trainedAt?new Date(mSportsStatus.trainedAt).toLocaleString("fr-FR"):"—"} · Dernière tentative : {mSportsStatus?.lastAttemptAt?new Date(mSportsStatus.lastAttemptAt).toLocaleString("fr-FR"):"—"}. Les performances mesurées ne garantissent pas les résultats futurs.</p>
        </section>
      </section>}
      {activePage === "ai-center" && <section className="daily-analysis-page section">
        <div className="daily-analysis-hero"><div className="eyebrow">TABLEAU DE BORD · INTELLIGENCE SPORTIVE</div><h1>M Statistics <span>& M Predictions</span></h1><p>Retrouve les pronostics archivés et les rencontres futures, classés par discipline.</p></div>
        <div className="competition-switcher"><button className={aiCenterTab==="stats"?"active":""} onClick={()=>setAiCenterTab("stats")}>M Statistics</button><button className={aiCenterTab==="picks"?"active":""} onClick={()=>setAiCenterTab("picks")}>M Predictions</button></div>
         <div className="daily-analysis-sports"><button className={aiCenterSport==="all"?"daily-sport-chip active":"daily-sport-chip"} onClick={()=>setAiCenterSport("all")}>Tous les sports</button>{SPORT_CATALOG.filter(sport=>LOCAL_PREDICTION_SPORTS.has(sport.slug)).map(sport=><button key={sport.slug} className={aiCenterSport===sport.slug?"daily-sport-chip active":"daily-sport-chip"} onClick={()=>setAiCenterSport(sport.slug)}><i>{sport.icon}</i>{sport.name}</button>)}</div>
         <section className="m-model-insights-panel">
           <div className="m-model-insights-heading"><div><div className="eyebrow">{mModelInsights?.modelName ?? "M SPORTS"} · MODÈLE DÉDIÉ</div><h2>Statistiques de {mModelInsights?.modelName ?? "M Sports"}</h2><p>{mModelInsights?.algorithm ?? "Chargement de l’algorithme dédié…"} · Résultats observés sur 12 mois, données et estimations propres à cette discipline.</p><small>Sources historiques : {mModelInsights?.dataSources ?? "chargement…"}. {aiCenterSport==="basketball"&&<><a href="https://github.com/fivethirtyeight/data/tree/master/nba-elo" target="_blank" rel="noreferrer">FiveThirtyEight</a> · <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noreferrer">CC BY 4.0</a></>}{aiCenterSport==="cricket"&&<><a href="https://cricsheet.org/downloads/" target="_blank" rel="noreferrer">Cricsheet</a> · <a href="https://opendatacommons.org/licenses/by/1-0/" target="_blank" rel="noreferrer">ODC-By 1.0</a></>}{aiCenterSport==="tennis"&&<>Source historique sous licence compatible en cours de sélection.</>}{aiCenterSport==="football"&&<><a href="https://github.com/openfootball/football.json" target="_blank" rel="noreferrer">OpenFootball</a> · <a href="https://creativecommons.org/publicdomain/zero/1.0/" target="_blank" rel="noreferrer">CC0</a> · <a href="https://huggingface.co/datasets/mattcrawford/world-football-match-results" target="_blank" rel="noreferrer">World Football Database</a> · <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noreferrer">CC BY 4.0</a></>}</small></div><span className="m-model-live-tag">ANALYSE INTERNE</span></div>
           {mModelInsightsLoading&&<div className="empty-state">M Sports rassemble ses calculs et les résultats disponibles…</div>}{mModelInsightsError&&<div className="empty-state">{mModelInsightsError}</div>}
           {!mModelInsightsLoading&&!mModelInsightsError&&mModelInsights&&<>
             <div className="m-model-metric-grid"><article><small>RÉSULTATS ANALYSÉS · 12 MOIS</small><b>{mModelInsights.summary.finishedMatches.toLocaleString("fr-FR")}</b><span>rencontres terminées</span></article><article><small>ÉQUIPES NOTÉES</small><b>{mModelInsights.summary.teamsRated.toLocaleString("fr-FR")}</b><span>indices de force disponibles</span></article><article><small>COMPÉTITIONS</small><b>{mModelInsights.summary.competitions.toLocaleString("fr-FR")}</b><span>présentes dans l’historique</span></article><article><small>PRÉDICTIONS CALCULÉES</small><b>{mModelInsights.predictionSummary.computed.toLocaleString("fr-FR")}</b><span>{mModelInsights.summary.upcomingMatches} rencontres à venir consultées</span></article></div>
             <div className="m-model-insight-grid"><article className="m-model-insight-card"><div className="m-model-card-title"><b>Répartition des résultats observés</b><small>Rencontres terminées</small></div><div className="m-model-outcome-bars">{[["Domicile",mModelInsights.summary.homeWinPct],["Nul",mModelInsights.summary.drawPct],["Extérieur",mModelInsights.summary.awayWinPct]].map(([label,value])=><div key={String(label)}><span>{label}</span><b>{value===null?"—":value+" %"}</b><i><em style={{width:(Number(value)||0)+"%"}}/></i></div>)}</div><p>Score moyen : <b>{mModelInsights.summary.averageScorePerMatch??"—"}</b> par rencontre.</p></article><article className="m-model-insight-card"><div className="m-model-card-title"><b>Validation du modèle</b><small>Évaluation historique indépendante</small></div>{mModelInsights.validation?<div className="m-model-validation-grid"><div><b>{mModelInsights.validation.accuracyPct.toFixed(1)} %</b><span>Précision mesurée</span></div><div><b>{mModelInsights.validation.baselineAccuracyPct.toFixed(1)} %</b><span>Référence simple</span></div><div><b>{mModelInsights.validation.balancedAccuracyPct.toFixed(1)} %</b><span>Précision équilibrée</span></div><div><b>{mModelInsights.validation.brierScore.toFixed(3)}</b><span>Score de Brier · plus bas = mieux</span></div><small>Validation indépendante sur {mModelInsights.validation.sampleCount.toLocaleString("fr-FR")} matchs.</small></div>:<p>{aiCenterSport==="all"?"Sélectionne un sport pour consulter les performances de son modèle dédié.":`Échantillon encore insuffisant : ${mModelInsights.validationSampleCount} / ${mModelInsights.validationMinimumSampleCount} matchs de validation. Les taux de réussite restent masqués jusqu’à disposer d’un échantillon suffisant. Les performances ne sont jamais empruntées à un autre sport.`}</p>}</article></div>
             <div className="m-model-insight-grid"><article className="m-model-insight-card"><div className="m-model-card-title"><b>Équipes les mieux notées</b><small>Classement par indice de force</small></div>{mModelInsights.topTeams.length?<div className="m-model-ranking-list">{mModelInsights.topTeams.slice(0,8).map((team,index)=><div key={team.sport+"|"+team.name}><i>{index+1}</i><b>{team.name}</b><span>{Math.round(team.rating)} pts · {team.matches} matchs</span></div>)}</div>:<p>Aucune note d’équipe enregistrée pour ce sport.</p>}</article><article className="m-model-insight-card"><div className="m-model-card-title"><b>Compétitions les plus observées</b><small>Sur la période analysée</small></div>{mModelInsights.competitions.length?<div className="m-model-ranking-list">{mModelInsights.competitions.slice(0,8).map(comp=><div key={comp.name}><b>{comp.name}</b><span>{comp.matches} matchs · moyenne {comp.averageScorePerMatch}</span></div>)}</div>:<p>Aucune compétition terminée enregistrée sur cette période.</p>}</article></div>
             <article className="m-model-insight-card m-model-prediction-output"><div className="m-model-card-title"><b>Prédictions calculées par {mModelInsights.modelName}</b><small>Probabilités calculées par le moteur propre à cette discipline · prochaines rencontres couvertes</small></div>{mModelInsights.predictions.length?mModelInsights.predictions.slice(0,8).map(prediction=><div className="m-model-prediction-row" key={prediction.id}><div><b>{prediction.game}</b><small>{prediction.competition} · {new Date(prediction.startsAt).toLocaleString("fr-FR",{dateStyle:"medium",timeStyle:"short"})}</small></div><div><span>Domicile <b>{prediction.homePct.toFixed(1)}%</b></span>{prediction.drawPct!==null&&<span>Nul <b>{prediction.drawPct.toFixed(1)}%</b></span>}<span>Extérieur <b>{prediction.awayPct.toFixed(1)}%</b></span></div><small>{prediction.modelName ?? mModelInsights.modelName} · {prediction.confidence==="bonne"?"Confiance élevée":prediction.confidence==="faible"?"Confiance faible":"Confiance modérée"}</small></div>):<p>Aucune prédiction calculable avec suffisamment d’historique. M Sports préfère s’abstenir plutôt que d’inventer des probabilités.</p>}</article>
             <p className="m-model-insights-note">{mModelInsights.notice} · Calcul actualisé le {new Date(mModelInsights.generatedAt).toLocaleString("fr-FR")}.</p>
           </>}
         </section>
        {aiCenterLoading && <div className="empty-state">Chargement des données…</div>}{aiCenterError && <div className="empty-state">{aiCenterError}</div>}
        {!aiCenterLoading && !aiCenterError && aiCenterTab==="stats" && <><div className="picks-key"><span>Pronostics archivés : <b>{aiCenterStats?.total ?? 0}</b></span><span>Rencontres à venir : <b>{aiCenterStats?.upcoming ?? 0}</b></span></div><div className="catalog-grid">{(aiCenterStats?.bySport ?? []).filter(row=>aiCenterSport==="all"||row.sport===aiCenterSport).map(row=><article className="catalog-sport" key={row.sport}><span className="catalog-sport-icon">{SPORT_CATALOG.find(item=>item.slug===row.sport)?.icon ?? "🏅"}</span><span className="catalog-sport-copy"><b>{SPORT_CATALOG.find(item=>item.slug===row.sport)?.name ?? row.sport}</b><small>{row.total} pronostic(s) enregistrés · {row.upcoming} à venir</small></span></article>)}</div><p className="data-note">{aiCenterStats?.note ?? "Les statistiques sont calculées à partir des pronostics réellement enregistrés. Aucun taux de réussite n’est inventé."}</p></>}
        {!aiCenterLoading && !aiCenterError && aiCenterTab==="picks" && <div className="picks-list">{aiCenterPicks.filter(pick=>aiCenterSport==="all"||pick.sport===aiCenterSport).map(pick=><article className="pick-row" key={pick.id}><div className="pick-match"><b>{pick.game}</b><small>{new Date(pick.gameTimeUtc).toLocaleString("fr-FR",{dateStyle:"medium",timeStyle:"short"})}</small></div><div className="pick-market"><span>{pick.league} · {pick.market}</span><b>{pickOutcomeLabel(pick,pick.sport)}</b></div><div className="pick-values"><b>{pick.modelProbabilityPct===null?"—":pick.modelProbabilityPct.toFixed(1)+" %"}</b><small>Probabilité du modèle</small></div><div className="pick-odds"><b>{pick.fairOdds===null?"—":pick.fairOdds.toFixed(2)}</b><small>Cote équitable M Sports</small>{pick.bookmakerOdds!=null&&<><b>{pick.bookmakerOdds.toFixed(2)}</b><small>Bookmaker réel · {pick.bookmakerName||pick.oddsProvider}</small></>}</div><p>{pick.verdict}</p>{pick.bookmakerOdds!=null&&<small>Écart {pick.valueEdgePct==null?"—":pick.valueEdgePct.toFixed(2)+" pts"} · EV {pick.expectedValuePct==null?"—":pick.expectedValuePct.toFixed(2)+" %"} · {pick.valueSignal}</small>}</article>)}{!aiCenterPicks.length&&<div className="empty-state">Aucun pronostic futur n’est encore archivé pour cette sélection. Les estimations apparaîtront dès que des données suffisantes seront disponibles.</div>}</div>}
      </section>}
      {activePage === "picks" && <section className="picks-page section">
        <div className="picks-hero"><div className="eyebrow">ANALYSE DES RENCONTRES · MODÈLES STATISTIQUES</div><h1>Pronostics <span>& cotes</span></h1><p>{getSportModelProfile(picksSport)?.name ?? "Modèle sportif"} calcule ses probabilités indépendamment des bookmakers. MYTECK SPORT compare ensuite ces estimations aux cotes réellement observées, lorsque les fournisseurs gratuits couvrent la rencontre.</p></div>
        <div className="picks-view-switch" role="tablist" aria-label="Pronostics et cotes">
          <button type="button" role="tab" aria-selected={picksTab==="predictions"} className={picksTab==="predictions"?"active":""} onClick={()=>setPicksTab("predictions")}>✦ Pronostics</button>
          <button type="button" role="tab" aria-selected={picksTab==="odds"} className={picksTab==="odds"?"active":""} onClick={()=>setPicksTab("odds")}>◎ Cotes bookmakers</button>
        </div>
         <div className="daily-analysis-sports picks-sport-chips">{SPORT_CATALOG.filter(sport=>LOCAL_PREDICTION_SPORTS.has(sport.slug)).map(sport=><button key={sport.slug} className={picksSport===sport.slug?"daily-sport-chip active":"daily-sport-chip"} onClick={()=>{setPicksSport(sport.slug);setPicksLeague("all");setPicks([]);setPicksWatchlist([]);}}><i>{sport.icon}</i>{sport.name}</button>)}</div>
        <div className="picks-controls">
           <label>Sport<select value={picksSport} onChange={event=>{setPicksSport(event.target.value);setPicksLeague("all");setPicks([]);setPicksWatchlist([]);}}>{SPORT_CATALOG.filter(sport=>LOCAL_PREDICTION_SPORTS.has(sport.slug)).map(sport=><option key={sport.slug} value={sport.slug}>{sport.name}</option>)}</select></label>
           <label>Championnat / compétition<select value={picksLeague} onChange={event=>setPicksLeague(event.target.value)}><option value="all">Toutes les compétitions disponibles</option>{picksCompetitions.map(competition=><option key={competition.id} value={competition.id}>{competition.name}{competition.country?" · "+competition.country:""}</option>)}</select>{picksCompetitionsLoading&&<small>Chargement des championnats…</small>}{!picksCompetitionsLoading&&!picksCompetitions.length&&<small>Les compétitions apparaîtront dès que les calendriers seront synchronisés.</small>}</label>
          <button type="button" onClick={() => {
            setPicksError(""); setPicksLoading(true);
            const cacheKey = getPicksCacheKey(picksSport,picksLeague);
            fetch("/api/picks?sport="+encodeURIComponent(picksSport)+"&league="+encodeURIComponent(picksLeague)+"&refresh=1",{cache:"no-store"})
              .then(async response=>{const payload=await response.json() as {picks?:typeof picks;watchlist?:typeof picksWatchlist;marketMatches?:typeof marketMatches;oddsCoverage?:typeof oddsCoverage;error?:string;stale?:boolean;updatedAt?:string};if(!response.ok)throw new Error(payload.error||"Estimations momentanément indisponibles.");return payload;})
              .then(payload=>{
                const saved={picks:currentModelPicks(picksSport,payload.picks??[]),watchlist:payload.watchlist??[],marketMatches:payload.marketMatches??[],oddsCoverage:payload.oddsCoverage??null,savedAt:payload.stale&&payload.updatedAt?payload.updatedAt:new Date().toISOString()};
                setPicks(saved.picks);setPicksWatchlist(saved.watchlist);setMarketMatches(saved.marketMatches);setOddsCoverage(saved.oddsCoverage);setPicksError(payload.stale?"Mode secours : dernières données du "+new Date(payload.updatedAt||saved.savedAt).toLocaleString("fr-FR")+" ; elles peuvent être périmées.":"");
                picksLastSuccessRef.current[cacheKey]=Date.now();
                picksCacheKeyRef.current=cacheKey;
                try{localStorage.setItem(cacheKey,JSON.stringify(saved));}catch{/* storage may be full or disabled */}
              })
              .catch(error=>{
                let restored=false;
                try{
                  const raw=localStorage.getItem(cacheKey);
                  if(raw){
                    const saved=JSON.parse(raw) as {picks?:typeof picks;watchlist?:typeof picksWatchlist;marketMatches?:typeof marketMatches;oddsCoverage?:typeof oddsCoverage;savedAt?:string};
                    if(Array.isArray(saved.picks)){setPicks(currentModelPicks(picksSport,saved.picks));setPicksWatchlist(Array.isArray(saved.watchlist)?saved.watchlist:[]);if(Array.isArray(saved.marketMatches))setMarketMatches(saved.marketMatches);if(saved.oddsCoverage)setOddsCoverage(saved.oddsCoverage);restored=true;}
                  }
                }catch{/* keep the last in-memory results */}
                setPicksError(restored?"Actualisation impossible. Les dernières estimations enregistrées restent affichées.":error instanceof Error?error.message:"Estimations momentanément indisponibles.");
              })
              .finally(()=>setPicksLoading(false));
          }} disabled={!online || picksLoading}>↻ Actualiser</button>
        </div>
        <div className="picks-key"><span><i className="high"/>Confiance élevée</span><span><i className="lean"/>Tendance</span><span><i className="low"/>Faible confiance</span></div>
        {picksLoading && <div className="empty-state">Chargement des estimations…</div>}
        {picksError && <div className="empty-state">{picksError}</div>}
        {picksTab==="predictions" && !picksLoading && !picksError && !picks.length && <div className="empty-state">Aucune estimation suffisamment fiable n’est disponible pour cette compétition. Les rencontres identifiées restent visibles dans la liste de suivi ci-dessous.</div>}
        {picksTab==="predictions" && picksWatchlist.length>0 && <section className="picks-watchlist-section"><div className="picks-watchlist-heading"><div><span className="eyebrow">SUIVI DES RENCONTRES</span><h2>Autres matchs analysés par M-Sport</h2><p>{picksWatchlist.length} rencontre(s) suivie(s). Une probabilité n'est publiée que lorsque les données historiques sont suffisantes et validées.</p></div><span className="picks-watchlist-count">{picksWatchlist.length}</span></div><div className="picks-list">{picksWatchlist.map(item=><article className="pick-row pick-watchlist-row" key={item.id}><div className="pick-match"><b>{item.game}</b><small>{item.gameTimeUtc?new Date(item.gameTimeUtc).toLocaleString("fr-FR",{dateStyle:"medium",timeStyle:"short"}):"Horaire à confirmer"}</small></div><div className="pick-market"><span>{item.competition||"Compétition non précisée"}</span><b>Rencontre en observation</b></div><div className="pick-values"><span className="pick-confidence lean"><i/>Données en cours</span><b>—</b><small>Probabilité non publiée</small></div><div className="pick-odds"><b>À analyser</b><small>Historique insuffisant</small></div><p>{item.reason}</p></article>)}</div></section>}
        {picksTab==="predictions" && <div className="picks-list">{picks.map((pick,index) => <article className="pick-row" key={pick.game+"-"+pick.market+"-"+pick.selection+"-"+index}>
          <div className="pick-match"><b>{pick.game}</b><small>{pick.gameTimeUtc ? new Date(pick.gameTimeUtc).toLocaleString("fr-FR",{dateStyle:"medium",timeStyle:"short"}) : "Horaire non communiqué"}</small></div>
          <div className="pick-market"><span>{pick.market}</span><b>{pickOutcomeLabel(pick,picksSport) || "Sélection non publiée"}</b>{pick.line !== null && <small>Ligne : {pick.line}</small>}</div>
          <div className="pick-values"><span className={"pick-confidence "+(pick.confidence==="bonne"?"high":pick.confidence==="faible"?"low":"lean")}><i/>{pick.confidence==="bonne"?"Confiance élevée":pick.confidence==="faible"?"Faible confiance":"Confiance modérée"}</span><b>{pick.modelProbabilityPct === null ? "—" : pick.modelProbabilityPct.toFixed(1)+" %"}</b><small>Probabilité du modèle</small></div>
          <div className="pick-odds"><b>{pick.fairOdds === null ? "—" : pick.fairOdds.toFixed(2)}</b><small>Cote équitable M Predictions</small>{pick.bookmakerOdds!=null&&<><b>{pick.bookmakerOdds.toFixed(2)}</b><small>Cote bookmaker · {pick.bookmakerName||pick.oddsProvider||"source vérifiée"}</small></>}{pick.bookmakerOdds==null&&<small>Cote réelle indisponible</small>}</div>
          <p>{pick.verdict || "Estimation statistique indicative."}</p>
          {pick.bookmakerOdds!=null&&<div className="pick-value-signal"><b>{pick.valueSignal||"Comparaison disponible"}</b><small>Écart sans marge : {pick.valueEdgePct==null?"—":(pick.valueEdgePct>0?"+":"")+pick.valueEdgePct.toFixed(2)+" pts"} · EV théorique : {pick.expectedValuePct==null?"—":(pick.expectedValuePct>0?"+":"")+pick.expectedValuePct.toFixed(2)+" %"}</small></div>}
          <div className="pick-ai-actions"><button onClick={()=>void analyzePickWithAI(pick,pick.game+"|"+pick.market+"|"+pick.selection)} disabled={!online || pickAiLoading!==null}>{pickAiLoading===pick.game+"|"+pick.market+"|"+pick.selection?"M Sports analyse…":"✳ Expliquer avec M Hello"}</button></div>
          {pickAiError[pick.game+"|"+pick.market+"|"+pick.selection] && <p className="pick-ai-error">{pickAiError[pick.game+"|"+pick.market+"|"+pick.selection]}</p>}
          {pickAiAnswers[pick.game+"|"+pick.market+"|"+pick.selection] && <pre className="pick-ai-answer">{pickAiAnswers[pick.game+"|"+pick.market+"|"+pick.selection]}</pre>}
        </article>)}</div>}
        {picksTab==="odds" && <div className="bookmaker-match-list">
          <div className="bookmaker-section-intro"><b>Rencontres à venir et marchés</b><span>{filteredMarketMatches.length} rencontre(s) affichée(s) · {filteredMarketMatches.filter(match=>match.modelled).length} probabilités calculées · {filteredMarketMatches.filter(match=>!match.modelled).length} en observation · {filteredMarketMatches.filter(match=>match.bookmakerOdds!=null).length} cotes réelles reçues.</span></div>
          <label className="bookmaker-team-search">Rechercher un club ou une compétition<input type="search" value={marketTeamQuery} onChange={event=>{setMarketTeamQuery(event.target.value);setMarketMatchesPage(0);}} placeholder="Man City, Manchester City, Barça, Barcelona…" aria-label="Rechercher une équipe dans les rencontres à venir"/></label>
          {oddsCoverage && (!oddsCoverage.apiFootballConfigured && !oddsCoverage.theOddsApiConfigured && !oddsCoverage.oddsPapiConfigured) && <div className="empty-state">Aucun fournisseur de cotes bookmaker n’est configuré. Les cotes équitables M Sports restent disponibles ; les prix réels ne seront affichés qu’après réception d’un flux authentifié.</div>}
          {filteredMarketMatches.slice(marketMatchesPage*25,(marketMatchesPage+1)*25).map(match=><button type="button" className="bookmaker-match-row" key={match.id} onClick={()=>void openBookmakerOdds({game:match.game,gameTimeUtc:match.gameTimeUtc,competition:match.competition,sport:match.sport,homeTeam:match.homeTeam,awayTeam:match.awayTeam,homeLogo:(match as typeof match & {homeLogo?:string}).homeLogo,awayLogo:(match as typeof match & {awayLogo?:string}).awayLogo,providerFixtureId:match.providerFixtureId,fixtureProvider:match.fixtureProvider,marketProbabilities:match.marketProbabilities??undefined})}>
            <span className="bookmaker-match-teams"><b>{match.game}</b><small>{match.competition} · {match.gameTimeUtc?new Date(match.gameTimeUtc).toLocaleString("fr-FR",{dateStyle:"medium",timeStyle:"short"}):"Horaire à confirmer"}</small><small>{match.modelled ? "M Sports · " + (match.modelProbabilityPct==null?"probabilité non publiée":match.modelProbabilityPct.toFixed(1)+" % · cote équitable "+(match.fairOdds==null?"—":match.fairOdds.toFixed(2))) : "Modèle en observation · historique insuffisant"}</small></span>
            <span className="bookmaker-match-summary"><b>{match.bookmakerOdds!=null?match.bookmakerOdds.toFixed(2):"Voir les marchés"}</b><small>{match.bookmakerName||"Cote bookmaker non reçue"}</small></span><i aria-hidden="true">›</i>
          </button>)}
          {!filteredMarketMatches.length&&<div className="empty-state">{marketTeamQuery.trim()?"Aucune rencontre trouvée pour « "+marketTeamQuery.trim()+" » dans les prochains jours. Essaie le nom complet du club ou une autre compétition.":"Aucune rencontre à venir n’est disponible pour ce sport et cette compétition. Actualise la liste ou choisis une autre compétition."}</div>}
          {filteredMarketMatches.length>25&&<div className="bookmaker-pagination"><button type="button" onClick={()=>setMarketMatchesPage(page=>Math.max(0,page-1))} disabled={marketMatchesPage===0}>Précédent</button><span>Page {marketMatchesPage+1} / {Math.ceil(filteredMarketMatches.length/25)}</span><button type="button" onClick={()=>setMarketMatchesPage(page=>Math.min(Math.ceil(filteredMarketMatches.length/25)-1,page+1))} disabled={marketMatchesPage>=Math.ceil(filteredMarketMatches.length/25)-1}>Suivant</button></div>}
        </div>}
        {bookmakerDetailMatch && createPortal(
          <div className="bookmaker-detail-backdrop" role="presentation" onClick={event=>{if(event.target===event.currentTarget)closeBookmakerOdds();}}>
            <section className="bookmaker-detail-sheet" role="dialog" aria-modal="true" aria-label={"Cotes de "+bookmakerDetailMatch.game}>
              <header className="bookmaker-sheet-header">
                <div className="bookmaker-sheet-brand">MYTECK SPORT <span>· COTES</span></div>
                <button type="button" className="bookmaker-close-button" aria-label="Fermer" onClick={event=>{event.stopPropagation();closeBookmakerOdds();}}>×</button>
                <div className="bookmaker-matchup">
                  <div className="bookmaker-team"><BookmakerTeamCrest name={bookmakerDetailMatch.homeTeam} sport={bookmakerDetailMatch.sport} logo={teamLogo(bookmakerDetailMatch as Match,"home")}/><b>{bookmakerDetailMatch.homeTeam}</b></div>
                  <span className="bookmaker-versus">VS</span>
                  <div className="bookmaker-team"><BookmakerTeamCrest name={bookmakerDetailMatch.awayTeam} sport={bookmakerDetailMatch.sport} logo={teamLogo(bookmakerDetailMatch as Match,"away")}/><b>{bookmakerDetailMatch.awayTeam}</b></div>
                </div>
                <p className="bookmaker-match-meta">{bookmakerDetailMatch.competition||"Rencontre"} <span>·</span> {bookmakerDetailMatch.gameTimeUtc?new Date(bookmakerDetailMatch.gameTimeUtc).toLocaleString("fr-FR",{weekday:"short",day:"numeric",month:"short",hour:"2-digit",minute:"2-digit"}):"Horaire à confirmer"}</p>
              </header>
              {bookmakerDetailLoading&&<div className="bookmaker-loading" role="status" aria-live="polite"><span className="bookmaker-loading-pulse"/><b>Recherche des cotes…</b><div className="bookmaker-loading-track"><i/></div></div>}
              {bookmakerDetailError&&!bookmakerDetailLoading&&<div className="bookmaker-no-data"><span className="bookmaker-empty-icon">—</span><b>Cotes momentanément indisponibles</b><small>{bookmakerDetailError}</small><button type="button" className="secondary-button" onClick={()=>void openBookmakerOdds(bookmakerDetailMatch,true)}>Réessayer</button></div>}
              {!bookmakerDetailLoading&&bookmakerDetail?.available&&<div className="bookmaker-results">
                <div className="bookmaker-results-caption"><span>{bookmakerDetail.provider||"Bookmaker"}</span><small>{bookmakerDetail.stale?"Dernières cotes enregistrées · données potentiellement anciennes":"Cotes décimales · analyse M Sports"}</small></div>{bookmakerDetail.message&&<p className="bookmaker-probability-notice">{bookmakerDetail.message}</p>}
                 <div className="bookmaker-probability-legend" aria-label="Légende des probabilités"><span><i className="bookmaker-probability-dot green"/> Élevée · ≥65 %</span><span><i className="bookmaker-probability-dot orange"/> Moyenne · 45–64 %</span><span><i className="bookmaker-probability-dot red"/> Faible · &lt;45 %</span><span><i className="bookmaker-probability-dot unknown"/> Non calculée</span></div>
                {bookmakerDetail.bookmakers?.map((bookmaker,bIndex)=>{
                  const groups = new Map<string, typeof bookmaker.bets>();
                  bookmaker.bets.forEach(bet=>{
                    const section=bookmakerMarketSection(bet.name);
                    const current=groups.get(section)||[];
                    current.push(bet);
                    groups.set(section,current);
                  });
                  return <article className="bookmaker-provider-card" key={String(bookmaker.id??bookmaker.name)+bIndex}>
                    <h3>{bookmaker.name}</h3>
                    {Array.from(groups.entries()).map(([section,bets])=><section className="bookmaker-market-section" key={section}>
                      <h4 className="bookmaker-market-section-title">{section}</h4>
                      {bets.map((bet,betIndex)=><div className="bookmaker-market-block" key={String(bet.id??bet.name)+betIndex}>
                        <div className="bookmaker-market-heading"><b>{bookmakerMarketLabel(bet.name)}</b></div>
                        <div className={"bookmaker-market-values "+bookmakerMarketKind(bet.name)+" "+(bet.values.length===2?"two-outcomes":bet.values.length===3?"three-outcomes":"many-outcomes")}>{sortBookmakerOutcomes(bet.values,bookmakerDetailMatch.homeTeam,bookmakerDetailMatch.awayTeam,bet.name).map((value,valueIndex)=>{
                          const side=bookmakerMarketKind(bet.name)==="three-way"
                            ?oddsOutcomeSide(value.label,bookmakerDetailMatch.homeTeam,bookmakerDetailMatch.awayTeam)
                            :bookmakerSelectionTeamSide(value.label,bet.name,bookmakerDetailMatch.homeTeam,bookmakerDetailMatch.awayTeam);
                          // Only show probabilities actually returned by the M Sports model.
                          // Bookmaker-implied probabilities must never masquerade as model analysis.
                          const directMarketProbability=value.modelProbabilityPct;
                          const fallbackProbability=side?bookmakerDetailMatch.marketProbabilities?.[side]??null:null;
                          const modelProbability=directMarketProbability!==undefined&&directMarketProbability!==null&&Number.isFinite(Number(directMarketProbability))
                            ?Number(directMarketProbability)
                            :fallbackProbability!==null&&Number.isFinite(Number(fallbackProbability))
                              ?(Number(fallbackProbability)>=0&&Number(fallbackProbability)<=1?Number(fallbackProbability)*100:Number(fallbackProbability)):null;
                          const band=oddsProbabilityBand(modelProbability);
                          const probabilityTitle=modelProbability===null
                            ?"M Sports n'a pas encore de modèle validé pour cette sélection."
                            :"Probabilité estimée par M Sports : "+modelProbability.toFixed(1)+" %";
                          const selectionLabel=side==="home"?"Home":side==="away"?"Away":side==="draw"?"Draw":bookmakerSelectionLabel(value.label,bookmakerDetailMatch.homeTeam,bookmakerDetailMatch.awayTeam,bet.name);
                          return <div className={"bookmaker-market-value"+(side?" has-team-crest":"")} key={value.label+valueIndex}>
                            <span className={"bookmaker-selection model-"+band}>
                              <i className={"bookmaker-probability-dot "+band} aria-label={modelProbability===null?"Analyse M Sports indisponible":("Probabilité M Sports "+modelProbability.toFixed(1)+" %")} title={probabilityTitle}/>
                              {side&&side!=="draw"&&<BookmakerTeamCrest name={side==="home"?bookmakerDetailMatch.homeTeam:bookmakerDetailMatch.awayTeam} sport={bookmakerDetailMatch.sport} logo={(side==="home"?bookmakerDetailMatch.homeLogo:bookmakerDetailMatch.awayLogo)||teamLogo(bookmakerDetailMatch as Match,side)}/>}
                              <span>{selectionLabel}</span>
                            </span>
                            <small className={"bookmaker-probability-text "+band} title={probabilityTitle}>{modelProbability===null?"M Sports · Non évalué":"M Sports · "+modelProbability.toFixed(1)+" %"}</small>{modelProbability!==null&&value.valueEdgePct!=null&&<small className="bookmaker-probability-text">Écart marché {value.valueEdgePct>0?"+":""}{value.valueEdgePct.toFixed(1)} pts · EV {value.expectedValuePct==null?"—":(value.expectedValuePct>0?"+":"")+value.expectedValuePct.toFixed(1)+" %"}</small>}
                            <b>{Number.isFinite(value.odd)?value.odd.toFixed(2):"—"}</b>
                            {value.suspended&&<em>Suspended</em>}
                          </div>;
                        })}</div>
                      </div>)}
                    </section>)}
                  </article>;
                })}
              </div>}
              <p className="bookmaker-sheet-footnote">Probabilités indicatives, non garanties · Écussons fournis par TheSportsDB.</p>
            </section>
          </div>,
          document.body
        )}
        <p className="picks-disclaimer">Les cotes équitables sont calculées à partir des probabilités estimées : elles ne sont pas des prix proposés par un bookmaker. Une probabilité n'est jamais une garantie. 18+ · Jouer comporte un risque.</p>
      </section>}
      {activePage === "dialogue" && <section className="m-dialogue-page section">
        <div className="m-dialogue-hero"><div className="eyebrow">ASSISTANT PERSONNEL · M DIALOGUE</div><h1>Discutons <span>naturellement.</span></h1><p>Un assistant réservé à MyTeck Sport : navigation, fonctionnalités, scores, statistiques, compétitions et prédictions de l’application.</p><div className="m-dialogue-badge"><i/> Moteur de dialogue distinct · Historique conservé sur cet appareil</div></div>
        <div className="m-dialogue-panel"><div className="m-dialogue-head"><div className="m-dialogue-avatar">M</div><div><b>M Dialogue</b><small>Aide dédiée à MyTeck Sport</small></div><button type="button" onClick={() => { if (!window.confirm("Effacer l’historique de M Dialogue sur cet appareil ?")) return; setDialogueMessages([]); localStorage.removeItem("myteck-sport-dialogue-v1"); }}>Nouvelle discussion</button></div>
          <div className="m-dialogue-messages">{dialogueMessages.length ? dialogueMessages.map((message,index)=><article key={index} className={"m-dialogue-message "+message.role}><b>{message.role==="user"?"Vous":"M Dialogue"}</b><p>{message.content}</p></article>) : <div className="m-dialogue-welcome"><span>✦</span><h2>Bonjour !</h2><p>Je peux t’aider à utiliser MyTeck Sport, comprendre ses pages, ses statistiques, ses prédictions et résoudre un problème dans l’application.</p></div>}{dialogueLoading&&<div className="m-dialogue-typing"><i/><i/><i/> M Dialogue réfléchit…</div>}</div>
          {dialogueError&&<p className="ai-error">{dialogueError}</p>}
          <form className="m-dialogue-form" onSubmit={event=>void sendMDialogue(event)}><input value={dialogueInput} onChange={event=>setDialogueInput(event.target.value)} maxLength={2000} placeholder="Pose une question sur MyTeck Sport…" aria-label="Message à M Dialogue"/><button type="submit" disabled={!online||dialogueLoading||!dialogueInput.trim()}>{dialogueLoading?"Réflexion…":"Envoyer ↗"}</button></form>
          <small className="m-dialogue-note">Les échanges sont conservés localement dans ce navigateur. Le moteur répond selon les modèles gratuits disponibles ; aucune disponibilité illimitée n’est garantie.</small>
        </div>
      </section>}
      {activePage === "profile" && <section className="profile-page section">
        <div className="profile-hero"><div className="eyebrow">ESPACE PERSONNEL · PRIVÉ</div><h1>Mon <span>profil</span></h1><p>Les informations ci-dessous sont enregistrées localement sur cet appareil. Le profil multi-appareils sera relié à tes comptes privés lors de la configuration de l'accès sécurisé.</p></div>
        <div className="profile-card"><div className="profile-avatar"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8" r="3.5"/><path d="M4.5 20c.5-4 3.1-6 7.5-6s7 2 7.5 6"/></svg></div><div className="profile-card-copy"><h2>{profile.fullName || "Mon espace MYTECK"}</h2><p>{profile.bio || "Présente-toi en quelques mots."}</p><small><i className={online?"is-online":"is-offline"}/>{online?"En ligne":"Hors ligne"}</small></div><button className="profile-edit-toggle" type="button" onClick={()=>setProfileEditing(value=>!value)} aria-expanded={profileEditing}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4 16.5-.8 4.3 4.3-.8L19.8 7.7a2.1 2.1 0 0 0-3-3L4 16.5zM14.8 6.7l3 3"/></svg>{profileEditing?"Fermer":"Modifier"}</button></div>
        {profileEditing && <form className="profile-form" onSubmit={(event) => { event.preventDefault(); localStorage.setItem(profileStorageKey,JSON.stringify(profile)); setProfileSaved(true); setProfileEditing(false); window.setTimeout(()=>setProfileSaved(false),2500); }}>
          <label>Nom et prénom<input value={profile.fullName} onChange={e=>setProfile({...profile,fullName:e.target.value})} placeholder="Ton nom complet"/></label>
          <label>Courte présentation<textarea value={profile.bio} onChange={e=>setProfile({...profile,bio:e.target.value})} maxLength={240} placeholder="Quelques mots sur toi…"/></label>
          <label>Ville / pays<input value={profile.city} onChange={e=>setProfile({...profile,city:e.target.value})} placeholder="Ex. Yaoundé, Cameroun"/></label>
          <label>Numéro de téléphone<input type="tel" value={profile.phone} onChange={e=>setProfile({...profile,phone:e.target.value,betPowerPhone:e.target.value})} placeholder="+237 …"/></label>
          <label>Numéro BetPower<input type="tel" value={profile.betPowerPhone} onChange={e=>setProfile({...profile,betPowerPhone:e.target.value})} placeholder="Ton numéro BetPower"/></label>
          <label>Sport préféré<input value={profile.favoriteSports} onChange={e=>setProfile({...profile,favoriteSports:e.target.value})} placeholder="Football, basketball…"/></label>
          <button type="submit">Enregistrer mon profil</button>{profileSaved && <span className="profile-saved">Profil enregistré sur cet appareil ✓</span>}
        </form>}
        {profileSaved && <span className="profile-saved profile-saved-outside">Profil enregistré sur cet appareil ✓</span>}
        <div className="profile-security-note">{authStatus === "offline-authenticated" ? "Session locale vérifiée sur cet appareil : " + authEmail + ". Les archives restent accessibles. " + (online ? "Internet est rétabli, mais le serveur n’a pas confirmé de session active : reconnecte-toi avec ton mot de passe pour réactiver les fonctions serveur." : "Les actions nécessitant le serveur sont suspendues jusqu’au retour du réseau.") : authStatus === "authenticated" ? "Session privée active : " + authEmail + ". Seuls les comptes enregistrés dans la base d’authentification peuvent ouvrir cet espace." : "Le contrôle d’accès privé sera activé dès que les deux comptes auront été enregistrés. Aucun mot de passe n’est stocké dans le code source."}</div>{authStatus === "offline-authenticated" && online && <button className="profile-logout" onClick={()=>{clearOfflineSession();setAuthStatus("anonymous");setLoginError("Saisis ton mot de passe pour confirmer ton identité auprès du serveur.");}}>Confirmer mon identité en ligne</button>}{authStatus !== "offline-authenticated" && authStatus === "authenticated" && <button className="profile-logout" onClick={()=>void logout()}>Se déconnecter</button>}
      </section>}
      {activePage === "news" && <section className="news-page section" id="news">
        <div className="news-hero"><div className="eyebrow">ACTUALITÉS SPORTIVES · SOURCES ÉDITORIALES</div><h1>Le sport <span>en mouvement.</span></h1><p>Informations, blessures et actualités publiées par les médias. Chaque article conserve son lien et sa source d'origine.</p></div>
         <form className="news-search news-search-expanded" onSubmit={event=>{event.preventDefault();const sportName=newsSportFilter==="all"?"":SPORT_CATALOG.find(item=>item.slug===newsSportFilter)?.name||"";setNewsSearchTerm([sportName || (newsQuery.trim()?"sport":""),newsCompetitionFilter==="all"?"":newsCompetitionFilter,newsQuery.trim()].filter(Boolean).join(" "));}}>
           <label>Sport<select value={newsSportFilter} onChange={event=>{setNewsSportFilter(event.target.value);setNewsCompetitionFilter("all");}}><option value="all">Tous les sports</option>{SPORT_CATALOG.map(sport=><option key={sport.slug} value={sport.slug}>{sport.name}</option>)}</select></label>
           <label>Championnat<select value={newsCompetitionFilter} onChange={event=>setNewsCompetitionFilter(event.target.value)}><option value="all">Tous les championnats</option>{(SPORT_CATALOG.find(item=>item.slug===newsSportFilter)?.competitions??[]).map(name=><option key={name} value={name}>{name}</option>)}</select></label>
           <label className="news-entity-search">Club, équipe ou joueur<input value={newsQuery} onChange={event=>setNewsQuery(event.target.value)} aria-label="Rechercher un club, une équipe ou un joueur" placeholder="Ex. Real Madrid, Lakers, Djokovic…" /></label>
           <button type="submit">Rechercher les actualités ↗</button>
         </form>
         <div className="news-presets"><button onClick={()=>{setNewsSportFilter("football");setNewsCompetitionFilter("Ligue des champions");setNewsQuery("");setNewsSearchTerm("Football Ligue des champions dernières actualités");}}>Ligue des champions</button><button onClick={()=>{setNewsSportFilter("football");setNewsCompetitionFilter("all");setNewsQuery("Real Madrid");setNewsSearchTerm("Football Real Madrid");}}>Real Madrid</button><button onClick={()=>{setNewsSportFilter("basketball");setNewsCompetitionFilter("NBA");setNewsQuery("");setNewsSearchTerm("Basketball NBA");}}>NBA</button><button onClick={()=>{setNewsSportFilter("tennis");setNewsCompetitionFilter("Grand Chelem");setNewsQuery("");setNewsSearchTerm("Tennis Grand Chelem");}}>Tennis</button><button onClick={()=>{setNewsSportFilter("rugby");setNewsCompetitionFilter("all");setNewsQuery("");setNewsSearchTerm("Rugby dernières actualités");}}>Rugby</button></div>
        <div className="news-list-heading"><div><div className="eyebrow">DERNIÈRES PUBLICATIONS</div><h2>Informations sportives</h2>{newsProvider && <small></small>}</div><span>{newsArticles.length} article(s)</span></div>
        {newsLoading && <div className="empty-state">Recherche des dernières informations…</div>}
        {newsError && <div className="empty-state">{newsError}</div>}{newsNotice && <div className="empty-state">{newsNotice}</div>}
        {!newsLoading && !newsError && !newsArticles.length && <div className="empty-state">Aucun article trouvé pour cette recherche. Essaie le nom d'un joueur, d'un club ou d'une compétition.</div>}
        <div className="news-grid">{newsArticles.map((article) => <article className="news-card" key={article.link}>{article.video ? <video controls playsInline preload="none" src={article.video} /> : article.image && <img src={article.image} alt="" loading="lazy" referrerPolicy="no-referrer" />}<div className="news-card-content"><div className="news-card-meta"><span>{article.source}</span><time>{article.publishedAt ? new Date(article.publishedAt).toLocaleString("fr-FR") : "Date non communiquée"}</time></div><h3>{article.title}</h3><p>{article.description || "Ouvre la publication pour consulter les détails et les informations complètes auprès de la source."}</p><a href={article.link} target="_blank" rel="noopener noreferrer">Lire l'information à la source ↗</a></div></article>)}</div>
        <p className="news-disclaimer">Les titres et extraits sont agrégés depuis plusieurs flux sportifs de secours et renvoient vers les éditeurs d’origine. Une blessure ou une information sensible doit être confirmée dans l'article source ; MYTECK SPORT ne transforme pas un titre non vérifié en fait établi.</p>
      </section>}
      {activePage === "analysis" && <section className="daily-analysis-page section">
        <div className="daily-analysis-hero"><div className="eyebrow">INTELLIGENCE SPORTIVE · RAPPORT QUOTIDIEN</div><h1>Analyses <span>M Sports</span></h1><p>Les analyses et prédictions quotidiennes sont regroupées par discipline. Les faits et les estimations restent séparés.</p><small>Dernière journée : {dateKey(0, clock)}</small></div>
        <div className="daily-analysis-sports">{SPORT_CATALOG.map((sport) => <button key={sport.slug} className={analysisSport === sport.slug ? "daily-sport-chip active" : "daily-sport-chip"} onClick={() => setAnalysisSport(sport.slug)}><i>{sport.icon}</i>{sport.name}{DAILY_AI_SPORTS.has(sport.slug) ? <b>MODÈLE</b> : <small>À connecter</small>}</button>)}</div>
        <div className="daily-analysis-content">
          <div className="daily-analysis-heading"><div><div className="eyebrow">RAPPORT M SPORT</div><h2>{SPORT_CATALOG.find((sport) => sport.slug === analysisSport)?.name ?? analysisSport}</h2></div><span>{dailyAnalysis ? dailyAnalysis.matchCount + " rencontre(s) analysée(s)" : "Analyse quotidienne"}</span></div>
          {dailyAnalysisLoading && <div className="empty-state">Chargement de l'analyse quotidienne…</div>}
          {dailyAnalysisError && <div className="empty-state">{dailyAnalysisError}</div>}
          {!dailyAnalysisLoading && !dailyAnalysisError && !dailyAnalysis && <div className="empty-state">Aucun rapport fiable n’est disponible pour cette discipline aujourd’hui. Cela peut venir d’une absence de rencontres futures ou d’une source momentanément indisponible ; M SPORT n’invente ni match ni pronostic.</div>}
          {dailyAnalysis && <><div className="daily-analysis-meta"><span>Analyse M Sports</span><span>Généré le {new Date(dailyAnalysis.generatedAt).toLocaleString("fr-FR")}</span></div><pre className="daily-analysis-text">{dailyAnalysis.analysis}</pre></>}
        </div>
        <div className="analysis-data-note">Les 20 disciplines du catalogue disposent désormais d'un profil de modèle et passent dans la boucle d'analyse. Les estimations ne sont publiées que lorsque les scores historiques et les données de validation sont suffisants ; les rencontres manquantes restent visibles en suivi.</div>
        <section className="m-sport-chat">
          <div className="m-sport-chat-heading"><div><div className="eyebrow">M HELLO · ASSISTANT SPORTIF</div><h2>Parler avec M Hello</h2><p>Pose une question sur les règles, les performances ou l’actualité du sport sélectionné.</p></div><span>Disponible</span></div>
          <div className="m-sport-chat-messages">{chatMessages.length ? chatMessages.map((message, index) => <article key={index} className={"m-sport-chat-message " + message.role}><b>{message.role === "user" ? "Vous" : "M SPORT"}</b><p>{message.content}</p></article>) : <div className="m-sport-chat-empty">Bonjour ! Je suis M Hello. Choisis une discipline et pose-moi une question sur le sport.</div>}</div>
          {chatError && <p className="ai-error">{chatError}</p>}
          <form className="m-sport-chat-form" onSubmit={(event) => void sendMChat(event)}><input value={chatInput} onChange={(event) => setChatInput(event.target.value)} placeholder="Pose ta question à M Hello…" aria-label="Question à M SPORT" maxLength={1200} /><button type="submit" disabled={!online || chatLoading || !chatInput.trim()}>{chatLoading ? "Analyse…" : "Envoyer ↗"}</button></form>
          <small className="m-sport-chat-quota">M Hello reste disponible grâce à une continuité automatique du service. La conversation conserve son contexte lorsque le traitement change de moteur.</small>
        </section>
        <div className="analysis-data-note">Les rencontres et résultats sont actualisés selon la disponibilité des compétitions. Les analyses quotidiennes sont publiées uniquement lorsque les informations sont suffisamment fiables. Le direct et les alertes sont proposés pour les disciplines disposant de données actualisées.</div>
      </section>}
      <section className="hero" style={{ display: activePage === "home" ? undefined : "none" }}>
        <div className="hero-copy">
          <div className="hero-kicker"><i /> CENTRE SPORTIF MULTISPORT</div>
          <div className="eyebrow">LE SPORT, EN DIRECT ET EN PROFONDEUR</div>
          <h1>Le sport.<br /><span>Sans détour.</span></h1>
          <p>MYTECK SPORT rassemble les rencontres, les données fiables et l’intelligence sportive dans un espace privé, clair et rapide.</p>
          <div className="hero-actions"><a href="#scores" className="primary">Voir les rencontres <span>↗</span></a><span className="free-pill">Multisport · Données vérifiées · PWA</span></div>
        </div>
        <div className="hero-visual" aria-hidden="true"><div className="hero-score-preview"><span className="live-dot">● EN DIRECT</span><div className="preview-teams"><span>⚽</span><b>LE MATCH<br />COMMENCE ICI</b><span>🏆</span></div><small>SCORES · STATS · ANALYSES</small></div></div>
      </section>
      <section className={activePage === "home" || activePage === "sport" ? "section scores-section" : "section page-hidden"} id="scores">
        <div className="section-heading"><div><div className="eyebrow">CENTRE DE MATCHS</div><h2>{activePage === "sport" ? (SPORT_CATALOG.find((item) => item.slug === selectedCatalogSport)?.name + " · rencontres") : dayOffset === 0 ? (items[active === "Tous" ? "football" : sportKeys[active as Exclude<Sport, "Tous">]]?.payload?.fallbackRange ? "Prochaines rencontres disponibles" : "Les rencontres du jour") : "Dernière journée enregistrée"}</h2></div><span className="storage-label">STOCKAGE LOCAL · 48 H</span></div>
        <nav className="filters day-filters" aria-label="Choisir une journée"><button className={dayOffset === 0 ? "filter active" : "filter"} onClick={() => setDayOffset(0)}>Aujourd’hui</button><button className={dayOffset === -1 ? "filter active" : "filter"} onClick={() => setDayOffset(-1)}>Hier</button></nav>
        {activePage === "home" && <nav className="filters" aria-label="Filtrer par sport">{sports.map((sport) => <button key={sport} className={active === sport ? "filter active" : "filter"} onClick={() => setActive(sport)}>{sport}</button>)}</nav>}
        {activePage === "sport" && <div className="sport-filter-summary"><span>Filtrer</span><span>{sportGender === "Tous" ? "Toutes catégories" : sportGender}</span><span>{sportAge === "Tous" ? "Tous âges" : sportAge}</span><span>{sportCompetition}</span></div>}
        <div className="data-toolbar"><span>{filteredShown.length} / {shown.length} rencontre(s)</span><div className="toolbar-actions"><input aria-label="Rechercher une équipe ou une compétition" placeholder="Rechercher une équipe…" value={query} onChange={(event) => setQuery(event.target.value)} /><button className={liveOnly ? "filter active" : "filter"} onClick={() => setLiveOnly((value) => !value)}>● En direct</button><button onClick={() => void refresh(true)} disabled={loading || !online || dayOffset !== 0}>{loading ? "Actualisation…" : dayOffset === 0 ? "↻ Actualiser" : "Archive locale"}</button></div></div>
        {active !== "Tous" && !["Football", "Basketball", "Cricket", "Tennis", "Baseball", "Hockey", "Motorsport"].includes(active) && <div className="empty-state">Le calendrier de {active} est consulté, mais aucun flux de scores en direct fiable n’est encore disponible. Les rencontres s’affichent dès que des données confirmées sont reçues.</div>}
        {message && <div className="empty-state">{message}</div>}
         {Object.values(items).some((entry) => entry.payload?.fallbackRange) && <div className="empty-state">Aucune rencontre confirmée à la date choisie : voici les prochaines rencontres vérifiées des sept jours suivants. Les dates et heures réelles sont conservées sur chaque carte.</div>}
        {!filteredShown.length && !message && <div className="empty-state">{online ? "Aucune rencontre disponible dans les sources gratuites pour cette sélection, ou chargement en cours." : "Aucune donnée de cette journée n’a encore été enregistrée sur cet appareil."}</div>}
        <div className="match-grid">{filteredShown.map(({ match, key, sportLabel, savedAt, provider }) => {
          const teams = matchTeams(match);
          return <article className="match-card" key={key}>
            <div className="match-meta"><span>{text(match.competition ?? match.league ?? match.strLeague, sportLabel)}</span><span className={/live|in progress|1st half|2nd half|1h|2h|ht|q[1-4]|quarter|period|ot|en cours|mi-temps/i.test(matchStatus(match)) ? "match-state is-live" : "match-state"}>{/live|in progress|1st half|2nd half|1h|2h|ht|q[1-4]|quarter|period|ot|en cours|mi-temps/i.test(matchStatus(match)) && <i />} {matchStatus(match)}</span></div>
            <div className="teams"><div className="team-side"><TeamBadge src={teamLogo(match, "home")} sport={sportKeys[sportLabel as Exclude<Sport, "Tous">] || "football"} /><b>{teams.home}</b></div><strong className="score">{matchScore(match)}</strong><div className="team-side"><TeamBadge src={teamLogo(match, "away")} sport={sportKeys[sportLabel as Exclude<Sport, "Tous">] || "football"} /><b>{teams.away}</b></div></div>
            <div className="match-footer"><span>{matchTime(match)}</span><span>{formatAge(savedAt)}</span></div>
            {(() => {
              const predictionSport = sportKeys[sportLabel as Exclude<Sport, "Tous">] || "football";
              const modelHome = modelRatings[predictionSport + "|" + teamIdentity(teams.home)];
              const modelAway = modelRatings[predictionSport + "|" + teamIdentity(teams.away)];
              const prediction = predictionSport==="football"
                ? (footballPredictions[footballPredictionKey(teams.home,teams.away,upcomingKickoff(match))]??null)
                : buildPrediction({ ...predictionValidationContext(mSportsStatus?.validationBySport?.[predictionSport]), ...match, home_elo_rating: modelHome?.rating, away_elo_rating: modelAway?.rating, home_elo_matches: modelHome?.matches, away_elo_matches: modelAway?.matches }, predictionSport);
              return prediction ? <div className="prediction-card" aria-label="Pronostic indicatif M SPORT">
                <div className="prediction-heading"><span>✳ {prediction.engine} · PRONOSTIC</span><b>Fiabilité des données : {prediction.confidence}</b></div>
                <div className="prediction-probabilities">
                  <span><b>{prediction.home}%</b><small>1 · Domicile</small></span>
                  {prediction.draw !== null && <span><b>{prediction.draw}%</b><small>N · Nul</small></span>}
                  <span><b>{prediction.away}%</b><small>2 · Extérieur</small></span>
                </div>
                <p>{prediction.label}</p>
                <small>{prediction.explanation}</small>
              </div> : null;
            })()}<button className="analyse-button" disabled={!online || aiLoading} onClick={() => { const sportKey = sportKeys[sportLabel as Exclude<Sport, "Tous">] || "football"; setSelectedSport(sportKey); setSelectedMatch(match); setAiAnswer(""); setAiError(""); void askMSport(match, sportKey); window.setTimeout(() => document.getElementById("m-sport-analysis")?.scrollIntoView({ behavior: "smooth", block: "start" }), 80); }}>Analyser avec M Sports ↗</button>
          </article>;
        })}</div>
        <p className="data-note">Les scores et statuts affichés sont ceux de la dernière synchronisation. Hors ligne, ils ne sont pas actualisés en temps réel.</p>
        <p className="attribution">Données sportives fournies par <a href="https://sportscore.com/" rel="dofollow" title="Sports data by SportScore">SportScore</a>.</p>
      </section>
      {selectedMatch && (activePage === "home" || activePage === "sport") && <section id="m-sport-analysis" className="section analysis-panel" aria-live="polite">
        <div className="section-heading"><div><div className="eyebrow">M SPORT · ANALYSE TRANSPARENTE</div><h2>{matchTeams(selectedMatch).home} – {matchTeams(selectedMatch).away}</h2></div><button className="close-analysis" onClick={() => setSelectedMatch(null)}>Fermer ×</button></div>
        <p className="data-note">État du match : {matchStatus(selectedMatch)} · Score observé : {matchScore(selectedMatch)}. M Sports n'affiche pas de données manquantes comme des faits.</p>
        {(() => {
          const homeForm = recentForm(selectedMatch, "home");
          const awayForm = recentForm(selectedMatch, "away");
          const homePoints = formPoints(homeForm);
          const awayPoints = formPoints(awayForm);
          return <div className="form-analysis">
            <article><span className="form-team">{matchTeams(selectedMatch).home}</span><strong>{homeForm ? homePoints + " / 15 pts" : "Données absentes"}</strong><p>{formLabel(homeForm)}</p>{homeForm && <div className="form-track"><i style={{ width: (homePoints / 15 * 100) + "%" }} /></div>}</article>
            <article><span className="form-team">{matchTeams(selectedMatch).away}</span><strong>{awayForm ? awayPoints + " / 15 pts" : "Données absentes"}</strong><p>{formLabel(awayForm)}</p>{awayForm && <div className="form-track"><i style={{ width: (awayPoints / 15 * 100) + "%" }} /></div>}</article>
          </div>;
        })()}
        <div className="analysis-disclaimer"><b>Comment lire cette analyse ?</b><p>V = victoire, N = nul, D = défaite. L'indice mesure les points obtenus sur les cinq derniers résultats confirmés. Ce n'est ni une probabilité de victoire ni un conseil de pari. Si la forme récente n'est pas disponible, aucun pronostic n'est calculé.</p></div>
        <div className="ai-assistant">
          <button className="ai-analysis-button" onClick={() => void askMSport()} disabled={!online || aiLoading}>{aiLoading ? "M Sports analyse…" : "✳ Lancer l’analyse M Sports"}</button>
          <span>M Hello assure la continuité de la conversation lorsque le moteur de réponse doit changer.</span>
          {!online && <p className="ai-error">Cette analyse nécessite une connexion Internet.</p>}
          {aiError && <p className="ai-error">{aiError}</p>}
          {aiAnswer && <pre className="ai-answer">{aiAnswer}</pre>}
        </div>
      </section>}
      <section className={activePage === "stats" ? "section standings-section" : "section standings-section page-hidden"} id="classements">
        {activePage === "stats" && <section className="history-stats-panel">
          <div className="stats-page-heading"><div className="eyebrow">ANALYSE APPROFONDIE · 90 DERNIERS JOURS</div><h2>Performances et forme des équipes</h2><p>Indicateurs calculés à partir des résultats réellement reçus. La profondeur de l’historique dépend de la couverture de la source pour chaque discipline.</p></div>
          <div className="daily-analysis-sports">{SPORT_CATALOG.map(sport=><button key={sport.slug} className={historySport===sport.slug?"daily-sport-chip active":"daily-sport-chip"} onClick={()=>{setHistorySport(sport.slug);setHistoryCompetition("all");setHistoryTeam("all");}}><i>{sport.icon}</i>{sport.name}</button>)}</div>
          <div className="stats-filter-row">
            <label>Championnat
              <select value={historyCompetition} onChange={event=>{setHistoryCompetition(event.target.value);setHistoryTeam("all");}}>
                <option value="all">Tous les championnats</option>
                {[...new Set([...historyCompetitions.map(item=>item.name),...historyMatches.map(item=>item.competition).filter(Boolean)])].sort((a,b)=>a.localeCompare(b,"fr")).map(name=><option key={name} value={name}>{name}</option>)}
              </select>
            </label>
            <label>Club
              <select value={historyTeam} onChange={event=>setHistoryTeam(event.target.value)}>
                <option value="all">Tous les clubs</option>
                {[...new Set(historyMatches.filter(match=>historyCompetition==="all"||match.competition===historyCompetition).flatMap(match=>[match.home,match.away]).filter(Boolean))].sort((a,b)=>a.localeCompare(b,"fr")).map(name=><option key={name} value={name}>{name}</option>)}
              </select>
            </label>
            <small>{historyCompetitionsLoading?"Chargement des championnats…":historyCompetitions.length+" compétitions répertoriées"} · clubs présents dans l’historique chargé</small>
          </div>
          {historyLoading&&<div className="empty-state">Récupération de l’historique et calcul des performances…</div>}
          {historyError&&<div className="empty-state">{historyError}</div>}
          {!historyLoading&&!historyError&&<>{(() => {
            type TeamStats={name:string;played:number;won:number;drawn:number;lost:number;scored:number;conceded:number;homePlayed:number;homeWon:number;homeDrawn:number;homeLost:number;awayPlayed:number;awayWon:number;awayDrawn:number;awayLost:number;cleanSheets:number;failedToScore:number;competitions:Record<string,{played:number;won:number;drawn:number;lost:number;scored:number;conceded:number}>;form:Array<{result:"W"|"D"|"L";date:string;competition:string;scored:number;conceded:number}>};
            const selectedMatches=historyMatches.filter(match=>historyCompetition==="all"||match.competition===historyCompetition);
            const teams=new Map<string,TeamStats>();
            const ensure=(name:string):TeamStats=>{const identity=teamIdentity(name)||name.toLowerCase();let row=teams.get(identity);if(!row){row={name,played:0,won:0,drawn:0,lost:0,scored:0,conceded:0,homePlayed:0,homeWon:0,homeDrawn:0,homeLost:0,awayPlayed:0,awayWon:0,awayDrawn:0,awayLost:0,cleanSheets:0,failedToScore:0,competitions:{},form:[]};teams.set(identity,row);}return row;};
            for(const match of selectedMatches){const comp=match.competition||"Compétition non précisée";for(const side of [{name:match.home,scored:match.homeScore,conceded:match.awayScore,home:true},{name:match.away,scored:match.awayScore,conceded:match.homeScore,home:false}]){const row=ensure(side.name);row.played++;row.scored+=side.scored;row.conceded+=side.conceded;if(side.scored>side.conceded)row.won++;else if(side.scored===side.conceded)row.drawn++;else row.lost++;if(side.conceded===0)row.cleanSheets++;if(side.scored===0)row.failedToScore++;const prefix=side.home?"home":"away";row[prefix+"Played" as "homePlayed"|"awayPlayed"]++;const result=side.scored>side.conceded?"W":side.scored===side.conceded?"D":"L";const winKey=(prefix+"Won") as "homeWon"|"awayWon",drawKey=(prefix+"Drawn") as "homeDrawn"|"awayDrawn",lossKey=(prefix+"Lost") as "homeLost"|"awayLost";if(result==="W")row[winKey]++;else if(result==="D")row[drawKey]++;else row[lossKey]++;const c=row.competitions[comp]??{played:0,won:0,drawn:0,lost:0,scored:0,conceded:0};c.played++;c.scored+=side.scored;c.conceded+=side.conceded;if(result==="W")c.won++;else if(result==="D")c.drawn++;else c.lost++;row.competitions[comp]=c;row.form.push({result,date:match.date,competition:comp,scored:side.scored,conceded:side.conceded});}}
            const list=[...teams.values()].sort((x,y)=>y.played-x.played||y.won-x.won);
            const displayList=historyTeam==="all"?list:list.filter(team=>teamIdentity(team.name)===teamIdentity(historyTeam));
            const total=selectedMatches.length,goals=selectedMatches.reduce((sum,m)=>sum+m.homeScore+m.awayScore,0);
            const leader=[...teams.values()].sort((x,y)=>y.won-x.won)[0];
            const comparisonA=list.find(team=>teamIdentity(team.name)===teamIdentity(compareTeamA))||list[0];
            const comparisonB=list.find(team=>teamIdentity(team.name)===teamIdentity(compareTeamB)&&teamIdentity(team.name)!==teamIdentity(comparisonA?.name||""))||list.find(team=>teamIdentity(team.name)!==teamIdentity(comparisonA?.name||""));
            return <><div className="stats-overview-grid">
              <article className="stats-overview-card"><small>RENCONTRES TERMINÉES</small><strong>{total}</strong><span>sur la période chargée</span></article>
              <article className="stats-overview-card"><small>BUTS / POINTS ENREGISTRÉS</small><strong>{goals}</strong><span>{total? (goals/total).toFixed(2).replace(".",","):"0"} par rencontre</span></article>
              <article className="stats-overview-card"><small>ÉQUIPES ANALYSÉES</small><strong>{teams.size}</strong><span>avec résultats vérifiés</span></article>
              <article className="stats-overview-card"><small>ÉQUIPE LA PLUS VICTORIEUSE</small><strong className="stats-leader-name">{leader?.name??"—"}</strong><span>{leader?leader.won+" victoires":"Données insuffisantes"}</span></article>
            </div>
            <div className="stats-source-note"><span>Couverture historique : <b>{historyCoverage.coverageDays?historyCoverage.coverageDays+" / "+historyCoverage.requestedDays+" jours":"Non déterminée"}</b></span><span>Période : <b>{historyCoverage.from&&historyCoverage.to?historyCoverage.from+" → "+historyCoverage.to:"—"}</b></span><span>Les tirs et tirs cadrés ne sont pas disponibles pour toutes les compétitions.</span></div>
            <section className="team-comparison-panel">
              <div className="team-comparison-heading"><div><b>COMPARAISON DIRECTE</b><small>Compare deux équipes sur les matchs réellement reçus pendant la période.</small></div></div>
              <div className="team-comparison-selects">
                <label>Équipe A<select value={compareTeamA||list[0]?.name||""} onChange={event=>setCompareTeamA(event.target.value)}>{list.map(team=><option key={team.name} value={team.name}>{team.name}</option>)}</select></label>
                <span>VS</span>
                <label>Équipe B<select value={list.some(team=>team.name===compareTeamB&&team.name!==comparisonA?.name)?compareTeamB:list.find(team=>team.name!==comparisonA?.name)?.name||""} onChange={event=>setCompareTeamB(event.target.value)}>{list.filter(team=>team.name!==comparisonA?.name).map(team=><option key={team.name} value={team.name}>{team.name}</option>)}</select></label>
              </div>
              {comparisonA&&comparisonB?<div className="team-comparison-grid">{[comparisonA,comparisonB].map(team=><article key={team.name}><h3>{team.name}</h3><div className="team-comparison-record">{team.won} V · {team.drawn} N · {team.lost} D</div><div><span>Victoires</span><b>{team.played?Math.round(team.won/team.played*100):0}%</b></div><div><span>Nuls</span><b>{team.played?Math.round(team.drawn/team.played*100):0}%</b></div><div><span>Défaites</span><b>{team.played?Math.round(team.lost/team.played*100):0}%</b></div><div><span>Buts marqués / match</span><b>{team.played?(team.scored/team.played).toFixed(2):"—"}</b></div><div><span>Buts encaissés / match</span><b>{team.played?(team.conceded/team.played).toFixed(2):"—"}</b></div><div><span>Différence de buts</span><b>{team.scored-team.conceded>0?"+":""}{team.scored-team.conceded}</b></div><div><span>Domicile</span><b>{team.homeWon} V / {team.homePlayed} matchs</b></div><div><span>Extérieur</span><b>{team.awayWon} V / {team.awayPlayed} matchs</b></div></article>)}</div>:<p className="team-comparison-empty">Il faut au moins deux équipes avec des résultats vérifiés pour les comparer.</p>}
            </section>
            <div className="team-performance-list">{displayList.slice(0,16).map(row=>{const form=[...row.form].sort((x,y)=>x.date.localeCompare(y.date));const last=form.slice(-5).reverse();const competitionRows=Object.entries(row.competitions).filter(([,stats])=>stats.played>0);const bestWinsComp=[...competitionRows].sort((x,y)=>y[1].won-x[1].won||y[1].played-x[1].played)[0];const bestAttackComp=[...competitionRows].sort((x,y)=>y[1].scored-x[1].scored||(y[1].scored/Math.max(1,y[1].played))-(x[1].scored/Math.max(1,x[1].played)))[0];const bestDefenseComp=[...competitionRows].sort((x,y)=>(x[1].conceded/Math.max(1,x[1].played))-(y[1].conceded/Math.max(1,y[1].played))||x[1].conceded-y[1].conceded)[0];const winPct=row.played?Math.round(row.won/row.played*100):0;const avgFor=row.played?row.scored/row.played:0;const avgAgainst=row.played?row.conceded/row.played:0;const points=[...form].slice(-10);const max=Math.max(1,...points.map(p=>p.scored),...points.map(p=>p.conceded));const line=(key:"scored"|"conceded")=>points.map((p,i)=>{const x=8+(i/Math.max(1,points.length-1))*184,y=54-(p[key]/max)*44;return (i?"L":"M")+x.toFixed(1)+" "+y.toFixed(1)}).join(" ");return <article className="team-performance-card" key={row.name}>
              <div className="team-performance-head"><div><h3>{row.name}</h3><small>{row.played} matchs analysés · {row.won} V · {row.drawn} N · {row.lost} D</small></div><span className="team-win-rate">{winPct}%<small>victoires</small></span></div>
              <div className="team-form-row"><b>5 derniers matchs</b><div className="team-form-dots">{last.length?last.map((f,i)=><span key={f.date+f.competition+i} className={"form-dot "+(f.result==="W"?"win":f.result==="D"?"draw":"loss")} title={f.date+" · "+f.competition+" · "+f.scored+"-"+f.conceded}>{f.result}</span>):<small>Pas assez de données</small>}</div></div>
              <div className="team-stat-metrics"><div><small>Marqués</small><b>{row.scored}</b></div><div><small>Encaissés</small><b>{row.conceded}</b></div><div><small>Moy. marqués</small><b>{avgFor.toFixed(2)}</b></div><div><small>Moy. encaissés</small><b>{avgAgainst.toFixed(2)}</b></div><div><small>Différence</small><b>{row.scored-row.conceded>0?"+":""}{row.scored-row.conceded}</b></div><div><small>Clean sheets</small><b>{row.cleanSheets}</b></div><div><small>Sans marquer</small><b>{row.failedToScore}</b></div><div><small>Victoires %</small><b>{row.played?Math.round(row.won/row.played*100):0}%</b></div><div><small>Nuls %</small><b>{row.played?Math.round(row.drawn/row.played*100):0}%</b></div><div><small>Défaites %</small><b>{row.played?Math.round(row.lost/row.played*100):0}%</b></div><div><small>Part des buts*</small><b>{row.played?Math.round(row.scored/(row.scored+row.conceded||1)*100):0}%</b></div></div>
              <div className="team-home-away"><div><b>À domicile</b><span>{row.homePlayed} MJ · {row.homeWon} V · {row.homeDrawn} N · {row.homeLost} D</span></div><div><b>À l’extérieur</b><span>{row.awayPlayed} MJ · {row.awayWon} V · {row.awayDrawn} N · {row.awayLost} D</span></div></div>
              <div className="team-trend"><div><b>Évolution récente</b><small>Marqués / encaissés · derniers matchs</small></div><svg viewBox="0 0 200 62" role="img" aria-label={"Évolution des buts de "+row.name}><path d="M8 55H192" stroke="currentColor" opacity=".16"/><path d={line("scored")} fill="none" stroke="#159b68" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"/><path d={line("conceded")} fill="none" stroke="#df8c35" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"/></svg><div className="trend-legend"><span><i className="trend-for"/>Marqués</span><span><i className="trend-against"/>Encaissés</span></div></div>
              <div className="team-best-competition"><b>Meilleures compétitions observées</b><span>{bestWinsComp?"Plus de victoires : "+bestWinsComp[0]+" · "+bestWinsComp[1].won+" V en "+bestWinsComp[1].played+" MJ":"Victoires : données insuffisantes"}</span><span>{bestAttackComp?"Plus de buts marqués : "+bestAttackComp[0]+" · "+bestAttackComp[1].scored+" buts ("+(bestAttackComp[1].scored/Math.max(1,bestAttackComp[1].played)).toFixed(2)+"/match)":"Attaque : non disponible"}</span><span>{bestDefenseComp?"Défense la plus solide : "+bestDefenseComp[0]+" · "+(bestDefenseComp[1].conceded/Math.max(1,bestDefenseComp[1].played)).toFixed(2)+" but(s) encaissé(s)/match":"Défense : non disponible"}</span></div>
              <div className="team-recent-results">{last.map((f,i)=><span key={f.date+f.competition+"r"+i}><small>{f.date}</small><b>{f.result}</b><em>{f.scored}–{f.conceded}</em></span>)}</div>
              <small className="stats-metric-footnote">* Indicateur descriptif basé sur les buts marqués et encaissés, pas sur les tirs. La conversion tirs/buts nécessite des statistiques de tirs fiables.</small>
            </article>})}</div>
            {selectedMatches.length>0&&<div className="history-results-list"><h3>Résultats détaillés</h3>{selectedMatches.filter(match=>historyTeam==="all"||teamIdentity(match.home)===teamIdentity(historyTeam)||teamIdentity(match.away)===teamIdentity(historyTeam)).map(match=><article className="history-result-row" key={match.id+match.date}><small>{new Date(match.date+"T12:00:00").toLocaleDateString("fr-FR")} · {match.competition}</small><div><b>{match.home}</b><strong>{match.homeScore} – {match.awayScore}</strong><b>{match.away}</b></div></article>)}</div>}
            {!selectedMatches.length&&<div className="empty-state">Aucun résultat historique fiable transmis pour ce championnat et ce sport. La source gratuite peut avoir une couverture limitée.</div>}
            <p className="stats-data-caveat">Les indicateurs sont calculés uniquement sur les rencontres reçues. Les compétitions, tirs, tirs cadrés et autres métriques avancées ne sont affichés que si la source les transmet ; aucune valeur manquante n’est inventée.</p>
            </>;
          })()}</>}
        </section>}
        <div className="stats-page-heading"><div className="eyebrow">DONNÉES & PERFORMANCES</div><h1>Classements <span>et statistiques</span></h1><p>Les tableaux sont affichés uniquement lorsque la source transmet des données vérifiables.</p></div>
        <div className="competition-switcher" aria-label="Choisir une compétition">{competitions.map((competition, index) => <button key={competition.slug} className={competitionIndex === index ? "active" : ""} onClick={() => setCompetitionIndex(index)}>{competition.name}</button>)}</div>
        {activePage === "stats" && <div className="stats-ai-entry"><div><div className="eyebrow">M STATISTICS</div><h2>M Statistics & Predictions</h2><p>Consulte les performances enregistrées et les pronostics des prochaines rencontres par sport.</p></div><button onClick={() => {setActivePage("ai-center");setAiCenterTab("stats");}}>Ouvrir M Statistics ↗</button></div>}
        {standingsLoading && <div className="empty-state">Chargement du classement…</div>}
        {standingsError && <div className="empty-state">{standingsError}</div>}
        {!standingsLoading && !standingsError && !standingsRows.length && <div className="empty-state">Aucun classement n’est disponible pour cette compétition auprès de la source actuelle.</div>}
        {!!standingsRows.length && <div className="standings-table-wrap"><table className="standings-table">
          <thead><tr><th>#</th><th>Équipe</th><th>MJ</th><th>V</th><th>N</th><th>D</th><th>Pts</th></tr></thead>
          <tbody>{standingsRows.slice(0, 20).map((row, index) => <tr key={rowField(row, ["id", "team_id", "name"], String(index))}>
            <td>{rowField(row, ["position", "rank", "place"], String(index + 1))}</td>
            <td><button type="button" className="entity-detail-link" disabled={!rowField(row, ["slug", "team_slug", "teamSlug", "id", "team_id"], "") || !online} onClick={() => void loadEntityDetails("team", rowField(row, ["slug", "team_slug", "teamSlug", "id", "team_id"], ""))}>{rowField(row, ["team", "name", "club", "participant", "team_name", "strTeam"], "Équipe")} ↗</button></td>
            <td>{rowField(row, ["played", "matches_played", "games_played", "mp"])}</td>
            <td>{rowField(row, ["won", "wins", "w"])}</td>
            <td>{rowField(row, ["drawn", "draws", "d"])}</td>
            <td>{rowField(row, ["lost", "losses", "l"])}</td>
            <td><b>{rowField(row, ["points", "pts", "score"])}</b></td>
          </tr>)}</tbody>
        </table></div>}
        {(entityDetailLoading || entityDetailError || entityDetail) && <section className="entity-detail-panel" aria-live="polite">
          <div className="entity-detail-heading"><div><div className="eyebrow">PROFIL SPORTIF · SOURCE CONNECTÉE</div><h3>{entityDetail?.kind === "team" ? "Fiche du club" : "Fiche du joueur"}</h3><small>{entityDetail?.slug || "Chargement…"}</small></div><button type="button" onClick={() => { setEntityDetail(null); setEntityDetailError(""); }}>Fermer ×</button></div>
          {entityDetailLoading && <p>Chargement de la fiche…</p>}
          {entityDetailError && <p className="entity-detail-error">{entityDetailError}</p>}
          {entityDetail && <pre className="entity-detail-data">{JSON.stringify(entityDetail.payload, null, 2)}</pre>}
        </section>}
        <div className="scorers-block">
          <div className="scorers-heading"><div><div className="eyebrow">PERFORMANCE INDIVIDUELLE</div><h3>Meilleurs buteurs</h3></div><span>TOP 10</span></div>
          {scorersLoading && <div className="empty-state">Chargement des buteurs…</div>}
          {scorersError && <div className="empty-state">{scorersError}</div>}
          {!scorersLoading && !scorersError && !scorerRows.length && <div className="empty-state">Aucune statistique de buteurs disponible pour cette compétition.</div>}
          {!!scorerRows.length && <div className="standings-table-wrap"><table className="standings-table">
            <thead><tr><th>#</th><th>Joueur</th><th>Club</th><th>Buts</th><th>Passes</th></tr></thead>
            <tbody>{scorerRows.slice(0, 10).map((row, index) => <tr key={rowField(row, ["id", "player_id", "name"], String(index))}>
              <td>{rowField(row, ["rank", "position"], String(index + 1))}</td>
              <td><button type="button" className="entity-detail-link" disabled={!rowField(row, ["slug", "player_slug", "playerSlug", "id", "player_id"], "") || !online} onClick={() => void loadEntityDetails("player", rowField(row, ["slug", "player_slug", "playerSlug", "id", "player_id"], ""))}>{rowField(row, ["player", "name", "strPlayer"], "Joueur")} ↗</button></td>
              <td>{rowField(row, ["team", "club", "team_name"], "—")}</td>
              <td><b>{rowField(row, ["goals", "total", "value"])}</b></td>
              <td>{rowField(row, ["assists", "goal_assist"])}</td>
            </tr>)}</tbody>
          </table></div>}
        </div>
        <p className="data-note">Les classements nécessitent une connexion pour être actualisés. Leur disponibilité varie selon les compétitions.</p>
      </section>
      <section className="insight" id="m-sport" style={{ display: activePage === "home" ? undefined : "none" }}><div className="insight-icon">✳</div><div><div className="eyebrow">M SPORTS</div><h2>Découvrez M SPORT</h2><p>Analyses des rencontres, statistiques disponibles et explication des tendances. Les informations non vérifiées ne sont jamais présentées comme certaines.</p></div><span className="coming">ANALYSES SPORTIVES</span></section>
      <footer><span>© {new Date().getFullYear()} MYTECK SPORT</span><span>Copie locale 48 h · Synchronisation en ligne</span><a href="https://sportscore.com/" target="_blank" rel="dofollow noopener noreferrer" aria-label="Données sportives">Données sportives ↗</a></footer>
    </main>
  );
}