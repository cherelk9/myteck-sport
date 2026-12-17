// Global bookmaker team-name matching is shared across odds providers.
import { DurableObject } from "cloudflare:workers";
import { neon } from "@neondatabase/serverless";
import { appendFallbackWrite, appendFallbackWriteGroups, appendFallbackWrites, isTransientDatabaseFailure, nextDatabaseMode, persistFailoverState, readFailoverState, routeBusinessRead, routeBusinessWrite, type D1FailoverDatabase, type D1FailoverStatement, type FallbackWrite } from "./databaseFailover";
import { replayPendingSportsJournal } from "./databaseFailoverReplay";
import { createStoredPassword, verifyStoredPassword } from "./passwordCrypto";
import { parseOpenFootballSeason, type LearningFixture } from "./mSportsLearning";
import { FOOTBALL_BOOSTING_FEATURES, buildFootballBoostingFeatures, buildFootballBoostingFeaturesFromIndex, buildFootballBoostingHistoryIndex, predictFootballBoosting, type FootballBoostingArtifact, type FootballBoostingHistoryIndex } from "./footballBoosting";
import { getOpenFootballCacheTtls, requireNeonTrainingDatabase } from "./neonTrainingPolicy";
import { parseOddsPapiTrainingResult } from "./oddsPapiTraining";
import { decideReconciliationCheck, ensureNearTermSchedulerAlarm, isD1DailyReadLimitError, isKVDailyWriteLimitError, nextUtcMidnightWithBuffer, selectRotatingWindow } from "./schedulerAlarmPolicy";
import { normalizeNotificationIds, NOTIFICATION_TOMBSTONE_REASONS } from "./notificationPolicy";
import { loadTeamRatingsFromNeon, mirrorModelSnapshotToNeon } from "./neonModelStore";
import { getNeonAiPredictionStats, listNeonAiPredictionHistory, listNeonAiPredictions, reconcileNeonAiPredictionHistory } from "./neonPredictionStore";
import { decodeNeonModelStateValue, getLatestNeonTrainingRun, getNeonTrainingOverview, loadNeonModelState, loadNeonRatings, mirrorNeonPredictions, settleNeonPredictionFeedback, trainAndPublishNeonSportModel, type NeonHistoricalFixture } from "./neonSportsLearning";
import { buildPrediction } from "./predictions";
import { predictionCandidateLimit, INSIGHTS_PREDICTION_LIMIT } from "./predictionWorkload";
import { oddsTeamNamesMatch } from "./oddsTeamMatching";
import { collectBookmakerOutcomeOdds, evaluateBookmakerOdds, type OddsMarketInput, type OddsSide, type OddsValueResult } from "./bookmakerOddsEvaluation";
import { buildMSportChatFallback } from "./mSportChatFallback";
import { buildTeamMatchFeatureIndex, deriveTeamMatchFeatures, deriveTeamMatchFeaturesFromIndex, teamFeatureRatingAdjustment, type HistoricalTeamMatch } from "./mSportsMatchFeatures";
import { analyzeOddsMarkets, deriveHistoricalGoalRates, type HistoricalGoalFixture } from "./bookmakerMarketModel";
import { getSportModelProfile, hasReliableValidationSample, SPORT_MODEL_REGISTRY, VALIDATION_MINIMUM_SAMPLE_COUNT } from "./mSportsModels";
import { fetchSportsDataHqTrainingHistory } from "./sportsDataHq";
import { internalProviderRef, publicProviderRef } from "./providerRefs";
import { teamIdentity } from "./analysis";
import { mergeFeaturedFootballCompetitions } from "./competitionCatalog";
import { isLiveMatch, isFinishedMatch } from "./mSportsIntelligence";
import { buildPushPayload, type PushSubscription as WebPushSubscription, type VapidKeys } from "@block65/webcrypto-web-push";
interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  DB: D1Database;
  CACHE: KVNamespace;
  AI: { run(model: string, input: Record<string, unknown>): Promise<unknown> };
  SPORTS_SCHEDULER: DurableObjectNamespace<SportsScheduler>;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  API_SPORTS_KEY?: string;
  THE_ODDS_API_KEY?: string;
  ODDSPAPI_API_KEY?: string;
  GEMINI_API_KEY?: string;
  GROQ_API_KEY?: string;
  OPENROUTER_API_KEY?: string;
  // Required model database. Model training and bookmaker history use Neon only; D1 is not a training fallback.
  NEON_DATABASE_URL?: string;
}

let d1DailyQuotaPausedUntilMemory = 0;
let kvDailyWritePausedUntilMemory = 0;
let kvDailyWriteWarningAt = 0;
const oddsPapiScheduleBackoffUntil = new Map<string, number>();

/** Treat KV as an expendable cache: once its free daily write budget is exhausted,
 * stop retrying writes in this isolate while keeping the application on Neon.
 */
async function cachePut(
  env: Env,
  key: string,
  value: string,
  options?: Parameters<KVNamespace["put"]>[2]
): Promise<boolean> {
  if (kvDailyWritePausedUntilMemory > Date.now()) return false;
  try {
    await env.CACHE["put"](key, value, options);
    return true;
  } catch (error) {
    if (isKVDailyWriteLimitError(error)) {
      kvDailyWritePausedUntilMemory = nextUtcMidnightWithBuffer(new Date());
      if (Date.now() >= kvDailyWriteWarningAt) {
        kvDailyWriteWarningAt = Date.now() + 60 * 60 * 1000;
        console.warn("Cloudflare KV daily write quota exhausted; cache writes paused until UTC reset. Neon remains the source of truth.");
      }
      return false;
    }
    throw error;
  }
}

async function stableOperationId(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  return "op_" + hex;
}
function normalizeOddsName(value: unknown): string {
  return String(value ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
}
function apiSportsOddsMarkets(row: Record<string, unknown>): OddsMarketInput[] {
  const bookmakers = Array.isArray(row.bookmakers) ? row.bookmakers as Array<Record<string, unknown>> : [];
  return bookmakers.flatMap(bookmaker => {
    const bets = Array.isArray(bookmaker.bets) ? bookmaker.bets as Array<Record<string, unknown>> : [];
    return bets.map(bet => ({
      bookmaker: String(bookmaker.name ?? "Bookmaker"),
      market: String(bet.name ?? "1X2"),
      updatedAt: String(bet.updated_at ?? row.updated_at ?? new Date().toISOString()),
      provider: "API-Football",
      values: (Array.isArray(bet.values) ? bet.values as Array<Record<string, unknown>> : []).map(value => ({ label: String(value.value ?? ""), odd: Number(value.odd) })).filter(value => value.label && Number.isFinite(value.odd) && value.odd > 1)
    }));
  });
}

const ODDS_PAPI_SPORT_IDS: Record<string, number> = { football:10, basketball:11, tennis:12, baseball:13, hockey:15, mma:20, esports:17, boxing:21, "table-tennis":25, cricket:27, volleyball:23, rugby:26, handball:22 };
function oddsKickoffMatches(actualValue: unknown, expectedValue: unknown): boolean {
  const actual = Date.parse(String(actualValue ?? ""));
  const expected = Date.parse(String(expectedValue ?? ""));
  // Never accept a same-name fixture when either kickoff is missing or invalid.
  // Keep the established eight-hour provider timezone tolerance.
  return Number.isFinite(actual) && Number.isFinite(expected) && Math.abs(actual - expected) <= 8 * 60 * 60 * 1000;
}
function oddsPapiTeamMatches(fixture: Record<string, unknown>, home: string, away: string, startsAt: string): boolean {
  // Some provider feeds publish an official name and a separate short name.
  // Try both: a non-empty but differently localized official label must not
  // prevent a valid short-name match.
  const firstNames = [fixture.participant1Name, fixture.participant1ShortName].filter(value => typeof value === "string" && value.trim());
  const secondNames = [fixture.participant2Name, fixture.participant2ShortName].filter(value => typeof value === "string" && value.trim());
  const firstMatches = firstNames.some(value => oddsTeamNamesMatch(value, home));
  const secondMatches = secondNames.some(value => oddsTeamNamesMatch(value, away));
  return firstMatches && secondMatches && oddsKickoffMatches(fixture.startTime, startsAt);
}
function apiSportsFixtureMatches(row: Record<string,unknown>, home: string, away: string, startsAt: string): boolean {
  const fixture=row.fixture&&typeof row.fixture==="object"?row.fixture as Record<string,unknown>:{};
  const teams=row.teams&&typeof row.teams==="object"?row.teams as Record<string,unknown>:{};
  const homeRow=teams.home&&typeof teams.home==="object"?teams.home as Record<string,unknown>:{};
  const awayRow=teams.away&&typeof teams.away==="object"?teams.away as Record<string,unknown>:{};
  const actualHome=String(homeRow.name??"");
  const actualAway=String(awayRow.name??"");
  if(!oddsTeamNamesMatch(actualHome,home)||!oddsTeamNamesMatch(actualAway,away)) return false;
  return oddsKickoffMatches(fixture.date, startsAt);
}

async function loadHistoricalBookmakerGoalRates(env: Env, home: string, away: string, competition: string, startsAt: string): Promise<ReturnType<typeof deriveHistoricalGoalRates>> {
  if (!env.NEON_DATABASE_URL || !home.trim() || !away.trim()) return null;
  const kickoff = Date.parse(startsAt); if (!Number.isFinite(kickoff)) return null;
  const sql = neon(env.NEON_DATABASE_URL); const cutoff = new Date(kickoff - 730 * 86400000).toISOString(); const before = new Date(kickoff).toISOString();
  const [homeRows, awayRows, baselineRows] = await Promise.all([
    sql`SELECT home_team AS "homeTeam", away_team AS "awayTeam", home_score AS "homeScore", away_score AS "awayScore" FROM m_sports_training_fixtures WHERE sport = 'football' AND starts_at < ${before} AND starts_at >= ${cutoff} AND lower(trim(home_team)) = lower(trim(${home})) ORDER BY starts_at DESC LIMIT 30`,
    sql`SELECT home_team AS "homeTeam", away_team AS "awayTeam", home_score AS "homeScore", away_score AS "awayScore" FROM m_sports_training_fixtures WHERE sport = 'football' AND starts_at < ${before} AND starts_at >= ${cutoff} AND lower(trim(away_team)) = lower(trim(${away})) ORDER BY starts_at DESC LIMIT 30`,
    sql`SELECT AVG(home_score)::float8 AS "homeGoals", AVG(away_score)::float8 AS "awayGoals", COUNT(*)::int AS "sampleCount" FROM m_sports_training_fixtures WHERE sport = 'football' AND starts_at < ${before} AND starts_at >= ${cutoff} AND (${competition} = '' OR lower(trim(competition)) = lower(trim(${competition})))`
  ]);
  let baseline = baselineRows[0] as {homeGoals:number|null;awayGoals:number|null;sampleCount:number};
  if (!baseline || Number(baseline.sampleCount ?? 0) < 20) {
    const fallback = await sql`SELECT AVG(home_score)::float8 AS "homeGoals", AVG(away_score)::float8 AS "awayGoals", COUNT(*)::int AS "sampleCount" FROM m_sports_training_fixtures WHERE sport = 'football' AND starts_at < ${before} AND starts_at >= ${cutoff}`;
    baseline = fallback[0] as {homeGoals:number|null;awayGoals:number|null;sampleCount:number};
  }
  if (!baseline || baseline.homeGoals == null || baseline.awayGoals == null) return null;
  return deriveHistoricalGoalRates(home, away, homeRows as unknown as HistoricalGoalFixture[], awayRows as unknown as HistoricalGoalFixture[], {homeGoals:Number(baseline.homeGoals),awayGoals:Number(baseline.awayGoals),sampleCount:Number(baseline.sampleCount)});
}
async function fetchOddsPapiSchedule(env: Env, sport: string, date: string, forceRefresh = false): Promise<FeedMatch[]> {
  if (!env.ODDSPAPI_API_KEY || !ODDS_PAPI_SPORT_IDS[sport]) return [];
  const localMidnight = Date.parse(date + "T00:00:00+01:00");
  if (!Number.isFinite(localMidnight)) return [];
  const from = new Date(localMidnight).toISOString();
  const to = new Date(localMidnight + 24 * 60 * 60 * 1000 - 1000).toISOString();
  const cacheKey = "oddspapi:schedule:v1:" + sport + ":" + date;
  let raw = forceRefresh ? null : await env.CACHE.get(cacheKey);
  if (!raw) {
    const endpoint = new URL("https://api.oddspapi.io/v4/fixtures");
    endpoint.searchParams.set("sportId", String(ODDS_PAPI_SPORT_IDS[sport]));
    endpoint.searchParams.set("from", from);
    endpoint.searchParams.set("to", to);
    endpoint.searchParams.set("statusId", "0");
      endpoint.searchParams.set("language", "fr");
    endpoint.searchParams.set("apiKey", env.ODDSPAPI_API_KEY);
    const response = await fetchWithTimeout(endpoint.toString(), { headers: { Accept: "application/json" } }, 6000);
    if (!response.ok) throw new Error("OddsPapi schedule HTTP " + response.status);
    const payload = await response.json() as unknown;
    raw = JSON.stringify(Array.isArray(payload) ? payload : []);
    // Fixture schedules are stable; a one-hour cache prevents repeated free-tier
    // provider calls while live scores and odds are refreshed through their own feeds.
    await cachePut(env, cacheKey, raw, { expirationTtl: 3600 }).catch(() => undefined);
  }
  const rows = JSON.parse(raw) as Array<Record<string, unknown>>;
  return rows.flatMap(row => {
    const fixtureId = String(row.fixtureId ?? row.id ?? "").trim();
    const home = String(row.participant1Name ?? row.participant1ShortName ?? "").trim();
    const away = String(row.participant2Name ?? row.participant2ShortName ?? "").trim();
    const startTime = String(row.startTime ?? row.start_time ?? "").trim();
    if (!fixtureId || !home || !away || !startTime) return [];
    return [{
      idEvent: fixtureId,
      strHomeTeam: home,
      strAwayTeam: away,
      start_time: startTime,
       strLeague: String(row.tournamentName ?? row.tournamentSlug ?? row.categoryName ?? row.leagueName ?? row.competitionName ?? "Compétition bookmaker"),
       competition_id: String(row.tournamentId ?? row.tournamentSlug ?? row.competitionId ?? row.leagueId ?? row.tournamentName ?? "OddsPapi"),
      home_team_id: String(row.participant1Id ?? home),
      away_team_id: String(row.participant2Id ?? away),
      strStatus: "Not Started",
      home_score: null,
      away_score: null
    } as unknown as FeedMatch];
  });
}
function oddsPapiBookmakers(payload: Record<string, unknown>, marketDefinitions: Array<Record<string, unknown>>): Array<{name:string;bets:Array<{name:string;updatedAt:string;values:Array<{label:string;odd:number;suspended?:boolean}>}>}> {
  const all=payload.bookmakerOdds&&typeof payload.bookmakerOdds==="object"?payload.bookmakerOdds as Record<string,unknown>:{};
  const definitions=new Map(marketDefinitions.map(item=>[String(item.marketId),item]));
  return Object.entries(all).flatMap(([slug,raw])=>{
    if(!raw||typeof raw!=="object") return [];
    const book=raw as Record<string,unknown>;
    if(book.bookmakerIsActive===false||book.suspended===true) return [];
    const markets=book.markets&&typeof book.markets==="object"?book.markets as Record<string,unknown>:{};
    const bets=Object.entries(markets).flatMap(([marketId,rawMarket])=>{
      if(!rawMarket||typeof rawMarket!=="object") return [];
      const market=rawMarket as Record<string,unknown>;
      if(market.marketActive===false) return [];
      const definition=definitions.get(marketId);
      const marketName=String(definition?.marketName??("Marché "+marketId));
      const outcomeNames=new Map((Array.isArray(definition?.outcomes)?definition.outcomes as Array<Record<string,unknown>>:[]).map(item=>[String(item.outcomeId),String(item.outcomeName??item.outcomeId)]));
      const outcomes=market.outcomes&&typeof market.outcomes==="object"?market.outcomes as Record<string,unknown>:{};
      const values=Object.entries(outcomes).flatMap(([outcomeId,rawOutcome])=>{
        if(!rawOutcome||typeof rawOutcome!=="object") return [];
        const outcome=rawOutcome as Record<string,unknown>;
        const players=outcome.players&&typeof outcome.players==="object"?outcome.players as Record<string,unknown>:{};
        const player=(players["0"]??Object.values(players)[0]) as Record<string,unknown>|undefined;
        if(!player||player.active===false) return [];
        const odd=Number(player.price); if(!Number.isFinite(odd)||odd<=1) return [];
        const directLabel=String(outcome.outcomeName??outcome.name??player.bookmakerOutcomeName??player.outcomeName??"").trim();
        const isCorrectScore=/correct score|score correct|score exact/i.test(marketName);
        const scoreCandidate=[directLabel,outcomeNames.get(outcomeId)??"",String(player.bookmakerOutcomeId??outcomeId)]
          .find(candidate=>/\b\d{1,2}\s*[-:–]\s*\d{1,2}\b/.test(candidate));
        const label=isCorrectScore?(scoreCandidate??"Score exact non communiqué"):(directLabel||outcomeNames.get(outcomeId)||String(player.bookmakerOutcomeId??outcomeId));
        return [{label,odd,suspended:false}];
      });
      return values.length?[{name:marketName,updatedAt:String(payload.updatedAt??new Date().toISOString()),values}]:[];
    });
    return bets.length?[{name:slug,bets}]:[];
  });
}
function theOddsApiSportKey(sport: string, competition: string): string {
  const name = normalizeOddsName(competition);
  if (sport === "basketball") {
    if (/euroleague|euro cup/.test(name)) return "basketball_euroleague";
    if (/wnba|women/.test(name)) return "basketball_wnba";
    if (/ncaa|college/.test(name)) return "basketball_ncaab";
    if (/nbl/.test(name)) return "basketball_nbl";
    if (/nba/.test(name)) return "basketball_nba";
    return "upcoming";
  }
  if (sport === "football") {
    if (/champions league|ligue des champions/.test(name)) return "soccer_uefa_champs_league";
    if (/europa conference/.test(name)) return "soccer_uefa_europa_conference_league";
    if (/europa league/.test(name)) return "soccer_uefa_europa_league";
    if (/premier league|epl/.test(name)) return "soccer_epl";
    if (/fa cup/.test(name)) return "soccer_fa_cup";
    if (/efl cup|carabao/.test(name)) return "soccer_england_efl_cup";
    if (/championship/.test(name)) return "soccer_efl_champ";
    if (/la liga|primera division spain/.test(name)) return "soccer_spain_la_liga";
    if (/copa del rey/.test(name)) return "soccer_spain_copa_del_rey";
    if (/serie a/.test(name)) return "soccer_italy_serie_a";
    if (/bundesliga/.test(name)) return "soccer_germany_bundesliga";
    if (/ligue 1/.test(name)) return "soccer_france_ligue_one";
    if (/eredivisie/.test(name)) return "soccer_netherlands_eredivisie";
    if (/primeira liga|portugal/.test(name)) return "soccer_portugal_primeira_liga";
    if (/africa cup|afcon|coupe d afrique/.test(name)) return "soccer_africa_cup_of_nations";
    if (/world cup|coupe du monde/.test(name)) return "soccer_fifa_world_cup";
    if (/copa america/.test(name)) return "soccer_conmebol_copa_america";
    if (/libertadores/.test(name)) return "soccer_conmebol_copa_libertadores";
    if (/mls|major league soccer/.test(name)) return "soccer_usa_mls";
    if (/saudi|pro league saudi/.test(name)) return "soccer_saudi_arabia_pro_league";
    if (/scottish premiership|scottish premier/.test(name)) return "soccer_spl";
    return "upcoming";
  }
  if (sport === "baseball") return "baseball_mlb";
  if (sport === "hockey") return "icehockey_nhl";
  if (sport === "rugby") return "rugbyunion_six_nations";
  return "upcoming";
}
function oddsApiEventMatches(event: Record<string, unknown>, home: string, away: string, startsAt: string | null): boolean {
  const eventHome = normalizeOddsName(event.home_team);
  const eventAway = normalizeOddsName(event.away_team);
  const expectedHome = normalizeOddsName(home);
  const expectedAway = normalizeOddsName(away);
  if (!oddsTeamNamesMatch(eventHome, expectedHome) || !oddsTeamNamesMatch(eventAway, expectedAway)) return false;
  if (startsAt && !oddsKickoffMatches(event.commence_time, startsAt)) return false;
  return true;
}
function oddsApiEventMarkets(event: Record<string, unknown>): OddsMarketInput[] {
  const bookmakers = Array.isArray(event.bookmakers) ? event.bookmakers as Array<Record<string, unknown>> : [];
  return bookmakers.flatMap(bookmaker => {
    const markets = Array.isArray(bookmaker.markets) ? bookmaker.markets as Array<Record<string, unknown>> : [];
    return markets.filter(market => market.key === "h2h").map(market => ({
      bookmaker: String(bookmaker.title ?? bookmaker.key ?? "Bookmaker"),
      market: "Head to Head",
      updatedAt: String(market.last_update ?? bookmaker.last_update ?? new Date().toISOString()),
      provider: "The Odds API",
      values: (Array.isArray(market.outcomes) ? market.outcomes as Array<Record<string, unknown>> : []).map(value => ({ label: String(value.name ?? ""), odd: Number(value.price) })).filter(value => value.label && Number.isFinite(value.odd) && value.odd > 1)
    }));
  });
}

const SPORTS: Record<string, string> = {
  football: "Soccer", basketball: "Basketball", cricket: "Cricket", tennis: "Tennis",
  rugby: "Rugby", volleyball: "Volleyball", handball: "Handball", baseball: "Baseball",
  motorsport: "Motorsport", boxing: "Fighting", mma: "Fighting", cycling: "Cycling",
  athletics: "Athletics", swimming: "Swimming", golf: "Golf", hockey: "Ice Hockey",
  "table-tennis": "Table Tennis", badminton: "Badminton", esports: "Esports", ski: "Winter Sports"
};
function doualaDateKey(value: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Douala", year: "numeric", month: "2-digit", day: "2-digit" }).format(value);
}
const LIVE_SPORTS = new Set(["football", "basketball", "cricket", "tennis"]);
const MATCH_DETAIL_SPORTS = new Set(["football", "basketball", "cricket", "tennis", "baseball", "hockey", "motorsport", "rugby"]);
// Schedule Day supports every mapped sport. The free tier returns up to 3 events per request,
// not 3 requests per day; cache each sport/day response to avoid repeated upstream calls.
const DAILY_SCHEDULE_SPORTS = new Set(Object.keys(SPORTS));
const ESPN_FEEDS: Record<string, { sport: string; league: string | string[] }> = {
  football: { sport: "soccer", league: ["eng.1", "eng.league_cup", "eng.fa", "esp.1", "esp.copa_del_rey", "ger.1", "ger.dfb_pokal", "ita.1", "ita.coppa_italia", "fra.1", "fra.coupe_de_france", "ned.1", "por.1", "sco.1", "tur.1", "ksa.1", "usa.1", "bra.1", "arg.1", "mex.1", "uefa.champions", "uefa.europa", "uefa.europa.conf", "uefa.euro", "fifa.world", "caf.nations", "conmebol.america", "caf.champions", "conmebol.libertadores"] },
  basketball: { sport: "basketball", league: ["nba", "mens-college-basketball", "wnba", "womens-college-basketball", "euroleague", "eurocup", "fiba", "nbl"] },
  baseball: { sport: "baseball", league: "mlb" },
  hockey: { sport: "hockey", league: "nhl" },
  motorsport: { sport: "racing", league: "f1" }
};
const API_SPORTS_GAMES: Record<string, string> = {
  basketball: "https://v1.basketball.api-sports.io",
  baseball: "https://v1.baseball.api-sports.io",
  hockey: "https://v1.hockey.api-sports.io",
  rugby: "https://v1.rugby.api-sports.io"
};
const DAILY_ANALYSIS_SPORTS = new Set(Object.keys(SPORTS));
const M_SPORT_AI_MODELS = [
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  "@cf/zai-org/glm-4.7-flash",
  "@cf/qwen/qwen3-30b-a3b-fp8",
  "@cf/meta/llama-3.1-8b-instruct-fp8"
] as const;

type AIMessage = { role: string; content: string };
async function runOpenAICompatibleAI(provider: "Groq" | "OpenRouter", key: string, model: string, messages: AIMessage[], maxTokens: number, temperature: number) {
  const endpoint = provider === "Groq" ? "https://api.groq.com/openai/v1/chat/completions" : "https://openrouter.ai/api/v1/chat/completions";
  const response = await fetchWithTimeout(endpoint, {
    method: "POST",
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json", Accept: "application/json",
      ...(provider === "OpenRouter" ? { "HTTP-Referer": "https://myteck-sport.cherel-ongouda.workers.dev", "X-Title": "MYTECK SPORT" } : {}) },
    body: JSON.stringify({ model, messages, max_tokens: maxTokens, temperature, stream: false })
  }, 20000);
  if (!response.ok) throw new Error(provider + " HTTP " + response.status + " retry-after=" + (response.headers.get("retry-after") || ""));
  const payload = await response.json() as { choices?: Array<{ message?: { content?: string } }> };
  const answer = payload.choices?.[0]?.message?.content?.trim();
  if (!answer) throw new Error(provider + " a retourné une réponse vide");
  return { answer, model: provider + " · " + model };
}
async function runGeminiAI(key: string, messages: AIMessage[], maxTokens: number, temperature: number) {
  const system = messages.filter((message) => message.role === "system").map((message) => message.content).join("\n");
  const contents = messages.filter((message) => message.role !== "system").map((message) => ({
    role: message.role === "assistant" ? "model" : "user", parts: [{ text: message.content }]
  }));
  const response = await fetchWithTimeout("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=" + encodeURIComponent(key), {
    method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents, generationConfig: { maxOutputTokens: maxTokens, temperature } })
  }, 20000);
  if (!response.ok) throw new Error("Gemini HTTP " + response.status + " retry-after=" + (response.headers.get("retry-after") || ""));
  const payload = await response.json() as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
  const answer = payload.candidates?.[0]?.content?.parts?.map((part) => part.text || "").join("").trim();
  if (!answer) throw new Error("Gemini a retourné une réponse vide");
  return { answer, model: "Gemini · 2.5 Flash" };
}
async function runMSportAI(env: Env, messages: AIMessage[], maxTokens: number, temperature: number) {
  const attempts: Array<{ name: string; run: () => Promise<{ answer: string; model: string }> }> = [];
  if (env.GROQ_API_KEY) attempts.push({ name: "groq", run: () => runOpenAICompatibleAI("Groq", env.GROQ_API_KEY!, "openai/gpt-oss-120b", messages, maxTokens, temperature) });
  if (env.GEMINI_API_KEY) attempts.push({ name: "gemini", run: () => runGeminiAI(env.GEMINI_API_KEY!, messages, maxTokens, temperature) });
  if (env.OPENROUTER_API_KEY) attempts.push({ name: "openrouter", run: () => runOpenAICompatibleAI("OpenRouter", env.OPENROUTER_API_KEY!, "openrouter/free", messages, maxTokens, temperature) });
  if (env.AI) for (const model of M_SPORT_AI_MODELS) attempts.push({ name: "workers-ai:" + model, run: async () => {
    const result = await env.AI.run(model, { messages, max_tokens: maxTokens, temperature });
    const response = result as { response?: string; choices?: Array<{ message?: { content?: string } }> };
    const answer = response.choices?.[0]?.message?.content ?? response.response ?? "";
    if (!answer.trim()) throw new Error("Réponse IA vide pour " + model);
    return { answer: answer.trim(), model: "Workers AI · " + model };
  }});
  let lastError: unknown;
  for (const attempt of attempts) {
    const cooldownUntil = Number(await env.CACHE.get("ai:cooldown:" + attempt.name) || 0);
    if (cooldownUntil > Date.now()) continue;
    try { return await attempt.run(); }
    catch (error) {
      lastError = error;
      console.warn("M SPORT provider fallback", attempt.name, error);
      const failure = String(error);
      if (/429|402|403|401|rate.?limit|quota|capacity|overloaded|5\d\d/i.test(failure)) {
        const retry = failure.match(/retry-after=([0-9]{1,5})/i);
        const status = failure.match(/HTTP ([0-9]{3})/i)?.[1] || "";
        const seconds = retry ? Math.min(86400, Math.max(5, Number(retry[1]))) :
          status === "429" ? 60 : status === "402" || status === "401" || status === "403" ? 900 : 30;
        await cachePut(env, "ai:cooldown:" + attempt.name, String(Date.now() + seconds * 1000), { expirationTtl: seconds }).catch(() => undefined);
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Aucun fournisseur IA configuré ou disponible");
}



function isMDialogueInScope(question: string, history: AIMessage[]): boolean {
  const applicationScope = /\b(myteck|m dialogue|m predictions|m sports|m statistics|m hello|application|appli|app|interface|page|menu|bouton|fonctionnalit|navigation|profil|compte|connexion|notification|alerte|réglage|paramètre|parametre|erreur|bug|affichage|écran|ecran|prédiction|prediction|pronostic|statistique|score|résultat|resultat|match|rencontre|compétition|competition|calendrier|classement|équipe|equipe|joueur|football|basketball|basket|tennis|rugby|cricket|hockey|baseball|formule|modèle|modele|elo|analyse sportive)\b/i;
  if (applicationScope.test(question)) return true;
  return history.slice(-8).some(message => message.role === "user" && applicationScope.test(message.content));
}

async function runMDialogueAI(env: Env, messages: AIMessage[], maxTokens: number, temperature: number) {
  // Separate conversational engine. M Hello keeps its existing route and routing order.
  if (env.AI) {
    try {
      const result = await env.AI.run("@cf/qwen/qwen3-30b-a3b-fp8", { messages, max_tokens: maxTokens, temperature });
      const payload = result as { response?: string; choices?: Array<{ message?: { content?: string } }> };
      const answer = payload.choices?.[0]?.message?.content ?? payload.response ?? "";
      if (answer.trim()) return answer.trim();
    } catch (error) { console.warn("M Dialogue primary model unavailable", String(error)); }
  }
  const fallbacks: Array<() => Promise<{answer:string;model:string}>> = [];
  if (env.GEMINI_API_KEY) fallbacks.push(() => runGeminiAI(env.GEMINI_API_KEY!, messages, maxTokens, temperature));
  if (env.GROQ_API_KEY) fallbacks.push(() => runOpenAICompatibleAI("Groq", env.GROQ_API_KEY!, "openai/gpt-oss-120b", messages, maxTokens, temperature));
  if (env.OPENROUTER_API_KEY) fallbacks.push(() => runOpenAICompatibleAI("OpenRouter", env.OPENROUTER_API_KEY!, "openrouter/free", messages, maxTokens, temperature));
  let lastError: unknown;
  for (const attempt of fallbacks) { try { return (await attempt()).answer; } catch (error) { lastError = error; } }
  throw lastError instanceof Error ? lastError : new Error("Aucun moteur de dialogue disponible.");
}
function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
}
function decodeBase64Url(value: string): Uint8Array {
  const padded = value + "=".repeat((4 - value.length % 4) % 4);
  const binary = atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}
async function sha256Base64Url(value: string): Promise<string> {
  return encodeBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))));
}

function sessionCookie(request: Request): string {
  const cookie = request.headers.get("Cookie") || "";
  const pair = cookie.split(";").map((part) => part.trim()).find((part) => part.startsWith("myteck_sport_session="));
  return pair ? decodeURIComponent(pair.slice("myteck_sport_session=".length)) : "";
}
async function authenticatedEmail(request: Request, env: Env): Promise<string | null> {
  const token = sessionCookie(request);
  if (!token) return null;
  const tokenHash = await sha256Base64Url(token);
  const cacheKey = "auth:session:v1:" + tokenHash;
  const cached = await env.CACHE.get(cacheKey).catch(() => null);
  if (cached) {
    try {
      const value = JSON.parse(cached) as { email?: string; expiresAt?: number };
      if (value.email && typeof value.expiresAt === "number" && value.expiresAt > Date.now()) return value.email;
    } catch { /* discard malformed cache entry */ }
    await env.CACHE.delete(cacheKey).catch(() => undefined);
  }
  const session = await env.DB.prepare("SELECT s.email, s.expires_at AS expiresAt FROM auth_sessions s JOIN auth_users u ON u.email = s.email WHERE s.token_hash = ? AND s.expires_at > ? AND u.is_active = 1 LIMIT 1")
    .bind(tokenHash, Date.now()).first<{ email: string; expiresAt: number }>();
  if (!session?.email) return null;
  // Keep a validated session in the edge cache until its own expiry. This lets
  // an already-authenticated user stay signed in during a D1 quota/outage window.
  // Logout still invalidates this key immediately.
  const ttl = Math.max(1, Math.min(30 * 24 * 60 * 60, Math.floor((session.expiresAt - Date.now()) / 1000)));
  await cachePut(env, cacheKey, JSON.stringify(session), { expirationTtl: ttl }).catch(() => undefined);
  return session.email;
}
async function configuredAccountCount(env: Env): Promise<number> {
  const cacheKey = "auth:configured-count:v1";
  const cached = await env.CACHE.get(cacheKey);
  if (cached !== null) {
    const count = Number(cached);
    if (Number.isInteger(count) && count >= 0) return count;
  }
  const result = await env.DB.prepare("SELECT COUNT(*) AS count FROM auth_users WHERE is_active = 1").first<{ count: number }>();
  const count = result?.count ?? 0;
  // Active-account count changes only during account setup/admin operations.
  await cachePut(env, cacheKey, String(count), { expirationTtl: 300 }).catch(() => undefined);
  return count;
}

let footballBoostingArtifactMemory: { artifact: FootballBoostingArtifact | null; expiresAt: number } | null = null;

async function loadFootballBoostingArtifactUncached(env: Env): Promise<FootballBoostingArtifact | null> {
  const now = Date.now();
  if (footballBoostingArtifactMemory && footballBoostingArtifactMemory.expiresAt > now) {
    return footballBoostingArtifactMemory.artifact;
  }
  const cacheKey = "m-sports:football:boosting-artifact:v3";
  const cached = await env.CACHE.get(cacheKey).catch(() => null);
  if (cached) {
    try {
      const artifact = JSON.parse(cached) as FootballBoostingArtifact;
      if (artifact.schemaVersion === 1 && artifact.modelFamily === "catboost-oblivious-ensemble" &&
        typeof artifact.blendWeight === "number" && Number.isFinite(artifact.blendWeight) &&
        artifact.blendWeight >= 0 && artifact.blendWeight <= 1 &&
        Array.isArray(artifact.models) && artifact.models.length > 0 && Array.isArray(artifact.featureNames)) {
        footballBoostingArtifactMemory = { artifact, expiresAt: now + 300_000 };
        return artifact;
      }
      await env.CACHE.delete(cacheKey).catch(() => undefined);
    } catch { await env.CACHE.delete(cacheKey).catch(() => undefined); }
  }
  if (!env.NEON_DATABASE_URL) {
    footballBoostingArtifactMemory = { artifact: null, expiresAt: now + 60_000 };
    return null;
  }
  try {
    const rows = await neon(env.NEON_DATABASE_URL)`SELECT state_value FROM m_sports_model_state
      WHERE state_key = 'football_boosting_artifact_v1' LIMIT 1`;
    const raw = String(rows[0]?.state_value ?? "");
    if (!raw) {
      footballBoostingArtifactMemory = { artifact: null, expiresAt: now + 60_000 };
      return null;
    }
    const artifact = JSON.parse(raw) as FootballBoostingArtifact;
    if (artifact.schemaVersion !== 1 || artifact.modelFamily !== "catboost-oblivious-ensemble" ||
      typeof artifact.blendWeight !== "number" || !Number.isFinite(artifact.blendWeight) ||
      artifact.blendWeight < 0 || artifact.blendWeight > 1 ||
      !Array.isArray(artifact.models) || artifact.models.length === 0 || !Array.isArray(artifact.featureNames)) {
      footballBoostingArtifactMemory = { artifact: null, expiresAt: now + 60_000 };
      return null;
    }
    footballBoostingArtifactMemory = { artifact, expiresAt: now + 300_000 };
    await cachePut(env, cacheKey, raw, { expirationTtl: 3600 }).catch(error =>
      console.warn("Football model artifact could not be cached; using Neon copy", String(error))
    );
    return artifact;
  } catch (error) {
    footballBoostingArtifactMemory = { artifact: null, expiresAt: now + 60_000 };
    console.warn("Promoted CatBoost football artifact unavailable", String(error));
    return null;
  }
}
async function loadFootballBoostingArtifact(env: Env): Promise<FootballBoostingArtifact | null> {
  const now = Date.now();
  if (footballBoostingArtifactMemory && footballBoostingArtifactMemory.expiresAt > now) {
    return footballBoostingArtifactMemory.artifact;
  }
  // Do not share an in-flight Promise between Worker requests. A promise created
  // while handling one request cannot safely be awaited by a later request after
  // its originating request has ended (Cloudflare cross-request promise error).
  // The resolved artifact itself remains safely cached in isolate memory by the
  // uncached loader, and KV/Neon remain the durable cache/source of truth.
  return await loadFootballBoostingArtifactUncached(env);
}

function footballBoostingProbabilities(
  artifact: FootballBoostingArtifact | null,
  history: HistoricalTeamMatch[],
  home: string,
  away: string,
  kickoff: string,
  homeRating?: number,
  awayRating?: number,
  homeMatches?: number,
  awayMatches?: number,
  historyIndex?: FootballBoostingHistoryIndex
): number[] | null {
  if (!artifact) return null;
  const features = historyIndex
    ? buildFootballBoostingFeaturesFromIndex(historyIndex, {
        home, away, kickoff, homeElo: homeRating, awayElo: awayRating, homeMatches, awayMatches
      })
    : buildFootballBoostingFeatures({
        fixtures: history, home, away, kickoff, homeElo: homeRating, awayElo: awayRating,
        homeMatches, awayMatches
      });
  if (!features) return null;
  return predictFootballBoosting(artifact, features);
}

async function checkFootballFeatureInference(
  env: Env,
  artifact: FootballBoostingArtifact | null
): Promise<{ ready: boolean; historyRows: number }> {
  if (!env.NEON_DATABASE_URL || !artifact) return { ready: false, historyRows: 0 };
  try {
    const sql = neon(env.NEON_DATABASE_URL);
    const teams = await sql`WITH team_rows AS (
        SELECT home_team AS team FROM m_sports_training_fixtures WHERE sport = 'football'
        UNION ALL
        SELECT away_team AS team FROM m_sports_training_fixtures WHERE sport = 'football'
      )
      SELECT team, COUNT(*)::integer AS matches
      FROM team_rows
      GROUP BY team
      ORDER BY matches DESC
      LIMIT 2` as Array<{ team: string; matches: number }>;
    if (teams.length < 2 || teamIdentity(teams[0].team) === teamIdentity(teams[1].team)) {
      return { ready: false, historyRows: 0 };
    }
    const home = teams[0].team;
    const away = teams[1].team;
    const kickoff = new Date(Date.now() + 86400000).toISOString();
    const history = await loadFootballHistoryForTeams(env, [home, away], new Date().toISOString());
    const historyIndex = buildFootballBoostingHistoryIndex(history);
    let ratings: Array<{ team: string; rating: number; matches: number }> = [];
    try { ratings = await loadNeonRatings(env.NEON_DATABASE_URL, "football", 2000); }
    catch (error) { console.warn("CatBoost feature smoke test could not load Elo priors", String(error)); }
    const homeRating = ratings.find(row => teamIdentity(row.team) === teamIdentity(home));
    const awayRating = ratings.find(row => teamIdentity(row.team) === teamIdentity(away));
    const probabilities = footballBoostingProbabilities(
      artifact, history, home, away, kickoff,
      homeRating?.rating, awayRating?.rating, homeRating?.matches, awayRating?.matches,
      historyIndex
    );
    const activeVersion = await loadActiveFootballModelVersion(env);
    const validation = await loadSportPredictionValidation(env, "football");
    const prediction = probabilities ? buildPrediction({
      ...validation,
      sport: "football", status: "scheduled", home_team: home, away_team: away,
      start_time: kickoff, football_model_version: activeVersion,
      football_boosting_probabilities: probabilities,
      home_elo_rating: homeRating?.rating, away_elo_rating: awayRating?.rating,
      home_elo_matches: homeRating?.matches, away_elo_matches: awayRating?.matches
    }, "football") : null;
    const probabilityTotal = prediction ? prediction.home + (prediction.draw ?? 0) + prediction.away : 0;
    const modelProbabilityTotal = probabilities?.reduce((sum, value) => sum + value, 0) ?? 0;
    return {
      // The validated CatBoost ensemble must own all three football outcomes.
      // Validate the complete 1X2 inference path used by production.
      ready: Boolean(probabilities?.length === 3 && Math.abs(modelProbabilityTotal - 1) <= 1e-5 &&
        prediction && prediction.modelVersion === "2.0.0" && Math.abs(probabilityTotal - 100) <= 0.2),
      historyRows: history.length
    };
  } catch (error) {
    console.warn("CatBoost real-feature inference smoke test failed", String(error));
    return { ready: false, historyRows: 0 };
  }
}
async function loadFootballHistoryForTeams(
  env: Env,
  teams: string[],
  before: string
): Promise<HistoricalTeamMatch[]> {
  if (!env.NEON_DATABASE_URL || !teams.length) return [];
  const historyAliases: Record<string, string[]> = {
    manchestercity: ["mancity"], manchesterunited: ["manutd", "manunited"],
    barcelona: ["barca"], parissaintgermain: ["psg", "parissg"],
    bayernmunich: ["bayern"], borussiadortmund: ["dortmund"],
    bayerleverkusen: ["leverkusen"], juventus: ["juve"],
    acmilan: ["milan"], intermilan: ["inter", "internazionale"],
    tottenhamhotspur: ["tottenham"], newcastleunited: ["newcastle"],
    sportingcp: ["sportinglisbon"], marseille: ["olympiquemarseille"],
    lyon: ["olympiquelyonnais"]
  };
  const teamKeys = [...new Set(teams.flatMap(name => {
    const canonical = teamIdentity(name).replace(/[^a-z0-9]+/g, "");
    return [canonical, ...(historyAliases[canonical] ?? [])];
  }))].filter(Boolean);
  if (!teamKeys.length) return [];
  const db = neon(env.NEON_DATABASE_URL);
  const normalizedHome = "regexp_replace(regexp_replace(lower(home_team), '\\m(association football club|football club|afc|fc|cf)\\M', '', 'g'), '[^a-z0-9]+', '', 'g')";
  const normalizedAway = "regexp_replace(regexp_replace(lower(away_team), '\\m(association football club|football club|afc|fc|cf)\\M', '', 'g'), '[^a-z0-9]+', '', 'g')";
  return await db`SELECT sport, home_team, away_team, home_score, away_score, starts_at
    FROM m_sports_training_fixtures
    WHERE sport = 'football' AND starts_at < ${before}
      AND (${db.unsafe(normalizedHome)} = ANY(${teamKeys}) OR ${db.unsafe(normalizedAway)} = ANY(${teamKeys}))
    ORDER BY starts_at DESC LIMIT 12000` as HistoricalTeamMatch[];
}

type PredictionValidationContext = {
  model_validation_ready: boolean;
  model_validation_sample_count?: number;
  model_validation_accuracy_pct?: number;
  model_validation_baseline_accuracy_pct?: number;
  model_validation_balanced_accuracy_pct?: number;
  model_validation_baseline_balanced_accuracy_pct?: number;
  model_validation_brier_score?: number;
};

function predictionValidationContextFromState(state: Record<string, string>, sport: string): PredictionValidationContext {
  const profile = getSportModelProfile(sport);
  if (!profile) return { model_validation_ready: false };
  let validationBySport: Record<string, Record<string, unknown>> = {};
  try { validationBySport = JSON.parse(state.validation_by_sport || "{}"); } catch { validationBySport = {}; }
  const validation = validationBySport[sport] ?? {};
  let footballCandidate: Record<string, unknown> = {};
  if (sport === "football") {
    try { footballCandidate = JSON.parse(state.candidate_boosting_football_catboost_elo_blend || "{}") as Record<string, unknown>; }
    catch { footballCandidate = {}; }
  }
  const baselineElo = footballCandidate.baselineElo && typeof footballCandidate.baselineElo === "object"
    ? footballCandidate.baselineElo as Record<string, unknown> : {};
  const sampleCount = Number(validation.sampleCount ?? 0);
  const versionMatches = decodeNeonModelStateValue(state["model_version_" + sport] ?? "") === profile.id + " " + profile.version;
  const numberOrUndefined = (value: unknown): number | undefined => {
    const parsed = Number(value);
    return value !== null && value !== undefined && value !== "" && Number.isFinite(parsed) ? parsed : undefined;
  };
  return {
    model_validation_ready: versionMatches && hasReliableValidationSample(sampleCount),
    model_validation_sample_count: sampleCount,
    model_validation_accuracy_pct: numberOrUndefined(validation.accuracyPct),
    model_validation_baseline_accuracy_pct: numberOrUndefined(validation.baselineAccuracyPct),
    model_validation_balanced_accuracy_pct: numberOrUndefined(validation.balancedAccuracyPct),
    model_validation_baseline_balanced_accuracy_pct: numberOrUndefined(validation.baselineBalancedAccuracyPct ?? baselineElo.balancedAccuracyPct),
    model_validation_brier_score: numberOrUndefined(validation.brierScore)
  };
}

async function loadSportPredictionValidation(env: Env, sport: string): Promise<PredictionValidationContext> {
  const cacheKey = "m-sports:prediction-validation:v1:" + sport;
  const cached = await env.CACHE.get(cacheKey).catch(() => null);
  if (cached) {
    try { return JSON.parse(cached) as PredictionValidationContext; } catch { /* refresh malformed cache */ }
  }
  try {
    let state: Record<string, string> = {};
    if (env.NEON_DATABASE_URL) {
      state = await loadNeonModelState(env.NEON_DATABASE_URL);
    } else if (!(await isD1DailyQuotaPaused(env))) {
      const rows = await env.DB.prepare("SELECT state_key,state_value FROM m_sports_model_state WHERE state_key <> 'football_boosting_artifact_v1'").all<{state_key:string;state_value:string}>();
      state = Object.fromEntries((rows.results ?? []).map(row => [row.state_key, decodeNeonModelStateValue(row.state_value)]));
    }
    const context = predictionValidationContextFromState(state, sport);
    await cachePut(env, cacheKey, JSON.stringify(context), { expirationTtl: 300 }).catch(() => undefined);
    return context;
  } catch (error) {
    console.warn("Prediction validation metadata unavailable", sport, String(error));
    return { model_validation_ready: false };
  }
}

async function loadActiveFootballModelVersion(env: Env): Promise<string> {
  const cacheKey = "m-sports:football:active-model-version:v2";
  const cached = await env.CACHE.get(cacheKey);
  if (cached !== null) return cached;
  if (!env.NEON_DATABASE_URL) return "";
  try {
    const rows = await neon(env.NEON_DATABASE_URL)`SELECT state_value FROM m_sports_model_state
      WHERE state_key = 'model_version_football' LIMIT 1`;
    const version = decodeNeonModelStateValue(rows[0]?.state_value ?? "");
    await cachePut(env, cacheKey, version, { expirationTtl: 300 }).catch(() => undefined);
    return version;
  } catch (error) {
    console.warn("Could not read active M Football model version; using published fallback", String(error));
    return "";
  }
}

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store"
};

const D1_DAILY_QUOTA_PAUSE_KEY = "m-sports:d1-daily-read-quota-paused-until";
const KV_DAILY_QUOTA_PAUSE_STORAGE_KEY = "kv-daily-write-limit-paused-until";

async function pauseD1ForDailyReadQuota(env: Env, error: unknown): Promise<boolean> {
  if (!isD1DailyReadLimitError(error)) return false;
  const resumeAt = nextUtcMidnightWithBuffer(new Date());
  d1DailyQuotaPausedUntilMemory = Math.max(d1DailyQuotaPausedUntilMemory, resumeAt);
  await cachePut(env, D1_DAILY_QUOTA_PAUSE_KEY, String(resumeAt), { expirationTtl: 2 * 86400 }).catch(() => undefined);
  console.warn("D1 daily read quota exhausted; pausing D1-dependent work until UTC reset", new Date(resumeAt).toISOString());
  return true;
}

async function isD1DailyQuotaPaused(env: Env): Promise<boolean> {
  if (d1DailyQuotaPausedUntilMemory > Date.now()) return true;
  if (d1DailyQuotaPausedUntilMemory) d1DailyQuotaPausedUntilMemory = 0;
  const until = Number(await env.CACHE.get(D1_DAILY_QUOTA_PAUSE_KEY).catch(() => "0") || "0");
  if (until > Date.now()) return true;
  if (until) await env.CACHE.delete(D1_DAILY_QUOTA_PAUSE_KEY).catch(() => undefined);
  return false;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    ctx.waitUntil(ensureSportsScheduler(env).catch((error) => console.error("Sports scheduler bootstrap failed", error)));
    const url = new URL(request.url);

    if (url.pathname === "/api/intelligence/train" && request.method === "POST") {
      const email = await authenticatedEmail(request, env);
      if (!email) return Response.json({ error: "Connexion requise pour lancer l'entraînement." }, { status: 401, headers: JSON_HEADERS });
      if (!env.NEON_DATABASE_URL) return Response.json({ error: "La file d’apprentissage Neon n’est pas disponible." }, { status: 503, headers: JSON_HEADERS });
      const trainingSports = Object.keys(SPORT_MODEL_REGISTRY);
      try {
        const sql = neon(env.NEON_DATABASE_URL);
        for (const sport of trainingSports) {
          await sql`INSERT INTO m_sports_model_state (state_key, state_value, updated_at)
            VALUES (${"training_requested_" + sport}, ${sport}, NOW())
            ON CONFLICT (state_key) DO UPDATE SET state_value = EXCLUDED.state_value, updated_at = EXCLUDED.updated_at`;
        }
        return Response.json({ queued: true, sports: trainingSports, message: "Les huit entraînements ont été mis en file. Le planificateur les traite un par un ; chaque modèle doit réussir sa validation indépendante avant toute promotion." }, { headers: JSON_HEADERS });
      } catch (error) {
        console.error("Could not queue all M Sports training jobs", error);
        return Response.json({ error: "Impossible de mettre les huit entraînements en file." }, { status: 503, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/api/scheduler/start" && request.method === "POST") {
      const scheduler = env.SPORTS_SCHEDULER.get(env.SPORTS_SCHEDULER.idFromName("myteck-sport-global"));
      const nextAlarm = await scheduler.start();
      return Response.json({ started: true, nextAlarm: new Date(nextAlarm).toISOString() }, { headers: JSON_HEADERS });
    }

    if (url.pathname === "/api/health") {
      // v3 invalidates the former D1-backed health response cache.
      const healthCacheKey = "api:health:v4";
      const cachedHealth = await env.CACHE.get(healthCacheKey);
      if (cachedHealth) return new Response(cachedHealth, { headers: JSON_HEADERS });
      try {
        if (!env.NEON_DATABASE_URL) {
          return Response.json({ status: "degraded", app: "MYTECK SPORT", services: { database: "neon_not_configured" } }, { status: 503, headers: JSON_HEADERS });
        }
        const counts = await (await import("./neonHealthStore")).getNeonHealthCounts(env.NEON_DATABASE_URL);
        const sports = counts.sports;
        const fixtures = counts.fixtures;
        const competitions = counts.competitions;
        const teams = counts.teams;
        const healthBody = {
          status: "ok",
          app: "MYTECK SPORT",
          services: {
            database: "neon_connected",
            cache: Boolean(env.CACHE),
            workersAI: Boolean(env.AI),
            aiProviders: { groq: Boolean(env.GROQ_API_KEY), gemini: Boolean(env.GEMINI_API_KEY), openRouter: Boolean(env.OPENROUTER_API_KEY) },
            pushNotifications: Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY && env.VAPID_SUBJECT),
            apiSports: Boolean(env.API_SPORTS_KEY)
          },
          bookmakerProviders: {
            oddsPapi: Boolean(env.ODDSPAPI_API_KEY),
            theOddsApi: Boolean(env.THE_ODDS_API_KEY),
            apiFootball: Boolean(env.API_SPORTS_KEY)
          },
          sportsCatalog: sports,
          data: { fixtures, competitions, teams },
          offline: "IndexedDB with per-record 48h retention"
        };
        const body = JSON.stringify(healthBody);
        await cachePut(env, healthCacheKey, body, { expirationTtl: 300 }).catch(() => undefined);
        return new Response(body, { headers: JSON_HEADERS });
      } catch (error) {
        console.error("Neon health check unavailable", error);
        return Response.json({ status: "degraded", app: "MYTECK SPORT", services: { database: "neon_unavailable" } }, { status: 503, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/api/auth/session" && request.method === "GET") {
      try {
        const email = await authenticatedEmail(request, env);
        // A valid session already proves that private-account setup succeeded.
        // Do not make a second D1 read just to report "configured": that extra
        // read made a valid cached session fail when the free D1 read quota ran out.
        const configured = email ? true : (await configuredAccountCount(env)) > 0;
        return Response.json({ authenticated: Boolean(email), configured, email }, { headers: JSON_HEADERS });
      } catch {
        return Response.json({ authenticated: false, configured: false, error: "Service d'authentification indisponible." }, { status: 503, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/api/auth/offline-grant" && request.method === "POST") {
      try {
        // Issue a local authorization only to a currently authenticated, active account.
        // It contains no password or password hash and expires after 30 days.
        const email = await authenticatedEmail(request, env);
        if (!email) return Response.json({ error: "Une session en ligne valide est nécessaire pour préparer l'accès hors ligne." }, { status: 401, headers: JSON_HEADERS });
        const issuedAt = Date.now();
        const expiresAt = issuedAt + 30 * 24 * 60 * 60 * 1000;
        const ticket = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
        return Response.json({ granted: true, email, ticket, issuedAt, expiresAt }, { headers: { ...JSON_HEADERS, "Cache-Control": "no-store" } });
      } catch {
        return Response.json({ error: "Préparation de l'accès hors ligne momentanément indisponible." }, { status: 503, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/api/auth/setup" && request.method === "POST") {
      let setupStage = "account-check";
      try {
        if ((await configuredAccountCount(env)) > 0) return Response.json({ error: "La configuration initiale est déjà terminée." }, { status: 409, headers: JSON_HEADERS });
        setupStage = "read-form";
        const body = await request.json() as { token?: string; emails?: string[]; password?: string };
        const token = typeof body.token === "string" ? body.token : "";
        const emails = Array.isArray(body.emails) ? body.emails.filter((value): value is string => typeof value === "string").map((value) => value.trim().toLowerCase()) : [];
        const password = typeof body.password === "string" ? body.password : "";
        const validEmail = (email: string) => email.length <= 254 && email.includes("@") && email.indexOf("@") > 0 && email.lastIndexOf(".") > email.indexOf("@") + 1;
        const allowedEmails = ["ongouda.lionel.cherel@gmail.com", "cherel.elembe@facsciences-uy1.cm"];
        const exactAccounts = emails.length === 2 && allowedEmails.every((email) => emails.includes(email));
        if (token.length < 32 || token.length > 128 || !exactAccounts || !validEmail(emails[0]) || !validEmail(emails[1]) || emails[0] === emails[1] || password.length < 8 || password.length > 256) {
          return Response.json({ error: "Seuls les deux comptes autorisés et un mot de passe d'au moins 8 caractères sont acceptés." }, { status: 400, headers: JSON_HEADERS });
        }
        setupStage = "hash-setup-token";
        const tokenHash = await sha256Base64Url(token);
        setupStage = "validate-setup-token";
        const setup = await env.DB.prepare("SELECT token_hash FROM auth_setup_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? LIMIT 1")
          .bind(tokenHash, Date.now()).first<{ token_hash: string }>();
        if (!setup) return Response.json({ error: "Lien de configuration invalide ou expiré." }, { status: 401, headers: JSON_HEADERS });
        setupStage = "derive-password-hashes";
        const credentials = await Promise.all([createStoredPassword(password), createStoredPassword(password)]);
        const marker = Date.now() + (crypto.getRandomValues(new Uint32Array(1))[0] % 1000000);
        setupStage = "write-private-accounts";
        const results = await env.DB.batch([
          env.DB.prepare("UPDATE auth_setup_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?").bind(marker, tokenHash, Date.now()),
          env.DB.prepare("INSERT INTO auth_users (email, password_salt, password_hash, is_active) SELECT ?, ?, ?, 1 WHERE EXISTS (SELECT 1 FROM auth_setup_tokens WHERE token_hash = ? AND used_at = ?)").bind(emails[0], credentials[0].salt, credentials[0].hash, tokenHash, marker),
          env.DB.prepare("INSERT INTO auth_users (email, password_salt, password_hash, is_active) SELECT ?, ?, ?, 1 WHERE EXISTS (SELECT 1 FROM auth_setup_tokens WHERE token_hash = ? AND used_at = ?)").bind(emails[1], credentials[1].salt, credentials[1].hash, tokenHash, marker)
        ]);
        const consumed = results[0]?.meta?.changes ?? 0;
        const inserted = (results[1]?.meta?.changes ?? 0) + (results[2]?.meta?.changes ?? 0);
        if (consumed !== 1 || inserted !== 2) return Response.json({ error: "Le lien de configuration a déjà été utilisé." }, { status: 409, headers: JSON_HEADERS });
        await cachePut(env, "auth:configured-count:v1", "2", { expirationTtl: 60 }).catch(() => undefined);
        return Response.json({ configured: true, accountsCreated: 2, message: "Les deux comptes privés sont prêts. Connecte-toi avec l'une des adresses configurées." }, { status: 201, headers: JSON_HEADERS });
      } catch (error) {
        console.error("Private account setup failed at stage", setupStage, error);
        return Response.json({ error: "Configuration sécurisée impossible pour le moment.", code: setupStage }, { status: 503, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/api/auth/login" && request.method === "POST") {
      try {
        const body = await request.json() as { email?: string; password?: string };
        const email = typeof body.email === "string" ? body.email.trim().toLowerCase().slice(0, 254) : "";
        const password = typeof body.password === "string" ? body.password : "";
        if (!email || !email.includes("@") || email.indexOf("@") === 0 || email.lastIndexOf(".") < email.indexOf("@") + 2 || password.length < 8 || password.length > 256) {
          return Response.json({ error: "Adresse e-mail ou mot de passe invalide." }, { status: 400, headers: JSON_HEADERS });
        }
        if ((await configuredAccountCount(env)) === 0) {
          return Response.json({ error: "Les deux comptes privés ne sont pas encore configurés." }, { status: 503, headers: JSON_HEADERS });
        }
        const ip = request.headers.get("CF-Connecting-IP") || "unknown";
        const ipHash = await sha256Base64Url(ip);
        const attempts = await env.DB.prepare("SELECT COUNT(*) AS count FROM auth_login_attempts WHERE lower(email) = ? AND ip_hash = ? AND attempted_at >= datetime('now', '-15 minutes')")
          .bind(email, ipHash).first<{ count: number }>();
        if ((attempts?.count ?? 0) >= 5) return Response.json({ error: "Trop de tentatives. Réessaie dans 15 minutes." }, { status: 429, headers: JSON_HEADERS });
        const user = await env.DB.prepare("SELECT email, password_salt, password_hash FROM auth_users WHERE lower(email) = ? AND is_active = 1 LIMIT 1")
          .bind(email).first<{ email: string; password_salt: string; password_hash: string }>();
        const valid = Boolean(user && await verifyStoredPassword(password, user.password_salt, user.password_hash));
        if (!valid || !user) {
          await env.DB.prepare("INSERT INTO auth_login_attempts (email, ip_hash) VALUES (?, ?)").bind(email, ipHash).run();
          return Response.json({ error: "Identifiants incorrects." }, { status: 401, headers: JSON_HEADERS });
        }
        await env.DB.prepare("DELETE FROM auth_login_attempts WHERE lower(email) = ? AND ip_hash = ?").bind(email, ipHash).run();
        await env.DB.prepare("DELETE FROM auth_sessions WHERE expires_at <= ?").bind(Date.now()).run();
        const token = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
        const tokenHash = await sha256Base64Url(token);
        const expiresAt = Date.now() + 24 * 60 * 60 * 1000;
        await env.DB.prepare("INSERT INTO auth_sessions (token_hash, email, expires_at) VALUES (?, ?, ?)")
          .bind(tokenHash, user.email, expiresAt).run();
        const headers = { ...JSON_HEADERS, "Set-Cookie": "myteck_sport_session=" + encodeURIComponent(token) + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=86400" };
        return Response.json({ authenticated: true, email: user.email }, { headers });
      } catch (error) {
        console.error("Private login failed", error);
        return Response.json({ error: "Connexion sécurisée momentanément indisponible." }, { status: 503, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/api/auth/logout" && request.method === "POST") {
      try {
        const token = sessionCookie(request);
        if (token) {
          const tokenHash = await sha256Base64Url(token);
          await env.DB.prepare("DELETE FROM auth_sessions WHERE token_hash = ?").bind(tokenHash).run();
          await env.CACHE.delete("auth:session:v1:" + tokenHash).catch(() => undefined);
        }
        return new Response(JSON.stringify({ authenticated: false }), {
          headers: { ...JSON_HEADERS, "Set-Cookie": "myteck_sport_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0" }
        });
      } catch {
        return Response.json({ error: "Déconnexion momentanément indisponible." }, { status: 503, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/api/intelligence/model-health" && request.method === "GET") {
      const modelHealthCacheKey = "api:model-health:v8";
      const cachedModelHealth = await env.CACHE.get(modelHealthCacheKey).catch(() => null);
      if (cachedModelHealth) return new Response(cachedModelHealth, { headers: { ...JSON_HEADERS, "Cache-Control": "public, max-age=300" } });
      try {
        let state: Record<string, string>;
        if (env.NEON_DATABASE_URL) {
          try {
            state = await loadNeonModelState(env.NEON_DATABASE_URL);
          } catch (neonError) {
            console.warn("Public model health falling back to D1 metadata; Neon unavailable", neonError);
            if (await isD1DailyQuotaPaused(env)) throw neonError;
            state = Object.fromEntries(((await env.DB.prepare("SELECT state_key, state_value FROM m_sports_model_state WHERE state_key <> 'football_boosting_artifact_v1'").all<{state_key:string;state_value:string}>()).results ?? []).map(row => [row.state_key, decodeNeonModelStateValue(row.state_value)]));
          }
        } else {
          state = Object.fromEntries(((await env.DB.prepare("SELECT state_key, state_value FROM m_sports_model_state WHERE state_key <> 'football_boosting_artifact_v1'").all<{state_key:string;state_value:string}>()).results ?? []).map(row => [row.state_key, decodeNeonModelStateValue(row.state_value)]));
        }
        let validationBySport: Record<string, {sampleCount?:number;accuracyPct?:number;brierScore?:number}> = {};
        try { validationBySport = JSON.parse(state.validation_by_sport || "{}"); } catch { validationBySport = {}; }
        const models = Object.entries(SPORT_MODEL_REGISTRY).map(([sport, profile]) => {
          const versionMatches = state["model_version_" + sport] === profile.id + " " + profile.version;
          const validation = versionMatches ? validationBySport[sport] : undefined;
          const validationSampleCount = versionMatches ? Number(validation?.sampleCount ?? 0) : 0;
          const validationReady = versionMatches && hasReliableValidationSample(validationSampleCount);
          return {
            sport, modelName: profile.name, modelId: profile.id, version: profile.version,
            algorithm: profile.algorithm, trainedAt: versionMatches ? state["trained_at_" + sport] || null : null,
            trainingStatus: versionMatches ? state["training_status_" + sport] || "provisional" : "needs_validation",
            validationSampleCount, validationReady,
            accuracyPct: validationReady ? validation?.accuracyPct ?? null : null,
            brierScore: validationReady ? validation?.brierScore ?? null : null,
            dataSources: state["data_sources_" + sport] || ""
          };
        });
        // Exercise the actual promoted CatBoost artifact, feature order and probability normalization.
        const footballArtifact = await loadFootballBoostingArtifact(env);
        const footballSmokeProbabilities = footballArtifact
          ? predictFootballBoosting(
              footballArtifact,
              Array(FOOTBALL_BOOSTING_FEATURES.length).fill(0)
            )
          : null;
        const footballProbabilityTotal = footballSmokeProbabilities?.reduce((sum, value) => sum + value, 0) ?? 0;
        const footballProfile = models.find(model => model.sport === "football");
        const footballArtifactMatchesActive = Boolean(
          footballArtifact && footballProfile?.validationReady &&
          state.model_version_football === footballProfile.modelId + " " + footballProfile.version &&
          state.trained_at_football === footballArtifact.trainedAt
        );
        const footballBlendWeight = footballArtifact?.blendWeight;
        const footballInferenceReady = Boolean(
          footballArtifactMatchesActive &&
          typeof footballBlendWeight === "number" && Number.isFinite(footballBlendWeight) &&
          footballBlendWeight >= 0 && footballBlendWeight <= 1 &&
          footballSmokeProbabilities?.length === 3 &&
          footballSmokeProbabilities.every(value => Number.isFinite(value) && value >= 0) &&
          Math.abs(footballProbabilityTotal - 1) <= 1e-5
        );
        const footballFeatureInference = await checkFootballFeatureInference(env, footballArtifact);
        // Exercise the temporary Poisson-Dixon-Coles path independently of Neon/CatBoost.
        const fallbackSmokePrediction = buildPrediction({
          sport: "football", status: "scheduled",
          start_time: new Date(Date.now() + 86400000).toISOString(),
          home_team: "MyTeck Fallback Home", away_team: "MyTeck Fallback Away",
          model_validation_ready: false,
          home_venue_goals_for_10: 1.45, home_venue_goals_against_10: 1.15,
          away_venue_goals_for_10: 1.15, away_venue_goals_against_10: 1.45
        }, "football");
        const footballFallback = {
          ready: Boolean(fallbackSmokePrediction?.modelId === "m-football-poisson-fallback" &&
            fallbackSmokePrediction.modelVersion === "poisson-fallback-1.0.0" &&
            fallbackSmokePrediction.engine.includes("Poisson-Dixon-Coles")),
          modelFamily: "poisson-dixon-coles",
          modelVersion: "poisson-fallback-1.0.0",
          confidence: fallbackSmokePrediction?.confidence ?? null
        };
        const footballInference = {
          ready: footballInferenceReady,
          artifactMatchesActive: footballArtifactMatchesActive,
          blendWeight: footballBlendWeight ?? null,
          featureInferenceReady: footballFeatureInference.ready,
          featureHistoryRows: footballFeatureInference.historyRows,
          modelFamily: footballArtifact?.modelFamily ?? null,
          trainedAt: footballArtifact?.trainedAt ?? null,
          featureCount: footballArtifact?.featureNames?.length ?? 0,
          ensembleMembers: footballArtifact?.models?.length ?? 0
        };
        const modelHealthStatus = footballInferenceReady && footballFeatureInference.ready ? "ok" : footballFallback.ready ? "degraded_fallback_active" : "degraded";
        const modelHealthCacheSeconds = footballInferenceReady ? 300 : 30;
        const body = JSON.stringify({status:modelHealthStatus,models,footballInference,footballFallback,generatedAt:new Date().toISOString()});
        await cachePut(env, modelHealthCacheKey, body, { expirationTtl: modelHealthCacheSeconds }).catch(() => undefined);
        return new Response(body, { headers:{...JSON_HEADERS,"Cache-Control":"public, max-age="+modelHealthCacheSeconds} });
      } catch (error) {
        console.error("Public model health unavailable", error);
        return Response.json({status:"degraded",error:"Model health temporarily unavailable"}, {status:503,headers:JSON_HEADERS});
      }
    }

    if (url.pathname.startsWith("/api/") && url.pathname !== "/api/health" && url.pathname !== "/api/scheduler/start" && !url.pathname.startsWith("/api/auth/")) {
      try {
        // A valid session is the authorization proof. Do not count configured
        // accounts on every API request: that extra D1 read exhausted the free
        // daily row-read quota and turned anonymous requests into HTTP 503.
        // Account setup status remains checked by /api/auth/session.
        if (!(await authenticatedEmail(request, env))) {
          return Response.json({ error: "Connexion requise pour accéder à MYTECK SPORT." }, { status: 401, headers: JSON_HEADERS });
        }
      } catch {
        return Response.json({ error: "Contrôle d'accès temporairement indisponible." }, { status: 503, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/api/sports") {
      const sportsCacheKey = "api:sports-catalog:v1";
      const cachedSports = await env.CACHE.get(sportsCacheKey);
      if (cachedSports) return new Response(cachedSports, { headers: JSON_HEADERS });
      try {
        let rows: Array<{id:string;name:string;slug:string}> = [];
        if (env.NEON_DATABASE_URL) {
          try {
            const sql = neon(env.NEON_DATABASE_URL);
            rows = await sql`SELECT id, name, slug FROM sports WHERE is_active = 1 ORDER BY name` as typeof rows;
          } catch (error) {
            if (!isTransientDatabaseFailure(error)) throw error;
            console.warn("Neon sports catalogue unavailable; using D1 fallback", String(error));
          }
        }
        let legacySports: Array<{id:string;name:string;slug:string}> = [];
        if (await isD1DailyQuotaPaused(env)) {
          console.warn("D1 sports catalogue read paused until quota reset");
        } else try {
          const legacy = await env.DB.prepare("SELECT id, name, slug FROM sports WHERE is_active = 1 ORDER BY name").all<{id:string;name:string;slug:string}>();
          legacySports = legacy.results ?? [];
        } catch (error) {
          if (!rows.length) throw error;
          console.warn("D1 sports catalogue unavailable; serving verified Neon rows", String(error));
        }
        // During reconciliation, retain D1-only catalog rows while preferring Neon for matching IDs.
        const mergedSports = new Map(legacySports.map(row => [row.id, row]));
        for (const row of rows) mergedSports.set(row.id, row);
        rows = [...mergedSports.values()].sort((left,right)=>left.name.localeCompare(right.name));
        const body = JSON.stringify({ sports: rows, source: env.NEON_DATABASE_URL ? "neon+d1-reconciliation-read" : "d1-fallback" });
        await cachePut(env, sportsCacheKey, body, { expirationTtl: 86400 }).catch(() => undefined);
        return new Response(body, { headers: JSON_HEADERS });
      } catch (error) {
        console.error("Sports catalogue unavailable", error);
        return Response.json({ error: "Le catalogue sportif est momentanément indisponible." }, { status: 503, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/api/m-dialogue/chat" && request.method === "POST") {
      const length = Number(request.headers.get("content-length") || 0);
      if (length > 18000) return Response.json({ error: "Message trop volumineux." }, { status: 413, headers: JSON_HEADERS });
      try {
        const body = await request.json() as { question?: string; sport?: string; history?: Array<{ role: string; content: string }> };
        const question = typeof body.question === "string" ? body.question.trim().slice(0, 2000) : "";
        const sport = typeof body.sport === "string" ? body.sport.slice(0, 30) : "multisport";
        if (question.length < 2) return Response.json({ error: "Écris un message pour M Dialogue." }, { status: 400, headers: JSON_HEADERS });
        const history = Array.isArray(body.history) ? body.history.slice(-12).map(message => ({ role: message.role === "assistant" ? "assistant" : "user", content: typeof message.content === "string" ? message.content.slice(0, 1800) : "" })).filter(message => message.content) : [];
        if (!isMDialogueInScope(question, history)) {
          return Response.json({ answer: "Je suis M Dialogue, réservé à MyTeck Sport. Je peux uniquement t'aider sur l'application et ses données sportives : navigation, fonctionnalités, scores, statistiques, compétitions et prédictions." }, { headers: JSON_HEADERS });
        }
        const answer = await runMDialogueAI(env, [
          { role: "system", content: "Tu es M Dialogue, l'assistant d'aide intégré à MYTECK SPORT. Tu es exclusivement consacré à cette application : son utilisation, ses pages, ses menus, ses comptes, son profil, ses notifications, ses réglages, ses erreurs, ses scores, ses rencontres, ses compétitions, ses équipes, ses statistiques, ses pronostics et le fonctionnement des modèles M Sports / M Predictions. Réponds uniquement lorsqu'une demande concerne directement MYTECK SPORT ou les données sportives affichées et exploitées dans l'application. Refuse brièvement et poliment toute demande extérieure (culture générale, devoirs, programmation sans lien avec l'application, politique, météo, conseils personnels, autres produits ou sujets). Ne tente pas de détourner une question hors sujet vers une réponse générale. Pour une demande hors périmètre, dis : 'Je suis M Dialogue, réservé à MyTeck Sport. Je peux uniquement t'aider sur l'application et ses données sportives.' Pour les demandes dans le périmètre, réponds en français sauf autre langue demandée, naturellement et clairement. Comprends les fautes et les formulations familières. N'invente jamais de scores, statistiques, actions, réglages modifiés ou données en direct non fournies. Distingue faits et estimations. Le sport sélectionné est " + sport + ". M Hello est un assistant distinct : ne modifie pas son comportement et ne prétends pas être lui." },
          ...history,
          { role: "user", content: question }
        ], 700, 0.55);
        return Response.json({ answer }, { headers: JSON_HEADERS });
      } catch (error) {
        console.error("M Dialogue failed", error);
        return Response.json({ error: "M Dialogue est momentanément indisponible. Réessaie dans un instant." }, { status: 503, headers: JSON_HEADERS });
      }
    }
    if (url.pathname === "/api/m-sport/chat" && request.method === "POST") {
      const length = Number(request.headers.get("content-length") || 0);
      if (length > 12000) return Response.json({ error: "Conversation trop volumineuse." }, { status: 413, headers: JSON_HEADERS });
      let fallbackSport = "multisport";
      let fallbackContext = "";
      try {
        const body = await request.json() as { question?: string; sport?: string; context?: string; history?: Array<{ role: string; content: string }> };
        const question = typeof body.question === "string" ? body.question.trim().slice(0, 1200) : "";
        const sport = typeof body.sport === "string" ? body.sport.slice(0, 30) : "multisport";
        const context = typeof body.context === "string" ? body.context.slice(0, 3500) : "";
        fallbackSport = sport;
        fallbackContext = context;
        if (question.length < 2) return Response.json({ error: "Écris une question pour M SPORT." }, { status: 400, headers: JSON_HEADERS });
        const localSport = SPORTS[sport] ? sport : "";
        const modelProfile = getSportModelProfile(localSport);
        if (!modelProfile) return Response.json({ error: "Aucun modèle spécialisé n’est disponible pour cette discipline. Sélectionne un sport pris en charge." }, { status: 400, headers: JSON_HEADERS });
        let localRatingRows: Array<{team_name:string;rating:number;matches:number}> = [];
        let allowD1RatingFallback = !env.NEON_DATABASE_URL;
        if (env.NEON_DATABASE_URL) {
          try {
            const neonRows = await loadNeonRatings(env.NEON_DATABASE_URL, localSport, 1000);
            localRatingRows = neonRows.map(row=>({team_name:row.team,rating:row.rating,matches:row.matches}));
          } catch (error) {
            if (!isTransientDatabaseFailure(error)) throw error;
            allowD1RatingFallback = true;
            console.warn("M Sports chat using D1 ratings after Neon outage", localSport, String(error));
          }
        }
        if (allowD1RatingFallback && !(await isD1DailyQuotaPaused(env))) {
          const legacy = await env.DB.prepare("SELECT team_name, rating, matches FROM m_sports_team_ratings WHERE sport = ? ORDER BY rating DESC LIMIT 1000").bind(localSport).all<{team_name:string;rating:number;matches:number}>();
          localRatingRows = legacy.results ?? [];
        }
        const questionKey = teamIdentity(question);
        const namedTeams = localRatingRows.map(row => ({...row,key:teamIdentity(row.team_name),position:questionKey.indexOf(teamIdentity(row.team_name))}))
          .filter(row => row.key.length >= 4 && row.position >= 0).sort((a,b)=>a.position-b.position);
        const localIntent = /\b(top|meilleur|meilleure|fort|forte|classement|elo|modèle|modele|apprentissage|entraînement|entrainement|précision|precision|pronostic|prédiction|prediction|probabilité|probabilite|statistique|statistiques|analyse|comparer|comparaison|contre|vs|match)\b/i.test(question);
        if (localIntent && (namedTeams.length > 0 || /top|classement|elo|modèle|modele|apprentissage|entraînement|entrainement|précision|precision|pronostic|prédiction|prediction|probabilité|probabilite|statistique|statistiques/i.test(question))) {
          let answer = "";
          if (namedTeams.length >= 2 && /pronostic|analyse|comparer|comparaison|contre|vs|match/i.test(question)) {
            const home = namedTeams[0], away = namedTeams[1];
            const activeFootballModelVersion = localSport === "football" ? await loadActiveFootballModelVersion(env) : undefined;
            const footballArtifact = localSport === "football" ? await loadFootballBoostingArtifact(env) : null;
            const footballHistory = localSport === "football"
              ? await loadFootballHistoryForTeams(env, [home.team_name, away.team_name], new Date().toISOString()) : [];
            const boostingProbabilities = localSport === "football"
              ? footballBoostingProbabilities(footballArtifact, footballHistory, home.team_name, away.team_name,
                  new Date(Date.now() + 86400000).toISOString(), home.rating, away.rating, home.matches, away.matches)
              : null;
            const validationContext = await loadSportPredictionValidation(env, localSport);
            const prediction = buildPrediction({
              ...validationContext,
              status:"Scheduled",home_team:home.team_name,away_team:away.team_name,
              home_elo_rating:home.rating,away_elo_rating:away.rating,home_elo_matches:home.matches,away_elo_matches:away.matches,
              football_model_version:activeFootballModelVersion,football_boosting_probabilities:boostingProbabilities
            },localSport);
            answer = prediction
              ? "**" + modelProfile.name + " · " + prediction.engine + "**\n\n" + home.team_name + " – " + away.team_name + "\n\nProbabilités expérimentales : domicile " + prediction.home + " %" + (prediction.draw===null?"":" · nul "+prediction.draw+" %") + " · extérieur " + prediction.away + " %.\n\n" + prediction.explanation + "\n\nCes estimations ne sont pas garanties et ne constituent pas un conseil de pari."
              : "J'ai retrouvé les deux équipes, mais le modèle " + modelProfile.name + " n'a pas encore de validation active ou d'historique pré-match suffisant. Aucun pronostic non validé n'est affiché.";
          } else if (namedTeams.length) {
            answer = namedTeams.slice(0,5).map(row=>"**"+row.team_name+"** · force historique "+row.rating.toFixed(1)+" · "+row.matches+" matchs pris en compte").join("\n\n") + "\n\nCes notes historiques servent de variables complémentaires au modèle dédié à cette discipline.";
          } else {
            const top = localRatingRows.slice(0,10);
            let modelStateRows: Array<{state_key:string;state_value:string}> = [];
            let allowD1ModelStateFallback = !env.NEON_DATABASE_URL;
            if (env.NEON_DATABASE_URL) {
              try {
                const sql = neon(env.NEON_DATABASE_URL);
                const modelVersionKey = "model_version_" + localSport;
                const modelTrainedAtKey = "trained_at_" + localSport;
                modelStateRows = await sql`SELECT state_key,state_value FROM m_sports_model_state
                  WHERE state_key = 'validation_by_sport' OR state_key = 'trained_at'
                    OR state_key = ${modelVersionKey} OR state_key = ${modelTrainedAtKey}` as typeof modelStateRows;
              } catch (error) {
                if (!isTransientDatabaseFailure(error)) throw error;
                allowD1ModelStateFallback = true;
                console.warn("M Sports model state using D1 after Neon outage", String(error));
              }
            }
            if (allowD1ModelStateFallback && !(await isD1DailyQuotaPaused(env))) {
              try {
                const legacyState = await env.DB.prepare("SELECT state_key,state_value FROM m_sports_model_state WHERE state_key IN ('validation_by_sport','trained_at',?,?)")
                  .bind("model_version_" + localSport, "trained_at_" + localSport)
                  .all<{state_key:string;state_value:string}>();
                modelStateRows = legacyState.results ?? [];
              } catch (error) {
                if (!isD1DailyReadLimitError(error)) throw error;
                await pauseD1ForDailyReadQuota(env, error);
                console.warn("M Sports model-state D1 fallback paused", String(error));
              }
            }
            const state = Object.fromEntries(modelStateRows.map(row=>[row.state_key,row.state_value]));
            let validationBySport: Record<string,{sampleCount:number;accuracyPct:number;baselineAccuracyPct:number;balancedAccuracyPct:number;brierScore:number}> = {};
            try { validationBySport = JSON.parse(state.validation_by_sport || "{}"); } catch { validationBySport = {}; }
            const modelVersionMatches = decodeNeonModelStateValue(state["model_version_" + localSport] || "") === modelProfile.id + " " + modelProfile.version;
            const rawValidation = validationBySport[localSport];
            const validation = modelVersionMatches && rawValidation && hasReliableValidationSample(rawValidation.sampleCount) ? rawValidation : null;
            let trainingTotal = 0;
            let allowD1TrainingCountFallback = !env.NEON_DATABASE_URL;
            if (env.NEON_DATABASE_URL) {
              try {
                const sql = neon(env.NEON_DATABASE_URL);
                const countRows = await sql`SELECT COUNT(*)::integer AS total FROM m_sports_training_fixtures WHERE sport = ${localSport}`;
                trainingTotal = Number(countRows[0]?.total ?? 0);
              } catch (error) {
                if (!isTransientDatabaseFailure(error)) throw error;
                allowD1TrainingCountFallback = true;
                console.warn("M Sports training count using D1 after Neon outage", String(error));
              }
            }
            if (allowD1TrainingCountFallback && !(await isD1DailyQuotaPaused(env))) {
              try {
                const legacyCount = await env.DB.prepare("SELECT COUNT(*) AS total FROM m_sports_training_fixtures WHERE sport = ?").bind(localSport).first<{total:number}>();
                trainingTotal = Number(legacyCount?.total ?? 0);
              } catch (error) {
                if (!isD1DailyReadLimitError(error)) throw error;
                await pauseD1ForDailyReadQuota(env, error);
                console.warn("M Sports training count D1 fallback paused", String(error));
              }
            }
            answer = "**" + modelProfile.name + " · état du modèle dédié**\n\nVersion : "+modelProfile.version+"\nAlgorithme : "+modelProfile.algorithm+"\nRencontres d’apprentissage archivées : "+trainingTotal+"\nRencontres de validation indépendante : "+(validation?.sampleCount ?? 0)+"\nPrécision mesurée : "+(validation?validation.accuracyPct+" %":"non publiée (version active non validée ou minimum "+VALIDATION_MINIMUM_SAMPLE_COUNT+" matchs)")+"\nRéférence simple : "+(validation?validation.baselineAccuracyPct+" %":"non mesurée")+"\nPrécision équilibrée : "+(validation?validation.balancedAccuracyPct+" %":"non mesurée")+"\nBrier Score : "+(validation?validation.brierScore:"non mesuré")+"\nDernier entraînement : "+(modelVersionMatches?(state["trained_at_"+localSport]||state.trained_at||"non communiqué"):"validation de la version active à compléter")+"\n\nTop équipes "+localSport+" selon les notes de "+modelProfile.name+" :\n"+top.map((row,index)=>(index+1)+". "+row.team_name+" · "+row.rating.toFixed(1)+" indice de force · "+row.matches+" matchs").join("\n");
          }
          return Response.json({answer},{headers:JSON_HEADERS});
        }
        if (!env.AI && !env.GEMINI_API_KEY && !env.GROQ_API_KEY && !env.OPENROUTER_API_KEY) {
          return Response.json(buildMSportChatFallback(sport, context), { headers: JSON_HEADERS });
        }
        const history = Array.isArray(body.history) ? body.history.slice(-8).map((message) => ({
          role: message.role === "assistant" ? "assistant" : "user",
          content: typeof message.content === "string" ? message.content.slice(0, 1200) : ""
        })).filter((message) => message.content) : [];
        const completion = await runMSportAI(env, [
          { role: "system", content: "Tu es l’assistant explicatif de " + modelProfile.name + " dans MYTECK SPORT. Réponds en français. Le moteur statistique de référence est exclusivement " + modelProfile.name + " (" + modelProfile.algorithm + "). Tu peux expliquer ses données et ses résultats fournis dans le rapport, mais tu ne dois jamais inventer, recalculer ou remplacer ses probabilités et pronostics par une estimation générative. Si le rapport ne contient pas les données nécessaires, dis-le et renvoie vers la page du sport. N’invente jamais score, blessure, statistique, composition ou actualité. Distingue faits et hypothèses. Aucun conseil de pari, aucune certitude de résultat." },
          { role: "user", content: "Discipline sélectionnée : " + sport + ". Modèle obligatoire : " + modelProfile.name + ". Rapport disponible : " + (context || "aucun") },
          ...history,
          { role: "user", content: question }
        ], 350, 0.25);
        return Response.json({ answer: completion.answer }, { headers: JSON_HEADERS });
      } catch (error) {
        console.error("M SPORT chat failed", error);
        return Response.json(buildMSportChatFallback(fallbackSport, fallbackContext), { headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/api/m-sport") {
      if (request.method !== "POST") {
        return Response.json({ error: "Méthode non autorisée." }, { status: 405, headers: JSON_HEADERS });
      }
      const length = Number(request.headers.get("content-length") || 0);
      if (length > 5000) return Response.json({ error: "Données d'analyse trop volumineuses." }, { status: 413, headers: JSON_HEADERS });
      try {
        const body = await request.json() as { match?: Record<string, unknown> };
        const input = body.match ?? {};
        const safe = (value: unknown, max = 100) => typeof value === "string" ? value.slice(0, max) : "";
        const matchData = {
          sport: safe(input.sport, 30),
          competition: safe(input.competition, 100),
          homeTeam: safe(input.homeTeam, 80),
          awayTeam: safe(input.awayTeam, 80),
          status: safe(input.status, 50),
          score: safe(input.score, 30),
          startTime: safe(input.startTime, 50),
          homeRecentForm: safe(input.homeRecentForm, 5),
          awayRecentForm: safe(input.awayRecentForm, 5)
        };
        if (!matchData.homeTeam || !matchData.awayTeam) {
          return Response.json({ error: "Les deux équipes sont nécessaires pour lancer une analyse." }, { status: 400, headers: JSON_HEADERS });
        }
        const modelProfile = getSportModelProfile(matchData.sport);
        if (!modelProfile) return Response.json({ error: "Aucun modèle spécialisé n’est disponible pour ce sport. Aucune autre discipline ne sera utilisée en remplacement." }, { status: 400, headers: JSON_HEADERS });
        let ratingRows: Array<{team_name:string;rating:number;matches:number}> = [];
        if (env.NEON_DATABASE_URL) {
          try {
            const ratings = await loadNeonRatings(env.NEON_DATABASE_URL, matchData.sport, 1500);
            ratingRows = ratings.map(row=>({team_name:row.team,rating:row.rating,matches:row.matches}));
          } catch (error) {
            if (!isTransientDatabaseFailure(error)) throw error;
            console.warn("M Sports match analysis using D1 ratings after Neon outage", String(error));
          }
        }
        if (!ratingRows.length && !(await isD1DailyQuotaPaused(env))) {
          try {
            const legacy = await env.DB.prepare("SELECT team_name, rating, matches FROM m_sports_team_ratings WHERE sport = ? ORDER BY matches DESC LIMIT 1500").bind(matchData.sport).all<{team_name:string;rating:number;matches:number}>();
            ratingRows = legacy.results ?? [];
          } catch (error) {
            if (!isD1DailyReadLimitError(error)) throw error;
            await pauseD1ForDailyReadQuota(env, error);
            console.warn("M Sports match-analysis D1 rating fallback paused", String(error));
          }
        }
        const findRating = (name:string) => ratingRows.find(row => teamIdentity(row.team_name) === teamIdentity(name));
        let homeRating = findRating(matchData.homeTeam), awayRating = findRating(matchData.awayTeam);
        // Consult Neon only for missing D1 ratings. It is a best-effort fallback:
        // no Neon URL, downtime, or free-tier suspension leaves the D1 path unchanged.
        if (env.NEON_DATABASE_URL && (!homeRating || !awayRating)) {
          try {
            const missingTeams = [!homeRating ? matchData.homeTeam : "", !awayRating ? matchData.awayTeam : ""].filter(Boolean);
            const backupRatings = await loadTeamRatingsFromNeon(env.NEON_DATABASE_URL, matchData.sport, missingTeams);
            ratingRows = [...ratingRows, ...backupRatings];
            homeRating = findRating(matchData.homeTeam);
            awayRating = findRating(matchData.awayTeam);
          } catch (neonError) {
            console.warn("Optional Neon historical-strength feature unavailable; using D1 and recent form", String(neonError));
          }
        }
        let footballBoostingHistory: HistoricalTeamMatch[] = [];
        let homePerformanceAdjustment = 0;
        let awayPerformanceAdjustment = 0;
        let homeHistoricalFormAvailable = false;
        let awayHistoricalFormAvailable = false;
        let homeVenueGoalsFor10: number | undefined;
        let homeVenueGoalsAgainst10: number | undefined;
        let awayVenueGoalsFor10: number | undefined;
        let awayVenueGoalsAgainst10: number | undefined;
        let homeRestDays: number | undefined;
        let awayRestDays: number | undefined;
        let homeMatchesLast7Days: number | undefined;
        let awayMatchesLast7Days: number | undefined;
        if (env.NEON_DATABASE_URL && matchData.startTime) {
          try {
            const sql = neon(env.NEON_DATABASE_URL);
            // Match normalized team names, not only exact provider labels.
            // This keeps history available when one source says "Club X FC"
            // and another says "Club X", while retaining the sport/time filters.
            const normalizedSqlName = (column: string) =>
              `regexp_replace(regexp_replace(lower(${column}), '\\m(association football club|football club|afc|fc|cf)\\M', '', 'g'), '[^a-z0-9]+', '', 'g')`;
            const homeName = matchData.homeTeam.toLowerCase().replace(/\b(association football club|football club|afc|fc|cf)\b/g, " ").replace(/[^a-z0-9]+/g, "");
            const awayName = matchData.awayTeam.toLowerCase().replace(/\b(association football club|football club|afc|fc|cf)\b/g, " ").replace(/[^a-z0-9]+/g, "");
            const homeColumn = normalizedSqlName("home_team");
            const awayColumn = normalizedSqlName("away_team");
            const [homeHistory, awayHistory] = await Promise.all([
              sql`SELECT sport, home_team, away_team, home_score, away_score, starts_at
                FROM m_sports_training_fixtures
                WHERE sport = ${matchData.sport} AND starts_at < ${matchData.startTime}
                  AND (${sql.unsafe(homeColumn)} = ${homeName} OR ${sql.unsafe(awayColumn)} = ${homeName})
                ORDER BY starts_at DESC LIMIT 150`,
              sql`SELECT sport, home_team, away_team, home_score, away_score, starts_at
                FROM m_sports_training_fixtures
                WHERE sport = ${matchData.sport} AND starts_at < ${matchData.startTime}
                  AND (${sql.unsafe(homeColumn)} = ${awayName} OR ${sql.unsafe(awayColumn)} = ${awayName})
                ORDER BY starts_at DESC LIMIT 150`
            ]);
            const history = [...homeHistory, ...awayHistory] as HistoricalTeamMatch[];
            footballBoostingHistory = history;
            const teamHistoryIndex = buildTeamMatchFeatureIndex(history);
            const homeFeatures = deriveTeamMatchFeaturesFromIndex(teamHistoryIndex, matchData.homeTeam, "home", matchData.startTime);
            const awayFeatures = deriveTeamMatchFeaturesFromIndex(teamHistoryIndex, matchData.awayTeam, "away", matchData.startTime);
            homeHistoricalFormAvailable = homeFeatures !== null;
            awayHistoricalFormAvailable = awayFeatures !== null;
            homePerformanceAdjustment = teamFeatureRatingAdjustment(homeFeatures);
            awayPerformanceAdjustment = teamFeatureRatingAdjustment(awayFeatures);
            homeRestDays = homeFeatures?.restDays;
            awayRestDays = awayFeatures?.restDays;
            homeMatchesLast7Days = homeFeatures?.matchesLast7Days;
            awayMatchesLast7Days = awayFeatures?.matchesLast7Days;
            const shrinkVenueRate = (average: number, count: number, prior: number) =>
              (average * count + prior * 5) / (count + 5);
            homeVenueGoalsFor10 = homeFeatures?.venueMatchesUsed
              ? shrinkVenueRate(homeFeatures.venueGoalsFor10, homeFeatures.venueMatchesUsed, 1.45) : undefined;
            homeVenueGoalsAgainst10 = homeFeatures?.venueMatchesUsed
              ? shrinkVenueRate(homeFeatures.venueGoalsAgainst10, homeFeatures.venueMatchesUsed, 1.15) : undefined;
            awayVenueGoalsFor10 = awayFeatures?.venueMatchesUsed
              ? shrinkVenueRate(awayFeatures.venueGoalsFor10, awayFeatures.venueMatchesUsed, 1.15) : undefined;
            awayVenueGoalsAgainst10 = awayFeatures?.venueMatchesUsed
              ? shrinkVenueRate(awayFeatures.venueGoalsAgainst10, awayFeatures.venueMatchesUsed, 1.45) : undefined;
          } catch (historyError) {
            console.warn("Neon contextual history unavailable; trying the preserved D1 fixture archive", String(historyError));
            if (matchData.sport === "football") {
              try {
                const rows = await env.DB.prepare(
                  "SELECT sport,home_team,away_team,home_score,away_score,starts_at FROM m_sports_training_fixtures " +
                  "WHERE sport='football' AND starts_at < ? AND (home_team COLLATE NOCASE IN (?,?) OR away_team COLLATE NOCASE IN (?,?)) " +
                  "ORDER BY starts_at DESC LIMIT 1200"
                ).bind(matchData.startTime, matchData.homeTeam, matchData.awayTeam, matchData.homeTeam, matchData.awayTeam).all<HistoricalTeamMatch>();
                const history = rows.results ?? [];
                footballBoostingHistory = history;
                const index = buildTeamMatchFeatureIndex(history);
                const homeFeatures = deriveTeamMatchFeaturesFromIndex(index, matchData.homeTeam, "home", matchData.startTime);
                const awayFeatures = deriveTeamMatchFeaturesFromIndex(index, matchData.awayTeam, "away", matchData.startTime);
                homeHistoricalFormAvailable = homeFeatures !== null;
                awayHistoricalFormAvailable = awayFeatures !== null;
                homePerformanceAdjustment = teamFeatureRatingAdjustment(homeFeatures);
                awayPerformanceAdjustment = teamFeatureRatingAdjustment(awayFeatures);
                homeRestDays = homeFeatures?.restDays;
                awayRestDays = awayFeatures?.restDays;
                homeMatchesLast7Days = homeFeatures?.matchesLast7Days;
                awayMatchesLast7Days = awayFeatures?.matchesLast7Days;
                const shrink = (average: number, count: number, prior: number) => (average * count + prior * 5) / (count + 5);
                homeVenueGoalsFor10 = homeFeatures?.venueMatchesUsed ? shrink(homeFeatures.venueGoalsFor10, homeFeatures.venueMatchesUsed, 1.45) : undefined;
                homeVenueGoalsAgainst10 = homeFeatures?.venueMatchesUsed ? shrink(homeFeatures.venueGoalsAgainst10, homeFeatures.venueMatchesUsed, 1.15) : undefined;
                awayVenueGoalsFor10 = awayFeatures?.venueMatchesUsed ? shrink(awayFeatures.venueGoalsFor10, awayFeatures.venueMatchesUsed, 1.15) : undefined;
                awayVenueGoalsAgainst10 = awayFeatures?.venueMatchesUsed ? shrink(awayFeatures.venueGoalsAgainst10, awayFeatures.venueMatchesUsed, 1.45) : undefined;
              } catch (d1HistoryError) {
                if (isD1DailyReadLimitError(d1HistoryError)) await pauseD1ForDailyReadQuota(env, d1HistoryError);
                console.warn("D1 contextual football history fallback unavailable", String(d1HistoryError));
              }
            }
          }
        }
        const activeFootballModelVersion = matchData.sport === "football"
          ? await loadActiveFootballModelVersion(env) : undefined;
        const footballArtifact = matchData.sport === "football" ? await loadFootballBoostingArtifact(env) : null;
        const boostingProbabilities = matchData.sport === "football"
          ? footballBoostingProbabilities(footballArtifact, footballBoostingHistory, matchData.homeTeam, matchData.awayTeam,
              matchData.startTime, homeRating?.rating, awayRating?.rating, homeRating?.matches, awayRating?.matches)
          : null;
        const validationContext = await loadSportPredictionValidation(env, matchData.sport);
        const prediction = buildPrediction({
          ...validationContext,
          football_model_version: activeFootballModelVersion,
          football_boosting_probabilities: boostingProbabilities,
          sport: matchData.sport, status: matchData.status, home_team: matchData.homeTeam, away_team: matchData.awayTeam,
          date: matchData.startTime, home_form: matchData.homeRecentForm, away_form: matchData.awayRecentForm,
          home_elo_rating: homeRating?.rating, away_elo_rating: awayRating?.rating,
          home_elo_matches: homeRating?.matches, away_elo_matches: awayRating?.matches,
          home_performance_adjustment: homePerformanceAdjustment, away_performance_adjustment: awayPerformanceAdjustment,
          home_rest_days: matchData.sport === "football" ? homeRestDays : undefined,
          away_rest_days: matchData.sport === "football" ? awayRestDays : undefined,
          home_matches_last_7_days: matchData.sport === "football" ? homeMatchesLast7Days : undefined,
          away_matches_last_7_days: matchData.sport === "football" ? awayMatchesLast7Days : undefined,
          home_venue_goals_for_10: homeVenueGoalsFor10, home_venue_goals_against_10: homeVenueGoalsAgainst10,
          away_venue_goals_for_10: awayVenueGoalsFor10, away_venue_goals_against_10: awayVenueGoalsAgainst10,
          home_historical_form_available: homeHistoricalFormAvailable, away_historical_form_available: awayHistoricalFormAvailable
        }, matchData.sport);
        const live = isLiveMatch({status:matchData.status});
        const finished = isFinishedMatch({status:matchData.status});
        const answer = live
          ? "### Analyse " + modelProfile.name + " · Données du direct\n\n**" + matchData.homeTeam + " – " + matchData.awayTeam + "**\n\nScore observé : " + (matchData.score || "non communiqué") + ". Statut : " + (matchData.status || "en cours") + ".\n\nLe moteur ne transforme pas un score en direct en pronostic pré-match. Les indices de force historiques restent disponibles comme variables complémentaires, mais aucune probabilité de résultat en cours n'est inventée."
          : prediction
            ? "### Analyse " + modelProfile.name + " · " + prediction.engine + "\n\n**" + matchData.homeTeam + " – " + matchData.awayTeam + "** · " + (matchData.competition || matchData.sport) + "\n\n**Données du modèle :** " + (homeRating && awayRating ? "indice de force domicile " + homeRating.rating.toFixed(1) + " (" + homeRating.matches + " matchs), extérieur " + awayRating.rating.toFixed(1) + " (" + awayRating.matches + " matchs), utilisé comme variable complémentaire." : "Forme récente : " + (matchData.homeRecentForm || "non fournie") + " contre " + (matchData.awayRecentForm || "non fournie") + ".") + "\n\n**Estimation indicative :** domicile " + prediction.home + " %" + (prediction.draw === null ? "" : " · nul " + prediction.draw + " %") + " · extérieur " + prediction.away + " %.\n\n**Lecture :** " + prediction.label + ". Fiabilité des données : " + prediction.confidence + ".\n\n" + prediction.explanation + "\n\nCes probabilités sont des estimations expérimentales, non calibrées et sans garantie."
            : "### Analyse " + modelProfile.name + " · Données insuffisantes\n\n**" + matchData.homeTeam + " – " + matchData.awayTeam + "**\n\nLe modèle n'a pas encore assez d'historique vérifié ou sa validation active est indisponible. Aucun pronostic chiffré n'est affiché pour éviter une estimation artificielle.";
        return Response.json({ answer, prediction }, { headers: JSON_HEADERS });
      } catch {
        return Response.json({ error: "M Sports est momentanément indisponible. Réessaie dans quelques instants." }, { status: 503, headers: JSON_HEADERS });
      }
    }

    const detailRoutes: Record<string, { endpoint: string; cacheSeconds: number; needs: "slug" | "id" }> = {
      "/api/standings": { endpoint: "standings", cacheSeconds: 1800, needs: "slug" },
      "/api/topscorers": { endpoint: "topscorers", cacheSeconds: 1800, needs: "slug" },
      "/api/team": { endpoint: "team", cacheSeconds: 900, needs: "slug" },
      "/api/player": { endpoint: "player", cacheSeconds: 3600, needs: "slug" },
      "/api/match": { endpoint: "match", cacheSeconds: 60, needs: "id" }
    };
    const detail = detailRoutes[url.pathname];
    if (detail) {
      const sport = (url.searchParams.get("sport") || "football").toLowerCase();
      const identifier = (url.searchParams.get(detail.needs) || "").trim().toLowerCase();
      if (!MATCH_DETAIL_SPORTS.has(sport)) {
        return Response.json({ error: "Les statistiques détaillées ne sont pas encore disponibles pour cette discipline." }, { status: 400, headers: JSON_HEADERS });
      }
      if (!/^[a-z0-9-]{2,80}$/.test(identifier)) {
        return Response.json({ error: "Identifiant de compétition, équipe, joueur ou match invalide." }, { status: 400, headers: JSON_HEADERS });
      }
      const stat = url.searchParams.get("stat") === "assists" ? "assists" : "goals";
      const requestedLimit = Number(url.searchParams.get("limit") || 20);
      const limit = Number.isFinite(requestedLimit) ? Math.min(50, Math.max(1, Math.floor(requestedLimit))) : 20;
      const requestedLeague = (url.searchParams.get("league") || "").trim().toLowerCase();
      const requestedProviderInput = (url.searchParams.get("provider") || "").trim().toLowerCase();
      const requestedProvider = (internalProviderRef(requestedProviderInput) || requestedProviderInput).toUpperCase();
      const detailCacheKey = "sportdetail:v3:" + requestedProvider + ":" + detail.endpoint + ":" + sport + ":" + identifier + (detail.endpoint === "topscorers" ? ":" + stat + ":" + limit : detail.endpoint === "team" ? ":" + limit : detail.endpoint === "match" ? ":" + requestedLeague : "");
      const staleDetailCacheKey = detailCacheKey + ":last-success";
      try {
        const cached = await env.CACHE.get(detailCacheKey);
        if (cached) return new Response(cached, { headers: JSON_HEADERS });

        if (detail.endpoint === "match" && requestedProvider.includes("API-SPORTS") && sport === "football") {
          if (!env.API_SPORTS_KEY || !/^[0-9]{1,12}$/.test(identifier)) {
            return Response.json({ eventId: identifier, statistics: [], events: [], notice: "Les statistiques de cette rencontre ne sont pas disponibles." }, { headers: JSON_HEADERS });
          }
          const headers = { "x-apisports-key": env.API_SPORTS_KEY, Accept: "application/json" };
          const fixtureUrl = "https://v3.football.api-sports.io/fixtures?id=" + encodeURIComponent(identifier);
          const statisticsUrl = "https://v3.football.api-sports.io/fixtures/statistics?fixture=" + encodeURIComponent(identifier);
          const eventsUrl = "https://v3.football.api-sports.io/fixtures/events?fixture=" + encodeURIComponent(identifier);
          const [fixtureResponse, statisticsResponse, eventsResponse] = await Promise.all([
            fetchWithTimeout(fixtureUrl, { headers }, 8000),
            fetchWithTimeout(statisticsUrl, { headers }, 8000),
            fetchWithTimeout(eventsUrl, { headers }, 8000)
          ]);
          if (!fixtureResponse.ok) throw new Error("API-SPORTS fixture HTTP " + fixtureResponse.status);
          const fixturePayload = await fixtureResponse.json() as { response?: Array<Record<string, unknown>> };
          const statisticsPayload: { response?: Array<Record<string, unknown>> } = statisticsResponse.ok ? await statisticsResponse.json() as { response?: Array<Record<string, unknown>> } : {};
          const eventsPayload: { response?: Array<Record<string, unknown>> } = eventsResponse.ok ? await eventsResponse.json() as { response?: Array<Record<string, unknown>> } : {};
          const fixture = fixturePayload.response?.[0] ?? {};
          const teams = fixture.teams && typeof fixture.teams === "object" ? fixture.teams as Record<string, unknown> : {};
          const home = teams.home && typeof teams.home === "object" ? teams.home as Record<string, unknown> : {};
          const away = teams.away && typeof teams.away === "object" ? teams.away as Record<string, unknown> : {};
          const statisticsRaw = Array.isArray(statisticsPayload.response) ? statisticsPayload.response : [];
          const statMap = new Map<string, { home: string | null; away: string | null }>();
          for (const teamStats of statisticsRaw) {
            const team = teamStats.team && typeof teamStats.team === "object" ? teamStats.team as Record<string, unknown> : {};
            const isHome = String(team.id ?? team.name ?? "") === String(home.id ?? home.name ?? "");
            const values = Array.isArray(teamStats.statistics) ? teamStats.statistics as Array<Record<string, unknown>> : [];
            for (const stat of values) {
              const name = String(stat.type ?? stat.name ?? "").trim();
              if (!name) continue;
              const row = statMap.get(name) ?? { home: null, away: null };
              if (isHome) row.home = stat.value == null ? null : String(stat.value);
              else row.away = stat.value == null ? null : String(stat.value);
              statMap.set(name, row);
            }
          }
          const statistics = [...statMap.entries()].map(([name, values]) => ({ name, home: values.home, away: values.away }));
          const events = Array.isArray(eventsPayload.response) ? eventsPayload.response : [];
          const fixtureInfo = fixture.fixture && typeof fixture.fixture === "object" ? fixture.fixture as Record<string, unknown> : {};
          const body = JSON.stringify({
            eventId: identifier, statistics, events,
            header: { home: home.name ?? null, away: away.name ?? null, status: fixtureInfo.status ?? null, date: fixtureInfo.date ?? null },
            notice: statistics.length || events.length ? null : "La rencontre est reconnue, mais le fournisseur n'a pas encore publié de statistiques ni d'événements pour cet instant.",
            updatedAt: new Date().toISOString()
          });
          await Promise.all([cachePut(env, detailCacheKey, body, { expirationTtl: 45 }), cachePut(env, staleDetailCacheKey, body, { expirationTtl: 7 * 86400 })]).catch(() => undefined);
          return new Response(body, { headers: JSON_HEADERS });
        }

        if (detail.endpoint === "match" && requestedProvider.includes("API-SPORTS") && API_SPORTS_GAMES[sport]) {
          if (!env.API_SPORTS_KEY || !/^[0-9]{1,12}$/.test(identifier)) {
            return Response.json({ eventId: identifier, statistics: [], events: [], notice: "Les statistiques de cette rencontre ne sont pas disponibles." }, { headers: JSON_HEADERS });
          }
          const base = API_SPORTS_GAMES[sport];
          const headers = { "x-apisports-key": env.API_SPORTS_KEY, Accept: "application/json" };
          const gameUrl = base + "/games?id=" + encodeURIComponent(identifier);
          const gameResponse = await fetchWithTimeout(gameUrl, { headers });
          if (!gameResponse.ok) throw new Error("API-SPORTS " + sport + " game HTTP " + gameResponse.status);
          const gamePayload = await gameResponse.json() as { response?: Array<Record<string, unknown>> };
          const game = gamePayload.response?.[0] ?? {};
          const teams = game.teams && typeof game.teams === "object" ? game.teams as Record<string, unknown> : {};
          const home = teams.home && typeof teams.home === "object" ? teams.home as Record<string, unknown> : {};
          const away = teams.away && typeof teams.away === "object" ? teams.away as Record<string, unknown> : {};
          let statistics: Array<{ name: string; home: string | null; away: string | null }> = [];
          let events: Array<Record<string, unknown>> = [];
          if (sport === "basketball") {
            const statsResponse = await fetchWithTimeout(base + "/games/statistics/teams?id=" + encodeURIComponent(identifier), { headers });
            if (statsResponse.ok) {
              const statsPayload = await statsResponse.json() as { response?: Array<Record<string, unknown>> };
              const map = new Map<string, { home: string | null; away: string | null }>();
              for (const row of statsPayload.response ?? []) {
                const team = row.team && typeof row.team === "object" ? row.team as Record<string, unknown> : {};
                const isHome = String(team.id ?? team.name ?? "") === String(home.id ?? home.name ?? "");
                // API-Basketball returns game/team metadata alongside top-level
                // metric groups (field_goals, rebounds, assists...), not a
                // nested "statistics" object.
                const raw = row.statistics && typeof row.statistics === "object" ? row.statistics as Record<string, unknown> : row;
                for (const [key, rawValue] of Object.entries(raw)) {
                  if (key === "game" || key === "team") continue;
                  const values = rawValue && typeof rawValue === "object"
                    ? Object.entries(rawValue as Record<string, unknown>).map(([subKey, subValue]) => [key + " " + subKey, subValue] as const)
                    : [[key, rawValue] as const];
                  for (const [label, value] of values) {
                    const pair = map.get(label) ?? { home: null, away: null };
                    if (isHome) pair.home = value == null ? null : String(value);
                    else pair.away = value == null ? null : String(value);
                    map.set(label, pair);
                  }
                }
              }
              statistics = [...map.entries()].map(([name, values]) => ({ name, ...values }));
            }
          } else if (sport === "hockey") {
            const eventsResponse = await fetchWithTimeout(base + "/games/events?game=" + encodeURIComponent(identifier), { headers });
            if (eventsResponse.ok) {
              const eventsPayload = await eventsResponse.json() as { response?: Array<Record<string, unknown>> };
              events = eventsPayload.response ?? [];
            }
          }
          const body = JSON.stringify({
            eventId: identifier, statistics, events,
            header: { home: home.name ?? null, away: away.name ?? null, status: game.status ?? null },
            notice: statistics.length || events.length ? null : "La rencontre est reconnue, mais cette API ne fournit pas encore de statistiques détaillées disponibles pour cette discipline ou cet événement.",
            updatedAt: new Date().toISOString()
          });
          await cachePut(env, detailCacheKey, body, { expirationTtl: 45 }).catch(() => undefined);
          return new Response(body, { headers: JSON_HEADERS });
        }

        // ESPN scoreboard fixtures carry ESPN event IDs, not SportScore IDs.
        // When the originating league is supplied, resolve those IDs through
        // ESPN's public summary endpoint first and normalize the boxscore for UI.
        if (detail.endpoint === "match" && requestedLeague && ESPN_FEEDS[sport]) {
          const mapping = ESPN_FEEDS[sport];
          const allowedLeagues = Array.isArray(mapping.league) ? mapping.league : [mapping.league];
          if (allowedLeagues.includes(requestedLeague)) {
            const espnUrl = "https://site.api.espn.com/apis/site/v2/sports/" + mapping.sport + "/" + requestedLeague + "/summary?event=" + encodeURIComponent(identifier);
            const espnResponse = await fetchWithTimeout(espnUrl, { headers: { Accept: "application/json" } }, 7000);
            if (espnResponse.ok) {
              const summary = await espnResponse.json() as Record<string, unknown>;
              const boxscore = summary.boxscore && typeof summary.boxscore === "object" ? summary.boxscore as Record<string, unknown> : {};
              const teamRows = Array.isArray(boxscore.teams) ? boxscore.teams as Array<Record<string, unknown>> : [];
              const homeStats = new Map<string, string>();
              const awayStats = new Map<string, string>();
              for (const teamRow of teamRows) {
                const team = teamRow.team && typeof teamRow.team === "object" ? teamRow.team as Record<string, unknown> : {};
                const side = String(team.homeAway ?? teamRow.homeAway ?? "").toLowerCase();
                const target = side === "home" ? homeStats : side === "away" ? awayStats : null;
                if (!target) continue;
                const stats = Array.isArray(teamRow.statistics) ? teamRow.statistics as Array<Record<string, unknown>> : [];
                for (const statRow of stats) {
                  const name = String(statRow.name ?? statRow.label ?? statRow.abbreviation ?? "").trim();
                  const value = statRow.displayValue ?? statRow.value ?? statRow.display ?? null;
                  if (name && value !== null && value !== undefined) target.set(name, String(value));
                }
              }
              const labels = new Set([...homeStats.keys(), ...awayStats.keys()]);
              const statistics = [...labels].map((name) => ({ name, home: homeStats.get(name) ?? null, away: awayStats.get(name) ?? null }));
              const events = [
                ...(Array.isArray(summary.keyEvents) ? summary.keyEvents : []),
                ...(Array.isArray(summary.commentary) ? summary.commentary : [])
              ];
              if (statistics.length || events.length) {
                const body = JSON.stringify({ eventId: identifier, statistics, events, boxscore, header: summary.header ?? null, updatedAt: new Date().toISOString() });
                await Promise.all([cachePut(env, detailCacheKey, body, { expirationTtl: detail.cacheSeconds }), cachePut(env, staleDetailCacheKey, body, { expirationTtl: 7 * 86400 })]).catch(() => undefined);
                return new Response(body, { headers: JSON_HEADERS });
              }
            }
          }
        }

        const upstreamUrl = new URL("https://sportscore.com/api/widget/" + detail.endpoint + "/");
        upstreamUrl.searchParams.set("sport", sport);
        upstreamUrl.searchParams.set(detail.needs, identifier);
        upstreamUrl.searchParams.set("src", "myteck-sport");
        if (detail.endpoint === "topscorers") {
          upstreamUrl.searchParams.set("stat", stat);
          upstreamUrl.searchParams.set("limit", String(limit));
        }
        if (detail.endpoint === "team") upstreamUrl.searchParams.set("limit", String(Math.min(30, limit)));
        const upstream = await fetchWithTimeout(upstreamUrl.toString(), { headers: { Accept: "application/json" } }, 7000);
        if (!upstream.ok) throw new Error("SportScore HTTP " + upstream.status);
        const upstreamBody = await upstream.json() as Record<string, unknown>;
        delete upstreamBody.provider;
        delete upstreamBody.providers;
        delete upstreamBody.source;
        delete upstreamBody.sources;
        delete upstreamBody.attribution;
        const body = JSON.stringify(upstreamBody);
        await cachePut(env, detailCacheKey, body, { expirationTtl: detail.cacheSeconds }).catch(() => undefined);
        return new Response(body, { headers: JSON_HEADERS });
      } catch (error) {
        console.warn("Sports detail provider unavailable", detail.endpoint, sport, String(error));
        const stale = await env.CACHE.get(staleDetailCacheKey).catch(() => null);
        if (stale) return new Response(stale, { headers: { ...JSON_HEADERS, "X-M-Sports-Data": "stale-fallback" } });
        return Response.json({ error: "Les données détaillées sont momentanément indisponibles pour cette rencontre." }, { status: 502, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/api/push/public-key" && request.method === "GET") {
      if (!env.VAPID_PUBLIC_KEY) return Response.json({ error: "Notifications push non configurées." }, { status: 503, headers: JSON_HEADERS });
      return Response.json({ publicKey: env.VAPID_PUBLIC_KEY }, { headers: JSON_HEADERS });
    }

    if (url.pathname === "/api/push/subscribe" && request.method === "POST") {
      try {
        const subscription = await request.json() as WebPushSubscription;
        if (!subscription?.endpoint?.startsWith("https://") || !subscription.keys?.p256dh || !subscription.keys?.auth) {
          return Response.json({ error: "Abonnement push invalide." }, { status: 400, headers: JSON_HEADERS });
        }
        const serialized = JSON.stringify(subscription);
        let savedInNeon = false;
        if (env.NEON_DATABASE_URL) {
          try {
            const sql = neon(env.NEON_DATABASE_URL);
            await sql`INSERT INTO push_subscriptions (endpoint, subscription_json, last_seen_at)
              VALUES (${subscription.endpoint}, ${serialized}, CURRENT_TIMESTAMP::text)
              ON CONFLICT (endpoint) DO UPDATE SET subscription_json = EXCLUDED.subscription_json, last_seen_at = CURRENT_TIMESTAMP::text`;
            savedInNeon = true;
          } catch (neonError) {
            console.error("Neon push subscription write failed; trying D1", String(neonError));
          }
        }
        // Keep D1 as a secondary mirror/fallback. Push delivery itself reads
        // Neon first, so D1's daily row-read limit cannot block notifications.
        try {
          await env.DB.prepare("INSERT INTO push_subscriptions (endpoint, subscription_json, last_seen_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(endpoint) DO UPDATE SET subscription_json = excluded.subscription_json, last_seen_at = CURRENT_TIMESTAMP")
            .bind(subscription.endpoint, serialized).run();
        } catch (d1Error) {
          if (!savedInNeon) throw d1Error;
          console.warn("Push subscription D1 mirror deferred; Neon is authoritative", String(d1Error));
        }
        return Response.json({ ok: true }, { headers: JSON_HEADERS });
      } catch {
        return Response.json({ error: "Impossible d'enregistrer cet appareil." }, { status: 400, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/api/push/test" && request.method === "POST") {
      try {
        const email = await authenticatedEmail(request, env);
        if (!email) return Response.json({ error: "Connecte-toi pour tester les notifications de cet appareil." }, { status: 401, headers: JSON_HEADERS });
        const delivery = await sendSportPush(env, {
          id: "push-test-" + crypto.randomUUID(),
          title: "MYTECK SPORT",
          message: "Les notifications système sont bien reliées à cet appareil.",
          href: "/#scores"
        });
        if (delivery.sent < 1) return Response.json({ error: "Le serveur n’a pas réussi à transmettre le test au service de notifications.", delivery }, { status: 502, headers: JSON_HEADERS });
        return Response.json({ ok: true, sent: delivery.sent, failed: delivery.failed }, { headers: JSON_HEADERS });
      } catch {
        return Response.json({ error: "Le test de notification distante a échoué." }, { status: 500, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/api/push/unsubscribe" && request.method === "POST") {
      try {
        const body = await request.json() as { endpoint?: string };
        if (!body.endpoint?.startsWith("https://")) return Response.json({ error: "Abonnement invalide." }, { status: 400, headers: JSON_HEADERS });
        let deletedInNeon = false;
        if (env.NEON_DATABASE_URL) {
          try {
            const sql = neon(env.NEON_DATABASE_URL);
            await sql`DELETE FROM push_subscriptions WHERE endpoint = ${body.endpoint}`;
            deletedInNeon = true;
          } catch (neonError) {
            console.error("Neon push subscription deletion failed; trying D1", String(neonError));
          }
        }
        try {
          await env.DB.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").bind(body.endpoint).run();
        } catch (d1Error) {
          if (!deletedInNeon) throw d1Error;
          console.warn("Push subscription D1 deletion mirror deferred", String(d1Error));
        }
        return Response.json({ ok: true }, { headers: JSON_HEADERS });
      } catch {
        return Response.json({ error: "Impossible de désactiver cet appareil." }, { status: 400, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/api/picks/competitions" && request.method === "GET") {
      const sport = (url.searchParams.get("sport") || "football").toLowerCase();
      // Shared competition directory for statistics, fixtures and predictions.
      // Registered competitions remain visible even when a sport has no prediction model.
      // The competition directory changes only when fixture/provider data changes.
      // Reuse the shared edge cache across page refreshes instead of re-running
      // the aggregate JOIN against D1 on every visit.
      const cacheKey = "m-sports:competition-directory:v2:" + sport;
      let cached: string | null = null;
      // KV is an optimization only: if it is unavailable, continue to D1.
      try { cached = await env.CACHE.get(cacheKey); }
      catch (cacheError) { console.warn("Competition directory cache unavailable; falling back to D1", sport, cacheError); }
      if (cached) return new Response(cached, { headers: JSON_HEADERS });
      try {
        let competitionRows: Array<{id:string;name:string;country:string|null;fixture_count:number}> = [];
        if (env.NEON_DATABASE_URL) {
          try {
            const sql = neon(env.NEON_DATABASE_URL);
            competitionRows = await sql`SELECT c.id, c.name, c.country, COUNT(f.id)::integer AS fixture_count
              FROM competitions c LEFT JOIN fixtures f ON f.competition_id = c.id AND f.sport_id = c.sport_id
              WHERE c.sport_id = ${sport} GROUP BY c.id, c.name, c.country
              ORDER BY CASE WHEN COUNT(f.id) > 0 THEN 0 ELSE 1 END, c.name LIMIT 1000` as typeof competitionRows;
          } catch (error) {
            if (!isTransientDatabaseFailure(error)) throw error;
            console.warn("Neon competition directory unavailable; using D1 fallback", sport, String(error));
          }
        }
        let legacyCompetitions: Array<{id:string;name:string;country:string|null;fixture_count:number}> = [];
        if (await isD1DailyQuotaPaused(env)) {
          console.warn("D1 competition directory read paused until quota reset", sport);
        } else try {
          const legacy = await env.DB.prepare("SELECT c.id, c.name, c.country, COUNT(f.id) AS fixture_count FROM competitions c LEFT JOIN fixtures f ON f.competition_id = c.id AND f.sport_id = c.sport_id WHERE c.sport_id = ? GROUP BY c.id, c.name, c.country ORDER BY CASE WHEN COUNT(f.id) > 0 THEN 0 ELSE 1 END, c.name LIMIT 1000").bind(sport).all<{id:string;name:string;country:string|null;fixture_count:number}>();
          legacyCompetitions = legacy.results ?? [];
        } catch (error) {
          if (await pauseD1ForDailyReadQuota(env, error)) {
            console.warn("D1 competition mirror skipped until quota reset", sport);
          } else if (!competitionRows.length) {
            throw error;
          } else {
            console.warn("D1 competition directory unavailable; serving verified Neon rows", sport, String(error));
          }
        }
        // Keep D1-only competitions visible until row-level reconciliation is complete.
        const mergedCompetitions = new Map(legacyCompetitions.map(row => [row.id, row]));
        for (const row of competitionRows) mergedCompetitions.set(row.id, row);
        competitionRows = [...mergedCompetitions.values()].sort((left,right)=>left.name.localeCompare(right.name));
        competitionRows = mergeFeaturedFootballCompetitions(sport, competitionRows);
        const competitions = competitionRows.map(row => ({ id: row.id, name: row.name, country: row.country, fixtureCount: Number(row.fixture_count) }));
        const body = JSON.stringify({ sport, competitions, updatedAt: new Date().toISOString(), notice: competitions.length ? null : "Aucune compétition n'est encore enregistrée pour ce sport." });
        await cachePut(env, cacheKey, body, { expirationTtl: 900 }).catch(() => undefined);
        return new Response(body, { headers: JSON_HEADERS });
      } catch (error) {
        console.error("Competition directory unavailable", sport, error);
        if (sport === "football") {
          const competitions = mergeFeaturedFootballCompetitions("football", []).map(row => ({ id: row.id, name: row.name, country: row.country, fixtureCount: 0 }));
          return Response.json({ sport, competitions, updatedAt: new Date().toISOString(), notice: "Catalogue international disponible ; les rencontres sont actualisées dès publication des calendriers." }, { headers: JSON_HEADERS });
        }
        return Response.json({ error: "La liste des compétitions est momentanément indisponible.", competitions: [] }, { status: 503, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/api/picks" && request.method === "GET") {
      const sport=(url.searchParams.get("sport")||"football").toLowerCase();
      const leagueRaw=url.searchParams.get("league")||"all";
      const league=leagueRaw.toLowerCase();
      const supported=new Set(Object.keys(SPORT_MODEL_REGISTRY));
      if(!supported.has(sport)||!SPORTS[sport])return Response.json({error:"Cette discipline n'est pas encore couverte par le moteur de pronostics."},{status:400,headers:JSON_HEADERS});
      const forceRefresh = url.searchParams.get("refresh") === "1";
      const localDateParts = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Douala", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
      const localScheduleDate = localDateParts.find(part => part.type === "year")!.value + "-" + localDateParts.find(part => part.type === "month")!.value + "-" + localDateParts.find(part => part.type === "day")!.value;
      if ((sport === "football" || sport === "basketball") && !(await isD1DailyQuotaPaused(env))) {
        const attemptKey = "m-sports:fixtures:sync-attempt:" + sport + ":" + localScheduleDate;
        const lockKey = attemptKey + ":lock";
        let attempted = await env.CACHE.get(attemptKey).catch(() => null);
        let locked = await env.CACHE.get(lockKey).catch(() => null);
        const anotherSyncWasRunning = Boolean(locked);
        // Never read the fixture tables in the middle of a scheduler write.
        // Wait briefly for that write to finish, then read the new attempt marker.
        if (locked) {
          const waitUntil = Date.now() + 10500;
          while (locked && Date.now() < waitUntil) {
            await new Promise(resolve => setTimeout(resolve, 250));
            locked = await env.CACHE.get(lockKey).catch(() => null);
          }
          if (!locked) attempted = await env.CACHE.get(attemptKey).catch(() => attempted);
        }
        const attemptedAt = attempted ? Date.parse(attempted) : Number.NaN;
        const attemptIsFresh = Number.isFinite(attemptedAt) && Date.now() - attemptedAt < 90000;
        if (!locked && ((forceRefresh && !anotherSyncWasRunning) || !attemptIsFresh)) {
          await cachePut(env, lockKey, "1", { expirationTtl: 90 }).catch(() => undefined);
          try { await syncScheduledFixtures(env, [sport], forceRefresh); }
          catch (syncError) { console.warn("On-demand fixture sync deferred; using stored schedule", sport, String(syncError)); }
          finally { await env.CACHE.delete(lockKey).catch(() => undefined); }
        }
      }
      const fixtureVersion = await env.CACHE.get("m-sports:fixtures-version:" + sport).catch(() => null) || "initial";
      const activeFootballModelVersion = sport === "football"
        ? await loadActiveFootballModelVersion(env)
        : getSportModelProfile(sport)?.version || "unknown";
      // A model promotion must never keep serving predictions from the prior model.
      const cacheKey="m-sports:picks:v12:"+sport+":"+encodeURIComponent(activeFootballModelVersion)+":"+encodeURIComponent(leagueRaw)+":"+fixtureVersion;
      const staleCacheKey="m-sports:picks:last-success:v3:"+sport+":"+encodeURIComponent(activeFootballModelVersion)+":"+encodeURIComponent(leagueRaw);
      try{
        const cached=await env.CACHE.get(cacheKey);if(cached&&!forceRefresh)return new Response(cached,{headers:JSON_HEADERS});
        if (env.NEON_DATABASE_URL && !(await isD1DailyQuotaPaused(env))) {
          try {
            const replay = await replayPendingSportsJournal(env.NEON_DATABASE_URL, env.DB as unknown as D1FailoverDatabase, 100);
            if (replay.applied || replay.conflicts) console.log("M Sports fallback journal replay", replay);
          } catch (replayError) {
            if (!isTransientDatabaseFailure(replayError)) console.error("M Sports fallback journal replay paused", String(replayError));
            else console.warn("M Sports fallback journal replay will retry", String(replayError));
          }
        }
        const fixtureQuery = "SELECT f.id,f.competition_id AS competition_id,f.sport_id AS sport,f.starts_at AS start_time,f.status,f.provider,f.provider_fixture_id AS providerFixtureId,h.name AS home_team,a.name AS away_team,c.name AS competition FROM fixtures f JOIN teams h ON h.id=f.home_team_id JOIN teams a ON a.id=f.away_team_id LEFT JOIN competitions c ON c.id=f.competition_id WHERE f.sport_id=? AND f.starts_at>? AND f.home_score IS NULL AND f.away_score IS NULL AND lower(trim(f.status)) NOT IN ('ft','aet','pen','finished','full time','final','ended','complete','completed','cancelled','canceled','postponed','abandoned') ORDER BY f.starts_at ASC LIMIT 500";
        const fixtureNow = new Date().toISOString();
        let fixtureRows: Array<{id:string;competition_id:string|null;sport:string;start_time:string;status:string;provider:string;providerFixtureId:string|null;home_team:string;away_team:string;competition:string}> = [];
        if (env.NEON_DATABASE_URL) {
          try {
            const sql = neon(env.NEON_DATABASE_URL);
            fixtureRows = await sql`SELECT f.id, f.competition_id, f.sport_id AS sport, f.starts_at AS start_time,
              f.status, f.provider, f.provider_fixture_id AS "providerFixtureId", h.name AS home_team,
              a.name AS away_team, c.name AS competition
              FROM fixtures f JOIN teams h ON h.id=f.home_team_id JOIN teams a ON a.id=f.away_team_id
              LEFT JOIN competitions c ON c.id=f.competition_id
              WHERE f.sport_id=${sport} AND f.starts_at>${fixtureNow} AND f.home_score IS NULL AND f.away_score IS NULL
              AND lower(trim(f.status)) NOT IN ('ft','aet','pen','finished','full time','final','ended','complete','completed','cancelled','canceled','postponed','abandoned')
              ORDER BY f.starts_at ASC LIMIT 500` as typeof fixtureRows;
          } catch (error) {
            if (!isTransientDatabaseFailure(error)) throw error;
            console.warn("Neon fixture catalogue unavailable; using D1 fallback", sport, String(error));
          }
        }
        let legacyFixtures: Array<typeof fixtureRows[number]> = [];
        if (!(await isD1DailyQuotaPaused(env))) {
          try {
            const legacy = await env.DB.prepare(fixtureQuery).bind(sport,fixtureNow).all<typeof fixtureRows[number]>();
            legacyFixtures = legacy.results ?? [];
          } catch (error) {
            if (!fixtureRows.length && !isD1DailyReadLimitError(error)) throw error;
            if (isD1DailyReadLimitError(error)) await pauseD1ForDailyReadQuota(env, error);
            console.warn("D1 fixture catalogue unavailable; serving verified Neon rows", sport, String(error));
          }
        }
        // Union by stable fixture ID, then merge cross-provider duplicates by teams and local match date.
         const mergedFixtures = new Map(legacyFixtures.map(row => [row.id, row]));
         for (const row of fixtureRows) mergedFixtures.set(row.id, row);
         const providerPriority = (provider: string) => /OddsPapi/i.test(provider) ? 0 : /API[- ]?SPORTS/i.test(provider) ? 1 : /ESPN/i.test(provider) ? 2 : 3;
         const competitionPriority = (fixture: typeof fixtureRows[number]) => {
           const competition = normalizeOddsName(fixture.competition || "");
           const teams = normalizeOddsName(fixture.home_team + " " + fixture.away_team);
           const label = competition + " " + teams;
           if (/\b(srl|virtual|simulated|simulation|esoccer|efootball)\b/.test(label)) return 5;
           if (/\b(reserve|reserves|youth|u 17|u 18|u 19|u 20|u 21|u 23)\b/.test(label)) return 4;
           if (/premier league|la liga|serie a|bundesliga|ligue 1|carabao|fa cup|copa del rey|champions league|europa league|nba|euroleague|euro cup|wnba|nca a|world cup|africa cup|copa america/.test(competition)) return 0;
           return 1;
         };
         const uniqueFixtures = new Map<string, typeof fixtureRows[number]>();
         const providerOrdered = [...mergedFixtures.values()].sort((left,right)=>providerPriority(left.provider)-providerPriority(right.provider));
         for (const fixture of providerOrdered) {
           const identity = [sport, teamIdentity(fixture.home_team), teamIdentity(fixture.away_team), String(fixture.start_time).slice(0,10)].join("|");
           const existing = uniqueFixtures.get(identity);
           if (!existing) {
             uniqueFixtures.set(identity, fixture);
             continue;
           }
           const preferred = providerPriority(existing.provider) <= providerPriority(fixture.provider) ? existing : fixture;
           const metadata = competitionPriority(fixture) < competitionPriority(existing) ? fixture : existing;
           uniqueFixtures.set(identity, {
             ...preferred,
             competition: metadata.competition || preferred.competition,
             competition_id: metadata.competition_id || preferred.competition_id,
             providerFixtureId: preferred.providerFixtureId || existing.providerFixtureId || fixture.providerFixtureId
           });
         }
         fixtureRows = [...uniqueFixtures.values()]
           .sort((left,right)=>competitionPriority(left)-competitionPriority(right) || left.start_time.localeCompare(right.start_time))
           .slice(0,500);
         const fixtures = { results: fixtureRows };
        // Neon is the primary source for the active M Sports model. D1 is retained
        // as a compatibility fallback if Neon is unavailable or has no published
        // ratings for this discipline. The fixture catalogue remains in D1 for now.
        let ratingRows: Array<{team_name:string;rating:number;matches:number}> = [];
        if (env.NEON_DATABASE_URL) {
          try {
            const neonRows = await loadNeonRatings(env.NEON_DATABASE_URL, sport, 5000);
            ratingRows = neonRows.map(row => ({team_name:row.team,rating:row.rating,matches:row.matches}));
          } catch (neonError) {
            // Neon may be quota-blocked (HTTP 402), not only transiently offline.
            // D1 is the preserved local snapshot and must remain usable in that case.
            console.warn("Primary Neon prediction model unavailable; using preserved D1 model snapshot", sport, String(neonError));
          }
        }
        if (!ratingRows.length && !(await isD1DailyQuotaPaused(env))) {
          try {
            const legacyRatings = await env.DB.prepare("SELECT team_name,rating,matches FROM m_sports_team_ratings WHERE sport=?").bind(sport).all<{team_name:string;rating:number;matches:number}>();
            ratingRows = legacyRatings.results ?? [];
          } catch (error) {
            if (!isD1DailyReadLimitError(error)) throw error;
            await pauseD1ForDailyReadQuota(env, error);
            console.warn("D1 rating fallback paused after daily read quota exhaustion", sport, String(error));
          }
        }
        const ratingFor=(name:string)=> ratingRows.find(row=>teamIdentity(row.team_name)===teamIdentity(name));
        const legacyTerms:Record<string,string>={epl:"premier",championship:"championship",laliga:"liga",seriea:"serie",bundesliga:"bundes",ligue1:"ligue 1",mls:"mls",brasileirao:"brasile",worldcup:"world cup",aleague:"a-league",nba:"nba",wnba:"wnba",ncaab:"ncaa",mlb:"mlb",nhl:"nhl",cricket:"",tennis:"",nrl:""};
        const term=legacyTerms[league];
        const candidates=(fixtures.results??[])
          .filter(f=>league==="all"|| (term!==undefined ? (!term||String(f.competition||"").toLowerCase().includes(term)) : String(f.competition_id||"").toLowerCase()===league))
          .sort((left,right)=>competitionPriority(left)-competitionPriority(right) || left.start_time.localeCompare(right.start_time));
        let footballGoalHistory: HistoricalTeamMatch[] = [];
        if (sport === "football" && env.NEON_DATABASE_URL && candidates.length) {
          try {
            const historyAliases: Record<string, string[]> = {
              manchestercity: ["mancity"], manchesterunited: ["manutd", "manunited"],
              barcelona: ["barca"], parissaintgermain: ["psg", "parissg"],
              bayernmunich: ["bayern"], borussiadortmund: ["dortmund"],
              bayerleverkusen: ["leverkusen"], juventus: ["juve"],
              acmilan: ["milan"], intermilan: ["inter", "internazionale"],
              tottenhamhotspur: ["tottenham"], newcastleunited: ["newcastle"],
              sportingcp: ["sportinglisbon"], marseille: ["olympiquemarseille"],
              lyon: ["olympiquelyonnais"]
            };
            const teamKeys = [...new Set(candidates.flatMap(f => [f.home_team, f.away_team]).flatMap(name => {
              const canonical = teamIdentity(name).replace(/[^a-z0-9]+/g, "");
              return [canonical, ...(historyAliases[canonical] ?? [])];
            }).filter(name => name.length >= 3))].slice(0, 700);
            if (teamKeys.length) {
              const db = neon(env.NEON_DATABASE_URL);
              const normalizedHome = "regexp_replace(regexp_replace(lower(home_team), '\\m(association football club|football club|afc|fc|cf)\\M', '', 'g'), '[^a-z0-9]+', '', 'g')";
              const normalizedAway = "regexp_replace(regexp_replace(lower(away_team), '\\m(association football club|football club|afc|fc|cf)\\M', '', 'g'), '[^a-z0-9]+', '', 'g')";
              footballGoalHistory = await db`SELECT sport, home_team, away_team, home_score, away_score, starts_at
                FROM m_sports_training_fixtures
                WHERE sport = 'football' AND starts_at < ${new Date().toISOString()}
                  AND (${db.unsafe(normalizedHome)} = ANY(${teamKeys}) OR ${db.unsafe(normalizedAway)} = ANY(${teamKeys}))
                ORDER BY starts_at DESC LIMIT 12000` as HistoricalTeamMatch[];
            }
          } catch (historyError) {
            console.warn("Neon football history unavailable; trying the preserved D1 fixture archive", String(historyError));
            // A Neon quota error must not disable the football ticket engine.
            // Query only clubs represented in this bounded prediction batch.
            try {
              const teamNames = [...new Set(candidates.flatMap(f => [String(f.home_team), String(f.away_team)]).filter(Boolean))].slice(0, 450);
              if (teamNames.length) {
                const slots = teamNames.map(() => "?").join(",");
                const rows = await env.DB.prepare(
                  "SELECT sport,home_team,away_team,home_score,away_score,starts_at FROM m_sports_training_fixtures " +
                  "WHERE sport='football' AND starts_at < ? AND (home_team COLLATE NOCASE IN (" + slots + ") OR away_team COLLATE NOCASE IN (" + slots + ")) " +
                  "ORDER BY starts_at DESC LIMIT 12000"
                ).bind(new Date().toISOString(), ...teamNames, ...teamNames).all<HistoricalTeamMatch>();
                footballGoalHistory = rows.results ?? [];
              }
            } catch (d1HistoryError) {
              if (isD1DailyReadLimitError(d1HistoryError)) await pauseD1ForDailyReadQuota(env, d1HistoryError);
              console.warn("D1 football history fallback unavailable; statistical fallback will abstain rather than invent rates", String(d1HistoryError));
            }
          }
        }
        const footballHistoryIndex = buildFootballBoostingHistoryIndex(footballGoalHistory);
        const teamFeatureIndex = buildTeamMatchFeatureIndex(footballGoalHistory);
        const venueFeature = (name: string, venue: "home" | "away", kickoff: string) =>
          footballGoalHistory.length ? deriveTeamMatchFeaturesFromIndex(teamFeatureIndex, name, venue, kickoff) : null;
        const validationContext = await loadSportPredictionValidation(env, sport);
        const shrinkVenueRate = (average: number, count: number, prior: number) =>
          (average * count + prior * 5) / (count + 5);
        const footballArtifact = sport === "football" ? await loadFootballBoostingArtifact(env) : null;
        // Spread the bounded prediction batch across the real kickoff schedule instead of
        // permanently prioritizing top-tier competitions and starving lower divisions.
        const predictionCandidates = [...candidates].sort((left,right)=>left.start_time.localeCompare(right.start_time) || competitionPriority(left)-competitionPriority(right)).slice(0, predictionCandidateLimit(sport));
        const picks=predictionCandidates.flatMap(f=>{
          const h=ratingFor(f.home_team),a=ratingFor(f.away_team);
          const homeFeatures = sport === "football" ? venueFeature(f.home_team, "home", f.start_time) : null;
          const awayFeatures = sport === "football" ? venueFeature(f.away_team, "away", f.start_time) : null;
          const boostingProbabilities = sport === "football"
            ? footballBoostingProbabilities(footballArtifact, footballGoalHistory, f.home_team, f.away_team, f.start_time,
                h?.rating, a?.rating, h?.matches, a?.matches, footballHistoryIndex)
            : null;
          const predictionContext={
            ...validationContext,
            ...f,home_elo_rating:h?.rating,away_elo_rating:a?.rating,home_elo_matches:h?.matches,away_elo_matches:a?.matches,
            football_model_version:activeFootballModelVersion,
            football_boosting_probabilities:boostingProbabilities,
            home_performance_adjustment:teamFeatureRatingAdjustment(homeFeatures),
            away_performance_adjustment:teamFeatureRatingAdjustment(awayFeatures),
            home_rest_days:sport==="football"?homeFeatures?.restDays:undefined,away_rest_days:sport==="football"?awayFeatures?.restDays:undefined,
            home_matches_last_7_days:sport==="football"?homeFeatures?.matchesLast7Days:undefined,away_matches_last_7_days:sport==="football"?awayFeatures?.matchesLast7Days:undefined,
            home_historical_form_available:homeFeatures!==null,away_historical_form_available:awayFeatures!==null,
            home_venue_goals_for_10:homeFeatures?.venueMatchesUsed ? shrinkVenueRate(homeFeatures.venueGoalsFor10,homeFeatures.venueMatchesUsed,1.45) : undefined,
            home_venue_goals_against_10:homeFeatures?.venueMatchesUsed ? shrinkVenueRate(homeFeatures.venueGoalsAgainst10,homeFeatures.venueMatchesUsed,1.15) : undefined,
            away_venue_goals_for_10:awayFeatures?.venueMatchesUsed ? shrinkVenueRate(awayFeatures.venueGoalsFor10,awayFeatures.venueMatchesUsed,1.15) : undefined,
            away_venue_goals_against_10:awayFeatures?.venueMatchesUsed ? shrinkVenueRate(awayFeatures.venueGoalsAgainst10,awayFeatures.venueMatchesUsed,1.45) : undefined
          };
          // The validated M Football ensemble selects every 1X2 outcome.
          const prediction=buildPrediction(predictionContext,sport);
          const marketPrediction=prediction;
          if(!prediction)return[];
          const oddsPrediction=marketPrediction??prediction;
          const outcome=prediction.favorite,selection=outcome==="home"?f.home_team:outcome==="away"?f.away_team:"draw",probability=outcome==="home"?prediction.home:outcome==="away"?prediction.away:prediction.draw??0;
          if(probability<=0)return[];
          return [{id:f.id,sport,game:f.home_team+" – "+f.away_team,gameTimeUtc:f.start_time,competition:f.competition,market:sport==="football"||sport==="rugby"?"1X2":"Head to Head",selection,outcome,line:null,homeTeam:f.home_team,awayTeam:f.away_team,marketProbabilities:{home:oddsPrediction.home,draw:oddsPrediction.draw,away:oddsPrediction.away},providerFixtureId:f.providerFixtureId,fixtureProvider:f.provider,drawExpected:prediction.draw!==null,modelProbabilityPct:probability,fairOdds:Number((100/probability).toFixed(2)),confidence:prediction.confidence,verdict:prediction.explanation,modelId:prediction.modelId,modelName:prediction.modelName,modelVersion:prediction.modelVersion,leanOnly:false,provider:prediction.modelName}];
        });
        const apiSportsRows: Array<{ rows: Array<Record<string, unknown>>; fetchedAt: string }> = [];
        if (sport === "football" && env.API_SPORTS_KEY) {
          const dates = [...new Set(picks.filter(p => p.fixtureProvider && /API[- ]?(SPORTS|FOOTBALL)/i.test(String(p.fixtureProvider)) && /^\d{1,12}$/.test(String(p.providerFixtureId ?? ""))).map(p => String(p.gameTimeUtc || "").slice(0,10)).filter(date => /^\d{4}-\d{2}-\d{2}$/.test(date)))].slice(0,7);
          for (const date of dates) {
            const oddsKey = "bookmaker-odds:api-football:date:v1:" + date;
            try {
              let cachedOdds = await env.CACHE.get(oddsKey);
              if (!cachedOdds) {
                const response = await fetchWithTimeout("https://v3.football.api-sports.io/odds?date=" + encodeURIComponent(date) + "&page=1", { headers: { "x-apisports-key": env.API_SPORTS_KEY, Accept: "application/json" } });
                if (!response.ok) throw new Error("API-Football odds HTTP " + response.status);
                const payload = await response.json() as { response?: Array<Record<string, unknown>>; errors?: unknown };
                if (payload.errors && Object.keys(payload.errors as Record<string, unknown>).length) throw new Error("API-Football provider error");
                cachedOdds = JSON.stringify({ rows: Array.isArray(payload.response) ? payload.response : [], fetchedAt: new Date().toISOString() });
                await cachePut(env, oddsKey, cachedOdds, { expirationTtl: 10800 }).catch(() => undefined);
              }
              const parsed = JSON.parse(cachedOdds) as { rows?: Array<Record<string, unknown>>; fetchedAt?: string };
              apiSportsRows.push({ rows: Array.isArray(parsed.rows) ? parsed.rows : [], fetchedAt: parsed.fetchedAt || new Date().toISOString() });
            } catch (error) { console.warn("API-Football bookmaker odds unavailable for date", date, error); }
          }
        }
        const oddsApiEventsBySport = new Map<string, {events:Array<Record<string, unknown>>;fetchedAt:string}>();
        if (env.THE_ODDS_API_KEY) {
          // The global "upcoming" endpoint only exposes a tiny cross-sport window.
          // Query each represented competition feed so the prediction list can
          // compare the same matches as the individual bookmaker detail screen.
          const oddsSportKeys = [...new Set(picks.map(p => theOddsApiSportKey(sport, p.competition || leagueRaw)))].slice(0, 4);
          for (const oddsSportKey of oddsSportKeys) {
            const oddsKey = "bookmaker-odds:the-odds-api:" + oddsSportKey + ":v2";
            try {
              let cachedOdds = await env.CACHE.get(oddsKey);
              if (!cachedOdds) {
                const response = await fetchWithTimeout("https://api.the-odds-api.com/v4/sports/" + encodeURIComponent(oddsSportKey) + "/odds?regions=eu&markets=h2h&oddsFormat=decimal", { headers: { "x-api-key": env.THE_ODDS_API_KEY, Accept: "application/json" } }, 4500);
                if (!response.ok) throw new Error("The Odds API " + oddsSportKey + " HTTP " + response.status);
                const payload = await response.json() as Array<Record<string, unknown>>;
                cachedOdds = JSON.stringify({ events: Array.isArray(payload) ? payload : [], fetchedAt: new Date().toISOString(), remaining: response.headers.get("x-requests-remaining") });
                await cachePut(env, oddsKey, cachedOdds, { expirationTtl: oddsSportKey === "upcoming" ? 600 : 1800 }).catch(() => undefined);
              }
              const parsed = JSON.parse(cachedOdds) as { events?: Array<Record<string, unknown>>; fetchedAt?: string };
              oddsApiEventsBySport.set(oddsSportKey, { events: Array.isArray(parsed.events) ? parsed.events : [], fetchedAt: parsed.fetchedAt || new Date().toISOString() });
            } catch (error) { console.warn("The Odds API bookmaker feed unavailable", oddsSportKey, error); }
          }
        }
        const oddsPapiMarketsByFixture = new Map<string, {markets:OddsMarketInput[];fetchedAt:string}>();
        const oddsPapiFixtureIds = [...new Set(picks
          .filter(p => /OddsPapi/i.test(String(p.fixtureProvider || "")) && p.providerFixtureId)
          .map(p => String(p.providerFixtureId).replace(new RegExp("^" + sport + ":"), ""))
          .filter(id => /^[A-Za-z0-9_-]{1,64}$/.test(id)))].slice(0, 8);
        if (env.ODDSPAPI_API_KEY && oddsPapiFixtureIds.length) {
          const marketsCacheKey = "oddspapi:markets:v1:fr";
          let marketsRaw = await env.CACHE.get(marketsCacheKey).catch(() => null);
          try {
            if (!marketsRaw) {
              const marketsUrl = new URL("https://api.oddspapi.io/v4/markets");
              marketsUrl.searchParams.set("language", "fr");
              marketsUrl.searchParams.set("apiKey", env.ODDSPAPI_API_KEY);
              const marketsResponse = await fetchWithTimeout(marketsUrl.toString(), { headers: { Accept: "application/json" } }, 3500);
              if (!marketsResponse.ok) throw new Error("OddsPapi markets HTTP " + marketsResponse.status);
              const definitions = await marketsResponse.json() as unknown;
              marketsRaw = JSON.stringify(Array.isArray(definitions) ? definitions : []);
              await cachePut(env, marketsCacheKey, marketsRaw, { expirationTtl: 86400 }).catch(() => undefined);
            }
            const marketDefinitions = JSON.parse(marketsRaw) as Array<Record<string, unknown>>;
            for (let offset = 0; offset < oddsPapiFixtureIds.length; offset += 4) {
              const batch = oddsPapiFixtureIds.slice(offset, offset + 4);
              const results = await Promise.all(batch.map(async fixtureId => {
                try {
                  const oddsCacheKey = "oddspapi:odds:v1:" + fixtureId;
                  let oddsRaw = await env.CACHE.get(oddsCacheKey).catch(() => null);
                  if (!oddsRaw) {
                    const oddsUrl = new URL("https://api.oddspapi.io/v4/odds");
                    oddsUrl.searchParams.set("fixtureId", fixtureId);
                    oddsUrl.searchParams.set("language", "fr");
                    oddsUrl.searchParams.set("verbosity", "3");
                    oddsUrl.searchParams.set("apiKey", env.ODDSPAPI_API_KEY!);
                    const oddsResponse = await fetchWithTimeout(oddsUrl.toString(), { headers: { Accept: "application/json" } }, 4000);
                    if (!oddsResponse.ok) throw new Error("OddsPapi odds HTTP " + oddsResponse.status);
                    oddsRaw = JSON.stringify(await oddsResponse.json());
                    await cachePut(env, oddsCacheKey, oddsRaw, { expirationTtl: 900 }).catch(() => undefined);
                  }
                  const payload = JSON.parse(oddsRaw) as Record<string, unknown>;
                  const fetchedAt = String(payload.updatedAt ?? new Date().toISOString());
                  const markets = oddsPapiBookmakers(payload, marketDefinitions).flatMap(bookmaker =>
                    bookmaker.bets.map(bet => ({
                      bookmaker: bookmaker.name, market: bet.name, updatedAt: bet.updatedAt || fetchedAt,
                      provider: "OddsPapi", values: bet.values.map(value => ({ label: value.label, odd: value.odd }))
                    }))
                  );
                  return { fixtureId, markets, fetchedAt };
                } catch (error) {
                  console.warn("OddsPapi prediction-list odds unavailable for fixture", fixtureId, error);
                  return null;
                }
              }));
              for (const result of results) if (result?.markets.length) {
                oddsPapiMarketsByFixture.set(result.fixtureId, { markets: result.markets, fetchedAt: result.fetchedAt });
              }
            }
          } catch (error) {
            console.warn("OddsPapi market definitions unavailable for prediction enrichment", error);
          }
        }
        const enrichedPicks = picks.map(p => {
          let markets: OddsMarketInput[] = [];
          if (p.fixtureProvider && /API[- ]?(SPORTS|FOOTBALL)/i.test(String(p.fixtureProvider)) && /^\d{1,12}$/.test(String(p.providerFixtureId ?? ""))) {
            const fixtureId = Number(p.providerFixtureId);
            const source = apiSportsRows.find(item => item.rows.some(row => Number((row.fixture as Record<string, unknown> | undefined)?.id) === fixtureId));
            const row = source?.rows.find(item => Number((item.fixture as Record<string, unknown> | undefined)?.id) === fixtureId);
            if (row) markets = apiSportsOddsMarkets(row).map(market => ({ ...market, updatedAt: source?.fetchedAt || market.updatedAt }));
          }
          if (!markets.length && /OddsPapi/i.test(String(p.fixtureProvider || "")) && p.providerFixtureId) {
            const fixtureId = String(p.providerFixtureId).replace(new RegExp("^" + sport + ":"), "");
            markets = oddsPapiMarketsByFixture.get(fixtureId)?.markets ?? [];
          }
          if (!markets.length) {
            const oddsSportKey = theOddsApiSportKey(sport, p.competition || leagueRaw);
            const feed = oddsApiEventsBySport.get(oddsSportKey);
            const event = feed?.events.find(item => oddsApiEventMatches(item, p.homeTeam, p.awayTeam, p.gameTimeUtc));
            if (event) markets = oddsApiEventMarkets(event).map(market => ({ ...market, updatedAt: feed?.fetchedAt || market.updatedAt }));
          }
          const odds = evaluateBookmakerOdds(markets, p.homeTeam, p.awayTeam, p.outcome, p.modelProbabilityPct, p.drawExpected);
          return { ...p, bookmakerOdds: odds?.bookmakerOdds ?? null, bookmakerName: odds?.bookmakerName ?? null, bookmakerMarket: odds?.bookmakerMarket ?? null, bookmakerProbabilityPct: odds?.bookmakerProbabilityPct ?? null, valueEdgePct: odds?.valueEdgePct ?? null, expectedValuePct: odds?.expectedValuePct ?? null, oddsProvider: odds?.oddsProvider ?? null, oddsUpdatedAt: odds?.oddsUpdatedAt ?? null, bookmakerOutcomeOdds: collectBookmakerOutcomeOdds(markets,p.homeTeam,p.awayTeam), valueSignal: !odds ? "Cote réelle indisponible" : odds.valueEdgePct >= 2 && odds.expectedValuePct >= 3 ? "Écart positif à surveiller" : odds.expectedValuePct > 0 ? "Potentiel positif faible" : "Pas de valeur détectée" };
        });
        const predictedIds=new Set(picks.map(p=>p.id));
        const watchlist=candidates.filter(f=>!predictedIds.has(f.id)).slice(0,20).map(f=>({
          id:f.id,game:f.home_team+" – "+f.away_team,gameTimeUtc:f.start_time,competition:f.competition,
          reason:"Rencontre suivie par M Sports. L'historique vérifié est encore insuffisant pour publier une probabilité fiable."
        }));
        const predictionKey = (p: typeof enrichedPicks[number]) => [sport,leagueRaw,p.game,p.gameTimeUtc,p.market,p.selection].join("|").slice(0,900);
        const inserts=enrichedPicks.map(p=>env.DB.prepare("INSERT INTO ai_predictions (id,prediction_key,sport,league,game,game_time_utc,market,selection,model_probability_pct,fair_odds,confidence,verdict,provider,model_version,bookmaker_odds,bookmaker_name,bookmaker_market,bookmaker_probability_pct,value_edge_pct,expected_value_pct,odds_provider,odds_updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(prediction_key) DO UPDATE SET league=excluded.league,game=excluded.game,game_time_utc=excluded.game_time_utc,market=excluded.market,selection=excluded.selection,model_probability_pct=excluded.model_probability_pct,fair_odds=excluded.fair_odds,confidence=excluded.confidence,verdict=excluded.verdict,provider=excluded.provider,model_version=excluded.model_version,bookmaker_odds=COALESCE(excluded.bookmaker_odds,ai_predictions.bookmaker_odds),bookmaker_name=COALESCE(excluded.bookmaker_name,ai_predictions.bookmaker_name),bookmaker_market=COALESCE(excluded.bookmaker_market,ai_predictions.bookmaker_market),bookmaker_probability_pct=COALESCE(excluded.bookmaker_probability_pct,ai_predictions.bookmaker_probability_pct),value_edge_pct=COALESCE(excluded.value_edge_pct,ai_predictions.value_edge_pct),expected_value_pct=COALESCE(excluded.expected_value_pct,ai_predictions.expected_value_pct),odds_provider=COALESCE(excluded.odds_provider,ai_predictions.odds_provider),odds_updated_at=COALESCE(excluded.odds_updated_at,ai_predictions.odds_updated_at)").bind(crypto.randomUUID(),predictionKey(p),sport,p.competition||leagueRaw,p.game,p.gameTimeUtc,p.market,p.selection,p.modelProbabilityPct,p.fairOdds,p.confidence,p.verdict,"M Sports local",p.modelVersion,p.bookmakerOdds,p.bookmakerName,p.bookmakerMarket,p.bookmakerProbabilityPct,p.valueEdgePct,p.expectedValuePct,p.oddsProvider,p.oddsUpdatedAt));
        const oddsUpdates=enrichedPicks.filter(p=>p.bookmakerOdds!==null&&p.oddsUpdatedAt).map(p=>env.DB.prepare("UPDATE ai_predictions SET bookmaker_odds=?,bookmaker_name=?,bookmaker_market=?,bookmaker_probability_pct=?,value_edge_pct=?,expected_value_pct=?,odds_provider=?,odds_updated_at=? WHERE prediction_key=? AND (odds_updated_at IS NULL OR odds_updated_at < ?)").bind(p.bookmakerOdds,p.bookmakerName,p.bookmakerMarket,p.bookmakerProbabilityPct,p.valueEdgePct,p.expectedValuePct,p.oddsProvider,p.oddsUpdatedAt,predictionKey(p),p.oddsUpdatedAt));
        const statements=[...inserts,...oddsUpdates];
        if (env.NEON_DATABASE_URL && enrichedPicks.length) {
          try {
            // Neon is the primary store for this feature. Only use D1 as a
            // bounded availability fallback when Neon is unreachable.
            await mirrorNeonPredictions(env.NEON_DATABASE_URL, enrichedPicks.map(p => ({
              id: crypto.randomUUID(), predictionKey: predictionKey(p), sport,
              league: p.competition || leagueRaw, game: p.game, gameTimeUtc: p.gameTimeUtc,
              market: p.market, selection: p.selection, modelProbabilityPct: p.modelProbabilityPct,
              fairOdds: p.fairOdds, confidence: p.confidence, verdict: p.verdict,
              modelVersion: p.modelVersion, bookmakerOdds: p.bookmakerOdds,
              bookmakerName: p.bookmakerName, bookmakerMarket: p.bookmakerMarket,
              bookmakerProbabilityPct: p.bookmakerProbabilityPct, valueEdgePct: p.valueEdgePct,
              expectedValuePct: p.expectedValuePct, oddsProvider: p.oddsProvider,
              oddsUpdatedAt: p.oddsUpdatedAt
            })));
            await env.DB.batch(statements).catch(error => console.warn("D1 prediction mirror deferred; Neon remains primary", String(error)));
          } catch (neonWriteError) {
            if (!isTransientDatabaseFailure(neonWriteError)) {
              console.error("Neon prediction write rejected by a data/schema error", String(neonWriteError));
              throw new Error("Neon a rejeté l'écriture pour une raison liée aux données. Aucune bascule automatique n'a été effectuée.");
            }
            console.warn("Neon unavailable; committing prediction writes with D1 journal", String(neonWriteError));
            try {
              const fallbackWrites: Array<{mutation:D1FailoverStatement;entry:FallbackWrite}> = [];
              for (const p of enrichedPicks) {
                const key = predictionKey(p);
                const id = crypto.randomUUID();
                const payload = {
                  id, predictionKey:key, sport, league:p.competition||leagueRaw, game:p.game,
                  gameTimeUtc:p.gameTimeUtc, market:p.market, selection:p.selection,
                  modelProbabilityPct:p.modelProbabilityPct, fairOdds:p.fairOdds,
                  confidence:p.confidence, verdict:p.verdict, provider:"M Sports local",
                  modelVersion:p.modelVersion, bookmakerOdds:p.bookmakerOdds,
                  bookmakerName:p.bookmakerName, bookmakerMarket:p.bookmakerMarket,
                  bookmakerProbabilityPct:p.bookmakerProbabilityPct, valueEdgePct:p.valueEdgePct,
                  expectedValuePct:p.expectedValuePct, oddsProvider:p.oddsProvider,
                  oddsUpdatedAt:p.oddsUpdatedAt
                };
                const insert = env.DB.prepare("INSERT INTO ai_predictions (id,prediction_key,sport,league,game,game_time_utc,market,selection,model_probability_pct,fair_odds,confidence,verdict,provider,model_version,bookmaker_odds,bookmaker_name,bookmaker_market,bookmaker_probability_pct,value_edge_pct,expected_value_pct,odds_provider,odds_updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(prediction_key) DO UPDATE SET league=excluded.league,game=excluded.game,game_time_utc=excluded.game_time_utc,market=excluded.market,selection=excluded.selection,model_probability_pct=excluded.model_probability_pct,fair_odds=excluded.fair_odds,confidence=excluded.confidence,verdict=excluded.verdict,provider=excluded.provider,model_version=excluded.model_version,bookmaker_odds=COALESCE(excluded.bookmaker_odds,ai_predictions.bookmaker_odds),bookmaker_name=COALESCE(excluded.bookmaker_name,ai_predictions.bookmaker_name),bookmaker_market=COALESCE(excluded.bookmaker_market,ai_predictions.bookmaker_market),bookmaker_probability_pct=COALESCE(excluded.bookmaker_probability_pct,ai_predictions.bookmaker_probability_pct),value_edge_pct=COALESCE(excluded.value_edge_pct,ai_predictions.value_edge_pct),expected_value_pct=COALESCE(excluded.expected_value_pct,ai_predictions.expected_value_pct),odds_provider=COALESCE(excluded.odds_provider,ai_predictions.odds_provider),odds_updated_at=COALESCE(excluded.odds_updated_at,ai_predictions.odds_updated_at)")
                  .bind(id,key,sport,p.competition||leagueRaw,p.game,p.gameTimeUtc,p.market,p.selection,p.modelProbabilityPct,p.fairOdds,p.confidence,p.verdict,"M Sports local",p.modelVersion,p.bookmakerOdds,p.bookmakerName,p.bookmakerMarket,p.bookmakerProbabilityPct,p.valueEdgePct,p.expectedValuePct,p.oddsProvider,p.oddsUpdatedAt);
                fallbackWrites.push({
                  mutation:insert as unknown as D1FailoverStatement,
                  entry:{operationId:await stableOperationId("ai_predictions|insert|"+key+"|"+JSON.stringify({...payload,id:null})),entity:"ai_predictions",rowKey:key,operation:"insert",payload}
                });
              }
              for (const p of enrichedPicks.filter(item=>item.bookmakerOdds!==null&&item.oddsUpdatedAt)) {
                const key = predictionKey(p);
                const payload = {
                  id:"fallback-update-"+key, predictionKey:key, sport, league:p.competition||leagueRaw, game:p.game,
                  gameTimeUtc:p.gameTimeUtc, market:p.market, selection:p.selection,
                  modelProbabilityPct:p.modelProbabilityPct, fairOdds:p.fairOdds,
                  confidence:p.confidence, verdict:p.verdict, provider:"M Sports local",
                  modelVersion:p.modelVersion, bookmakerOdds:p.bookmakerOdds,
                  bookmakerName:p.bookmakerName, bookmakerMarket:p.bookmakerMarket,
                  bookmakerProbabilityPct:p.bookmakerProbabilityPct, valueEdgePct:p.valueEdgePct,
                  expectedValuePct:p.expectedValuePct, oddsProvider:p.oddsProvider,
                  oddsUpdatedAt:p.oddsUpdatedAt
                };
                const update = env.DB.prepare("UPDATE ai_predictions SET bookmaker_odds=?,bookmaker_name=?,bookmaker_market=?,bookmaker_probability_pct=?,value_edge_pct=?,expected_value_pct=?,odds_provider=?,odds_updated_at=? WHERE prediction_key=? AND (odds_updated_at IS NULL OR odds_updated_at < ?)")
                  .bind(p.bookmakerOdds,p.bookmakerName,p.bookmakerMarket,p.bookmakerProbabilityPct,p.valueEdgePct,p.expectedValuePct,p.oddsProvider,p.oddsUpdatedAt,key,p.oddsUpdatedAt);
                fallbackWrites.push({
                  mutation:update as unknown as D1FailoverStatement,
                  entry:{operationId:await stableOperationId("ai_predictions|odds|"+key+"|"+p.oddsUpdatedAt),entity:"ai_predictions",rowKey:key,operation:"update",payload}
                });
              }
              await appendFallbackWrites(env.DB as unknown as D1FailoverDatabase,fallbackWrites);
            } catch (journalError) {
              console.error("D1 fallback journal commit failed", String(journalError));
              throw new Error("Neon est indisponible et le journal D1 n'a pas pu confirmer l'écriture. Réessaie : aucune confirmation de sauvegarde n'est affichée.");
            }
          }
        } else {
          for(let offset=0;offset<statements.length;offset+=80)await env.DB.batch(statements.slice(offset,offset+80));
        }
        const publicPicks=enrichedPicks.map(({homeTeam:_home,awayTeam:_away,providerFixtureId:_fixtureId,fixtureProvider:_fixtureProvider,outcome:_outcome,drawExpected:_drawExpected,...p})=>p);
        const pickByFixtureId=new Map(publicPicks.map(p=>[p.id,p]));
        const marketMatches=candidates.map(f=>{const pick=pickByFixtureId.get(f.id);return {id:f.id,sport,game:f.home_team+" – "+f.away_team,homeTeam:f.home_team,awayTeam:f.away_team,gameTimeUtc:f.start_time,competition:f.competition||"Compétition non précisée",providerFixtureId:f.providerFixtureId,fixtureProvider:f.provider,modelled:predictedIds.has(f.id),modelProbabilityPct:pick?.modelProbabilityPct??null,fairOdds:pick?.fairOdds??null,confidence:pick?.confidence??"insuffisante",verdict:pick?.verdict??"Historique insuffisant pour une probabilité fiable.",marketProbabilities:pick?.marketProbabilities??null,bookmakerOdds:pick?.bookmakerOdds??null,bookmakerName:pick?.bookmakerName??null};});
        const body=JSON.stringify({sport,league:leagueRaw,provider:"M Sports local",attribution:"MYTECK SPORT · modèles dédiés par discipline ; ensemble CatBoost pour le football",updatedAt:new Date().toISOString(),oddsCoverage:{apiFootballConfigured:Boolean(env.API_SPORTS_KEY),theOddsApiConfigured:Boolean(env.THE_ODDS_API_KEY),oddsPapiConfigured:Boolean(env.ODDSPAPI_API_KEY),realOddsAvailable:publicPicks.filter(p=>p.bookmakerOdds!=null).length,scope:"Cotes réelles disponibles selon la couverture des compétitions et des bookmakers."},disclaimer:"Les cotes bookmaker sont des observations de marché. M Sports les compare à ses probabilités propres ; un écart positif n'est pas une garantie de résultat.",picks:publicPicks,watchlist,marketMatches,coverage:{fixtures:candidates.length,predicted:publicPicks.length,awaitingHistory:watchlist.length}});
         await cachePut(env, cacheKey,body,{expirationTtl:180}).catch(()=>undefined);
        await cachePut(env, staleCacheKey,body,{expirationTtl:1800}).catch(()=>undefined);
        return new Response(body,{headers:JSON_HEADERS});
      }catch(error){
        const failureMessage = error instanceof Error ? error.message : String(error);
        console.error("M Sports native picks unavailable", { sport, league: leagueRaw, error: failureMessage });
        const stalePicks=await env.CACHE.get(staleCacheKey).catch(()=>null);
        if(stalePicks){
          try {
            const parsed = JSON.parse(stalePicks) as Record<string, unknown>;
            const staleBody = JSON.stringify({ ...parsed, stale: true });
            return new Response(staleBody,{headers:{...JSON_HEADERS,"X-M-Sports-Data":"stale-fallback","Cache-Control":"no-store"}});
          } catch {
            return new Response(stalePicks,{headers:{...JSON_HEADERS,"X-M-Sports-Data":"stale-fallback","Cache-Control":"no-store"}});
          }
        }
        // KV is an optimization, not the source of truth. If its last-success
        // entry expired or could not be read, recover the last verified model
        // predictions from Neon rather than returning a misleading 503.
        if (env.NEON_DATABASE_URL) {
          try {
            const persisted = await listNeonAiPredictions(env.NEON_DATABASE_URL, sport, new Date().toISOString());
            const normalizedLeague = leagueRaw.toLowerCase();
            const recovered = normalizedLeague === "all"
              ? persisted
              : persisted.filter(row => row.league.toLowerCase() === normalizedLeague || row.league.toLowerCase().includes(normalizedLeague));
            if (recovered.length) {
              const updatedAt = recovered.reduce((latest, row) =>
                !latest || Date.parse(row.createdAt) > Date.parse(latest) ? row.createdAt : latest, "");
              const fallbackBody = JSON.stringify({
                sport, league: leagueRaw, provider: "M Sports local",
                attribution: "MYTECK SPORT · modèles dédiés par discipline ; ensemble CatBoost pour le football",
                updatedAt, stale: true, fallback: "neon-persisted",
                oddsCoverage: {
                  apiFootballConfigured: Boolean(env.API_SPORTS_KEY),
                  theOddsApiConfigured: Boolean(env.THE_ODDS_API_KEY),
                  oddsPapiConfigured: Boolean(env.ODDSPAPI_API_KEY),
                  realOddsAvailable: recovered.filter(row => row.bookmakerOdds !== null).length,
                  scope: "Cotes réelles disponibles selon la couverture des compétitions et des bookmakers."
                },
                disclaimer: "Données de secours issues des derniers pronostics enregistrés. Vérifie l'heure des rencontres : ces estimations peuvent être périmées.",
                picks: recovered, watchlist: [], marketMatches: [],
                coverage: { fixtures: recovered.length, predicted: recovered.length, awaitingHistory: 0 }
              });
              return new Response(fallbackBody,{headers:{...JSON_HEADERS,"X-M-Sports-Data":"neon-persisted-fallback","Cache-Control":"no-store"}});
            }
          } catch (fallbackError) {
            console.warn("Neon persisted prediction fallback unavailable", {
              sport, error: fallbackError instanceof Error ? fallbackError.message : String(fallbackError)
            });
          }
        }
        return Response.json({error:"Le moteur local n'a pas pu actualiser les pronostics et aucune copie serveur récente n'est disponible."},{status:503,headers:JSON_HEADERS});
      }
    }


    if (url.pathname === "/api/news" && request.method === "GET") {
      const query = (url.searchParams.get("q") || "sports actualités football basketball tennis").trim().slice(0, 120);
      const cacheKey = "sports-news:v3:" + encodeURIComponent(query.toLowerCase());
      try {
        const cached = await env.CACHE.get(cacheKey);
        if (cached) return new Response(cached, { headers: JSON_HEADERS });
        const result = await getSportsNews(query);
        const body = JSON.stringify({ query, articles: result.articles, fetchedAt: new Date().toISOString(), notice: result.notice ?? null });
        await cachePut(env, cacheKey, body, { expirationTtl: result.articles.length ? 300 : 60 }).catch(() => undefined);
        return new Response(body, { headers: JSON_HEADERS });
      } catch (error) {
        console.error("Sports news aggregation failed", error);
        return Response.json({ query, articles: [], notice: "Les actualités sont momentanément indisponibles. Réessaie dans quelques instants." }, { headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/api/analyses" && request.method === "GET") {
      const sport = (url.searchParams.get("sport") || "").toLowerCase();
      const date = url.searchParams.get("date") || doualaDateKey();
      if (sport && !SPORTS[sport]) return Response.json({ error: "Sport non pris en charge." }, { status: 400, headers: JSON_HEADERS });
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return Response.json({ error: "Date invalide." }, { status: 400, headers: JSON_HEADERS });
      try {
        const d1Read = async () => {
          const fallback = sport
            ? await env.DB.prepare("SELECT analysis_date AS date, sport, match_count AS matchCount, analysis_text AS analysis, generated_at AS generatedAt FROM sport_daily_analyses WHERE analysis_date = ? AND sport = ?").bind(date,sport).all()
            : await env.DB.prepare("SELECT analysis_date AS date, sport, provider, match_count AS matchCount, analysis_text AS analysis, generated_at AS generatedAt FROM sport_daily_analyses WHERE analysis_date = ? ORDER BY sport").bind(date).all();
          return (fallback.results ?? []) as Array<Record<string,unknown>>;
        };
        let analyses: Array<Record<string,unknown>>;
        if (env.NEON_DATABASE_URL) {
          const routed = await routeBusinessRead(async () => {
            const sql = neon(env.NEON_DATABASE_URL!);
            const rows = sport
              ? await sql`SELECT analysis_date AS date,sport,match_count AS "matchCount",analysis_text AS analysis,generated_at AS "generatedAt" FROM sport_daily_analyses WHERE analysis_date=${date} AND sport=${sport}`
              : await sql`SELECT analysis_date AS date,sport,provider,match_count AS "matchCount",analysis_text AS analysis,generated_at AS "generatedAt" FROM sport_daily_analyses WHERE analysis_date=${date} ORDER BY sport`;
            return rows as unknown as Array<Record<string,unknown>>;
          }, async () => { if (await isD1DailyQuotaPaused(env)) throw new Error("D1 daily read quota pause is active."); return d1Read(); }, error => console.warn("Daily analyses read routed to D1", String(error)));
          analyses = routed.value;
        } else {
          analyses = await d1Read();
        }
        return Response.json({ analyses, date }, { headers: JSON_HEADERS });
      } catch {
        return Response.json({ error: "Les analyses quotidiennes sont indisponibles." }, { status: 503, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/api/notifications" && request.method === "GET") {
      try {
        const d1Read = async () => {
          const result = await env.DB.prepare(`SELECT n.id,n.sport,n.kind,n.title,n.message,n.target_url AS href,n.created_at AS createdAt
            FROM sport_notifications n
            WHERE NOT EXISTS (SELECT 1 FROM notification_tombstones t WHERE t.event_key=n.event_key)
            ORDER BY n.created_at DESC LIMIT 50`).all();
          return result.results ?? [];
        };
        if (env.NEON_DATABASE_URL) {
          const routed = await routeBusinessRead(async () => {
            const sql = neon(env.NEON_DATABASE_URL!);
            const notifications = await sql`SELECT n.id,n.sport,n.kind,n.title,n.message,n.target_url AS href,n.created_at AS "createdAt",n.event_key AS "eventKey"
              FROM sport_notifications n WHERE NOT EXISTS (SELECT 1 FROM notification_tombstones t WHERE t.event_key=n.event_key)
              ORDER BY n.created_at DESC LIMIT 100`;
            const neonTombstones = await sql`SELECT event_key FROM notification_tombstones`;
            const hiddenKeys = new Set(neonTombstones.map(row => String(row.event_key)));
            return notifications.filter(row => !hiddenKeys.has(String(row.eventKey))).slice(0,50);
          }, async () => { if (await isD1DailyQuotaPaused(env)) throw new Error("D1 daily read quota pause is active."); return d1Read(); }, error => console.warn("Notifications read routed to D1", String(error)));
          return Response.json({ notifications: routed.value }, { headers: JSON_HEADERS });
        }
        return Response.json({ notifications: await d1Read() }, { headers: JSON_HEADERS });
      } catch {
        return Response.json({ error: "Centre de notifications indisponible." }, { status: 503, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/api/notifications" && request.method === "DELETE") {
      try {
        const id = (url.searchParams.get("id") || "").trim();
        if (id && !/^[a-f0-9-]{16,64}$/i.test(id)) return Response.json({ error: "Identifiant de notification invalide." }, { status: 400, headers: JSON_HEADERS });
        if (!env.NEON_DATABASE_URL) {
          if (id) await tombstoneSportNotificationIds(env, [id], NOTIFICATION_TOMBSTONE_REASONS.userDelete);
          else {
            const rows = await env.DB.prepare("SELECT id FROM sport_notifications").all<{id:string}>();
            await tombstoneSportNotificationIds(env, (rows.results ?? []).map(row => row.id), NOTIFICATION_TOMBSTONE_REASONS.userDelete);
          }
          const result = id
            ? await env.DB.prepare("DELETE FROM sport_notifications WHERE id = ?").bind(id).run()
            : await env.DB.prepare("DELETE FROM sport_notifications").run();
          return Response.json({ deleted: result.meta?.changes ?? 0, ...(id ? { id } : { all: true }) }, { headers: JSON_HEADERS });
        }
        const sql = neon(env.NEON_DATABASE_URL);
        if (id) {
          try {
            await tombstoneSportNotificationIds(env, [id], NOTIFICATION_TOMBSTONE_REASONS.userDelete);
            const deleted = await sql`DELETE FROM sport_notifications WHERE id = ${id} RETURNING id`;
            const mutation = env.DB.prepare("DELETE FROM sport_notifications WHERE id = ?").bind(id);
            try { await mutation.run(); } catch (mirrorError) {
              console.warn("D1 notification delete mirror deferred", String(mirrorError));
              await appendFallbackWrite(env.DB as unknown as D1FailoverDatabase, mutation as unknown as D1FailoverStatement, {
                operationId: await stableOperationId("sport_notifications|delete|" + id), entity: "sport_notifications", rowKey: id, operation: "delete", payload: { id }
              }).catch(journalError => console.warn("Could not journal D1 notification delete mirror", String(journalError)));
            }
            return Response.json({ deleted: deleted.length, id }, { headers: JSON_HEADERS });
          } catch (error) {
            if (!isTransientDatabaseFailure(error)) throw error;
            await tombstoneSportNotificationIds(env, [id], NOTIFICATION_TOMBSTONE_REASONS.userDelete, false);
            const mutation = env.DB.prepare("DELETE FROM sport_notifications WHERE id = ?").bind(id);
            await appendFallbackWrite(env.DB as unknown as D1FailoverDatabase, mutation as unknown as D1FailoverStatement, {
              operationId: await stableOperationId("sport_notifications|delete|" + id), entity: "sport_notifications", rowKey: id, operation: "delete", payload: { id }
            });
            return Response.json({ deleted: 1, id, pendingSync: true }, { headers: JSON_HEADERS });
          }
        }
        const d1Ids: string[] = [];
        if (!(await isD1DailyQuotaPaused(env))) {
          try {
            const localRows = await env.DB.prepare("SELECT id FROM sport_notifications").all<{id:string}>();
            d1Ids.push(...normalizeNotificationIds((localRows.results ?? []).map(row => row.id)));
          } catch (localReadError) {
            if (!(await pauseD1ForDailyReadQuota(env, localReadError))) {
              console.warn("D1 notification IDs unavailable during bulk clear", String(localReadError));
            }
          }
        }
        const d1MutationsFor = (ids: string[]) => {
          const mutations: D1PreparedStatement[] = [];
          for (let offset = 0; offset < ids.length; offset += 100) {
            const chunk = ids.slice(offset, offset + 100);
            mutations.push(env.DB.prepare("DELETE FROM sport_notifications WHERE id IN (" + chunk.map(() => "?").join(",") + ")").bind(...chunk));
          }
          return mutations;
        };
        try {
          const neonRows = await sql`SELECT id FROM sport_notifications` as unknown as Array<{id:string}>;
          const ids = normalizeNotificationIds([...d1Ids, ...neonRows.map(row => row.id)]);
          if (!ids.length) return Response.json({ deleted: 0, all: true }, { headers: JSON_HEADERS });
          await tombstoneSportNotificationIds(env, ids, NOTIFICATION_TOMBSTONE_REASONS.userDelete);
          const deleted = await sql`DELETE FROM sport_notifications WHERE id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)) RETURNING id`;
          const mutations = d1MutationsFor(ids);
          try { if (mutations.length) await env.DB.batch(mutations); } catch (mirrorError) {
            console.warn("D1 bulk notification delete mirror deferred", String(mirrorError));
            const operationId = await stableOperationId("sport_notifications|delete|all|" + ids.join("|"));
            await appendFallbackWriteGroups(env.DB as unknown as D1FailoverDatabase, [{
              mutations: mutations as unknown as D1FailoverStatement[],
              entry: { operationId, entity: "sport_notifications", rowKey: "all:" + ids.length, operation: "delete", payload: { ids } }
            }]).catch(journalError => console.warn("Could not journal D1 bulk notification delete", String(journalError)));
          }
          return Response.json({ deleted: deleted.length, all: true }, { headers: JSON_HEADERS });
        } catch (error) {
          // A failed Neon bulk delete must not turn a successful local clear into
          // a user-facing failure. Tombstone and journal the D1 side for replay.
          console.warn("Neon bulk notification deletion deferred; using D1 journal fallback", String(error));
          const ids = normalizeNotificationIds(d1Ids);
          if (!ids.length) return Response.json({ deleted: 0, all: true, pendingSync: true }, { headers: JSON_HEADERS });
          await tombstoneSportNotificationIds(env, ids, NOTIFICATION_TOMBSTONE_REASONS.userDelete, false);
          const mutations = d1MutationsFor(ids);
          const operationId = await stableOperationId("sport_notifications|delete|all|" + ids.join("|"));
          await appendFallbackWriteGroups(env.DB as unknown as D1FailoverDatabase, [{
            mutations: mutations as unknown as D1FailoverStatement[],
            entry: { operationId, entity: "sport_notifications", rowKey: "all:" + ids.length, operation: "delete", payload: { ids } }
          }]);
          return Response.json({ deleted: ids.length, all: true, pendingSync: true }, { headers: JSON_HEADERS });
        }
      } catch {
        return Response.json({ error: "Suppression des notifications impossible." }, { status: 503, headers: JSON_HEADERS });
      }
    }
    if (url.pathname === "/api/stats/history" && request.method === "GET") {
      const sport = (url.searchParams.get("sport") || "football").toLowerCase();
      const days = Math.min(90, Math.max(7, Number(url.searchParams.get("days") || 90)));
      if (!SPORTS[sport]) return Response.json({ error: "Sport non pris en charge." }, { status: 400, headers: JSON_HEADERS });
      const end = new Date();
      const start = new Date(end.getTime() - (days - 1) * 86400000);
      const from = start.toISOString().slice(0, 10);
      const to = end.toISOString().slice(0, 10);
      const cacheKey = "stats-history:v4:" + sport + ":" + from + ":" + to;
      try {
        const cached = await env.CACHE.get(cacheKey);
        if (cached) return new Response(cached, { headers: JSON_HEADERS });
        let providerMatches: FeedMatch[] = [];
        let provider = env.NEON_DATABASE_URL ? "Historique local Neon" : "Historique local Cloudflare D1";
        let coverageFrom = from;
        let storedRows: FeedMatch[] = [];
        let archivedFootballMatches: FeedMatch[] = [];
        const fixtureSql = "SELECT f.id, f.provider_fixture_id, f.starts_at, f.status, f.home_score, f.away_score, f.provider, h.name AS home_team, h.provider_team_id AS home_team_id, h.logo_url AS home_team_logo, a.name AS away_team, a.provider_team_id AS away_team_id, a.logo_url AS away_team_logo, c.name AS competition FROM fixtures f LEFT JOIN teams h ON h.id = f.home_team_id LEFT JOIN teams a ON a.id = f.away_team_id LEFT JOIN competitions c ON c.id = f.competition_id WHERE f.sport_id = ? AND f.starts_at >= ? AND f.starts_at < ? AND lower(trim(f.status)) IN ('finished','ft','aet','pen','complete','completed','final','full time','ended','after extra time','after penalties','match finished') AND f.home_score IS NOT NULL AND f.away_score IS NOT NULL ORDER BY f.starts_at DESC LIMIT 1500";
        const archiveSql = "SELECT fixture_key AS id, starts_at, 'finished' AS status, home_score, away_score, home_team, away_team, competition, source AS provider FROM m_sports_training_fixtures WHERE sport = 'football' AND starts_at >= ? AND starts_at < ? ORDER BY starts_at DESC LIMIT 1500";
        if (env.NEON_DATABASE_URL) {
          try {
            const sql = neon(env.NEON_DATABASE_URL);
            storedRows = await sql`SELECT f.id,f.provider_fixture_id,f.starts_at,f.status,f.home_score,f.away_score,f.provider,
              h.name AS home_team,h.provider_team_id AS home_team_id,h.logo_url AS home_team_logo,
              a.name AS away_team,a.provider_team_id AS away_team_id,a.logo_url AS away_team_logo,c.name AS competition
              FROM fixtures f LEFT JOIN teams h ON h.id=f.home_team_id LEFT JOIN teams a ON a.id=f.away_team_id
              LEFT JOIN competitions c ON c.id=f.competition_id
              WHERE f.sport_id=${sport} AND f.starts_at >= ${from + "T00:00:00"} AND f.starts_at < ${to + "T23:59:59"}
              AND lower(trim(f.status)) IN ('finished','ft','aet','pen','complete','completed','final','full time','ended','after extra time','after penalties','match finished')
              AND f.home_score IS NOT NULL AND f.away_score IS NOT NULL ORDER BY f.starts_at DESC LIMIT 1500` as unknown as FeedMatch[];
            if (sport === "football") {
              archivedFootballMatches = await sql`SELECT fixture_key AS id,starts_at,'finished' AS status,home_score,away_score,home_team,away_team,competition,source AS provider
                FROM m_sports_training_fixtures WHERE sport='football' AND starts_at >= ${from + "T00:00:00"} AND starts_at < ${to + "T23:59:59"}
                ORDER BY starts_at DESC LIMIT 1500` as unknown as FeedMatch[];
            }
          } catch (error) {
            console.warn("Neon historical stats unavailable; trying D1 fallback", sport, String(error));
            if (await isD1DailyQuotaPaused(env)) {
              console.warn("D1 historical stats fallback paused; continuing with external sources", sport);
            } else try {
              const stored = await env.DB.prepare(fixtureSql).bind(sport, from + "T00:00:00", to + "T23:59:59").all<FeedMatch>();
              storedRows = stored.results ?? [];
              if (sport === "football") {
                const archive = await env.DB.prepare(archiveSql).bind(from + "T00:00:00", to + "T23:59:59").all<FeedMatch>();
                archivedFootballMatches = archive.results ?? [];
              }
            } catch (d1Error) {
              if (await pauseD1ForDailyReadQuota(env, d1Error)) {
                console.warn("D1 historical stats fallback skipped; continuing with external sources", sport);
              } else {
                throw d1Error;
              }
            }
          }
        } else {
          if (await isD1DailyQuotaPaused(env)) {
            console.warn("D1 historical stats read paused until quota reset", sport);
          } else try {
            const stored = await env.DB.prepare(fixtureSql).bind(sport, from + "T00:00:00", to + "T23:59:59").all<FeedMatch>();
            storedRows = stored.results ?? [];
            if (sport === "football") {
              const archive = await env.DB.prepare(archiveSql).bind(from + "T00:00:00", to + "T23:59:59").all<FeedMatch>();
              archivedFootballMatches = archive.results ?? [];
            }
          } catch (d1Error) {
            if (await pauseD1ForDailyReadQuota(env, d1Error)) {
              console.warn("D1 historical stats read skipped until quota reset", sport);
            } else {
              throw d1Error;
            }
          }
        }
        if (archivedFootballMatches.length && !storedRows.length) provider = "OpenFootball CC0 · archives historiques locales";
        // Use the native training archive as a genuine fallback for the public stats page.
        const localMatches: FeedMatch[] = [...storedRows, ...archivedFootballMatches].map((row) => ({
          ...row, id: row.provider_fixture_id ?? row.id, start_time: row.starts_at,
          home_score: row.home_score, away_score: row.away_score,
          status: row.status, provider: row.provider
        } as FeedMatch));
        if (sport === "football" && env.API_SPORTS_KEY) {
          try {
            providerMatches = await fetchApiSportsFootball(env, from, to);
            if (providerMatches.length) provider = "API-SPORTS · API-Football (historique)";
          } catch (error) { console.warn("API-SPORTS historical football fallback", error); }
        }
        if (SPORT_SCORE_HISTORY.has(sport)) {
          try {
            const sportScoreStart = new Date(Math.max(Date.parse(from + "T00:00:00Z"), Date.parse(to + "T00:00:00Z") - 13 * 86400000)).toISOString().slice(0, 10);
            const sportScoreMatches = await fetchSportScoreHistory(env, sport, sportScoreStart, to);
            if (sportScoreMatches.length && !localMatches.length) coverageFrom = sportScoreStart;
            if (sportScoreMatches.length) {
              providerMatches = [...providerMatches, ...sportScoreMatches];
              provider = providerMatches.some((match) => match.provider === "API-SPORTS")
                ? "API-SPORTS + SportScore · historique"
                : "SportScore · historique (90 jours)";
              await persistProviderFixtures(env, sport, "SportScore", sportScoreMatches).catch((error) => console.warn("SportScore history persistence failed", error));
            }
          } catch (error) { console.warn("SportScore historical fallback", sport, error); }
        }
        if (!providerMatches.length && ESPN_FEEDS[sport]) {
          try {
            providerMatches = await fetchEspnMatches(sport, from + "-" + to);
            if (providerMatches.length) provider = "ESPN · historique public";
          } catch (error) { console.warn("ESPN historical fallback", sport, error); }
        }
        if (!providerMatches.length && !localMatches.length) {
          const fallbackDays = Math.min(days, 14);
          const fallbackStart = new Date(end.getTime() - (fallbackDays - 1) * 86400000);
          coverageFrom = fallbackStart.toISOString().slice(0, 10);
          const dates = Array.from({ length: fallbackDays }, (_, index) => new Date(fallbackStart.getTime() + index * 86400000).toISOString().slice(0, 10));
          const daily = await Promise.all(dates.map(async (date) => {
            try {
              const response = await fetchWithTimeout("https://www.thesportsdb.com/api/v1/json/123/eventsday.php?d=" + date + "&s=" + encodeURIComponent(SPORTS[sport]), { headers: { Accept: "application/json" } });
              if (!response.ok) return [];
              const payload = await response.json() as { events?: FeedMatch[] | null };
              return Array.isArray(payload.events) ? payload.events : [];
            } catch { return []; }
          }));
          providerMatches = daily.flat();
          if (providerMatches.length) provider = "TheSportsDB · historique récent (couverture gratuite limitée)";
        }
        const apiSportsHistory = providerMatches.filter((match) => match.provider === "API-SPORTS");
        if (apiSportsHistory.length && sport === "football") {
          await persistProviderFixtures(env, sport, "API-SPORTS", apiSportsHistory).catch((error) => console.warn("Historical fixture persistence failed", error));
        }
        const all = [...providerMatches, ...localMatches];
        const seen = new Set<string>();
        const results = all.filter((match) => {
          const date = feedText(match.start_time ?? match.dateEvent ?? match.date ?? match.date_utc, "").slice(0, 10);
          const status = feedStatus(match);
          const teams = feedTeams(match);
          const identity = [sport, teams.home, teams.away, date].join("|").toLowerCase();
          if (!date || date < coverageFrom || date > to || teams.home === "Équipe à confirmer" || teams.away === "Équipe à confirmer" || seen.has(identity)) return false;
          if (!/finished|full.?time|ended|final|ft|aet|pen|terminé|match terminé|complete|after extra time|after penalties/i.test(status)) return false;
          seen.add(identity);
          return true;
        }).map((match) => ({
          id: feedText(match.id ?? match.eventId ?? match.idEvent ?? match.fixture_id, ""),
          date: feedText(match.start_time ?? match.dateEvent ?? match.date ?? match.date_utc, "").slice(0, 10),
          competition: feedText(match.competition ?? match.league ?? match.strLeague, "Compétition"),
          home: feedTeams(match).home, away: feedTeams(match).away,
          homeScore: Number(match.home_score ?? match.homeScore ?? match.intHomeScore ?? match.score_home),
          awayScore: Number(match.away_score ?? match.awayScore ?? match.intAwayScore ?? match.score_away),
          status: feedStatus(match)
        })).filter((match) => Number.isFinite(match.homeScore) && Number.isFinite(match.awayScore))
          .sort((a, b) => b.date.localeCompare(a.date));
        if (localMatches.length && providerMatches.length) provider += " + fournisseurs sportifs";
        else if (localMatches.length && !providerMatches.length && !env.NEON_DATABASE_URL) provider = "Cloudflare D1 · résultats conservés";
        const body = JSON.stringify({
          sport, from: coverageFrom, to, requestedDays: days,
          coverageDays: new Set(results.map((match) => match.date)).size,
          matches: results, fetchedAt: new Date().toISOString(),
          coverage: { requestedDays: days, returnedMatches: results.length, localArchiveUsed: localMatches.length > 0 }
        });
        await cachePut(env, cacheKey, body, { expirationTtl: 900 }).catch(() => undefined);
        return new Response(body, { headers: JSON_HEADERS });
      } catch (error) {
        console.error("Historical sports stats unavailable", sport, error);
        return Response.json({ error: "Les résultats historiques sont momentanément indisponibles." }, { status: 502, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/api/match-weather" && request.method === "GET") {
      const city = (url.searchParams.get("city") || "").trim().slice(0, 100);
      const date = url.searchParams.get("date") || doualaDateKey();
      if (!city || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return Response.json({ error: "Ville et date ISO requises." }, { status: 400, headers: JSON_HEADERS });
      const cacheKey = "match-weather:v2:" + city.toLowerCase() + ":" + date;
      const cached = await env.CACHE.get(cacheKey);
      if (cached) return new Response(cached, { headers: JSON_HEADERS });
      try {
        const geocode = new URL("https://geocoding-api.open-meteo.com/v1/search");
        geocode.searchParams.set("name", city);
        geocode.searchParams.set("count", "1");
        geocode.searchParams.set("language", "fr");
        geocode.searchParams.set("format", "json");
        const geoResponse = await fetchWithTimeout(geocode.toString(), { headers: { Accept: "application/json" } });
        if (!geoResponse.ok) throw new Error("Open-Meteo geocoding HTTP " + geoResponse.status);
        const geo = await geoResponse.json() as { results?: Array<{ name?: string; country?: string; latitude?: number; longitude?: number; elevation?: number; timezone?: string }> };
        const place = geo.results?.[0];
        if (!place || typeof place.latitude !== "number" || typeof place.longitude !== "number") {
          return Response.json({ available: false, message: "Coordonnées introuvables pour cette ville." }, { headers: JSON_HEADERS });
        }
        const weather = new URL("https://api.open-meteo.com/v1/forecast");
        weather.searchParams.set("latitude", String(place.latitude));
        weather.searchParams.set("longitude", String(place.longitude));
        weather.searchParams.set("hourly", "temperature_2m,relative_humidity_2m,precipitation,precipitation_probability,wind_speed_10m,weather_code");
        weather.searchParams.set("forecast_days", "16");
        weather.searchParams.set("timezone", place.timezone || "auto");
        const weatherResponse = await fetchWithTimeout(weather.toString(), { headers: { Accept: "application/json" } });
        if (!weatherResponse.ok) throw new Error("Open-Meteo forecast HTTP " + weatherResponse.status);
        const payload = await weatherResponse.json() as { hourly?: { time?: string[]; temperature_2m?: number[]; relative_humidity_2m?: number[]; precipitation?: number[]; precipitation_probability?: number[]; wind_speed_10m?: number[]; weather_code?: number[] }; elevation?: number };
        const times = payload.hourly?.time ?? [];
        const indexes = times.map((time, index) => time.slice(0, 10) === date ? index : -1).filter(index => index >= 0);
        const hourly = indexes.map(index => ({
          time: times[index],
          temperatureC: payload.hourly?.temperature_2m?.[index] ?? null,
          humidityPct: payload.hourly?.relative_humidity_2m?.[index] ?? null,
          precipitationMm: payload.hourly?.precipitation?.[index] ?? null,
          precipitationProbabilityPct: payload.hourly?.precipitation_probability?.[index] ?? null,
          windKph: payload.hourly?.wind_speed_10m?.[index] ?? null,
          weatherCode: payload.hourly?.weather_code?.[index] ?? null
        }));
        const body = JSON.stringify({ available: hourly.length > 0, place: { name: place.name, country: place.country, latitude: place.latitude, longitude: place.longitude, elevationM: place.elevation ?? payload.elevation ?? null }, date, hourly, apiKeyRequired: false, note: "Prévisions météo du secteur géographique, pas mesure directe de l'état de la pelouse ou de l'intérieur du stade." });
        await cachePut(env, cacheKey, body, { expirationTtl: 21600 }).catch(() => undefined);
        return new Response(body, { headers: JSON_HEADERS });
      } catch (error) {
        console.warn("Open-Meteo match weather unavailable", city, date, error);
        return Response.json({ available: false, error: "Prévisions météo indisponibles." }, { status: 502, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/api/match-injuries" && request.method === "GET") {
      const fixtureId = url.searchParams.get("fixture") || "";
      if (!/^[0-9]{1,12}$/.test(fixtureId)) return Response.json({ error: "Identifiant de rencontre invalide." }, { status: 400, headers: JSON_HEADERS });
      if (!env.API_SPORTS_KEY) return Response.json({ available: false, message: "Les informations de disponibilité des joueurs ne sont pas configurées." }, { status: 503, headers: JSON_HEADERS });
      try {
        const cacheKey = "match-injuries:v2:" + fixtureId;
        const cached = await env.CACHE.get(cacheKey);
        if (cached) return new Response(cached, { headers: JSON_HEADERS });
        const response = await fetchWithTimeout("https://v3.football.api-sports.io/injuries?fixture=" + encodeURIComponent(fixtureId), {
          headers: { "x-apisports-key": env.API_SPORTS_KEY, Accept: "application/json" }
        });
        if (!response.ok) throw new Error("API-Football injuries HTTP " + response.status);
        const payload = await response.json() as { response?: Array<Record<string, unknown>>; errors?: unknown };
        if (payload.errors && Object.keys(payload.errors as Record<string, unknown>).length) throw new Error("API-Football returned provider errors");
        const injuries = (Array.isArray(payload.response) ? payload.response : []).map(item => {
          const player = item.player && typeof item.player === "object" ? item.player as Record<string, unknown> : {};
          const team = item.team && typeof item.team === "object" ? item.team as Record<string, unknown> : {};
          return {
            player: feedText(player.name, "Joueur non identifié"),
            team: feedText(team.name, "Équipe non identifiée"),
            type: feedText(player.type ?? player.reason, "Indisponibilité non précisée"),
            reason: feedText(player.reason, "Non communiqué"),
            photo: feedText(player.photo, "")
          };
        });
        const body = JSON.stringify({ fixtureId, available: injuries.length > 0, injuries, fetchedAt: new Date().toISOString(), message: injuries.length ? "Indisponibilités signalées pour cette rencontre ; leur importance sportive doit être évaluée séparément." : "Aucune indisponibilité signalée pour cette rencontre." });
        await cachePut(env, cacheKey, body, { expirationTtl: 21600 }).catch(() => undefined);
        return new Response(body, { headers: JSON_HEADERS });
      } catch (error) {
        console.warn("API-Football injuries unavailable", fixtureId, error);
        return Response.json({ available: false, error: "Les informations de disponibilité des joueurs sont momentanément indisponibles." }, { status: 502, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/api/match-center" && request.method === "GET") {
      const sport = (url.searchParams.get("sport") || "football").toLowerCase();
      const home = (url.searchParams.get("home") || "").trim().slice(0, 120);
      const away = (url.searchParams.get("away") || "").trim().slice(0, 120);
      const startsAt = url.searchParams.get("startsAt") || "";
      const kickoff = Date.parse(startsAt);
      if (!SPORTS[sport] || !home || !away || teamIdentity(home) === teamIdentity(away) || !Number.isFinite(kickoff)) {
        return Response.json({ error: "Sport, deux clubs distincts et horaire valide sont obligatoires." }, { status: 400, headers: JSON_HEADERS });
      }
      if (!env.NEON_DATABASE_URL) return Response.json({ error: "Le centre de rencontres partagé est momentanément indisponible." }, { status: 503, headers: JSON_HEADERS });
      try {
        const sql = neon(env.NEON_DATABASE_URL);
        const dayStart = new Date(kickoff - 36 * 3600000).toISOString();
        const dayEnd = new Date(kickoff + 36 * 3600000).toISOString();
        const [fixtures, predictions, archived] = await Promise.all([
          sql`SELECT f.id, f.sport_id AS sport, f.starts_at AS "startsAt", f.status,
              f.home_score AS "homeScore", f.away_score AS "awayScore",
              f.provider, f.provider_fixture_id AS "providerFixtureId",
              h.name AS home, a.name AS away, c.name AS competition
            FROM fixtures f
            JOIN teams h ON h.id = f.home_team_id
            JOIN teams a ON a.id = f.away_team_id
            LEFT JOIN competitions c ON c.id = f.competition_id
            WHERE f.sport_id = ${sport} AND f.starts_at >= ${dayStart} AND f.starts_at < ${dayEnd}
            ORDER BY ABS(EXTRACT(EPOCH FROM (f.starts_at::timestamptz - ${startsAt}::timestamptz))) ASC
            LIMIT 100` as unknown as Array<Record<string, unknown>>,
          sql`SELECT id, sport, league, game, game_time_utc AS "gameTimeUtc",
              market, selection, model_probability_pct AS "modelProbabilityPct",
              fair_odds AS "fairOdds", bookmaker_odds AS "bookmakerOdds",
              bookmaker_name AS "bookmakerName", bookmaker_market AS "bookmakerMarket",
              bookmaker_probability_pct AS "bookmakerProbabilityPct",
              value_edge_pct AS "valueEdgePct", expected_value_pct AS "expectedValuePct",
              odds_provider AS "oddsProvider", odds_updated_at AS "oddsUpdatedAt",
              confidence, verdict, model_version AS "modelVersion", created_at AS "createdAt"
            FROM ai_predictions
            WHERE sport = ${sport} AND provider = 'M Sports local'
              AND (sport <> 'football' OR model_version = '2.0.0')
              AND game_time_utc >= ${dayStart} AND game_time_utc < ${dayEnd}
            ORDER BY created_at DESC LIMIT 100` as unknown as Array<Record<string, unknown>>,
          sql`SELECT fixture_key AS id, competition, home_team AS home, away_team AS away,
              starts_at AS "startsAt", home_score AS "homeScore", away_score AS "awayScore"
            FROM m_sports_training_fixtures
            WHERE sport = ${sport} AND starts_at >= ${dayStart} AND starts_at < ${dayEnd}
            ORDER BY starts_at DESC LIMIT 100` as unknown as Array<Record<string, unknown>>
        ]);
        const fixture = fixtures.find(row =>
          oddsTeamNamesMatch(row.home, home) && oddsTeamNamesMatch(row.away, away)
          && Math.abs(Date.parse(String(row.startsAt)) - kickoff) <= 36 * 3600000
        ) ?? null;
        const historicalFixture = archived.find(row =>
          oddsTeamNamesMatch(row.home, home) && oddsTeamNamesMatch(row.away, away)
          && Math.abs(Date.parse(String(row.startsAt)) - kickoff) <= 36 * 3600000
        ) ?? null;
        const predictionRows = predictions.filter(row => {
          const [predictionHome, predictionAway] = String(row.game || "").split(/\s+[–—-]\s+/);
          return predictionHome && predictionAway
            && oddsTeamNamesMatch(predictionHome, home) && oddsTeamNamesMatch(predictionAway, away)
            && Math.abs(Date.parse(String(row.gameTimeUtc)) - kickoff) <= 36 * 3600000;
        });
        const prediction = predictionRows.find(row => /1x2|head to head|match result|winner/i.test(String(row.market || "")))
          ?? predictionRows[0] ?? null;
        const match = fixture ?? historicalFixture;
        const actualScore = match && match.homeScore != null && match.awayScore != null
          ? { home: Number(match.homeScore), away: Number(match.awayScore) } : null;
        return Response.json({
          sport,
          fixture: match ? {
            id: String(match.id), home: String(match.home), away: String(match.away),
            competition: String(match.competition || ""), startsAt: String(match.startsAt),
            status: String(fixture?.status || (actualScore ? "finished" : "scheduled")),
            provider: fixture?.provider || "M Sports training archive",
            providerFixtureId: fixture?.providerFixtureId || null,
            score: actualScore
          } : null,
          prediction: prediction ? {
            id: String(prediction.id), market: String(prediction.market), selection: String(prediction.selection),
            modelProbabilityPct: Number(prediction.modelProbabilityPct), fairOdds: Number(prediction.fairOdds),
            confidence: String(prediction.confidence || ""), verdict: String(prediction.verdict || ""),
            modelVersion: String(prediction.modelVersion || "")
          } : null,
          odds: prediction?.bookmakerOdds != null ? {
            decimal: Number(prediction.bookmakerOdds), bookmaker: prediction.bookmakerName || null,
            market: prediction.bookmakerMarket || null, impliedProbabilityPct: prediction.bookmakerProbabilityPct == null ? null : Number(prediction.bookmakerProbabilityPct),
            valueEdgePct: prediction.valueEdgePct == null ? null : Number(prediction.valueEdgePct),
            expectedValuePct: prediction.expectedValuePct == null ? null : Number(prediction.expectedValuePct),
            provider: prediction.oddsProvider || null, updatedAt: prediction.oddsUpdatedAt || null
          } : null,
          linkedPredictionCount: predictionRows.length,
          source: "Neon · fixtures + ai_predictions + m_sports_training_fixtures",
          updatedAt: new Date().toISOString()
        }, { headers: JSON_HEADERS });
      } catch (error) {
        console.error("Shared match center lookup failed", error);
        return Response.json({ error: "Impossible de réunir les données de cette rencontre pour le moment." }, { status: 503, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/api/bookmaker-odds" && request.method === "GET") {
      const fixtureId = url.searchParams.get("fixture") || "";
      const oddsFixtureId = url.searchParams.get("oddsFixture") || "";
      const sport = (url.searchParams.get("sport") || "football").toLowerCase();
      const home = url.searchParams.get("home") || "";
      const away = url.searchParams.get("away") || "";
      const competition = url.searchParams.get("competition") || "";
      const modelProbRaw = (url.searchParams.get("modelProb") || "").split(",").map(value => Number(value));
      const modelProbabilities = modelProbRaw.length === 3 && modelProbRaw.every(value => Number.isFinite(value) && value >= 0 && value <= 100) && Math.abs(modelProbRaw.reduce((sum,value)=>sum+value,0)-100)<=2 ? {home:modelProbRaw[0],draw:modelProbRaw[1],away:modelProbRaw[2]} : null;
      const startsAt = url.searchParams.get("startsAt");
      if (fixtureId && !/^[0-9]{1,12}$/.test(fixtureId)) return Response.json({ error: "Identifiant de rencontre invalide." }, { status: 400, headers: JSON_HEADERS });
      if (oddsFixtureId && !/^[A-Za-z0-9_-]{1,64}$/.test(oddsFixtureId)) return Response.json({ error: "Identifiant bookmaker invalide." }, { status: 400, headers: JSON_HEADERS });
      if (!fixtureId && !oddsFixtureId && (!home.trim() || !away.trim() || !startsAt)) return Response.json({ error: "La rencontre doit être identifiée par ses deux équipes et son horaire." }, { status: 400, headers: JSON_HEADERS });
      // FixtureOdds public demo remains available without an account or API key.
      const identity = oddsFixtureId ? "oddspapi-fixture:" + oddsFixtureId : fixtureId ? "fixture:" + fixtureId : [sport,normalizeOddsName(competition),normalizeOddsName(home),normalizeOddsName(away),startsAt].join(":");
      // v4 discards the former global-upcoming cache, which only contained eight events across all sports.
      const forceOddsRefresh = url.searchParams.get("refresh") === "1";
      // v5 invalidates stale 30-minute unavailable responses from earlier releases.
      const cacheKey = "bookmaker-odds:v6:" + await stableOperationId(identity);
      const staleOddsKey = "bookmaker-odds:last-known:v1:" + await stableOperationId(identity);
      // Bound the complete multi-provider lookup, not only each individual HTTP call.
      // The UI must receive a usable response before its own request deadline.
      const oddsDeadline = Date.now() + 18000;
      const oddsRemaining = () => oddsDeadline - Date.now();
      const oddsFetch = (input: RequestInfo | URL, init: RequestInit = {}, perCallMs = 4500) => {
        const remaining = oddsRemaining();
        if (remaining < 500) throw new Error("Bookmaker lookup deadline reached");
        return fetchWithTimeout(input, init, Math.max(500, Math.min(perCallMs, remaining)));
      };
      const providerDiagnostics: Array<{provider:string;status:"available"|"empty"|"error"|"skipped";detail?:string}> = [];
      try {
        const cached = forceOddsRefresh ? null : await env.CACHE.get(cacheKey);
        if (cached) {
          const parsed = JSON.parse(cached) as {available?:boolean};
          if (parsed.available) return new Response(cached, { headers: JSON_HEADERS });
          const age = Number(await env.CACHE.get(cacheKey + ":stored-at") || 0);
          if (age && Date.now() - age < 30000) return new Response(cached, { headers: JSON_HEADERS });
        }
        let bookmakers: Array<{id?:string|number|null;name:string;bets:Array<{id?:string|number|null;name:string;updatedAt?:string;values:Array<{label:string;odd:number;suspended?:boolean}>}>}> = [];
        let fetchedAt = new Date().toISOString();
        let provider = "";

        if (env.ODDSPAPI_API_KEY && home && away && startsAt && ODDS_PAPI_SPORT_IDS[sport]) {
          try {
          const expectedTime=Date.parse(startsAt);
          if(Number.isFinite(expectedTime)){
            const kickoff=new Date(expectedTime);
            const dayStart=Date.UTC(kickoff.getUTCFullYear(),kickoff.getUTCMonth(),kickoff.getUTCDate());
            const from=new Date(dayStart).toISOString(), to=new Date(dayStart+24*60*60*1000-1000).toISOString();
            let oddsFixture: Record<string,unknown>|undefined;
            if(oddsFixtureId){
              // The schedule already carries the provider's fixture ID; query it directly.
              oddsFixture={fixtureId:oddsFixtureId};
            } else {
              const fixtureCacheKey="oddspapi:fixtures:v1:"+sport+":"+from.slice(0,10);
              let fixtureRaw=forceOddsRefresh?null:await env.CACHE.get(fixtureCacheKey);
              if(!fixtureRaw){
                const fixtureUrl=new URL("https://api.oddspapi.io/v4/fixtures");
                fixtureUrl.searchParams.set("sportId",String(ODDS_PAPI_SPORT_IDS[sport]));
                fixtureUrl.searchParams.set("from",from); fixtureUrl.searchParams.set("to",to);
                fixtureUrl.searchParams.set("statusId","0");
                // Resolve the fixture even when OddsPapi has not published prices yet;
                // this allows the odds endpoint and other providers to be tried independently.
                fixtureUrl.searchParams.set("apiKey",env.ODDSPAPI_API_KEY);
                const fixtureResponse=await oddsFetch(fixtureUrl.toString(),{headers:{Accept:"application/json"}},3500);
                if(!fixtureResponse.ok) throw new Error("OddsPapi fixtures HTTP "+fixtureResponse.status);
                const fixturePayload=await fixtureResponse.json() as unknown;
                fixtureRaw=JSON.stringify(Array.isArray(fixturePayload)?fixturePayload:[]);
                await cachePut(env, fixtureCacheKey,fixtureRaw,{expirationTtl:1800}).catch(()=>undefined);
              }
              const fixtureRows=JSON.parse(fixtureRaw) as Array<Record<string,unknown>>;
              oddsFixture=fixtureRows.find(row=>oddsPapiTeamMatches(row,home,away,startsAt));
            }
            if(oddsFixture?.fixtureId){
              const oddsCacheKey="oddspapi:odds:v1:"+String(oddsFixture.fixtureId);
              let oddsRaw=forceOddsRefresh?null:await env.CACHE.get(oddsCacheKey);
              if(!oddsRaw){
                const oddsUrl=new URL("https://api.oddspapi.io/v4/odds");
                oddsUrl.searchParams.set("fixtureId",String(oddsFixture.fixtureId));
                 oddsUrl.searchParams.set("language","fr"); oddsUrl.searchParams.set("verbosity","3");
                oddsUrl.searchParams.set("apiKey",env.ODDSPAPI_API_KEY);
                const oddsResponse=await oddsFetch(oddsUrl.toString(),{headers:{Accept:"application/json"}},3500);
                if(!oddsResponse.ok) throw new Error("OddsPapi odds HTTP "+oddsResponse.status);
                oddsRaw=JSON.stringify(await oddsResponse.json());
                await cachePut(env, oddsCacheKey,oddsRaw,{expirationTtl:900}).catch(()=>undefined);
              }
              const oddsPayload=JSON.parse(oddsRaw) as Record<string,unknown>;
               const marketsCacheKey="oddspapi:markets:v1:fr";
              let marketsRaw=forceOddsRefresh?null:await env.CACHE.get(marketsCacheKey);
              if(!marketsRaw){
                const marketsUrl=new URL("https://api.oddspapi.io/v4/markets");
                 marketsUrl.searchParams.set("language","fr");
                marketsUrl.searchParams.set("apiKey",env.ODDSPAPI_API_KEY);
                const marketsResponse=await oddsFetch(marketsUrl.toString(),{headers:{Accept:"application/json"}},2500);
                if(!marketsResponse.ok) throw new Error("OddsPapi markets HTTP "+marketsResponse.status);
                const marketsPayload=await marketsResponse.json() as unknown;
                marketsRaw=JSON.stringify(Array.isArray(marketsPayload)?marketsPayload:[]);
                await cachePut(env, marketsCacheKey,marketsRaw,{expirationTtl:86400}).catch(()=>undefined);
              }
              const marketDefinitions=JSON.parse(marketsRaw) as Array<Record<string,unknown>>;
              bookmakers=oddsPapiBookmakers(oddsPayload,marketDefinitions);
              if(bookmakers.length){fetchedAt=String(oddsPayload.updatedAt??oddsFixture.updatedAt??new Date().toISOString());provider="OddsPapi";providerDiagnostics.push({provider:"OddsPapi",status:"available"});}
              else providerDiagnostics.push({provider:"OddsPapi",status:"empty",detail:"La rencontre est identifiée, mais aucun marché exploitable n’a été renvoyé."});
            } else providerDiagnostics.push({provider:"OddsPapi",status:"empty",detail:"Rencontre non retrouvée dans le calendrier du fournisseur."});
          } else providerDiagnostics.push({provider:"OddsPapi",status:"empty",detail:"Horaire de la rencontre invalide."});
          } catch (oddsPapiError) {
            providerDiagnostics.push({provider:"OddsPapi",status:"error",detail:String(oddsPapiError).slice(0,180)});
            console.warn("OddsPapi unavailable; trying configured fallback providers", sport, String(oddsPapiError));
          }
        } else providerDiagnostics.push({provider:"OddsPapi",status:"skipped",detail:"Clé API absente, sport non pris en charge ou informations de match incomplètes."});
        let apiFootballFixtureId = fixtureId;
        if (!bookmakers.length && !apiFootballFixtureId && sport === "football" && env.API_SPORTS_KEY && home && away && startsAt && oddsRemaining() > 2500) {
          try {
            const kickoff = new Date(startsAt);
            const localDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Douala", year: "numeric", month: "2-digit", day: "2-digit" }).format(kickoff);
            const fixtureCacheKey = "api-sports:football:odds-fixtures:" + localDate;
            let fixtureRaw = forceOddsRefresh ? null : await env.CACHE.get(fixtureCacheKey);
            if (!fixtureRaw) {
              const fixtureUrl = new URL("https://v3.football.api-sports.io/fixtures");
              fixtureUrl.searchParams.set("date", localDate);
              fixtureUrl.searchParams.set("timezone", "Africa/Douala");
              const fixtureResponse = await oddsFetch(fixtureUrl.toString(), { headers: { "x-apisports-key": env.API_SPORTS_KEY, Accept: "application/json" } }, 3500);
              if (!fixtureResponse.ok) throw new Error("API-Football fixtures HTTP " + fixtureResponse.status);
              const fixturePayload = await fixtureResponse.json() as { response?: Array<Record<string,unknown>>; errors?: unknown };
              if (fixturePayload.errors && Object.keys(fixturePayload.errors as Record<string,unknown>).length) throw new Error("API-Football fixture lookup returned provider errors");
              fixtureRaw = JSON.stringify(Array.isArray(fixturePayload.response) ? fixturePayload.response : []);
              await cachePut(env, fixtureCacheKey, fixtureRaw, { expirationTtl: 600 }).catch(() => undefined);
            }
            const fixtureRows = JSON.parse(fixtureRaw) as Array<Record<string,unknown>>;
            const matchingFixture = fixtureRows.find(row => apiSportsFixtureMatches(row, home, away, startsAt));
            const apiFixture = matchingFixture?.fixture && typeof matchingFixture.fixture === "object" ? matchingFixture.fixture as Record<string,unknown> : {};
            if (apiFixture.id !== undefined && apiFixture.id !== null) apiFootballFixtureId = String(apiFixture.id);
          } catch (fixtureLookupError) {
            console.warn("API-Football fixture match lookup unavailable", sport, String(fixtureLookupError));
          }
        }
        if (!bookmakers.length && apiFootballFixtureId && env.API_SPORTS_KEY && oddsRemaining() > 1000) {
          try {
            const response = await oddsFetch("https://v3.football.api-sports.io/odds?fixture=" + encodeURIComponent(apiFootballFixtureId), { headers: { "x-apisports-key": env.API_SPORTS_KEY, Accept: "application/json" } },3500);
            if (!response.ok) throw new Error("API-Football odds HTTP " + response.status);
            const payload = await response.json() as { response?: Array<Record<string, unknown>>; errors?: unknown };
            if (payload.errors && Object.keys(payload.errors as Record<string, unknown>).length) throw new Error("API-Football returned provider errors");
            const rows = Array.isArray(payload.response) ? payload.response : [];
            bookmakers = rows.flatMap(row => Array.isArray(row.bookmakers) ? (row.bookmakers as Array<Record<string, unknown>>).map(bookmaker => ({
              id: bookmaker.id as string|number|null,
              name: feedText(bookmaker.name, "Bookmaker"),
              bets: Array.isArray(bookmaker.bets) ? (bookmaker.bets as Array<Record<string, unknown>>).map(bet => ({
                id: bet.id as string|number|null,
                name: feedText(bet.name, "Marché"),
                values: Array.isArray(bet.values) ? (bet.values as Array<Record<string, unknown>>).map(value => ({
                  label: feedText(value.value, "Sélection"), odd: Number(value.odd), suspended: Boolean(value.suspended)
                })).filter(value => Number.isFinite(value.odd) && value.odd > 1) : []
              })) : []
            })) : []);
            provider = "API-Football";
            providerDiagnostics.push({provider:"API-Football",status:bookmakers.length?"available":"empty"});
          } catch (apiFootballOddsError) {
            providerDiagnostics.push({provider:"API-Football",status:"error",detail:String(apiFootballOddsError).slice(0,180)});
            console.warn("API-Football odds unavailable; continuing to next bookmaker provider", String(apiFootballOddsError));
          }
        }
        if (!bookmakers.length && env.THE_ODDS_API_KEY && home && away && oddsRemaining() > 1000) {
          try {
          const oddsSportKey = theOddsApiSportKey(sport, competition);
          const oddsKey = "bookmaker-odds:the-odds-api:" + oddsSportKey + ":v2";
          let cachedOdds = forceOddsRefresh ? null : await env.CACHE.get(oddsKey);
          if (!cachedOdds) {
            // "upcoming" only returns the next eight events across all sports.
            // Query the actual league feed whenever the competition is known.
            const response = await oddsFetch("https://api.the-odds-api.com/v4/sports/" + encodeURIComponent(oddsSportKey) + "/odds?regions=eu&markets=h2h&oddsFormat=decimal", { headers: { "x-api-key": env.THE_ODDS_API_KEY, Accept: "application/json" } },3000);
            if (!response.ok) throw new Error("The Odds API " + oddsSportKey + " HTTP " + response.status);
            const payload = await response.json() as Array<Record<string, unknown>>;
            cachedOdds = JSON.stringify({ events: Array.isArray(payload) ? payload : [], fetchedAt: new Date().toISOString(), remaining: response.headers.get("x-requests-remaining") });
            await cachePut(env, oddsKey, cachedOdds, { expirationTtl: oddsSportKey === "upcoming" ? 600 : 1800 }).catch(() => undefined);
          }
          const parsed = JSON.parse(cachedOdds) as { events?:Array<Record<string,unknown>>;fetchedAt?:string };
          const events = Array.isArray(parsed.events) ? parsed.events : [];
          const event = events.find(item => oddsApiEventMatches(item, home, away, startsAt));
          if (event) {
            const markets = oddsApiEventMarkets(event);
            const byBookmaker = new Map<string, {name:string;bets:Array<{name:string;updatedAt:string;values:Array<{label:string;odd:number}>}>}>();
            for (const market of markets) {
              const current = byBookmaker.get(market.bookmaker) ?? {name:market.bookmaker,bets:[]};
              current.bets.push({name:market.market,updatedAt:market.updatedAt,values:market.values.filter(value=>value.odd>1).map(value=>({label:value.label,odd:value.odd}))});
              byBookmaker.set(market.bookmaker,current);
            }
            bookmakers = [...byBookmaker.values()];
            fetchedAt = parsed.fetchedAt || fetchedAt;
            provider = "The Odds API";
            providerDiagnostics.push({provider:"The Odds API",status:bookmakers.length?"available":"empty",detail:bookmakers.length?undefined:"Aucun événement correspondant ou aucun marché h2h."});
          } else providerDiagnostics.push({provider:"The Odds API",status:"empty",detail:"Aucun événement correspondant dans le flux de la compétition."});
          } catch (theOddsApiError) {
            providerDiagnostics.push({provider:"The Odds API",status:"error",detail:String(theOddsApiError).slice(0,180)});
            console.warn("The Odds API unavailable; continuing to public fallback", String(theOddsApiError));
          }
        }

        // Final no-account fallback: FixtureOdds public demo (limited 1xBet stat markets).
        // Authenticated providers with broader coverage always take precedence.
        if (!bookmakers.length && sport === "football" && home && away && startsAt && oddsRemaining() > 1000) {
          try {
            const demoHeaders = { Authorization: "Bearer demo", Accept: "application/json" };
            const fixturesResponse = await oddsFetch("https://fixtureodds.com/api/v1/1xbet/fixtures?family=corners",
              { headers: demoHeaders },2500);
            if (!fixturesResponse.ok) throw new Error("FixtureOdds demo fixtures HTTP " + fixturesResponse.status);
            const fixturesPayload = await fixturesResponse.json() as { data?: Array<Record<string, unknown>> };
            const fixtures = Array.isArray(fixturesPayload.data) ? fixturesPayload.data : [];
            const fixture = fixtures.find(row =>
              oddsTeamNamesMatch(row.home, home) && oddsTeamNamesMatch(row.away, away) &&
              oddsKickoffMatches(row.startsAt, startsAt)
            );
            if (fixture?.id) {
              const marketsResponse = await oddsFetch("https://fixtureodds.com/api/v1/1xbet/fixtures/" + encodeURIComponent(String(fixture.id)) + "/markets",
                { headers: demoHeaders },2500);
              if (!marketsResponse.ok) throw new Error("FixtureOdds demo markets HTTP " + marketsResponse.status);
              const marketsPayload = await marketsResponse.json() as { data?: Array<Record<string, unknown>> };
              const rows = Array.isArray(marketsPayload.data) ? marketsPayload.data : [];
              const bets = rows.map(market => {
                const selections = Array.isArray(market.selections) ? market.selections as Array<Record<string, unknown>> : [];
                const values = selections.filter(selection => selection.blocked !== true && selection.price != null)
                  .map(selection => ({
                    label: String(selection.name ?? "Sélection") + (selection.line == null ? "" : " " + String(selection.line)),
                    odd: Number(selection.price),
                    suspended: Boolean(selection.blocked)
                  })).filter(value => Number.isFinite(value.odd) && value.odd > 1);
                return {
                  name: String(market.name ?? "Marché"),
                  updatedAt: String(selections.find(selection => selection.updatedAt)?.updatedAt ?? fixture.pricedAt ?? new Date().toISOString()),
                  values
                };
              }).filter(bet => bet.values.length > 0);
              if (bets.length) {
                bookmakers = [{ name: "1xBet · source publique FixtureOdds", bets }];
                provider = "FixtureOdds · démo publique";
                fetchedAt = String(fixture.pricedAt ?? new Date().toISOString());
                providerDiagnostics.push({provider:"FixtureOdds",status:"available"});
              } else providerDiagnostics.push({provider:"FixtureOdds",status:"empty",detail:"Aucune cote publique trouvée pour cette rencontre."});
            } else providerDiagnostics.push({provider:"FixtureOdds",status:"empty",detail:"Rencontre absente du flux public."});
          } catch (error) {
            providerDiagnostics.push({provider:"FixtureOdds",status:"error",detail:String(error).slice(0,180)});
            console.warn("FixtureOdds public demo fallback unavailable", home + " - " + away, error);
          }
        }
        let historicalGoalRates: ReturnType<typeof deriveHistoricalGoalRates> = null;
        if (sport === "football" && home && away && startsAt && env.NEON_DATABASE_URL) {
          try { historicalGoalRates = await loadHistoricalBookmakerGoalRates(env, home, away, competition, startsAt); }
          catch (historyError) { console.warn("Historical bookmaker goal model unavailable; retaining calibrated 1X2 fallback", String(historyError)); }
        }
        const modelMethod = historicalGoalRates ? "historique réel des équipes (domicile/extérieur)" : modelProbabilities ? "Poisson ajusté au 1X2 M Sports (secours)" : "données insuffisantes";
        let staleOddsUsed = false;
        if (bookmakers.length) {
          await cachePut(env, staleOddsKey, JSON.stringify({bookmakers,provider,fetchedAt}), {expirationTtl: 86400}).catch(() => undefined);
        } else {
          // A provider outage or a temporary empty response should not erase
          // previously verified bookmaker prices for the same fixture.
          const staleRaw = await env.CACHE.get(staleOddsKey).catch(() => null);
          if (staleRaw) {
            try {
              const stale = JSON.parse(staleRaw) as {bookmakers?:typeof bookmakers;provider?:string;fetchedAt?:string};
              if (Array.isArray(stale.bookmakers) && stale.bookmakers.length) {
                bookmakers = stale.bookmakers;
                provider = stale.provider || "Dernières cotes enregistrées";
                fetchedAt = stale.fetchedAt || fetchedAt;
                staleOddsUsed = true;
              }
            } catch { /* Ignore malformed stale cache. */ }
          }
        }
        const analyzedBookmakers = bookmakers.map(bookmaker => ({ ...bookmaker, bets: analyzeOddsMarkets(bookmaker.bets, modelProbabilities, historicalGoalRates, { home, away }).map(bet => ({ ...bet, values: bet.values })) }));
        const body = JSON.stringify({ fixtureId: fixtureId || null, available: bookmakers.length > 0, stale: staleOddsUsed, bookmakers: analyzedBookmakers, modelAnalysis: { model: "M Sports", baseMarket: historicalGoalRates ? "historique réel des buts" : modelProbabilities ? "1X2 indépendant" : null, method: modelMethod, evaluatedSelections: analyzedBookmakers.reduce((sum,book)=>sum+book.bets.reduce((count,bet)=>count+bet.values.filter(value=>value.modelProbabilityPct!==null).length,0),0), notice: staleOddsUsed ? "Dernières cotes réellement reçues du bookmaker, conservées temporairement pendant l’indisponibilité du fournisseur. Vérifie l’horodatage avant toute utilisation." : historicalGoalRates ? "Probabilités calculées à partir des résultats historiques réels des deux équipes, de leur rendement domicile/extérieur et de la moyenne de buts de la compétition. Le 1X2 ajusté sert uniquement de secours si l’historique est insuffisant." : modelProbabilities ? "Historique réel insuffisant : approximation Poisson ajustée au 1X2 M Sports utilisée en secours. Les marchés non couverts restent non évalués." : "Historique des équipes et probabilité 1X2 absents : aucun marché secondaire n’est évalué." }, provider: provider || null, fetchedAt, providers:providerDiagnostics, message: staleOddsUsed ? "Dernières cotes enregistrées affichées ; actualisation fournisseur momentanément indisponible." : bookmakers.length ? "Cotes bookmaker réelles disponibles." : providerDiagnostics.some(item=>item.status==="error") ? "Les fournisseurs de cotes ont rencontré une erreur. Réessaie dans quelques instants." : "Aucun marché correspondant n’est actuellement publié pour cette rencontre." });
        await cachePut(env, cacheKey, body, { expirationTtl: bookmakers.length ? 120 : 30 }).catch(() => undefined);
        await cachePut(env, cacheKey + ":stored-at", String(Date.now()), { expirationTtl: 120 }).catch(() => undefined);
        return new Response(body, { headers: JSON_HEADERS });
      } catch (error) {
        console.error("Bookmaker odds unavailable", sport, fixtureId || home + " - " + away, error);
        const staleRaw = await env.CACHE.get(staleOddsKey).catch(() => null);
        if (staleRaw) {
          try {
            const stale = JSON.parse(staleRaw) as {bookmakers?:Array<{name:string;bets:Array<{name:string;updatedAt?:string;values:Array<{label:string;odd:number;suspended?:boolean}>}>}>;provider?:string;fetchedAt?:string};
            if (Array.isArray(stale.bookmakers) && stale.bookmakers.length) {
              const analyzed = stale.bookmakers.map(bookmaker => ({...bookmaker,bets:analyzeOddsMarkets(bookmaker.bets,modelProbabilities,null,{home,away})}));
              return Response.json({available:true,stale:true,bookmakers:analyzed,provider:stale.provider||"Dernières cotes enregistrées",fetchedAt:stale.fetchedAt||null,message:"Dernières cotes réellement reçues affichées pendant l’indisponibilité des fournisseurs.",modelAnalysis:{model:"M Sports",method:"Dernières probabilités disponibles",notice:"Les cotes peuvent être anciennes ; consulte l’horodatage."},providers:providerDiagnostics},{headers:JSON_HEADERS});
            }
          } catch { /* Ignore malformed stale cache and return the provider error. */ }
        }
        return Response.json({ available: false, error: "Les fournisseurs de cotes sont momentanément indisponibles et aucune cote antérieure n’est enregistrée pour ce match." }, { status: 502, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/api/intelligence/ratings" && request.method === "GET") {
      try {
        const sport=(url.searchParams.get("sport")||"").toLowerCase();if(sport&&!getSportModelProfile(sport))return Response.json({error:"Aucun modèle spécialisé pour ce sport."},{status:400,headers:JSON_HEADERS});const key="m-sports:ratings:v4:"+(sport||"all"),cached=await env.CACHE.get(key);
        if(cached)return new Response(cached,{headers:JSON_HEADERS});
        let rows: Array<{sport:string;team:string;rating:number;matches:number}> | {results:Array<{sport:string;team:string;rating:number;matches:number}>};
        if (env.NEON_DATABASE_URL) {
          try {
            if (sport) rows = await loadNeonRatings(env.NEON_DATABASE_URL, sport, 1000);
            else {
              const sql = neon(env.NEON_DATABASE_URL);
              rows = await sql`SELECT sport,team_name AS team,rating,matches FROM m_sports_team_ratings ORDER BY matches DESC LIMIT 5000` as unknown as Array<{sport:string;team:string;rating:number;matches:number}>;
            }
          } catch (error) {
            if (!isTransientDatabaseFailure(error)) throw error;
            console.warn("M Sports ratings using D1 after Neon outage", String(error));
            rows = sport
              ? await env.DB.prepare("SELECT sport, team_name AS team, rating, matches FROM m_sports_team_ratings WHERE sport = ? ORDER BY matches DESC LIMIT 1000").bind(sport).all()
              : await env.DB.prepare("SELECT sport, team_name AS team, rating, matches FROM m_sports_team_ratings ORDER BY matches DESC LIMIT 5000").all();
          }
        } else {
          rows = sport
            ? await env.DB.prepare("SELECT sport, team_name AS team, rating, matches FROM m_sports_team_ratings WHERE sport = ? ORDER BY matches DESC LIMIT 1000").bind(sport).all()
            : await env.DB.prepare("SELECT sport, team_name AS team, rating, matches FROM m_sports_team_ratings ORDER BY matches DESC LIMIT 5000").all();
        }
        const ratingRows = Array.isArray(rows) ? rows : rows.results ?? [];
        const profile=getSportModelProfile(sport);const body=JSON.stringify({model:profile?.name??"M Sports · Vue multisport",modelId:profile?.id??"m-sports-multisport",ratings:ratingRows,fetchedAt:new Date().toISOString()});
        await cachePut(env, key,body,{expirationTtl:300}).catch(()=>undefined);return new Response(body,{headers:JSON_HEADERS});
      } catch(error){console.warn("M Sports ratings unavailable",error);return Response.json({error:"Les notes du modèle sont momentanément indisponibles."},{status:503,headers:JSON_HEADERS});}
    }

    if (url.pathname === "/api/intelligence/insights" && request.method === "GET") {
      const sport=(url.searchParams.get("sport")||"football").toLowerCase();
      const supported=new Set(Object.keys(SPORT_MODEL_REGISTRY));
      if(sport!=="all"&&!supported.has(sport))return Response.json({error:"Cette discipline n'est pas encore entraînée pour les pronostics M Sports."},{status:400,headers:JSON_HEADERS});
      const cacheKey="m-sports:insights:v2:"+sport;
      const forceRefresh=url.searchParams.get("refresh")==="1";
      try{
        const cached=await env.CACHE.get(cacheKey);if(cached&&!forceRefresh)return new Response(cached,{headers:JSON_HEADERS});
        type InsightFinishedRow={id:string;sport:string;startsAt:string;homeScore:number;awayScore:number;home:string;away:string;competition:string|null};
        type InsightUpcomingRow={id:string;sport:string;startsAt:string;home:string;away:string;competition:string|null};
        type InsightRatingRow={sport:string;team:string;rating:number;matches:number};
        type InsightStateRow={key:string;value:string};
        let finishedRows:InsightFinishedRow[]=[];
        let upcomingRows:InsightUpcomingRow[]=[];
        let ratingRows:InsightRatingRow[]=[];
        let modelStateRows:InsightStateRow[]=[];
        const loadD1Insights=async()=>{
          // D1 is only a degraded fallback. Never issue a large fallback scan after
          // its free daily read budget has already been exhausted.
          if (await isD1DailyQuotaPaused(env)) throw new Error("D1 daily read quota is paused; Neon remains the primary insights store.");
          const [finished,upcoming,ratings,stateRows]=await Promise.all([
            env.DB.prepare("SELECT id,sport,startsAt,homeScore,awayScore,home,away,competition FROM (SELECT fixture_key AS id,sport,starts_at AS startsAt,home_score AS homeScore,away_score AS awayScore,home_team AS home,away_team AS away,competition FROM m_sports_training_fixtures WHERE (?='all' OR sport=?) AND starts_at>=datetime('now','-365 days') UNION SELECT f.id,f.sport_id AS sport,f.starts_at AS startsAt,f.home_score AS homeScore,f.away_score AS awayScore,h.name AS home,a.name AS away,c.name AS competition FROM fixtures f JOIN teams h ON h.id=f.home_team_id JOIN teams a ON a.id=f.away_team_id LEFT JOIN competitions c ON c.id=f.competition_id WHERE (?='all' OR f.sport_id=?) AND lower(trim(f.status)) IN ('ft','aet','pen','finished','full time','final','ended','complete','completed','after extra time','after penalties','match finished') AND f.home_score IS NOT NULL AND f.away_score IS NOT NULL AND f.starts_at>=datetime('now','-365 days')) ORDER BY startsAt DESC LIMIT 3000").bind(sport,sport,sport,sport).all<InsightFinishedRow>(),
            env.DB.prepare("SELECT f.id,f.sport_id AS sport,f.starts_at AS startsAt,h.name AS home,a.name AS away,c.name AS competition FROM fixtures f JOIN teams h ON h.id=f.home_team_id JOIN teams a ON a.id=f.away_team_id LEFT JOIN competitions c ON c.id=f.competition_id WHERE (?='all' OR f.sport_id=?) AND f.starts_at>? AND f.home_score IS NULL AND f.away_score IS NULL AND lower(trim(f.status)) NOT IN ('cancelled','canceled','postponed','abandoned','ft','aet','pen','finished','complete','completed') ORDER BY f.starts_at LIMIT 300").bind(sport,sport,new Date().toISOString()).all<InsightUpcomingRow>(),
            env.DB.prepare("SELECT sport,team_name AS team,rating,matches FROM m_sports_team_ratings WHERE (?='all' OR sport=?) ORDER BY rating DESC LIMIT 500").bind(sport,sport).all<InsightRatingRow>(),
            env.DB.prepare("SELECT state_key AS key,state_value AS value FROM m_sports_model_state WHERE state_key IN ('validation_by_sport','accuracy_pct','brier_score','trained_at','training_status','sample_count')").all<InsightStateRow>()
          ]);
          finishedRows=finished.results??[];upcomingRows=upcoming.results??[];ratingRows=ratings.results??[];modelStateRows=stateRows.results??[];
        };
        if(env.NEON_DATABASE_URL){
          try{
            const sql=neon(env.NEON_DATABASE_URL);
            const [finished,upcoming,ratings,stateRows]=await Promise.all([
              sql`SELECT fixture_key AS id,sport,starts_at AS "startsAt",home_score AS "homeScore",away_score AS "awayScore",home_team AS home,away_team AS away,competition
                FROM m_sports_training_fixtures WHERE (${sport}='all' OR sport=${sport}) AND starts_at >= ${new Date(Date.now()-365*86400000).toISOString()}
                UNION
                SELECT f.id,f.sport_id AS sport,f.starts_at AS "startsAt",f.home_score AS "homeScore",f.away_score AS "awayScore",h.name AS home,a.name AS away,c.name AS competition
                FROM fixtures f JOIN teams h ON h.id=f.home_team_id JOIN teams a ON a.id=f.away_team_id LEFT JOIN competitions c ON c.id=f.competition_id
                WHERE (${sport}='all' OR f.sport_id=${sport}) AND lower(trim(f.status)) IN ('ft','aet','pen','finished','full time','final','ended','complete','completed','after extra time','after penalties','match finished')
                  AND f.home_score IS NOT NULL AND f.away_score IS NOT NULL AND f.starts_at >= ${new Date(Date.now()-365*86400000).toISOString()}
                ORDER BY "startsAt" DESC LIMIT 3000`,
              sql`SELECT f.id,f.sport_id AS sport,f.starts_at AS "startsAt",h.name AS home,a.name AS away,c.name AS competition
                FROM fixtures f JOIN teams h ON h.id=f.home_team_id JOIN teams a ON a.id=f.away_team_id LEFT JOIN competitions c ON c.id=f.competition_id
                WHERE (${sport}='all' OR f.sport_id=${sport}) AND f.starts_at > ${new Date().toISOString()}
                  AND f.home_score IS NULL AND f.away_score IS NULL
                  AND lower(trim(f.status)) NOT IN ('cancelled','canceled','postponed','abandoned','ft','aet','pen','finished','complete','completed')
                ORDER BY f.starts_at LIMIT 12`,
              sql`SELECT sport,team_name AS team,rating,matches FROM m_sports_team_ratings
                WHERE (${sport}='all' OR sport=${sport}) ORDER BY rating DESC LIMIT 500`,
              sql`SELECT state_key AS key,state_value AS value FROM m_sports_model_state
                WHERE state_key IN ('validation_by_sport','accuracy_pct','brier_score','trained_at','training_status','sample_count')`
            ]);
            finishedRows=finished as unknown as InsightFinishedRow[];
            upcomingRows=upcoming as unknown as InsightUpcomingRow[];
            ratingRows=ratings as unknown as InsightRatingRow[];
            modelStateRows=stateRows as unknown as InsightStateRow[];
          }catch(error){
            if(!isTransientDatabaseFailure(error)) throw error;
            console.warn("M Sports insights using D1 after Neon outage",String(error));
            await loadD1Insights();
          }
        }else await loadD1Insights();
        const results=finishedRows,future=upcomingRows;
        const teams=new Map<string,{name:string;sport:string;rating:number;matches:number}>();
        for(const row of ratingRows){const key=row.sport+"|"+teamIdentity(row.team);const previous=teams.get(key);if(!previous||row.rating>previous.rating)teams.set(key,{name:row.team,sport:row.sport,rating:Number(row.rating),matches:Number(row.matches)});}
        const competitionMap=new Map<string,{name:string;matches:number;homeWins:number;draws:number;awayWins:number;scoreSum:number}>();
        let homeWins=0,draws=0,awayWins=0,scoreSum=0;
        for(const row of results){const hs=Number(row.homeScore),as=Number(row.awayScore);scoreSum+=hs+as;if(hs>as)homeWins++;else if(hs===as)draws++;else awayWins++;const key=row.competition||"Compétition non précisée";const comp=competitionMap.get(key)||{name:key,matches:0,homeWins:0,draws:0,awayWins:0,scoreSum:0};comp.matches++;comp.scoreSum+=hs+as;if(hs>as)comp.homeWins++;else if(hs===as)comp.draws++;else comp.awayWins++;competitionMap.set(key,comp);}
        const ratingFor=(name:string,sportKey:string)=>ratingRows.find(row=>row.sport===sportKey&&teamIdentity(row.team)===teamIdentity(name));
        const insightPredictionRows = future.slice(0, INSIGHTS_PREDICTION_LIMIT);
        const footballInsightRows=insightPredictionRows.filter(row=>row.sport==="football");
        const insightFootballVersion=footballInsightRows.length ? await loadActiveFootballModelVersion(env) : undefined;
        const insightFootballArtifact=footballInsightRows.length ? await loadFootballBoostingArtifact(env) : null;
        const insightFootballHistory=footballInsightRows.length
          ? await loadFootballHistoryForTeams(env,footballInsightRows.flatMap(row=>[row.home,row.away]),new Date().toISOString()) : [];
        const insightFootballHistoryIndex=footballInsightRows.length ? buildFootballBoostingHistoryIndex(insightFootballHistory) : undefined;
        const state=Object.fromEntries(modelStateRows.map(row=>[row.key,decodeNeonModelStateValue(row.value)]));
        let validationBySport:Record<string,{sampleCount:number;accuracyPct:number;baselineAccuracyPct:number;balancedAccuracyPct:number;brierScore:number}>={};try{validationBySport=JSON.parse(state.validation_by_sport||"{}");}catch{}
        const insightSports = [...new Set(insightPredictionRows.map(row=>row.sport))];
        const insightValidationBySport = new Map(insightSports.map(key => [key, predictionValidationContextFromState(state, key)] as const));
        const modelPredictions=insightPredictionRows.flatMap(row=>{
          const h=ratingFor(row.home,row.sport),a=ratingFor(row.away,row.sport);
          const boostingProbabilities=row.sport==="football"
            ? footballBoostingProbabilities(insightFootballArtifact,insightFootballHistory,row.home,row.away,row.startsAt,
                h?.rating,a?.rating,h?.matches,a?.matches,insightFootballHistoryIndex) : null;
          const prediction=buildPrediction({
            ...(insightValidationBySport.get(row.sport) ?? { model_validation_ready: false }),
            home_team:row.home,away_team:row.away,
            home_elo_rating:h?.rating,away_elo_rating:a?.rating,home_elo_matches:h?.matches,away_elo_matches:a?.matches,
            football_model_version:insightFootballVersion,football_boosting_probabilities:boostingProbabilities
          },row.sport);
          if(!prediction)return[];
          return [{id:row.id,sport:row.sport,game:row.home+" – "+row.away,competition:row.competition||"Compétition non précisée",startsAt:row.startsAt,homePct:prediction.home,drawPct:prediction.draw,awayPct:prediction.away,favorite:prediction.favorite,confidence:prediction.confidence,explanation:prediction.explanation,modelName:prediction.modelName,modelId:prediction.modelId}];
        });
        const rawSelectedValidation=sport==="all"?null:validationBySport[sport]||null;
        const validationSampleCount=rawSelectedValidation?.sampleCount??0;
        const validationMinimumSampleCount=VALIDATION_MINIMUM_SAMPLE_COUNT;
        const selectedValidation=rawSelectedValidation&&hasReliableValidationSample(validationSampleCount)?rawSelectedValidation:null;
        const modelProfile=sport==="all"?null:getSportModelProfile(sport);
        const modelName=modelProfile?.name??"M Sports · Vue multisport";
        const algorithm=modelProfile?.algorithm??"Comparaison de modèles indépendants : chaque discipline conserve ses propres notes, prédictions et métriques.";
        const dataSources=sport==="all"?"Sources de chaque modèle affichées séparément.":state["data_sources_"+sport]||"Sources historiques en cours de consolidation.";
        const body=JSON.stringify({sport,model:"M Sports",modelName,modelId:modelProfile?.id??"m-sports-multisport",modelVersion:modelProfile?.version??"multi",algorithm,dataSources,generatedAt:new Date().toISOString(),periodDays:365,summary:{finishedMatches:results.length,upcomingMatches:future.length,teamsRated:teams.size,competitions:competitionMap.size,averageScorePerMatch:results.length?Number((scoreSum/results.length).toFixed(2)):null,homeWinPct:results.length?Number((homeWins/results.length*100).toFixed(1)):null,drawPct:results.length?Number((draws/results.length*100).toFixed(1)):null,awayWinPct:results.length?Number((awayWins/results.length*100).toFixed(1)):null},predictionSummary:{computed:modelPredictions.length,averageTopProbability:modelPredictions.length?Number((modelPredictions.reduce((sum,row)=>sum+Math.max(row.homePct,row.awayPct,row.drawPct??0),0)/modelPredictions.length).toFixed(1)):null,highConfidence:modelPredictions.filter(row=>row.confidence==="bonne").length},validation:selectedValidation,validationSampleCount,validationMinimumSampleCount,validationBySport,topTeams:[...teams.values()].filter(row=>sport==="all"||row.sport===sport).sort((a,b)=>b.rating-a.rating).slice(0,12),competitions:[...competitionMap.values()].sort((a,b)=>b.matches-a.matches).slice(0,15).map(row=>({...row,averageScorePerMatch:Number((row.scoreSum/row.matches).toFixed(2))})),predictions:modelPredictions,notice:results.length?"Indicateurs calculés à partir des résultats terminés présents en base et des évaluations réelles du modèle.":"Aucun résultat terminé suffisamment récent n'est enregistré pour cette sélection. Les données manquantes ne sont pas estimées."});
        await cachePut(env, cacheKey,body,{expirationTtl:3600}).catch(()=>undefined);return new Response(body,{headers:JSON_HEADERS});
      }catch(error){
        console.error("M Sports model insights unavailable",error);
        // Preserve the last successful statistical snapshot during upstream
        // database outages, including explicit refresh requests.
        const staleInsights=await env.CACHE.get(cacheKey).catch(()=>null);
        if(staleInsights)return new Response(staleInsights,{headers:{...JSON_HEADERS,"X-M-Sports-Data":"stale-fallback"}});
        return Response.json({error:"Les statistiques du modèle sont momentanément indisponibles."},{status:503,headers:JSON_HEADERS});
      }
    }

    if (url.pathname === "/api/intelligence/football-predictions" && request.method === "POST") {
      try {
        const body = await request.json() as { matches?: Array<{ id?: string; home?: string; away?: string; kickoff?: string }> };
        const requested = Array.isArray(body.matches) ? body.matches.slice(0, 10) : [];
        const matches = requested.flatMap((match, index) => {
          const home = String(match.home ?? "").trim().slice(0, 120);
          const away = String(match.away ?? "").trim().slice(0, 120);
          const kickoff = String(match.kickoff ?? "");
          const at = Date.parse(kickoff);
          if (!home || !away || teamIdentity(home) === teamIdentity(away) || !Number.isFinite(at) ||
            at < Date.now() - 60_000 || at > Date.now() + 45 * 86400000) return [];
          return [{ id: String(match.id ?? index), home, away, kickoff }];
        });
        if (!matches.length) return Response.json({ predictions: [] }, { headers: JSON_HEADERS });
        const activeVersion = await loadActiveFootballModelVersion(env);
        const artifact = await loadFootballBoostingArtifact(env);
        const history = await loadFootballHistoryForTeams(env, matches.flatMap(match => [match.home, match.away]), new Date().toISOString());
        const historyIndex = buildFootballBoostingHistoryIndex(history);
        let ratings: Array<{ team: string; rating: number; matches: number }> = [];
        if (env.NEON_DATABASE_URL) {
          try { ratings = await loadNeonRatings(env.NEON_DATABASE_URL, "football", 2000); }
          catch (error) { console.warn("Football batch prediction strength features unavailable", String(error)); }
        }
        const validationContext = await loadSportPredictionValidation(env, "football");
        const predictions = matches.map(match => {
          const homeRating = ratings.find(row => teamIdentity(row.team) === teamIdentity(match.home));
          const awayRating = ratings.find(row => teamIdentity(row.team) === teamIdentity(match.away));
          const probabilities = footballBoostingProbabilities(
            artifact, history, match.home, match.away, match.kickoff,
            homeRating?.rating, awayRating?.rating, homeRating?.matches, awayRating?.matches,
            historyIndex
          );
          const prediction = buildPrediction({
            ...validationContext,
            sport: "football", status: "scheduled", home_team: match.home, away_team: match.away,
            start_time: match.kickoff, football_model_version: activeVersion,
            football_boosting_probabilities: probabilities
          }, "football");
          return prediction ? { id: match.id, home: match.home, away: match.away, kickoff: match.kickoff, prediction } : null;
        }).filter((row): row is NonNullable<typeof row> => row !== null);
        return Response.json({ modelVersion: activeVersion, requested: matches.length, predicted: predictions.length, predictions }, { headers: JSON_HEADERS });
      } catch (error) {
        console.error("Football hybrid predictions unavailable", error);
        return Response.json({ error: "Les moteurs de pronostics football sont momentanément indisponibles." }, { status: 503, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/api/intelligence/match-analysis" && request.method === "GET") {
      const sport = (url.searchParams.get("sport") || "").toLowerCase();
      const home = (url.searchParams.get("home") || "").trim().slice(0, 120);
      const away = (url.searchParams.get("away") || "").trim().slice(0, 120);
      const startsAt = url.searchParams.get("startsAt") || new Date(Date.now() + 86400000).toISOString();
      const competition = (url.searchParams.get("competition") || "").trim().slice(0, 160);
      const profile = getSportModelProfile(sport);
      const kickoff = Date.parse(startsAt);
      if (!profile || !home || !away || teamIdentity(home) === teamIdentity(away) || !Number.isFinite(kickoff)) {
        return Response.json({ error: "Discipline, deux équipes distinctes et date de rencontre valides sont obligatoires." }, { status: 400, headers: JSON_HEADERS });
      }
      if (!env.NEON_DATABASE_URL) return Response.json({ error: "L’archive historique Neon n’est pas connectée : aucune analyse fiable ne peut être calculée." }, { status: 503, headers: JSON_HEADERS });
      try {
        const sql = neon(env.NEON_DATABASE_URL);
        const before = new Date(kickoff).toISOString();
        const cutoff = new Date(kickoff - 4 * 365 * 86400000).toISOString();
        const rows = await sql`SELECT fixture_key AS id, sport, competition, home_team AS "homeTeam", away_team AS "awayTeam",
          starts_at AS "startsAt", home_score AS "homeScore", away_score AS "awayScore"
          FROM m_sports_training_fixtures
          WHERE sport = ${sport} AND starts_at < ${before} AND starts_at >= ${cutoff}
            AND (lower(home_team) = lower(${home}) OR lower(away_team) = lower(${home})
              OR lower(home_team) = lower(${away}) OR lower(away_team) = lower(${away})
              OR lower(home_team) LIKE '%' || lower(${home}) || '%' OR lower(away_team) LIKE '%' || lower(${home}) || '%'
              OR lower(home_team) LIKE '%' || lower(${away}) || '%' OR lower(away_team) LIKE '%' || lower(${away}) || '%')
          ORDER BY starts_at DESC LIMIT 2500` as unknown as Array<{id:string;sport:string;competition:string;homeTeam:string;awayTeam:string;startsAt:string;homeScore:number;awayScore:number}>;
        const valid = rows.filter(row => Number.isFinite(Date.parse(row.startsAt)) && Number.isInteger(Number(row.homeScore)) &&
          Number.isInteger(Number(row.awayScore)) && Number(row.homeScore) >= 0 && Number(row.awayScore) >= 0);
        const competitionRows = competition ? valid.filter(row => (row.competition || "").toLowerCase() === competition.toLowerCase()) : [];
        const competitionHomeCount = competitionRows.filter(row => teamIdentity(row.homeTeam) === teamIdentity(home) || teamIdentity(row.awayTeam) === teamIdentity(home)).length;
        const competitionAwayCount = competitionRows.filter(row => teamIdentity(row.homeTeam) === teamIdentity(away) || teamIdentity(row.awayTeam) === teamIdentity(away)).length;
        const useCompetitionHistory = Boolean(competition && competitionHomeCount >= 3 && competitionAwayCount >= 3);
        const selectedRows = useCompetitionHistory ? competitionRows : valid;
        const historical: HistoricalTeamMatch[] = selectedRows.map(row => ({ sport: row.sport, home_team: row.homeTeam, away_team: row.awayTeam,
          home_score: Number(row.homeScore), away_score: Number(row.awayScore), starts_at: row.startsAt }));
        const homeHistory = historical.filter(row => teamIdentity(row.home_team) === teamIdentity(home) || teamIdentity(row.away_team) === teamIdentity(home));
        const awayHistory = historical.filter(row => teamIdentity(row.home_team) === teamIdentity(away) || teamIdentity(row.away_team) === teamIdentity(away));
        const matchHistoryIndex = buildTeamMatchFeatureIndex(historical);
        const homeFeatures = deriveTeamMatchFeaturesFromIndex(matchHistoryIndex, home, "home", before);
        const awayFeatures = deriveTeamMatchFeaturesFromIndex(matchHistoryIndex, away, "away", before);
        const formFor = (team: string) => historical.filter(row => teamIdentity(row.home_team) === teamIdentity(team) || teamIdentity(row.away_team) === teamIdentity(team))
          .sort((a,b) => Date.parse(b.starts_at)-Date.parse(a.starts_at)).slice(0,5).reverse().map(row => {
            const isHome = teamIdentity(row.home_team) === teamIdentity(team);
            const scored = isHome ? row.home_score : row.away_score, conceded = isHome ? row.away_score : row.home_score;
            return scored > conceded ? "W" : scored === conceded ? "D" : "L";
          }).join("");
        const ratings = await sql`SELECT team_name AS team, rating, matches FROM m_sports_team_ratings
          WHERE sport = ${sport} AND (lower(team_name) = lower(${home}) OR lower(team_name) = lower(${away}))` as unknown as Array<{team:string;rating:number;matches:number}>;
        const homeRating = ratings.find(row => teamIdentity(row.team) === teamIdentity(home));
        const awayRating = ratings.find(row => teamIdentity(row.team) === teamIdentity(away));
        const activeFootballModelVersion = sport === "football" ? await loadActiveFootballModelVersion(env) : undefined;
        const footballArtifact = sport === "football" ? await loadFootballBoostingArtifact(env) : null;
        const boostingProbabilities = sport === "football"
          ? footballBoostingProbabilities(footballArtifact,historical,home,away,before,
              homeRating ? Number(homeRating.rating) : undefined,awayRating ? Number(awayRating.rating) : undefined,
              homeRating ? Number(homeRating.matches) : undefined,awayRating ? Number(awayRating.matches) : undefined)
          : null;
        const validationContext = await loadSportPredictionValidation(env, sport);
        const prediction = homeFeatures && awayFeatures ? buildPrediction({
          ...validationContext,
          home_team: home, away_team: away, status: "scheduled", start_time: before,
          home_form: formFor(home), away_form: formFor(away),
          home_elo_rating: homeRating ? Number(homeRating.rating) : undefined,
          away_elo_rating: awayRating ? Number(awayRating.rating) : undefined,
          home_elo_matches: homeRating ? Number(homeRating.matches) : undefined,
          away_elo_matches: awayRating ? Number(awayRating.matches) : undefined,
          football_model_version: activeFootballModelVersion,football_boosting_probabilities:boostingProbabilities,
          home_performance_adjustment: teamFeatureRatingAdjustment(homeFeatures),
          away_performance_adjustment: teamFeatureRatingAdjustment(awayFeatures)
        }, sport) : null;
        const homeCount = homeHistory.length, awayCount = awayHistory.length;
        const minCount = Math.min(homeCount, awayCount);
        const newest = [...homeHistory, ...awayHistory].map(row => Date.parse(row.starts_at)).filter(Number.isFinite).sort((a,b)=>b-a)[0];
        const freshnessDays = newest ? Math.max(0, Math.floor((kickoff-newest)/86400000)) : null;
        const quality = minCount >= 20 && freshnessDays !== null && freshnessDays <= 180 ? "high"
          : minCount >= 8 && freshnessDays !== null && freshnessDays <= 365 ? "medium" : minCount >= 3 ? "limited" : "insufficient";
        const warnings = [];
        if (minCount < 3) warnings.push("Moins de trois résultats historiques pour au moins une équipe.");
        if (freshnessDays !== null && freshnessDays > 365) warnings.push("Les dernières données disponibles sont anciennes.");
        if (sport !== "football" && (!homeRating || !awayRating)) warnings.push("Notes de force historiques indisponibles : la forme récente sert de solution de repli.");
        if (sport === "football" && !prediction) warnings.push("Le modèle CatBoost football n'a pas produit de sortie validée pour cette rencontre ; aucun pronostic Elo de substitution n'est affiché.");
        if (competition && !useCompetitionHistory) warnings.push("Historique spécifique à cette compétition trop limité ; les résultats de l’équipe toutes compétitions confondues sont utilisés.");
        return Response.json({
          sport, model: profile.name, modelVersion: profile.version, home, away, competition, startsAt: before,
          dataQuality: { level: quality, homeMatches: homeCount, awayMatches: awayCount, matchesUsed: valid.length,
            freshnessDays, homeRatingMatches: homeRating ? Number(homeRating.matches) : 0, awayRatingMatches: awayRating ? Number(awayRating.matches) : 0, warnings },
          teams: { home: homeFeatures, away: awayFeatures },
          scenarios: prediction ? { homeWinPct: prediction.home, drawPct: prediction.draw, awayWinPct: prediction.away,
            favorite: prediction.favorite, confidence: prediction.confidence, explanation: prediction.explanation,
            engine: prediction.engine, modelId: prediction.modelId } : null,
          notice: prediction ? "Probabilités issues du modèle dédié et de l’historique disponible. Elles ne garantissent pas le résultat."
            : "Historique insuffisant pour produire des probabilités. Le Laboratoire s’abstient plutôt que d’inventer un pronostic.",
          source: "Neon · m_sports_training_fixtures"
        }, { headers: JSON_HEADERS });
      } catch (error) {
        console.error("M Sports match intelligence unavailable", error);
        return Response.json({ error: "Impossible de consulter l’archive historique pour cette analyse." }, { status: 503, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/api/intelligence/status" && request.method === "GET") {
      const requestedSport = (url.searchParams.get("sport") || "").toLowerCase();
      if (requestedSport && requestedSport !== "all" && !getSportModelProfile(requestedSport)) {
        return Response.json({ error: "Aucun modèle spécialisé pour ce sport." }, { status: 400, headers: JSON_HEADERS });
      }
      const allSports = requestedSport === "all";
      // The default status page is M Football, not an unfiltered/legacy model.
      const selectedSport = allSports ? "" : (requestedSport || "football");
      const profile = selectedSport ? getSportModelProfile(selectedSport) : null;
      const statusCacheKey = "m-sports:status:v4:" + (requestedSport || "football");
      const forceRefresh = url.searchParams.get("refresh") === "1";
      const cachedStatus = await env.CACHE.get(statusCacheKey);
      if (cachedStatus && !forceRefresh) return new Response(cachedStatus, { headers: JSON_HEADERS });
      try {
        if (env.NEON_DATABASE_URL) {
          try {
          let overview: Awaited<ReturnType<typeof getNeonTrainingOverview>>;
          try {
            overview = await getNeonTrainingOverview(env.NEON_DATABASE_URL, selectedSport, allSports);
          } catch (overviewError) {
            // A failure in ancillary training-run/coverage queries must not take
            // down the model-status screen when Neon model metadata is readable.
            console.warn("M Sports status using partial Neon metadata", String(overviewError));
            const state = await loadNeonModelState(env.NEON_DATABASE_URL);
            overview = {
              state, latestRun: null, recentRuns: [],
              teamCount: 0, fixtureCount: 0, trainingFixtureCount: 0,
              trainingDataBySport: []
            };
          }
          const state = overview.state;
          const keyFor = (key: string) => selectedSport ? state[key + "_" + selectedSport] : state[key];
          const validationBySport = (() => {
            try {
              const parsed = JSON.parse(state.validation_by_sport || "{}") as Record<string, unknown>;
              for (const [sportKey, sportProfile] of Object.entries(SPORT_MODEL_REGISTRY)) {
                if (state["model_version_" + sportKey] !== sportProfile.id + " " + sportProfile.version) {
                  delete parsed[sportKey];
                }
              }
              return parsed;
            } catch { return {}; }
          })();
          const versionMatches = allSports || state["model_version_" + selectedSport] === profile?.id + " " + profile?.version;
          const selectedValidation = !allSports && selectedSport
            ? validationBySport[selectedSport] as { sampleCount?: number; accuracyPct?: number; baselineAccuracyPct?: number; balancedAccuracyPct?: number; brierScore?: number } | undefined
            : undefined;
          let footballCandidate: Record<string, unknown> | null = null;
          if (selectedSport === "football") {
            try {
              const parsed = JSON.parse(state.candidate_boosting_football_catboost_elo_blend || "{}");
              if (parsed && typeof parsed === "object") footballCandidate = parsed as Record<string, unknown>;
            } catch { footballCandidate = null; }
          }
          const candidateTrainRows = Number(footballCandidate?.trainingRows ?? 0);
          const candidateCalibrationRows = Number(footballCandidate?.calibrationRows ?? 0);
          const candidateValidationRows = Number(footballCandidate?.validationRows ?? selectedValidation?.sampleCount ?? 0);
          const candidateSampleRows = candidateTrainRows + candidateCalibrationRows + candidateValidationRows;
          const baseLatestRun = overview.latestRun;
          const latestRun = footballCandidate ? {
            id: "catboost-" + String(footballCandidate.trainedAt || keyFor("trained_at") || "active"),
            source: "CatBoost + prior Elo · archive Neon",
            startedAt: footballCandidate.trainedAt || keyFor("trained_at") || null,
            completedAt: footballCandidate.trainedAt || keyFor("trained_at") || null,
            sampleCount: candidateSampleRows || candidateValidationRows,
            trainCount: candidateTrainRows,
            validationCount: candidateValidationRows,
            accuracyPct: Number(footballCandidate.accuracyPct ?? selectedValidation?.accuracyPct ?? 0),
            brierScore: Number(footballCandidate.brierScore ?? selectedValidation?.brierScore ?? 0),
            status: footballCandidate.productionEligible === true ? "completed" : "not_promoted"
          } : baseLatestRun;
          const recentRuns = footballCandidate ? [latestRun] : overview.recentRuns;
          const sampleCount = allSports || !versionMatches ? null : candidateSampleRows || Number(selectedValidation?.sampleCount || keyFor("sample_count") || latestRun?.sampleCount || 0);
          const trainCount = allSports || !versionMatches ? null : candidateTrainRows || Number(keyFor("train_count") || latestRun?.trainCount || 0);
          const validationCount = allSports || !versionMatches ? 0 : Number(selectedValidation?.sampleCount || candidateValidationRows || keyFor("validation_count") || latestRun?.validationCount || 0);
          const accuracyValue = allSports || !versionMatches ? null : selectedValidation?.accuracyPct ?? keyFor("accuracy_pct");
          const brierValue = allSports || !versionMatches ? null : selectedValidation?.brierScore ?? keyFor("brier_score");
          const trainedAt = allSports || !versionMatches ? null : footballCandidate?.trainedAt || keyFor("trained_at") || latestRun?.completedAt || null;
          const statusBody = {
            sport: allSports ? "all" : selectedSport || "football",
            model: profile?.name || (allSports ? "M Sports · Multisport" : "M Football"),
            modelId: profile?.id || (allSports ? "m-sports-multisport" : "m-football"),
            modelVersion: profile?.version || (allSports ? "multi" : "1.2.0"),
            activeModelVersion: allSports ? null : state["model_version_" + selectedSport] || null,
            versionMatches: allSports ? null : versionMatches,
            algorithm: profile?.algorithm || (allSports ? "Modèles indépendants par discipline." : state.algorithm || "Ensemble CatBoost football multi-classes calibré"),
            status: allSports ? "multisport" : !versionMatches ? "needs_validation" : keyFor("training_status") || (trainedAt ? "trained" : latestRun?.status || "collecting"),
            sampleCount, trainCount, validationCount,
            accuracyPct: allSports || !versionMatches ? null : accuracyValue ? Number(accuracyValue) : latestRun?.accuracyPct ?? null,
            baselineAccuracyPct: allSports || !versionMatches ? null : Number(selectedValidation?.baselineAccuracyPct ?? keyFor("baseline_accuracy_pct") ?? 0),
            balancedAccuracyPct: allSports || !versionMatches ? null : Number(selectedValidation?.balancedAccuracyPct ?? keyFor("balanced_accuracy_pct") ?? 0),
            validationBySport,
            brierScore: allSports || !versionMatches ? null : brierValue ? Number(brierValue) : latestRun?.brierScore ?? null,
            teamCount: overview.teamCount,
            finishedFixtureCount: overview.fixtureCount,
            openFootballFixtureCount: overview.trainingFixtureCount,
            trainingFixtureCount: overview.trainingFixtureCount,
            trainedAt,
            lastAttemptAt: allSports ? null : keyFor("last_attempt_at") || latestRun?.startedAt || null,
            lastError: !allSports && keyFor("last_error") ? "Une erreur technique a été enregistrée pour ce modèle." : null,
            latestRun, recentRuns, trainingDataBySport: overview.trainingDataBySport,
            contextualSamples: allSports || !versionMatches ? null : Number(keyFor("contextual_samples") || 0),
            featureCoverage: (() => { try { return JSON.parse(allSports || !versionMatches ? "{}" : keyFor("feature_coverage") || "{}"); } catch { return {}; } })(),
            activeFactors: ["prior de force historique pondéré, variable auxiliaire sans fallback", "forme récente pondérée", "avantage domicile/extérieur", "jours de récupération", "charge des matchs sur 7 jours", "phase de saison"],
            awaitingFactors: ["blessures et suspensions vérifiées", "compositions et temps de jeu", "météo réelle au stade", "distance de déplacement et altitude", "affluence et état de la pelouse", "informations mentales vérifiables"],
            bookmakerOdds: { provider: [env.ODDSPAPI_API_KEY ? "OddsPapi" : "", env.API_SPORTS_KEY ? "API-Football" : "", env.THE_ODDS_API_KEY ? "The Odds API" : ""].filter(Boolean).join(" + ") || "Aucun flux bookmaker configuré", configured: Boolean(env.API_SPORTS_KEY || env.THE_ODDS_API_KEY || env.ODDSPAPI_API_KEY), freePlan: true, dailyRequestLimit: env.API_SPORTS_KEY ? 100 : undefined, note: "Les cotes réelles sont mises en cache selon le fournisseur ; leur disponibilité dépend du sport, du championnat et des bookmakers couverts." },
            note: "Chaque discipline conserve ses propres notes, données et métriques. Les facteurs non mesurés ne sont pas présentés comme actifs."
          };
          const json = JSON.stringify(statusBody);
          await cachePut(env, statusCacheKey, json, { expirationTtl: 300 }).catch(() => undefined);
          return new Response(json, { headers: JSON_HEADERS });
          } catch (error) {
            // The status dashboard is diagnostic: keep it available from D1 even
            // when Neon is unreachable or its schema/credentials are temporarily invalid.
            console.warn("M Sports status using D1 after Neon read failure", String(error));
          }
        }
        if (await isD1DailyQuotaPaused(env)) throw new Error("D1 daily read quota pause is active; serving last successful model status if available.");
        const loadTrainingCoverage = async () => {
          const cacheKey = "m-sports:data-coverage:v2";
          const cached = await env.CACHE.get(cacheKey);
          if (cached) {
            try { return JSON.parse(cached) as Array<Record<string, unknown>>; } catch { /* refresh malformed cache */ }
          }
          const result = await env.DB.prepare("WITH history AS (SELECT sport, home_team, away_team, starts_at FROM m_sports_training_fixtures UNION ALL SELECT f.sport_id AS sport, h.name AS home_team, a.name AS away_team, f.starts_at FROM fixtures f JOIN teams h ON h.id = f.home_team_id JOIN teams a ON a.id = f.away_team_id WHERE lower(trim(f.status)) IN ('finished','ft','aet','pen','full time','final','ended','complete','completed') AND f.home_score IS NOT NULL AND f.away_score IS NOT NULL AND date(f.starts_at) >= date('now','-3 years')), counts AS (SELECT sport, COUNT(DISTINCT lower(home_team) || '|' || lower(away_team) || '|' || date(starts_at)) AS sampleCount, MIN(starts_at) AS firstMatchAt, MAX(starts_at) AS lastMatchAt FROM history GROUP BY sport), team_rows AS (SELECT sport, lower(home_team) AS team FROM history UNION SELECT sport, lower(away_team) AS team FROM history), team_counts AS (SELECT sport, COUNT(*) AS teams FROM team_rows GROUP BY sport) SELECT counts.sport, counts.sampleCount, COALESCE(team_counts.teams, 0) AS teams, counts.firstMatchAt, counts.lastMatchAt FROM counts LEFT JOIN team_counts ON team_counts.sport = counts.sport ORDER BY counts.sampleCount DESC").all();
          const rows = result.results ?? [];
          await cachePut(env, cacheKey, JSON.stringify(rows), { expirationTtl: 21600 }).catch(() => undefined);
          return rows;
        };
        const runSelect = "SELECT id, started_at AS startedAt, completed_at AS completedAt, sample_count AS sampleCount, train_count AS trainCount, validation_count AS validationCount, accuracy_pct AS accuracyPct, brier_score AS brierScore, status FROM m_sports_training_runs ";
        const [stateRows, latestRun, recentRuns, teamCount, fixtureCount, openFootballCount, trainingDataBySport] = await Promise.all([
          env.DB.prepare("SELECT state_key AS key, state_value AS value, updated_at AS updatedAt FROM m_sports_model_state WHERE state_key <> 'football_boosting_artifact_v1'").all<{key:string;value:string;updatedAt:string}>(),
          selectedSport
            ? env.DB.prepare(runSelect + "WHERE source LIKE ? ORDER BY started_at DESC LIMIT 1").bind(selectedSport + " ·%").first()
            : allSports ? Promise.resolve(null) : env.DB.prepare(runSelect + "ORDER BY started_at DESC LIMIT 1").first(),
          selectedSport
            ? env.DB.prepare(runSelect + "WHERE source LIKE ? ORDER BY started_at DESC LIMIT 10").bind(selectedSport + " ·%").all()
            : allSports ? Promise.resolve({ results: [] }) : env.DB.prepare(runSelect + "ORDER BY started_at DESC LIMIT 10").all(),
          selectedSport
            ? env.DB.prepare("SELECT COUNT(*) AS total FROM m_sports_team_ratings WHERE sport = ?").bind(selectedSport).first<{total:number}>()
            : env.DB.prepare("SELECT COUNT(*) AS total FROM m_sports_team_ratings").first<{total:number}>(),
          selectedSport
            ? env.DB.prepare("SELECT COUNT(*) AS total FROM fixtures WHERE sport_id = ? AND lower(status) IN ('finished','ft','aet','pen','full time','final','ended','complete','completed') AND home_score IS NOT NULL AND away_score IS NOT NULL").bind(selectedSport).first<{total:number}>()
            : env.DB.prepare("SELECT COUNT(*) AS total FROM fixtures WHERE lower(status) = 'finished' AND home_score IS NOT NULL AND away_score IS NOT NULL").first<{total:number}>(),
          selectedSport
            ? env.DB.prepare("SELECT COUNT(*) AS total FROM m_sports_training_fixtures WHERE sport = ?").bind(selectedSport).first<{total:number}>()
            : env.DB.prepare("SELECT COUNT(*) AS total FROM m_sports_training_fixtures").first<{total:number}>(),
          loadTrainingCoverage()
        ]);
        const state = Object.fromEntries((stateRows.results ?? []).map(row => [row.key, decodeNeonModelStateValue(row.value)]));
        const keyFor = (key: string) => selectedSport ? state[key + "_" + selectedSport] : state[key];
        const validationBySport = (() => {
          try {
            const parsed = JSON.parse(state.validation_by_sport || "{}") as Record<string, unknown>;
            for (const [sportKey, sportProfile] of Object.entries(SPORT_MODEL_REGISTRY)) {
              if (state["model_version_" + sportKey] !== sportProfile.id + " " + sportProfile.version) delete parsed[sportKey];
            }
            return parsed;
          } catch { return {}; }
        })();
        const versionMatches = allSports || state["model_version_" + selectedSport] === profile?.id + " " + profile?.version;
        const selectedValidation = !allSports && selectedSport
          ? validationBySport[selectedSport] as {sampleCount?:number;accuracyPct?:number;baselineAccuracyPct?:number;balancedAccuracyPct?:number;brierScore?:number}|undefined
          : undefined;
        const sampleCount = allSports || !versionMatches ? null : Number(selectedValidation?.sampleCount || keyFor("sample_count") || latestRun?.sampleCount || 0);
        const trainCount = allSports || !versionMatches ? null : Number(keyFor("train_count") || latestRun?.trainCount || 0);
        const validationCount = allSports || !versionMatches ? 0 : Number(selectedValidation?.sampleCount || keyFor("validation_count") || latestRun?.validationCount || 0);
        const accuracyValue = allSports || !versionMatches ? null : selectedValidation?.accuracyPct ?? keyFor("accuracy_pct");
        const brierValue = allSports || !versionMatches ? null : selectedValidation?.brierScore ?? keyFor("brier_score");
        const trainedAt = allSports || !versionMatches ? null : keyFor("trained_at") || latestRun?.completedAt || null;
        const statusBody = {
          sport: allSports ? "all" : selectedSport || "football",
          model: profile?.name || (allSports ? "M Sports · Multisport" : "M Football"),
          modelId: profile?.id || (allSports ? "m-sports-multisport" : "m-football"),
          modelVersion: profile?.version || (allSports ? "multi" : "1.1.2"),
          activeModelVersion: allSports ? null : state["model_version_" + selectedSport] || null,
          versionMatches: allSports ? null : versionMatches,
          algorithm: profile?.algorithm || (allSports ? "Modèles indépendants par discipline." : state.algorithm || "Ensemble CatBoost football multi-classes calibré"),
          status: allSports ? "multisport" : !versionMatches ? "needs_validation" : keyFor("training_status") || (trainedAt ? "trained" : latestRun?.status || "collecting"),
          sampleCount,
          trainCount,
          validationCount,
          accuracyPct: allSports || !versionMatches ? null : accuracyValue ? Number(accuracyValue) : latestRun?.accuracyPct ?? null,
          baselineAccuracyPct: allSports || !versionMatches ? null : Number(selectedValidation?.baselineAccuracyPct ?? keyFor("baseline_accuracy_pct") ?? 0),
          balancedAccuracyPct: allSports || !versionMatches ? null : Number(selectedValidation?.balancedAccuracyPct ?? keyFor("balanced_accuracy_pct") ?? 0),
          validationBySport,
          brierScore: allSports || !versionMatches ? null : brierValue ? Number(brierValue) : latestRun?.brierScore ?? null,
          teamCount: teamCount?.total ?? 0,
          finishedFixtureCount: fixtureCount?.total ?? 0,
          openFootballFixtureCount: openFootballCount?.total ?? 0,
          trainingFixtureCount: openFootballCount?.total ?? 0,
          trainedAt,
          lastAttemptAt: allSports ? null : keyFor("last_attempt_at") || latestRun?.startedAt || null,
          lastError: !allSports && keyFor("last_error") ? "Une erreur technique a été enregistrée pour ce modèle." : null,
          latestRun: latestRun || null,
          recentRuns: recentRuns.results ?? [],
          trainingDataBySport,
          contextualSamples: allSports || !versionMatches ? null : Number(keyFor("contextual_samples") || 0),
          featureCoverage: (() => { try { return JSON.parse(allSports || !versionMatches ? "{}" : keyFor("feature_coverage") || "{}"); } catch { return {}; } })(),
          activeFactors: ["force historique pré-match (variable complémentaire)", "forme récente pondérée", "avantage domicile/extérieur", "jours de récupération", "charge des matchs sur 7 jours", "phase de saison"],
          awaitingFactors: ["blessures et suspensions vérifiées", "compositions et temps de jeu", "météo réelle au stade", "distance de déplacement et altitude", "affluence et état de la pelouse", "informations mentales vérifiables"],
          bookmakerOdds: { provider: [env.ODDSPAPI_API_KEY ? "OddsPapi" : "", env.API_SPORTS_KEY ? "API-Football" : "", env.THE_ODDS_API_KEY ? "The Odds API" : ""].filter(Boolean).join(" + ") || "Aucun flux bookmaker configuré", configured: Boolean(env.API_SPORTS_KEY || env.THE_ODDS_API_KEY || env.ODDSPAPI_API_KEY), freePlan: true, dailyRequestLimit: env.API_SPORTS_KEY ? 100 : undefined, note: "Les cotes réelles sont mises en cache selon le fournisseur ; leur disponibilité dépend du sport, du championnat et des bookmakers couverts." },
          note: "Chaque discipline conserve ses propres notes, données et métriques. Les facteurs non mesurés ne sont pas présentés comme actifs."
        };
        const statusBodyJson = JSON.stringify(statusBody);
        await cachePut(env, statusCacheKey, statusBodyJson, { expirationTtl: 300 }).catch(() => undefined);
        return new Response(statusBodyJson, { headers: JSON_HEADERS });
      } catch (error) {
        console.error("M Sports model status unavailable", error);
        // A manual refresh must not turn a temporary Neon/D1 outage into a
        // blank dashboard when a previously verified status snapshot exists.
        const staleStatus = await env.CACHE.get(statusCacheKey).catch(() => null);
        if (staleStatus) {
          return new Response(staleStatus, { headers: { ...JSON_HEADERS, "X-M-Sports-Data": "stale-fallback" } });
        }
        return Response.json({ error: "État du modèle indisponible." }, { status: 503, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/api/ai-predictions" && request.method === "GET") {
      const sport = (url.searchParams.get("sport") || "all").toLowerCase();
      const view = url.searchParams.get("view") === "picks" ? "picks" : url.searchParams.get("view") === "history" ? "history" : "stats";
      try {
        const cacheKey = "ai-predictions:v3:" + view + ":" + sport;
        const cachedFallback = await env.CACHE.get(cacheKey).catch(() => null);
        const staleFallback = () => cachedFallback
          ? new Response(cachedFallback, { headers: { ...JSON_HEADERS, "X-M-Sports-Data": "stale-fallback" } })
          : Response.json({ error: "Les statistiques sont temporairement indisponibles et aucun instantané récent n’est conservé." }, { status: 503, headers: JSON_HEADERS });
        if (view === "picks") {
          if (env.NEON_DATABASE_URL) {
            try {
              const predictions = await listNeonAiPredictions(env.NEON_DATABASE_URL, sport, new Date().toISOString());
              const body = JSON.stringify({ predictions, sport, view, storage: "neon" });
              await cachePut(env, cacheKey, body, { expirationTtl: 300 }).catch(() => undefined);
              return new Response(body, { headers: JSON_HEADERS });
            } catch (error) {
              if (!isTransientDatabaseFailure(error)) throw error;
              console.warn("Neon prediction picks read unavailable; using D1 fallback", String(error));
            }
          }
          if (await isD1DailyQuotaPaused(env)) return staleFallback();
          const rows = await env.DB.prepare("SELECT id, sport, league, game, game_time_utc AS gameTimeUtc, market, selection, model_probability_pct AS modelProbabilityPct, fair_odds AS fairOdds, bookmaker_odds AS bookmakerOdds, bookmaker_name AS bookmakerName, bookmaker_market AS bookmakerMarket, bookmaker_probability_pct AS bookmakerProbabilityPct, value_edge_pct AS valueEdgePct, expected_value_pct AS expectedValuePct, odds_provider AS oddsProvider, odds_updated_at AS oddsUpdatedAt, CASE WHEN bookmaker_odds IS NULL THEN 'Cote réelle indisponible' WHEN COALESCE(value_edge_pct,0)>=2 AND COALESCE(expected_value_pct,0)>=3 THEN 'Écart positif à surveiller' WHEN COALESCE(expected_value_pct,0)>0 THEN 'Potentiel positif faible' ELSE 'Pas de valeur détectée' END AS valueSignal, confidence, verdict, created_at AS createdAt FROM ai_predictions WHERE game_time_utc > ? AND provider = 'M Sports local' AND (sport <> 'football' OR model_version = '2.0.0') AND (? = 'all' OR sport = ?) ORDER BY game_time_utc ASC LIMIT 100")
            .bind(new Date().toISOString(), sport, sport).all();
          const body = JSON.stringify({ predictions: (rows.results ?? []).map(({provider: _provider, ...row}) => row), sport, view });
          await cachePut(env, cacheKey, body, { expirationTtl: 300 }).catch(() => undefined);
          return new Response(body, { headers: JSON_HEADERS });
        }
        if (view === "history") {
          if (env.NEON_DATABASE_URL) {
            try {
              // A manual refresh settles pending predictions against completed,
              // verified training fixtures before returning the latest bilan.
              const refreshRequested = url.searchParams.get("refresh") === "1";
              if (refreshRequested) {
                const sportsToSettle = sport === "all" ? Object.keys(SPORT_MODEL_REGISTRY) : [sport];
                // Refresh provider scoreboards first; then persist and reconcile the confirmed scores.
                await syncScheduledFixtures(env, sportsToSettle, true);
                for (const sportToSettle of sportsToSettle) {
                  await settleNeonPredictionFeedback(env.NEON_DATABASE_URL, sportToSettle);
                }
              }
              const history = await listNeonAiPredictionHistory(env.NEON_DATABASE_URL, sport, new Date().toISOString());
              const body = JSON.stringify({ history, sport, view, storage: "neon" });
              await cachePut(env, cacheKey, body, { expirationTtl: 900 }).catch(() => undefined);
              return new Response(body, { headers: JSON_HEADERS });
            } catch (error) {
              if (!isTransientDatabaseFailure(error)) throw error;
              console.warn("Neon prediction history read unavailable; using D1 fallback", String(error));
            }
          }
          if (await isD1DailyQuotaPaused(env)) return staleFallback();
          const now = new Date().toISOString();
          // Reconcile only completed 1X2 / head-to-head picks against fixtures
          // already stored in D1. Ambiguous names and unsupported markets stay pending.
          // D1 fallback reads must not create unjournaled settlement mutations while Neon is configured.
          // Leave settlement authoritative in Neon; retry it after service recovery.
          if (!env.NEON_DATABASE_URL) {
            await env.DB.prepare(`
              UPDATE ai_predictions
              SET actual_home_score = (
                    SELECT f.home_score FROM fixtures f
                    JOIN teams h ON h.id = f.home_team_id
                    JOIN teams a ON a.id = f.away_team_id
                    WHERE date(f.starts_at) = date(ai_predictions.game_time_utc)
                      AND lower(ai_predictions.game) LIKE '%' || lower(h.name) || '%'
                      AND lower(ai_predictions.game) LIKE '%' || lower(a.name) || '%'
                      AND (lower(f.status) IN ('ft','aet','pen','finished','full time','final','ended','complete','completed') OR lower(f.status) LIKE '%finished%' OR lower(f.status) LIKE '%full time%')
                      AND f.home_score IS NOT NULL AND f.away_score IS NOT NULL
                    ORDER BY f.updated_at DESC LIMIT 1
                  ),
                  actual_away_score = (
                    SELECT f.away_score FROM fixtures f
                    JOIN teams h ON h.id = f.home_team_id
                    JOIN teams a ON a.id = f.away_team_id
                    WHERE date(f.starts_at) = date(ai_predictions.game_time_utc)
                      AND lower(ai_predictions.game) LIKE '%' || lower(h.name) || '%'
                      AND lower(ai_predictions.game) LIKE '%' || lower(a.name) || '%'
                      AND (lower(f.status) IN ('ft','aet','pen','finished','full time','final','ended','complete','completed') OR lower(f.status) LIKE '%finished%' OR lower(f.status) LIKE '%full time%')
                      AND f.home_score IS NOT NULL AND f.away_score IS NOT NULL
                    ORDER BY f.updated_at DESC LIMIT 1
                  ),
                  actual_outcome = (
                    SELECT CASE WHEN f.home_score > f.away_score THEN 'home' WHEN f.home_score < f.away_score THEN 'away' ELSE 'draw' END
                    FROM fixtures f JOIN teams h ON h.id = f.home_team_id JOIN teams a ON a.id = f.away_team_id
                    WHERE date(f.starts_at) = date(ai_predictions.game_time_utc)
                      AND lower(ai_predictions.game) LIKE '%' || lower(h.name) || '%'
                      AND lower(ai_predictions.game) LIKE '%' || lower(a.name) || '%'
                      AND (lower(f.status) IN ('ft','aet','pen','finished','full time','final','ended','complete','completed') OR lower(f.status) LIKE '%finished%' OR lower(f.status) LIKE '%full time%')
                      AND f.home_score IS NOT NULL AND f.away_score IS NOT NULL
                    ORDER BY f.updated_at DESC LIMIT 1
                  ),
                  prediction_result = (
                    SELECT CASE
                      WHEN lower(trim(ai_predictions.selection)) IN ('home','1') OR lower(ai_predictions.selection) = lower(h.name) OR lower(ai_predictions.selection) LIKE '%' || lower(h.name) || '%'
                        THEN CASE WHEN f.home_score > f.away_score THEN 'won' ELSE 'lost' END
                      WHEN lower(trim(ai_predictions.selection)) IN ('away','2') OR lower(ai_predictions.selection) = lower(a.name) OR lower(ai_predictions.selection) LIKE '%' || lower(a.name) || '%'
                        THEN CASE WHEN f.away_score > f.home_score THEN 'won' ELSE 'lost' END
                      WHEN lower(trim(ai_predictions.selection)) IN ('draw','tie','x')
                        THEN CASE WHEN f.home_score = f.away_score THEN 'won' ELSE 'lost' END
                      ELSE 'unrated' END
                    FROM fixtures f JOIN teams h ON h.id = f.home_team_id JOIN teams a ON a.id = f.away_team_id
                    WHERE date(f.starts_at) = date(ai_predictions.game_time_utc)
                      AND lower(ai_predictions.game) LIKE '%' || lower(h.name) || '%'
                      AND lower(ai_predictions.game) LIKE '%' || lower(a.name) || '%'
                      AND (lower(f.status) IN ('ft','aet','pen','finished','full time','final','ended','complete','completed') OR lower(f.status) LIKE '%finished%' OR lower(f.status) LIKE '%full time%')
                      AND f.home_score IS NOT NULL AND f.away_score IS NOT NULL
                    ORDER BY f.updated_at DESC LIMIT 1
                  ),
                  result_status = 'settled',
                  evaluated_at = CURRENT_TIMESTAMP
              WHERE result_status = 'pending'
                AND game_time_utc < ?
                AND (lower(market) LIKE '%head to head%' OR lower(market) LIKE '%1x2%' OR lower(market) LIKE '%match result%' OR lower(market) LIKE '%winner%')
                AND EXISTS (
                  SELECT 1 FROM fixtures f
                  JOIN teams h ON h.id = f.home_team_id
                  JOIN teams a ON a.id = f.away_team_id
                  WHERE date(f.starts_at) = date(ai_predictions.game_time_utc)
                    AND lower(ai_predictions.game) LIKE '%' || lower(h.name) || '%'
                    AND lower(ai_predictions.game) LIKE '%' || lower(a.name) || '%'
                    AND (lower(f.status) IN ('ft','aet','pen','finished','full time','final','ended','complete','completed') OR lower(f.status) LIKE '%finished%' OR lower(f.status) LIKE '%full time%')
                    AND f.home_score IS NOT NULL AND f.away_score IS NOT NULL
                )
            `).bind(now).run();
          }
          const rows = await env.DB.prepare("SELECT id, sport, league, game, game_time_utc AS gameTimeUtc, market, selection, model_probability_pct AS modelProbabilityPct, fair_odds AS fairOdds, bookmaker_odds AS bookmakerOdds, bookmaker_name AS bookmakerName, bookmaker_market AS bookmakerMarket, bookmaker_probability_pct AS bookmakerProbabilityPct, value_edge_pct AS valueEdgePct, expected_value_pct AS expectedValuePct, odds_provider AS oddsProvider, odds_updated_at AS oddsUpdatedAt, confidence, verdict, provider, created_at AS createdAt, model_version AS modelVersion, COALESCE(result_status, 'pending') AS resultStatus, actual_outcome AS actualOutcome, actual_home_score AS actualHomeScore, actual_away_score AS actualAwayScore, prediction_result AS predictionResult FROM ai_predictions WHERE (? = 'all' OR sport = ?) ORDER BY COALESCE(game_time_utc, created_at) DESC LIMIT 300")
            .bind(sport, sport).all();
          const body = JSON.stringify({ history: rows.results ?? [], sport, view });
          await cachePut(env, cacheKey, body, { expirationTtl: 900 }).catch(() => undefined);
          return new Response(body, { headers: JSON_HEADERS });
        }
        if (env.NEON_DATABASE_URL) {
          try {
            const stats = await getNeonAiPredictionStats(env.NEON_DATABASE_URL, new Date().toISOString());
            const body = JSON.stringify({ ...stats, note: "Le taux de réussite reste masqué tant que les résultats officiels ne sont pas rapprochés de chaque pronostic.", sport, view, storage: "neon" });
            await cachePut(env, cacheKey, body, { expirationTtl: 900 }).catch(() => undefined);
            return new Response(body, { headers: JSON_HEADERS });
          } catch (error) {
            if (!isTransientDatabaseFailure(error)) throw error;
            console.warn("Neon prediction statistics unavailable; using D1 fallback", String(error));
          }
        }
        if (await isD1DailyQuotaPaused(env)) return staleFallback();
        const [totals, bySport, upcoming] = await Promise.all([
          env.DB.prepare("SELECT COUNT(*) AS total FROM ai_predictions").first<{ total: number }>(),
          env.DB.prepare("SELECT sport, COUNT(*) AS total, SUM(CASE WHEN game_time_utc > ? THEN 1 ELSE 0 END) AS upcoming FROM ai_predictions GROUP BY sport ORDER BY total DESC").bind(new Date().toISOString()).all(),
          env.DB.prepare("SELECT COUNT(*) AS total FROM ai_predictions WHERE game_time_utc > ?").bind(new Date().toISOString()).first<{ total: number }>()
        ]);
        const body = JSON.stringify({ total: totals?.total ?? 0, upcoming: upcoming?.total ?? 0, bySport: bySport.results ?? [], note: "Le taux de réussite reste masqué tant que les résultats officiels ne sont pas rapprochés de chaque pronostic.", sport, view });
        await cachePut(env, cacheKey, body, { expirationTtl: 900 }).catch(() => undefined);
        return new Response(body, { headers: JSON_HEADERS });
      } catch (error) {
        console.error("AI prediction archive unavailable", error);
        return Response.json({ error: "M Statistics et M Predictions sont momentanément indisponibles." }, { status: 503, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/api/upcoming" && request.method === "GET") {
      const from = url.searchParams.get("from") || doualaDateKey();
      const to = url.searchParams.get("to") || new Date(Date.now() + 6 * 86400000).toISOString().slice(0, 10);
      const selectedSport = (url.searchParams.get("sport") || "all").toLowerCase();
      const fromMs = Date.parse(from + "T00:00:00Z");
      const toMs = Date.parse(to + "T00:00:00Z");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || !Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs < fromMs || toMs - fromMs > 6 * 86400000) {
        return Response.json({ error: "Période invalide : 7 jours maximum." }, { status: 400, headers: JSON_HEADERS });
      }
      if (selectedSport !== "all" && !SPORTS[selectedSport]) return Response.json({ error: "Discipline non prise en charge." }, { status: 400, headers: JSON_HEADERS });
      const selectedSports = selectedSport === "all" ? ["football", "basketball", "tennis", "cricket", "rugby", "baseball", "motorsport", "hockey"] : [selectedSport];
      const cacheKey = "upcoming:v5:" + from + ":" + to + ":" + selectedSport;
      const cached = await env.CACHE.get(cacheKey);
      if (cached) return new Response(cached, { headers: JSON_HEADERS });
      const allMatches: Array<FeedMatch & { sport: string; source: string }> = [];
      const dates = Array.from({ length: Math.floor((toMs - fromMs) / 86400000) + 1 }, (_, index) => new Date(fromMs + index * 86400000).toISOString().slice(0, 10));
      // Aggregate available calendars instead of treating a partial provider
      // response as complete. This prevents one provider's limited coverage
      // from hiding fixtures present in another free/connected source.
      for (const sport of selectedSports) {
        const providerBatches: Array<{ source: string; matches: FeedMatch[] }> = [];
        if (sport === "football" && env.API_SPORTS_KEY) {
          try {
            const rows = await fetchApiSportsFootball(env, from, to);
            if (rows.length) providerBatches.push({ source: "API-SPORTS · API Football", matches: rows });
          } catch (error) { console.warn("API-SPORTS agenda unavailable", error); }
        } else if (API_SPORTS_GAMES[sport] && env.API_SPORTS_KEY) {
          try {
            const rows = await fetchApiSportsGames(env, sport, from, to);
            if (rows.length) providerBatches.push({ source: "API-SPORTS · " + sport, matches: rows });
          } catch (error) { console.warn("API-SPORTS agenda unavailable", sport, error); }
        }
        if (ESPN_FEEDS[sport]) {
          try {
            const rows = await fetchEspnMatches(sport, from + "-" + to);
            if (rows.length) providerBatches.push({ source: "ESPN · flux public non officiel", matches: rows });
          } catch (error) { console.warn("ESPN agenda unavailable", sport, error); }
        }
        // TheSportsDB is an additional calendar, not merely an all-or-nothing
        // fallback. The old global cap of 8 requests starved later sports/days.
        if (DAILY_SCHEDULE_SPORTS.has(sport)) {
          const daily = await Promise.all(dates.map(async (date) => {
            const dayKey = "thesportsdb:day:" + sport + ":" + date;
            try {
              const stored = await env.CACHE.get(dayKey);
              if (stored) {
                const parsed = JSON.parse(stored) as { events?: FeedMatch[] };
                return Array.isArray(parsed.events) ? parsed.events : [];
              }
              const endpoint = "https://www.thesportsdb.com/api/v1/json/123/eventsday.php?d=" + date + "&s=" + encodeURIComponent(SPORTS[sport]);
              const response = await fetchWithTimeout(endpoint, { headers: { Accept: "application/json" } });
              if (!response.ok) return [];
              const payload = await response.json() as { events?: FeedMatch[] | null };
              const events = Array.isArray(payload.events) ? payload.events : [];
              await cachePut(env, dayKey, JSON.stringify({ events }), { expirationTtl: 3600 }).catch(() => undefined);
              return events;
            } catch (error) {
              console.warn("TheSportsDB agenda unavailable", sport, date, error);
              return [];
            }
          }));
          const rows = daily.flat();
          if (rows.length) providerBatches.push({ source: "TheSportsDB · calendrier gratuit", matches: rows });
        }
        for (const batch of providerBatches) {
          for (const match of batch.matches) {
            const eventDate = feedText(match.start_time ?? match.dateEvent ?? match.date ?? match.date_utc, "").slice(0, 10);
            const teams = feedTeams(match);
            if (eventDate >= from && eventDate <= to && teams.home !== "Équipe à confirmer" && teams.away !== "Équipe à confirmer") {
              allMatches.push({ ...match, sport, source: batch.source });
            }
          }
        }
      }
      // Merge the already-verified local schedule so an upstream outage or
      // partial league response does not hide fixtures previously synchronized.
      try {
        const nextDay = new Date(toMs + 86400000).toISOString().slice(0, 10);
        const placeholders = selectedSports.map(() => "?").join(",");
        const saved = await env.DB.prepare(
          "SELECT f.id, f.provider_fixture_id, f.sport_id AS sport, f.starts_at AS start_time, f.status, f.home_score, f.away_score, h.name AS home_team, h.logo_url AS home_team_logo, a.name AS away_team, a.logo_url AS away_team_logo, c.name AS competition FROM fixtures f LEFT JOIN teams h ON h.id = f.home_team_id LEFT JOIN teams a ON a.id = f.away_team_id LEFT JOIN competitions c ON c.id = f.competition_id WHERE f.sport_id IN (" + placeholders + ") AND f.starts_at >= ? AND f.starts_at < ? ORDER BY f.starts_at"
        ).bind(...selectedSports, from + "T00:00:00", nextDay + "T00:00:00").all<FeedMatch & {sport:string;provider_fixture_id?:string}>();
        for (const row of saved.results ?? []) {
          allMatches.push({ ...row, id: row.provider_fixture_id ?? row.id, source: "local-snapshot" });
        }
      } catch (error) {
        console.warn("Saved upcoming fixtures unavailable", error);
      }
      const seen = new Set<string>();
      const unique = allMatches.filter((match) => {
        const teams = feedTeams(match);
        const kickoff = feedText(match.start_time ?? match.dateEvent ?? match.date ?? match.date_utc, "");
        const key = [match.sport, teams.home, teams.away, kickoff.slice(0, 16)].join("|").toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }).sort((a, b) => Date.parse(feedText(a.start_time ?? a.dateEvent ?? a.date, "")) - Date.parse(feedText(b.start_time ?? b.dateEvent ?? b.date, "")));
      const body = JSON.stringify({ from, to, matches: unique.map(({source: _source, provider: _provider, ...match}) => match), fetchedAt: new Date().toISOString() });
      await cachePut(env, cacheKey, body, { expirationTtl: 600 }).catch(() => undefined);
      return new Response(body, { headers: JSON_HEADERS });
    }
    if (url.pathname === "/api/matches") {
      const sport = (url.searchParams.get("sport") || "football").toLowerCase();
      const date = url.searchParams.get("date") || doualaDateKey();

      if (!SPORTS[sport]) {
        return Response.json({ error: "Sport non pris en charge." }, { status: 400, headers: JSON_HEADERS });
      }
      const parsedDate = new Date(date + "T00:00:00Z");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date) {
        return Response.json({ error: "Date invalide." }, { status: 400, headers: JSON_HEADERS });
      }

      const liveCacheKey = "sportscore:matches:" + sport;
      const scheduleCacheKey = "thesportsdb:day:" + sport + ":" + date;
      const forceRefresh = url.searchParams.get("refresh") === "1";
      let liveMatches: unknown[] = [];
      let dayEvents: unknown[] = [];
      let liveSource = "aucun flux live configuré";
      let scheduleSource = "TheSportsDB · jusqu’à 3 événements gratuits par requête";

      if (LIVE_SPORTS.has(sport)) {
        try {
          const cached = await env.CACHE.get(liveCacheKey);
          if (cached && !forceRefresh) {
            const parsed = JSON.parse(cached) as { matches?: unknown[] };
            liveMatches = Array.isArray(parsed.matches) ? parsed.matches : [];
            liveSource = "SportScore · cache";
          } else {
            const endpoint = "https://sportscore.com/api/widget/matches/?sport=" + sport + "&limit=50&src=myteck-sport";
            const upstream = await fetchWithTimeout(endpoint, { headers: { Accept: "application/json" } });
            if (!upstream.ok) throw new Error("SportScore HTTP " + upstream.status);
            const payload = await upstream.json() as { matches?: unknown[] };
            liveMatches = Array.isArray(payload.matches) ? payload.matches : [];
            liveSource = "SportScore";
            await cachePut(env, liveCacheKey, JSON.stringify({ matches: liveMatches }), { expirationTtl: 60 }).catch(() => undefined);
          }
        } catch {
          liveSource = "SportScore indisponible";
        }
      }

      if (ESPN_FEEDS[sport]) {
        try {
          const espnCacheKey = "espn:matches:" + sport + ":" + date;
          const cached = await env.CACHE.get(espnCacheKey);
          let espnMatches: unknown[] = [];
          if (cached && !forceRefresh) {
            espnMatches = JSON.parse(cached) as unknown[];
          } else {
            espnMatches = await fetchEspnMatches(sport, date);
            if (espnMatches.length) {
              await cachePut(env, espnCacheKey, JSON.stringify(espnMatches), { expirationTtl: 120 }).catch(() => undefined);
            }
          }
          if (espnMatches.length) {
            const hasSportScore = liveMatches.length > 0;
            liveMatches = [...liveMatches, ...espnMatches];
            liveSource = hasSportScore ? "SportScore + ESPN" : "ESPN · source secondaire";
          }
        } catch {
          liveSource = liveSource + " · ESPN indisponible";
        }
      }

      if (DAILY_SCHEDULE_SPORTS.has(sport)) {
        try {
          const cached = await env.CACHE.get(scheduleCacheKey);
          if (cached && !forceRefresh) {
            const parsed = JSON.parse(cached) as { events?: unknown[] };
            dayEvents = Array.isArray(parsed.events) ? parsed.events : [];
            scheduleSource = "TheSportsDB · cache";
          } else {
            const endpoint = "https://www.thesportsdb.com/api/v1/json/123/eventsday.php?d=" + date + "&s=" + encodeURIComponent(SPORTS[sport]);
            const upstream = await fetchWithTimeout(endpoint, { headers: { Accept: "application/json" } }, 7000);
            if (!upstream.ok) throw new Error("TheSportsDB HTTP " + upstream.status);
            const payload = await upstream.json() as { events?: unknown[] | null };
            dayEvents = Array.isArray(payload.events) ? payload.events : [];
            scheduleSource = dayEvents.length ? "TheSportsDB · jusqu'à 3 événements (offre gratuite)" : "TheSportsDB · aucun événement retourné";
            await cachePut(env, scheduleCacheKey, JSON.stringify({ events: dayEvents }), { expirationTtl: 3600 }).catch(() => undefined);
          }
        } catch {
          scheduleSource = "TheSportsDB indisponible";
        }
      }

      // This is a read endpoint: do not write provider snapshots to D1 for
      // every user's refresh. The scheduled sync owns durable fixture updates.

      let fallbackRange = false;
      if (!liveMatches.length && !dayEvents.length &&
        url.searchParams.get("range") === "7" &&
        parsedDate.getTime() >= Date.parse(doualaDateKey() + "T00:00:00Z")) {
        const rangeEnd = new Date(parsedDate.getTime() + 6 * 86400000).toISOString().slice(0, 10);
        if (ESPN_FEEDS[sport]) {
          try {
            const ranged = await fetchEspnMatches(sport, date + "-" + rangeEnd);
            if (ranged.length) {
              liveMatches = ranged;
              liveSource = "ESPN · prochaines rencontres vérifiées (7 jours)";
              fallbackRange = true;
            }
          } catch {
            // Continue to the daily schedule provider below.
          }
        }
        if (!liveMatches.length && DAILY_SCHEDULE_SPORTS.has(sport)) {
          const dates = Array.from({ length: 7 }, (_, index) => new Date(parsedDate.getTime() + index * 86400000).toISOString().slice(0, 10));
          const rangedDays = await Promise.all(dates.map(async (day) => {
            const key = "thesportsdb:day:" + sport + ":" + day;
            try {
              const cached = await env.CACHE.get(key);
              // A manual refresh refreshes the selected day; reuse already cached
              // future days instead of generating seven extra KV writes.
              if (cached) {
                const parsed = JSON.parse(cached) as { events?: unknown[] };
                return Array.isArray(parsed.events) ? parsed.events : [];
              }
              const response = await fetchWithTimeout("https://www.thesportsdb.com/api/v1/json/123/eventsday.php?d=" + day + "&s=" + encodeURIComponent(SPORTS[sport]), { headers: { Accept: "application/json" } });
              if (!response.ok) return [];
              const payload = await response.json() as { events?: unknown[] | null };
              const events = Array.isArray(payload.events) ? payload.events : [];
              await cachePut(env, key, JSON.stringify({ events }), { expirationTtl: 6 * 3600 }).catch(() => undefined);
              return events;
            } catch {
              return [];
            }
          }));
          const upcoming = rangedDays.flat();
          if (upcoming.length) {
            dayEvents = upcoming;
            scheduleSource = "TheSportsDB · prochaines rencontres vérifiées (7 jours)";
            fallbackRange = true;
          }
        }
      }

      if (!liveMatches.length && !dayEvents.length) {
        // If every upstream feed is empty or unavailable, widen the local snapshot
        // to seven days so a temporary outage does not leave the whole screen blank.
        const rangeEnd = new Date(parsedDate.getTime() + 7 * 86400000).toISOString().slice(0, 10);
        let storedRows: FeedMatch[] = [];
        if (env.NEON_DATABASE_URL) {
          try {
            const sql = neon(env.NEON_DATABASE_URL);
            storedRows = await sql`SELECT f.id, f.starts_at, f.status, f.home_score, f.away_score, f.provider,
              f.provider_fixture_id, h.name AS home_team, h.logo_url AS home_team_logo,
              a.name AS away_team, a.logo_url AS away_team_logo, c.name AS competition
              FROM fixtures f LEFT JOIN teams h ON h.id = f.home_team_id
              LEFT JOIN teams a ON a.id = f.away_team_id LEFT JOIN competitions c ON c.id = f.competition_id
              WHERE f.sport_id = ${sport} AND f.starts_at >= ${date + "T00:00:00"}
                AND f.starts_at < ${rangeEnd + "T00:00:00"} ORDER BY f.starts_at LIMIT 100` as unknown as FeedMatch[];
          } catch (error) {
            console.warn("Neon match snapshot unavailable", sport, String(error));
          }
        }
        if (!storedRows.length && !(await isD1DailyQuotaPaused(env))) {
          try {
            const stored = await env.DB.prepare(
              "SELECT f.id, f.starts_at, f.status, f.home_score, f.away_score, f.provider, f.provider_fixture_id, h.name AS home_team, h.logo_url AS home_team_logo, a.name AS away_team, a.logo_url AS away_team_logo, c.name AS competition FROM fixtures f LEFT JOIN teams h ON h.id = f.home_team_id LEFT JOIN teams a ON a.id = f.away_team_id LEFT JOIN competitions c ON c.id = f.competition_id WHERE f.sport_id = ? AND f.starts_at >= ? AND f.starts_at < ? ORDER BY f.starts_at LIMIT 100"
            ).bind(sport, date + "T00:00:00", rangeEnd + "T00:00:00").all<FeedMatch>();
            storedRows = stored.results ?? [];
          } catch (error) {
            if (await pauseD1ForDailyReadQuota(env, error)) {
              console.warn("D1 match snapshot skipped; no durable snapshot available until quota reset", sport);
            } else {
              console.warn("D1 match snapshot unavailable", sport, String(error));
            }
          }
        }
        liveMatches = storedRows.map((row) => ({
          ...row,
          id: row.provider_fixture_id ?? row.id,
          start_time: row.starts_at,
          status: row.status,
          home_score: row.home_score,
          away_score: row.away_score
        }));
        if (liveMatches.length) {
          liveSource = "Cloudflare D1 · instantané sauvegardé (7 jours)";
          fallbackRange = true;
        }
      }

      const publicMatches = liveMatches.map((raw) => {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
        const { provider: internalProvider, source: _source, ...match } = raw as Record<string, unknown>;
        return { ...match, provider: publicProviderRef(internalProvider) };
      });
      const publicEvents = dayEvents.map((raw) => {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
        const { provider: _provider, source: _source, ...event } = raw as Record<string, unknown>;
        return event;
      });
      return Response.json({
        sport,
        date,
        matches: publicMatches,
        events: publicEvents,
        fallbackRange,
        notice: liveSource.includes("cache") || scheduleSource.includes("cache") || liveSource.includes("instantané")
          ? "Les flux en direct ne sont pas entièrement actualisés. Voici le dernier instantané enregistré ; vérifie l'heure des rencontres avant de l'utiliser."
          : !liveMatches.length && !dayEvents.length
            ? "Aucune rencontre disponible depuis les sources gratuites pour cette discipline et cette journée."
            : undefined,
        fetchedAt: new Date().toISOString(),
        stale: liveSource.includes("cache") || scheduleSource.includes("cache") || liveSource.includes("instantané")
      }, { headers: JSON_HEADERS });
    }

    return env.ASSETS.fetch(request);
  },
};

type LiveState = { status: string; score: string; home: string; away: string };
type FeedMatch = Record<string, unknown>;
function feedText(value: unknown, fallback = ""): string {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map((item) => feedText(item, "")).filter(Boolean).join(", ") || fallback;
  if (value && typeof value === "object") {
    const item = value as Record<string, unknown>;
    return feedText(item.short ?? item.long ?? item.name ?? item.title ?? item.displayName, fallback);
  }
  return fallback;
}
function feedStatus(match: FeedMatch): string {
  return feedText(match.status ?? match.match_status ?? match.state ?? match.strStatus ?? match.status_short, "scheduled");
}
function feedScore(match: FeedMatch): string {
  const home = feedText(match.home_score ?? match.home_goals ?? match.homeScore ?? match.intHomeScore ?? match.score_home, "").trim();
  const away = feedText(match.away_score ?? match.away_goals ?? match.awayScore ?? match.intAwayScore ?? match.score_away, "").trim();
  return !home && !away ? "VS" : (home || "0") + " – " + (away || "0");
}
function feedTeams(match: FeedMatch) {
  return {
    home: feedText(match.home_team ?? match.home_team_name ?? match.home_club_name ?? match.homeTeam ?? match.strHomeTeam ?? match.home ?? match.team1, "Équipe à confirmer"),
    away: feedText(match.away_team ?? match.away_team_name ?? match.away_club_name ?? match.awayTeam ?? match.strAwayTeam ?? match.away ?? match.team2, "Équipe à confirmer")
  };
}
function feedIsLive(status: string): boolean {
  // Reuse the strict status classifier used by the client. The former bare
  // /ot/ alternative matched the "ot" in "Not Started", marking every
  // OddsPapi pre-match fixture as live and hiding it from daily schedules.
  return isLiveMatch({ status });
}
async function sendSportPush(env: Env, notification: { id: string; title: string; message: string; href: string }): Promise<{ sent: number; failed: number; expired: number }> {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY || !env.VAPID_SUBJECT) return { sent: 0, failed: 0, expired: 0 };
  const vapid: VapidKeys = { subject: env.VAPID_SUBJECT, publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY };
  let subscriptions: Array<{ endpoint: string; subscription_json: string }> = [];
  if (env.NEON_DATABASE_URL) {
    try {
      const sql = neon(env.NEON_DATABASE_URL);
      const rows = await sql`SELECT endpoint, subscription_json FROM push_subscriptions`;
      subscriptions = rows.map((row) => ({
        endpoint: String(row.endpoint),
        subscription_json: String(row.subscription_json)
      }));
    } catch (neonError) {
      console.error("Neon push subscription read failed; trying D1 fallback", String(neonError));
      try {
        const rows = await env.DB.prepare("SELECT endpoint, subscription_json FROM push_subscriptions").all<{ endpoint: string; subscription_json: string }>();
        subscriptions = rows.results ?? [];
      } catch (d1Error) {
        console.error("D1 push subscription fallback also failed", String(d1Error));
        return { sent: 0, failed: 0, expired: 0 };
      }
    }
  } else {
    try {
      const rows = await env.DB.prepare("SELECT endpoint, subscription_json FROM push_subscriptions").all<{ endpoint: string; subscription_json: string }>();
      subscriptions = rows.results ?? [];
    } catch (d1Error) {
      console.error("D1 push subscription read failed", String(d1Error));
      return { sent: 0, failed: 0, expired: 0 };
    }
  }
  const outcomes = await Promise.all(subscriptions.map(async (row) => {
    try {
      const subscription = JSON.parse(row.subscription_json) as WebPushSubscription;
      const payload = await buildPushPayload({
        data: { title: notification.title, body: notification.message, tag: notification.id, url: notification.href, icon: "/icons/myteck-sport-emblem.svg" },
        options: { ttl: 300, urgency: "high", topic: notification.id.slice(0, 32) }
      }, subscription, vapid);
      const response = await fetchWithTimeout(subscription.endpoint, payload);
      if (response.status === 404 || response.status === 410) {
        await env.DB.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").bind(row.endpoint).run();
        return "expired" as const;
      }
      if (!response.ok) {
        const detail = (await response.text()).slice(0, 300);
        console.error("Push provider rejected delivery", response.status, detail);
        return "failed" as const;
      }
      await env.DB.prepare("UPDATE push_subscriptions SET last_seen_at = CURRENT_TIMESTAMP WHERE endpoint = ?").bind(row.endpoint).run();
      return "sent" as const;
    } catch (error) {
      console.error("Push delivery failed", error);
      return "failed" as const;
    }
  }));
  return {
    sent: outcomes.filter((value) => value === "sent").length,
    failed: outcomes.filter((value) => value === "failed").length,
    expired: outcomes.filter((value) => value === "expired").length
  };
}
type DailyAnalysisRecord = { id:string; analysisDate:string; sport:string; provider:string; matchCount:number; analysisText:string; generatedAt:string };
async function persistDailyAnalysis(env: Env, record: DailyAnalysisRecord): Promise<void> {
  const mutation = env.DB.prepare("INSERT OR REPLACE INTO sport_daily_analyses (id,analysis_date,sport,provider,match_count,analysis_text,generated_at) VALUES (?,?,?,?,?,?,?)")
    .bind(record.id,record.analysisDate,record.sport,record.provider,record.matchCount,record.analysisText,record.generatedAt);
  if (!env.NEON_DATABASE_URL) {
    await mutation.run();
    return;
  }
  const sql = neon(env.NEON_DATABASE_URL);
  const journalFallback = async () => appendFallbackWrite(env.DB as unknown as D1FailoverDatabase,mutation as unknown as D1FailoverStatement,{
    operationId: await stableOperationId("sport_daily_analyses|" + JSON.stringify(record)),
    entity:"sport_daily_analyses",rowKey:record.analysisDate+"|"+record.sport,operation:"update",
    payload:record as unknown as Record<string,unknown>
  });
  await routeBusinessWrite({
    neonWrite: async () => {
      await sql`INSERT INTO sport_daily_analyses (id,analysis_date,sport,provider,match_count,analysis_text,generated_at)
        VALUES (${record.id},${record.analysisDate},${record.sport},${record.provider},${record.matchCount},${record.analysisText},${record.generatedAt})
        ON CONFLICT (analysis_date,sport) DO UPDATE SET id=EXCLUDED.id,provider=EXCLUDED.provider,match_count=EXCLUDED.match_count,analysis_text=EXCLUDED.analysis_text,generated_at=EXCLUDED.generated_at`;
    },
    d1Mirror: async () => { if (!(await isD1DailyQuotaPaused(env))) await mutation.run(); },
    onMirrorFailure: async error => {
      if (await pauseD1ForDailyReadQuota(env, error)) return;
      if (!isTransientDatabaseFailure(error)) throw error;
      console.warn("D1 daily analysis mirror deferred; queued for replay", String(error));
      await journalFallback();
    },
    d1Fallback: async error => {
      console.warn("Neon daily analysis write unavailable; using D1 journal", String(error));
      await journalFallback();
    }
  });
}

async function tombstoneSportNotificationIds(env: Env, ids: string[], reason: string, includeNeon = true): Promise<void> {
  const uniqueIds = normalizeNotificationIds(ids);
  if (!uniqueIds.length) return;
  let neonCommitted = false;
  if (includeNeon && env.NEON_DATABASE_URL) {
    const sql = neon(env.NEON_DATABASE_URL);
    await sql`INSERT INTO notification_tombstones (event_key,notification_id,deleted_at,reason)
      SELECT event_key,id,NOW(),${reason} FROM sport_notifications
      WHERE id IN (SELECT jsonb_array_elements_text(${JSON.stringify(uniqueIds)}::jsonb))
      ON CONFLICT (event_key) DO NOTHING`;
    neonCommitted = true;
  }
  // Mirror tombstones to D1 only after Neon has committed. A free-tier read
  // quota failure must not make the delete action appear unsuccessful.
  if (neonCommitted && await isD1DailyQuotaPaused(env)) return;
  try {
    for (let offset = 0; offset < uniqueIds.length; offset += 50) {
      const chunk = uniqueIds.slice(offset, offset + 50);
      const placeholders = chunk.map(() => "?").join(",");
      await env.DB.prepare(`INSERT OR IGNORE INTO notification_tombstones (event_key,notification_id,deleted_at,reason)
        SELECT event_key,id,CURRENT_TIMESTAMP,? FROM sport_notifications WHERE id IN (${placeholders})`)
        .bind(reason, ...chunk).run();
    }
  } catch (error) {
    if (!neonCommitted || !(await pauseD1ForDailyReadQuota(env, error))) throw error;
  }
}

async function isSportNotificationTombstoned(env: Env, eventKey: string): Promise<boolean> {
  if (env.NEON_DATABASE_URL) {
    const sql = neon(env.NEON_DATABASE_URL);
    const rows = await sql`SELECT 1 AS found FROM notification_tombstones WHERE event_key = ${eventKey} LIMIT 1`;
    if (rows.length) return true;
    return false;
  }
  return Boolean(await env.DB.prepare("SELECT 1 AS found FROM notification_tombstones WHERE event_key = ? LIMIT 1").bind(eventKey).first<{found:number}>());
}

/** Expire only parseable timestamps; tombstone and delete are atomic per database. */
async function expireSportNotifications(env: Env): Promise<{d1:number;neon:number}> {
  let d1Deleted = 0;
  // Neon remains primary; avoid D1 scans while the daily read cap is active.
  if (!(await isD1DailyQuotaPaused(env))) {
    const oldRows = await env.DB.prepare(
      "SELECT id FROM sport_notifications WHERE created_at IS NOT NULL AND trim(created_at) <> '' AND datetime(created_at) IS NOT NULL AND datetime(created_at) <= datetime('now','-72 hours')"
    ).all<{id:string}>();
    const oldIds = (oldRows.results ?? []).map(row => row.id);
    for (let offset = 0; offset < oldIds.length; offset += 50) {
      const ids = oldIds.slice(offset, offset + 50);
      const statements: D1PreparedStatement[] = [];
      for (const id of ids) {
        statements.push(env.DB.prepare(`INSERT OR IGNORE INTO notification_tombstones (event_key,notification_id,deleted_at,reason)
          SELECT event_key,id,CURRENT_TIMESTAMP,'ttl_expired' FROM sport_notifications WHERE id = ?`).bind(id));
        statements.push(env.DB.prepare("DELETE FROM sport_notifications WHERE id = ? AND EXISTS (SELECT 1 FROM notification_tombstones t WHERE t.notification_id = sport_notifications.id)").bind(id));
      }
      const results = await env.DB.batch(statements);
      d1Deleted += results.reduce((sum, result) => sum + Number(result.meta?.changes ?? 0), 0);
    }
  
  }
  let neonDeleted = 0;
  if (env.NEON_DATABASE_URL) {
    const sql = neon(env.NEON_DATABASE_URL);
    const deleted = await sql`WITH expired AS MATERIALIZED (
        SELECT id,event_key FROM sport_notifications
        WHERE created_at IS NOT NULL AND btrim(created_at) <> ''
          AND pg_input_is_valid(created_at,'timestamptz')
          AND created_at::timestamptz <= NOW() - INTERVAL '72 hours'
      ), tombstoned AS (
        INSERT INTO notification_tombstones (event_key,notification_id,deleted_at,reason)
        SELECT event_key,id,NOW(),'ttl_expired' FROM expired
        ON CONFLICT (event_key) DO NOTHING RETURNING event_key
      ), deletable AS (
        SELECT e.event_key FROM expired e
        WHERE EXISTS (SELECT 1 FROM tombstoned t WHERE t.event_key=e.event_key)
           OR EXISTS (SELECT 1 FROM notification_tombstones t WHERE t.event_key=e.event_key)
      )
      DELETE FROM sport_notifications n USING deletable d
      WHERE n.event_key=d.event_key RETURNING n.id`;
    neonDeleted = deleted.length;
  }
  return { d1: d1Deleted, neon: neonDeleted };
}

async function storeSportNotification(env: Env, sport: string, eventKey: string, kind: string, title: string, message: string, targetUrl = "/#scores"): Promise<boolean> {
  if (await isSportNotificationTombstoned(env, eventKey)) {
    console.warn("Blocked recreation of tombstoned sport notification", eventKey);
    return false;
  }
  const id = crypto.randomUUID();
  const payload = { id, sport, eventKey, kind, title, message, targetUrl };
  const mutation = env.DB.prepare("INSERT OR IGNORE INTO sport_notifications (id, sport, event_key, kind, title, message, target_url) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(id, sport, eventKey, kind, title, message, targetUrl);
  let created = false;
  if (env.NEON_DATABASE_URL) {
    const sql = neon(env.NEON_DATABASE_URL);
    const journalFallback = async () => appendFallbackWrite(env.DB as unknown as D1FailoverDatabase, mutation as unknown as D1FailoverStatement, {
      operationId: await stableOperationId("sport_notifications|insert|" + eventKey),
      entity: "sport_notifications", rowKey: eventKey, operation: "insert",
      payload: payload as unknown as Record<string, unknown>
    });
    const routed = await routeBusinessWrite({
      neonWrite: async () => {
        const rows = await sql`INSERT INTO sport_notifications (id,sport,event_key,kind,title,message,target_url,created_at)
          VALUES (${id},${sport},${eventKey},${kind},${title},${message},${targetUrl},CURRENT_TIMESTAMP::text)
          ON CONFLICT (event_key) DO NOTHING RETURNING id`;
        return rows.length > 0;
      },
      d1Mirror: async () => { if (!(await isD1DailyQuotaPaused(env))) await mutation.run(); },
      onMirrorFailure: async error => {
        if (await pauseD1ForDailyReadQuota(env, error)) return;
        if (!isTransientDatabaseFailure(error)) throw error;
        console.warn("D1 notification mirror deferred; journaled for replay", String(error));
        await journalFallback();
      },
      d1Fallback: async error => {
        console.warn("Neon notification write unavailable; using D1 journal", String(error));
        await journalFallback();
        return true;
      }
    });
    created = routed.value;
  } else {
    const inserted = await mutation.run();
    created = (inserted.meta?.changes ?? 0) > 0;
  }
  if (created) await sendSportPush(env, { id, title, message, href: targetUrl });
  return created;
}

function scoreAlertTitle(sport: string): string {
  const labels: Record<string, string> = {
    football: "⚽ BUT !", hockey: "🏒 BUT !", basketball: "🏀 PANIER !",
    cricket: "🏏 RUN !", baseball: "⚾ RUN !", tennis: "🎾 POINT !",
    "table-tennis": "🏓 POINT !", badminton: "🏸 POINT !"
  };
  return labels[sport] ?? "🏆 SCORE !";
}
/** Keep provider health in the Neon source of truth and mirror it to D1 when available. */
async function recordProviderSyncState(env: Env, provider: string, status: "ok" | "error", errorMessage: string | null = null): Promise<void> {
  if (env.NEON_DATABASE_URL) {
    try {
      const sql = neon(env.NEON_DATABASE_URL);
      await sql`INSERT INTO provider_sync_state (provider,last_success_at,status,error_message)
        VALUES (${provider},CASE WHEN ${status}='ok' THEN CURRENT_TIMESTAMP::text ELSE NULL END,${status},${errorMessage})
        ON CONFLICT (provider) DO UPDATE SET
          last_success_at=CASE WHEN EXCLUDED.status='ok' THEN EXCLUDED.last_success_at ELSE provider_sync_state.last_success_at END,
          status=EXCLUDED.status,error_message=EXCLUDED.error_message`;
    } catch (error) {
      console.warn("Neon provider sync-state update deferred", provider, String(error).slice(0, 300));
    }
  }
  if (await isD1DailyQuotaPaused(env)) return;
  try {
    await env.DB.prepare("INSERT INTO provider_sync_state (provider,last_success_at,status,error_message) VALUES (?,CASE WHEN ?='ok' THEN CURRENT_TIMESTAMP ELSE NULL END,?,?) ON CONFLICT(provider) DO UPDATE SET last_success_at=CASE WHEN excluded.status='ok' THEN excluded.last_success_at ELSE provider_sync_state.last_success_at END,status=excluded.status,error_message=excluded.error_message")
      .bind(provider,status,status,errorMessage).run();
  } catch (error) {
    if (await pauseD1ForDailyReadQuota(env,error)) return;
    console.warn("D1 provider sync-state mirror deferred",provider,String(error).slice(0,300));
  }
}
/** Batch provider-health writes so one fixture sync consumes one Neon request, not one per source. */
async function recordProviderSyncStates(env: Env, providers: string[], status: "ok" | "error", errorMessage: string | null = null): Promise<void> {
  const names = [...new Set(providers.map(value => value.trim()).filter(Boolean))];
  if (!names.length) return;
  const payload = names.map(provider => ({ provider, status, error_message: errorMessage }));
  if (env.NEON_DATABASE_URL) {
    try {
      const sql = neon(env.NEON_DATABASE_URL);
      await sql`INSERT INTO provider_sync_state (provider,last_success_at,status,error_message)
        SELECT x.provider, CASE WHEN x.status='ok' THEN CURRENT_TIMESTAMP::text ELSE NULL END, x.status, x.error_message
        FROM jsonb_to_recordset(${JSON.stringify(payload)}::jsonb) AS x(provider text,status text,error_message text)
        ON CONFLICT (provider) DO UPDATE SET
          last_success_at=CASE WHEN EXCLUDED.status='ok' THEN EXCLUDED.last_success_at ELSE provider_sync_state.last_success_at END,
          status=EXCLUDED.status,error_message=EXCLUDED.error_message`;
    } catch (error) {
      console.warn("Neon batched provider sync-state update deferred", String(error).slice(0, 300));
    }
  }
  if (await isD1DailyQuotaPaused(env)) return;
  try {
    await env.DB.batch(names.map(provider => env.DB.prepare(
      "INSERT INTO provider_sync_state (provider,last_success_at,status,error_message) VALUES (?,CASE WHEN ?='ok' THEN CURRENT_TIMESTAMP ELSE NULL END,?,?) ON CONFLICT(provider) DO UPDATE SET last_success_at=CASE WHEN excluded.status='ok' THEN excluded.last_success_at ELSE provider_sync_state.last_success_at END,status=excluded.status,error_message=excluded.error_message"
    ).bind(provider,status,status,errorMessage)));
  } catch (error) {
    if (await pauseD1ForDailyReadQuota(env,error)) return;
    console.warn("D1 batched provider sync-state mirror deferred", String(error).slice(0, 300));
  }
}

async function syncLiveEvents(env: Env) {
  let notificationsCreated = 0;
  const syncedProviders = new Set<string>();
  for (const sport of new Set([...LIVE_SPORTS, ...Object.keys(ESPN_FEEDS), ...Object.keys(API_SPORTS_GAMES)])) {
    try {
      let matches: FeedMatch[] = [];
      let matchProvider = "ESPN";
      if (sport === "football" && env.API_SPORTS_KEY) {
        try {
          matches = await fetchApiSportsFootball(env, doualaDateKey(), doualaDateKey(), true);
          if (matches.length) matchProvider = "API-SPORTS";
        } catch (error) { console.warn("API-SPORTS live fallback", error); }
      }      else if (API_SPORTS_GAMES[sport] && env.API_SPORTS_KEY) {
        try {
          const today = doualaDateKey();
          matches = await fetchApiSportsGames(env, sport, today, today, true);
          if (matches.length) matchProvider = "API-SPORTS";
        } catch (error) { console.warn("API-SPORTS live fallback", sport, error); }
      }
      if (!matches.length && LIVE_SPORTS.has(sport)) {
        try {
          const response = await fetchWithTimeout("https://sportscore.com/api/widget/matches/?sport=" + sport + "&limit=50&src=myteck-sport", { headers: { Accept: "application/json" } });
          if (response.ok) {
            const payload = await response.json() as { matches?: FeedMatch[] };
            matches = Array.isArray(payload.matches) ? payload.matches : [];
            if (matches.length) matchProvider = "SportScore";
          }
        } catch { /* try the ESPN fallback below */ }
      }
      if (!matches.length && ESPN_FEEDS[sport]) {
        // Keep live fallback bounded; full schedule sync covers the complete league catalogue.
        matches = await fetchEspnMatches(sport, doualaDateKey(), true);
        if (matches.length) matchProvider = "ESPN";
      }
      if (!matches.length) continue;
      await persistProviderFixtures(env, sport, matchProvider, matches);
      syncedProviders.add(matchProvider);
      const stateKey = "sport-notify-state:" + sport;
      const previous = JSON.parse(await env.CACHE.get(stateKey) || "{}") as Record<string, LiveState>;
      const next: Record<string, LiveState> = {};
      const notify = async (...args: Parameters<typeof storeSportNotification>) => {
        if (notificationsCreated >= 4) return;
        notificationsCreated += 1;
        await storeSportNotification(...args);
      };
      for (const match of matches) {
        const teams = feedTeams(match);
        const id = String(match.id ?? match.eventId ?? match.idEvent ?? match.fixture_id ?? (teams.home + "-" + teams.away)).slice(0, 120);
        const current = { status: feedStatus(match), score: feedScore(match), ...teams };
        const old = previous[id];
        if (old) {
          if (!feedIsLive(old.status) && feedIsLive(current.status)) {
            await notify(env, sport, sport + ":" + id + ":started", "live", "🔴 Le match a commencé", teams.home + " – " + teams.away + " est maintenant en direct.", "/?sport=" + encodeURIComponent(sport) + "&match=" + encodeURIComponent(id) + "#scores");
          }
          const oldScore = old.score.match(/(\d+)\s*[–-]\s*(\d+)/);
          const newScore = current.score.match(/(\d+)\s*[–-]\s*(\d+)/);
          if (oldScore && newScore) {
            if (Number(newScore[1]) > Number(oldScore[1])) await notify(env, sport, sport + ":" + id + ":goal-home:" + newScore[1] + "-" + newScore[2], "goal", scoreAlertTitle(sport) + " " + teams.home, teams.home + " vient de marquer ! Score : " + teams.home + " " + current.score + " " + teams.away, "/?sport=" + encodeURIComponent(sport) + "&match=" + encodeURIComponent(id) + "#scores");
            if (Number(newScore[2]) > Number(oldScore[2])) await notify(env, sport, sport + ":" + id + ":goal-away:" + newScore[1] + "-" + newScore[2], "goal", scoreAlertTitle(sport) + " " + teams.away, teams.away + " vient de marquer ! Score : " + teams.home + " " + current.score + " " + teams.away, "/?sport=" + encodeURIComponent(sport) + "&match=" + encodeURIComponent(id) + "#scores");
          }
          if (feedIsLive(old.status) && /finished|full time|ended|match terminé|terminé|ft/i.test(current.status)) {
            await notify(env, sport, sport + ":" + id + ":finished", "fixture", "Match terminé", teams.home + " " + current.score + " " + teams.away, "/?sport=" + encodeURIComponent(sport) + "&match=" + encodeURIComponent(id) + "#scores");
          }
        }
        if (!old && Object.keys(previous).length > 0 && /scheduled|pre|not started|fixture/i.test(current.status)) {
          await notify(env, sport, sport + ":" + id + ":new-fixture", "fixture", "Nouvelle rencontre au programme", teams.home + " – " + teams.away + " · " + current.status, "/?sport=" + encodeURIComponent(sport) + "&match=" + encodeURIComponent(id) + "#scores");
        }
        next[id] = current;
      }
      await cachePut(env, stateKey, JSON.stringify(next), { expirationTtl: 172800 });
    } catch (error) {
      if (await pauseD1ForDailyReadQuota(env, error)) break;
      console.error("Sports event sync failed", sport, error);
    }
  }
  if (syncedProviders.size) await recordProviderSyncStates(env, [...syncedProviders], "ok");
}


async function generateDailyAnalyses(env: Env) {
  const analysisDate = doualaDateKey();
  const upcomingFrom = (matches: FeedMatch[]) => matches.filter((match) => {
    const status = feedStatus(match);
    if (feedIsLive(status) || /finished|full time|ended|cancel|postpon|terminé|final/i.test(status)) return false;
    const score = feedScore(match);
    if (score !== "VS" && !/^0\s*[–-]\s*0$/.test(score)) return false;
    const teams = feedTeams(match);
    return teams.home !== "Équipe à confirmer" && teams.away !== "Équipe à confirmer";
  }).slice(0, 4);

  const analysisSports = [...new Set([...LIVE_SPORTS, ...Object.keys(ESPN_FEEDS), "rugby"])];
  const rotation = Math.floor(Date.parse(analysisDate + "T00:00:00Z") / 86400000) % analysisSports.length;
  const orderedAnalysisSports = [...analysisSports.slice(rotation), ...analysisSports.slice(0, rotation)];

  for (const sport of orderedAnalysisSports) {
    let analysisProvider = "Sources gratuites";
    try {
      let existing: {id:string}|null=null;
      if(env.NEON_DATABASE_URL) {
        try {
          const sql=neon(env.NEON_DATABASE_URL);
          const rows=await sql`SELECT id FROM sport_daily_analyses WHERE analysis_date=${analysisDate} AND sport=${sport} LIMIT 1`;
          existing=(rows[0] as {id:string}|undefined)??null;
        } catch(error) {
          if(!isTransientDatabaseFailure(error)) throw error;
          existing=await env.DB.prepare("SELECT id FROM sport_daily_analyses WHERE analysis_date = ? AND sport = ?").bind(analysisDate,sport).first<{id:string}>();
        }
      } else {
        existing=await env.DB.prepare("SELECT id FROM sport_daily_analyses WHERE analysis_date = ? AND sport = ?").bind(analysisDate,sport).first<{id:string}>();
      }
      if(existing) continue;
      let sourceMatches: FeedMatch[] = [];
      if (LIVE_SPORTS.has(sport)) {
        const feed = await fetchWithTimeout("https://sportscore.com/api/widget/matches/?sport=" + sport + "&limit=50&src=myteck-sport", { headers: { Accept: "application/json" } });
        if (feed.ok) {
          const payload = await feed.json() as { matches?: FeedMatch[] };
          sourceMatches = Array.isArray(payload.matches) ? payload.matches : [];
          if (sourceMatches.length) analysisProvider = "SportScore";
        }
      }
      let upcoming = upcomingFrom(sourceMatches);
      if (!upcoming.length && ESPN_FEEDS[sport]) {
        const espnMatches = await fetchEspnMatches(sport, analysisDate);
        const espnUpcoming = upcomingFrom(espnMatches);
        if (espnUpcoming.length) {
          sourceMatches = espnMatches;
          upcoming = espnUpcoming;
          analysisProvider = "ESPN · flux public non officiel";
        }
      }
      if (!upcoming.length && DAILY_SCHEDULE_SPORTS.has(sport)) {
        let scheduleMatches: FeedMatch[] = [];
        const cachedSchedule = await env.CACHE.get("thesportsdb:day:" + sport + ":" + analysisDate);
        if (cachedSchedule) {
          const cachedPayload = JSON.parse(cachedSchedule) as { events?: FeedMatch[] };
          scheduleMatches = Array.isArray(cachedPayload.events) ? cachedPayload.events : [];
        } else {
          const schedule = await fetchWithTimeout("https://www.thesportsdb.com/api/v1/json/123/eventsday.php?d=" + analysisDate + "&s=" + encodeURIComponent(SPORTS[sport]), { headers: { Accept: "application/json" } });
          if (schedule.ok) {
            const payload = await schedule.json() as { events?: FeedMatch[] | null };
            scheduleMatches = Array.isArray(payload.events) ? payload.events : [];
          }
        }
        if (scheduleMatches.length) {
          sourceMatches = scheduleMatches;
          analysisProvider = "TheSportsDB · 3 événements maximum par requête";
          upcoming = upcomingFrom(scheduleMatches);
        }
      }
      if (!upcoming.length) {
        const status = sourceMatches.length
          ? "Aucune rencontre future vérifiée n'a été transmise pour cette discipline aujourd'hui."
          : "Les sources gratuites n'ont transmis aucun événement pour cette discipline aujourd'hui. Aucun score ni pronostic n'a été inventé.";
        await persistDailyAnalysis(env,{id:crypto.randomUUID(),analysisDate,sport,provider:analysisProvider,matchCount:0,analysisText:status,generatedAt:new Date().toISOString()});
        continue;
      }
      let ratingRows: Array<{team_name:string;rating:number;matches:number}> = [];
      if (env.NEON_DATABASE_URL) {
        try {
          const neonRatings = await loadNeonRatings(env.NEON_DATABASE_URL, sport, 1500);
          ratingRows = neonRatings.map(row => ({ team_name: row.team, rating: row.rating, matches: row.matches }));
        } catch (error) {
          console.warn("Daily analysis Neon ratings unavailable", sport, String(error));
        }
      }
      if (!ratingRows.length && !(await isD1DailyQuotaPaused(env))) {
        try {
          const legacyRatings = await env.DB.prepare("SELECT team_name, rating, matches FROM m_sports_team_ratings WHERE sport = ? ORDER BY rating DESC LIMIT 1500").bind(sport).all<{team_name:string;rating:number;matches:number}>();
          ratingRows = legacyRatings.results ?? [];
        } catch (error) {
          if (await pauseD1ForDailyReadQuota(env, error)) console.warn("Daily analysis D1 ratings fallback paused", sport);
          else throw error;
        }
      }
      const ratingFor = (name:string) => ratingRows.find(row => teamIdentity(row.team_name) === teamIdentity(name));
      const dailyFootballVersion = sport === "football" ? await loadActiveFootballModelVersion(env) : undefined;
      const dailyFootballArtifact = sport === "football" ? await loadFootballBoostingArtifact(env) : null;
      const dailyFootballHistory = sport === "football"
        ? await loadFootballHistoryForTeams(env,upcoming.flatMap(match=>{const t=feedTeams(match);return [t.home,t.away];}),new Date().toISOString()) : [];
      const dailyFootballHistoryIndex = sport === "football" ? buildFootballBoostingHistoryIndex(dailyFootballHistory) : undefined;
      const dailyValidationContext = await loadSportPredictionValidation(env, sport);
      const reports = upcoming.map(match => {
        const teams = feedTeams(match), home = ratingFor(teams.home), away = ratingFor(teams.away);
        const kickoff = feedText(match.start_time ?? match.date ?? match.dateEvent ?? match.time, "Horaire non communiqué");
        const boostingProbabilities = sport === "football"
          ? footballBoostingProbabilities(dailyFootballArtifact,dailyFootballHistory,teams.home,teams.away,kickoff,
              home?.rating,away?.rating,home?.matches,away?.matches,dailyFootballHistoryIndex) : null;
        const prediction = buildPrediction({
          ...dailyValidationContext,
          ...match, sport, home_team: teams.home, away_team: teams.away,
          home_elo_rating: home?.rating, away_elo_rating: away?.rating,
          home_elo_matches: home?.matches, away_elo_matches: away?.matches,
          football_model_version:dailyFootballVersion,football_boosting_probabilities:boostingProbabilities
        }, sport);
        const competition = feedText(match.competition ?? match.league ?? match.strLeague, "Compétition non précisée");
        if (!prediction) return "### " + teams.home + " – " + teams.away + "\nCompétition : " + competition + " · " + kickoff + "\nLe modèle de cette discipline ne dispose pas encore d'une validation active ou d'un historique pré-match suffisant. La rencontre reste en observation ; aucun pronostic non validé n'est publié.";
        return "### " + teams.home + " – " + teams.away + "\nCompétition : " + competition + " · " + kickoff + "\nProbabilités " + prediction.engine + " : domicile " + prediction.home + " %" + (prediction.draw===null?"":" · nul "+prediction.draw+" %") + " · extérieur " + prediction.away + " %.\n" + prediction.explanation + "\nFiabilité des données : " + prediction.confidence + ".";
      });
      const analysis = "# Rapport M Sports · " + sport.toUpperCase() + "\nDate : " + analysisDate + "\n\n" + reports.join("\n\n") + "\n\nCes estimations proviennent du modèle interne entraîné sur les résultats historiques disponibles. Elles sont expérimentales, non garanties et ne constituent pas un conseil de pari.";
      const model = sport === "football" ? "M Sports CatBoost multi-modèles" : "M Sports local";
      if (!analysis.trim()) {
        await persistDailyAnalysis(env,{id:crypto.randomUUID(),analysisDate,sport,provider:analysisProvider,matchCount:0,analysisText:"M SPORT n'a pas renvoyé d'analyse exploitable aujourd'hui.",generatedAt:new Date().toISOString()});
        continue;
      }
      await persistDailyAnalysis(env,{id:crypto.randomUUID(),analysisDate,sport,provider:analysisProvider+" + "+model,matchCount:upcoming.length,analysisText:analysis,generatedAt:new Date().toISOString()});
      await storeSportNotification(
        env, sport, "analysis:" + analysisDate + ":" + sport, "analysis",
        "Nouvelle analyse M SPORT",
        "Le rapport quotidien " + sport.toUpperCase() + " est prêt (" + upcoming.length + " rencontre(s) examinée(s)).",
        "/?page=analysis&sport=" + encodeURIComponent(sport)
      );
    } catch (error) {
      console.error("Daily M SPORT analysis failed", sport, error);
      await persistDailyAnalysis(env,{id:crypto.randomUUID(),analysisDate,sport,provider:analysisProvider,matchCount:0,analysisText:"L'analyse automatique n'a pas pu être terminée aujourd'hui. Réessaie plus tard.",generatedAt:new Date().toISOString()}).catch(()=>undefined);
    }
  }
}

type NewsArticle = { title: string; link: string; description: string; source: string; publishedAt: string; image?: string; video?: string };
function decodeXml(value: string): string {
  return value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_match, code: string) => String.fromCodePoint(Number(code)))
    .replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}
function rssTag(block: string, tag: string): string {
  const match = block.match(new RegExp("<" + tag + "(?:\\s[^>]*)?>([\s\S]*?)</" + tag + ">","i"));
  return match ? decodeXml(match[1]) : "";
}
function parseNewsRss(xml: string): NewsArticle[] {
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)].slice(0, 20).map((match) => {
    const block = match[1];
    const image = block.match(/<(?:media:content|media:thumbnail)[^>]*url=["']([^"']+)["']/i)?.[1];
    const mediaContent = block.match(/<media:content[^>]*>/i)?.[0] ?? "";
    const video = /(?:type|medium)=["']video["']/i.test(mediaContent) ? mediaContent.match(/url=["']([^"']+)["']/i)?.[1] : undefined;
    const source = block.match(/<source[^>]*>([\s\S]*?)<\/source>/i)?.[1] ?? "";
    return {
      title: rssTag(block, "title"),
      link: rssTag(block, "link"),
      description: rssTag(block, "description"),
      source: decodeXml(source) || "Source éditoriale",
      publishedAt: rssTag(block, "pubDate"),
      ...(image && !video ? { image } : {}),
      ...(video ? { video } : {})
    };
  }).filter((article) => article.title && article.link.startsWith("http"));
}

const SPORTS_NEWS_TERMS = /\b(sport|sports|football|soccer|basket|basketball|nba|wnba|tennis|cricket|rugby|volley|handball|baseball|mlb|hockey|nhl|f1|formula 1|formule 1|motorsport|boxe|boxing|mma|ufc|cyclisme|cycling|athletisme|athlétisme|natation|golf|badminton|esport|e-sport|ski|match|matches|joueur|joueurs|player|players|club|equipe|équipe|team|transfert|transfers|blessure|injury|championnat|competition|compétition|ligue|league|coupe|cup|champions league|ligue des champions|can|afcon|world cup|coupe du monde|lions indomptables|real madrid|barcelone|barcelona|real madrid|juventus|inter milan|ac milan|atletico madrid|borussia dortmund|tottenham|man utd|man united|newcastle|napoli|roma|ajax|porto|benfica|galatasaray|fenerbahce|al hilal|al nassr|inter miami|manchester|arsenal|chelsea|liverpool|psg|paris saint-germain|bayern|mbappe|mbappé|messi|ronaldo|haaland|vinicius|lebron|curry|djokovic|alcaraz|osimhen|salah|guardiola|ancelotti)\b/i;
const SPORTS_NEWS_STOP_WORDS = new Set(["actualite","actualites","information","informations","news","sport","sports","latest","dernieres","dernier","les","des","pour","avec","sur","dans","the","and","for","from","une","un","du","de","la","le","et","vs","contre"]);
function isSportsNewsQuery(query: string): boolean {
  return !query.trim() || SPORTS_NEWS_TERMS.test(query);
}
function isSportsNewsArticle(article: NewsArticle): boolean {
  return SPORTS_NEWS_TERMS.test(article.title + " " + article.description + " " + article.source);
}
function filterAndDedupeSportsNews(articles: NewsArticle[], query: string): NewsArticle[] {
  const terms = query.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").match(/[a-z0-9]{3,}/g) ?? [];
  const usefulTerms = [...new Set(terms.filter((term) => !SPORTS_NEWS_STOP_WORDS.has(term)))];
  const seen = new Set<string>();
  return articles.filter((article) => {
    if (!article.title || !/^https?:\/\//i.test(article.link) || !isSportsNewsArticle(article)) return false;
    const text = (article.title + " " + article.description + " " + article.source).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    if (usefulTerms.length && !usefulTerms.some((term) => text.includes(term))) return false;
    const canonical = article.link.toLowerCase().replace(/[?#].*$/, "").replace(/\/$/, "");
    const title = article.title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const key = canonical || title;
    if (seen.has(key) || seen.has("title:" + title)) return false;
    seen.add(key); seen.add("title:" + title);
    return true;
  }).sort((a, b) => {
    const ta = Date.parse(a.publishedAt) || 0;
    const tb = Date.parse(b.publishedAt) || 0;
    return tb - ta;
  }).slice(0, 24);
}
async function fetchNewsRss(url: string, provider: string): Promise<NewsArticle[]> {
  const response = await fetchWithTimeout(url, {
    headers: { Accept: "application/rss+xml, application/xml, text/xml, application/atom+xml" },
    signal: AbortSignal.timeout(3500)
  });
  if (!response.ok) throw new Error(provider + " HTTP " + response.status);
  return parseNewsRss(await response.text());
}
async function fetchEspnNews(query: string): Promise<NewsArticle[]> {
  const normalized = query.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  let feeds: string[] = [];
  if (/champions league|ligue des champions|uefa/.test(normalized)) feeds = ["soccer/uefa.champions"];
  else if (/premier league|england|angleterre/.test(normalized)) feeds = ["soccer/eng.1"];
  else if (/la liga|laliga|espagne|spanish/.test(normalized)) feeds = ["soccer/esp.1"];
  else if (/bundesliga|allemagne|germany/.test(normalized)) feeds = ["soccer/ger.1"];
  else if (/serie a|seriea|italie|italy/.test(normalized)) feeds = ["soccer/ita.1"];
  else if (/ligue 1|ligue1|france/.test(normalized)) feeds = ["soccer/fra.1"];
  else if (/afcon|can |coupe d.afrique|caf nations/.test(normalized)) feeds = ["soccer/caf.nations"];
  else if (/world cup|coupe du monde|fifa/.test(normalized)) feeds = ["soccer/fifa.world"];
  else if (/euro|championnat d.europe/.test(normalized)) feeds = ["soccer/uefa.euro"];
  else if (/copa america/.test(normalized)) feeds = ["soccer/conmebol.america"];
  else if (/basketball|basket|nba|lebron|curry/.test(normalized)) feeds = /wnba|women/.test(normalized) ? ["basketball/wnba"] : ["basketball/nba"];
  else if (/baseball|mlb/.test(normalized)) feeds = ["baseball/mlb"];
  else if (/hockey|nhl/.test(normalized)) feeds = ["hockey/nhl"];
  else if (/tennis|djokovic|alcaraz|atp|wta/.test(normalized)) feeds = /wta|women/.test(normalized) ? ["tennis/wta"] : ["tennis/atp"];
  else if (/f1|formula|formule|motorsport/.test(normalized)) feeds = ["racing/f1"];
  else if (/football|soccer|real madrid|barcelona|arsenal|chelsea|liverpool|manchester|psg|bayern/.test(normalized)) feeds = ["soccer/uefa.champions","soccer/eng.1","soccer/esp.1"];
  else feeds = ["soccer/uefa.champions","basketball/nba","tennis/atp"];
  for (const feedPath of feeds) {
    try {
      const response = await fetchWithTimeout("https://site.api.espn.com/apis/site/v2/sports/" + feedPath + "/news", {
        headers: { Accept: "application/json" }, signal: AbortSignal.timeout(3500)
      });
      if (!response.ok) continue;
      const payload = await response.json() as { articles?: Array<Record<string, unknown>> };
      const articles = (payload.articles ?? []).map((item): NewsArticle => {
        const links = item.links as Record<string, unknown> | undefined;
        const web = links?.web as Record<string, unknown> | undefined;
        const images = Array.isArray(item.images) ? item.images as Array<Record<string, unknown>> : [];
        const image = images.find((candidate) => typeof candidate.url === "string")?.url;
        return {
          title: String(item.headline ?? item.title ?? ""),
          link: String(web?.href ?? item.link ?? ""),
          description: String(item.description ?? item.summary ?? ""),
          source: "ESPN",
          publishedAt: String(item.published ?? item.lastModified ?? ""),
          ...(typeof image === "string" ? { image } : {})
        };
      });
      if (articles.length) return articles;
    } catch (error) { console.warn("ESPN news fallback failed", feedPath, error); }
  }
  return [];
}
async function getSportsNews(query: string): Promise<{ articles: NewsArticle[]; provider: string; notice?: string }> {
  if (!isSportsNewsQuery(query)) return {
    articles: [], provider: "Filtre sportif MYTECK SPORT",
    notice: "Cette recherche ne semble pas concerner le sport. Essaie avec un sport, une équipe, un joueur ou une compétition."
  };
  const providers: Array<{ name: string; run: () => Promise<NewsArticle[]> }> = [
    { name: "Google News RSS", run: () => fetchNewsRss("https://news.google.com/rss/search?q=" + encodeURIComponent(query + " sport") + "&hl=fr&gl=CM&ceid=CM:fr", "Google News") },
    { name: "Bing News RSS", run: () => fetchNewsRss("https://www.bing.com/news/search?q=" + encodeURIComponent(query + " sport") + "&format=rss&setlang=fr&cc=CM", "Bing News") },
    { name: "ESPN", run: () => fetchEspnNews(query) }
  ];
  for (const provider of providers) {
    try {
      const raw = await provider.run();
      const articles = filterAndDedupeSportsNews(raw, query);
      if (articles.length) return { articles, provider: provider.name };
    } catch (error) {
      console.warn("Sports news provider fallback", provider.name, error);
    }
  }
  // Last resort: keep the page useful with the latest sports headlines, while clearly
  // distinguishing them from an exact match for the user's query.
  const broadQuery = query.trim() || "sports latest news football basketball tennis cricket rugby baseball hockey motorsport";
  const broadProviders: Array<{ name: string; run: () => Promise<NewsArticle[]> }> = [
    { name: "Google News RSS", run: () => fetchNewsRss("https://news.google.com/rss/search?q=" + encodeURIComponent(broadQuery) + "&hl=fr&gl=CM&ceid=CM:fr", "Google News") },
    { name: "Bing News RSS", run: () => fetchNewsRss("https://www.bing.com/news/search?q=" + encodeURIComponent(broadQuery) + "&format=rss&setlang=fr&cc=CM", "Bing News") },
    { name: "ESPN", run: () => fetchEspnNews(broadQuery) }
  ];
  for (const provider of broadProviders) {
    try {
      const articles = filterAndDedupeSportsNews(await provider.run(), "");
      if (articles.length) return {
        articles, provider: provider.name,
        notice: "Aucun résultat suffisamment précis pour « " + query + " ». Voici les dernières actualités sportives disponibles."
      };
    } catch (error) { console.warn("Broad sports news fallback failed", provider.name, error); }
  }
  return {
    articles: [], provider: "Sources sportives vérifiées",
    notice: "Les sources sportives sont momentanément injoignables. Aucun article n'a été inventé ; réessaie dans quelques instants."
  };
}

async function syncNewsEvents(env: Env) {
  const lastSync = Number(await env.CACHE.get("sports-news:last-sync") || "0");
  if (Date.now() - lastSync < 60 * 60 * 1000) return;
  await cachePut(env, "sports-news:last-sync", String(Date.now()), { expirationTtl: 7200 });
  const queries = [
    { sport: "football", query: "football latest news injury blessure joueur" },
    { sport: "basketball", query: "basketball NBA latest news injury player" },
    { sport: "tennis", query: "tennis latest news injury player" },
    { sport: "cricket", query: "cricket latest news injury player" },
    { sport: "rugby", query: "rugby latest news injury player" },
    { sport: "volleyball", query: "volleyball latest news player injury" },
    { sport: "handball", query: "handball latest news player injury" },
    { sport: "baseball", query: "baseball MLB latest news injury player" },
    { sport: "motorsport", query: "Formula 1 motorsport latest news driver injury" },
    { sport: "boxing", query: "boxing latest news boxer injury" },
    { sport: "mma", query: "MMA UFC latest news fighter injury" },
    { sport: "cycling", query: "cycling latest news rider injury" },
    { sport: "athletics", query: "athletics latest news athlete injury" },
    { sport: "swimming", query: "swimming latest news athlete injury" },
    { sport: "golf", query: "golf latest news player injury" },
    { sport: "hockey", query: "ice hockey NHL latest news player injury" },
    { sport: "table-tennis", query: "table tennis latest news player injury" },
    { sport: "badminton", query: "badminton latest news player injury" },
    { sport: "esports", query: "esports latest news player injury" },
    { sport: "ski", query: "winter sports skiing latest news athlete injury" }
  ];
  let pushedAlerts = 0;
  for (const item of queries) {
    try {
      const feed = await fetchWithTimeout("https://news.google.com/rss/search?q=" + encodeURIComponent(item.query) + "&hl=fr&gl=CM&ceid=CM:fr", { headers: { Accept: "application/rss+xml, application/xml, text/xml" } });
      if (!feed.ok) continue;
      const xml = await feed.text();
      const articles = parseNewsRss(xml).filter((article) =>
        /injur|bless|absent|suspend|transf|signing|signed|out for|will miss|surgery|return|comeback|record|champion|qualif|retire|coach.*(leave|fire|quit)/i.test(article.title + " " + article.description)
      ).slice(0, 3);
      for (const article of articles) {
        if (pushedAlerts >= 6) break;
        const eventKey = "news:" + article.link;
        const created = await storeSportNotification(env, item.sport, eventKey, "news", "Nouvelle information sportive", article.title + " · " + article.source, "/?page=news&q=" + encodeURIComponent(article.title));
        if (created) pushedAlerts += 1;
      }
    } catch (error) {
      console.error("Sports news sync failed", item.sport, error);
    }
    if (pushedAlerts >= 6) break;
  }
}

type PersistableFixture = Record<string, unknown>;

type ProviderFixtureBundle = {
  competition:{id:string;sportId:string;name:string;country:string|null;provider:string;providerCompetitionId:string};
  homeTeam:{id:string;sportId:string;name:string;shortName:string|null;logoUrl:string|null;provider:string;providerTeamId:string};
  awayTeam:{id:string;sportId:string;name:string;shortName:string|null;logoUrl:string|null;provider:string;providerTeamId:string};
  fixture:{id:string;competitionId:string;sportId:string;homeTeamId:string;awayTeamId:string;startsAt:string;status:string;homeScore:number|null;awayScore:number|null;provider:string;providerFixtureId:string};
};
async function persistProviderFixtures(env: Env, sport: string, provider: string, fixtures: unknown[]) {
  const statements: D1PreparedStatement[] = [];
  const bundles: Array<{bundle:ProviderFixtureBundle;entry:FallbackWrite;mutations:D1PreparedStatement[]}> = [];
  for (const item of fixtures) {
    if (!item || typeof item !== "object") continue;
    const fixture = item as PersistableFixture;
    const rawFixtureId = feedText(fixture.idEvent ?? fixture.id ?? fixture.eventId ?? fixture.fixture_id, "").trim();
    const teams = feedTeams(fixture);
    if (!rawFixtureId || teams.home === "Équipe à confirmer" || teams.away === "Équipe à confirmer") continue;
    // ESPN and OddsPapi IDs may be scoped to a sport, while D1 provider keys are provider-wide.
    const fixtureId = provider === "ESPN" || provider === "OddsPapi" ? sport + ":" + rawFixtureId : rawFixtureId;
    const competitionName = feedText(fixture.competition ?? fixture.strLeague ?? fixture.league, "Compétition non précisée").slice(0, 160);
    const rawCompetitionProviderId = feedText(fixture.competition_id ?? fixture.idLeague ?? fixture.league_id, competitionName).slice(0, 120);
    const competitionProviderId = provider === "ESPN" || provider === "OddsPapi" ? sport + ":" + rawCompetitionProviderId : rawCompetitionProviderId;
    const competitionId = sport + ":" + provider + ":competition:" + competitionProviderId;
    const rawHomeProviderId = feedText(fixture.home_team_id ?? fixture.idHomeTeam ?? fixture.homeTeamId, teams.home).slice(0, 120);
    const rawAwayProviderId = feedText(fixture.away_team_id ?? fixture.idAwayTeam ?? fixture.awayTeamId, teams.away).slice(0, 120);
    const homeProviderId = provider === "ESPN" || provider === "OddsPapi" ? sport + ":" + rawHomeProviderId : rawHomeProviderId;
    const awayProviderId = provider === "ESPN" || provider === "OddsPapi" ? sport + ":" + rawAwayProviderId : rawAwayProviderId;
    const homeId = sport + ":" + provider + ":team:" + homeProviderId;
    const awayId = sport + ":" + provider + ":team:" + awayProviderId;
    const dateValue = feedText(fixture.start_time ?? fixture.dateEvent ?? fixture.date ?? fixture.date_utc, "");
    const timeValue = feedText(fixture.strTime ?? fixture.time, "");
    const rawStart = dateValue.includes("T") ? dateValue : dateValue ? dateValue.slice(0, 10) + "T" + (/^\d{2}:\d{2}/.test(timeValue) ? timeValue : "00:00:00") + "Z" : "";
    const parsedStart = rawStart ? Date.parse(rawStart) : Number.NaN;
    const startsAt = Number.isFinite(parsedStart) ? new Date(parsedStart).toISOString() : new Date().toISOString();
    const rawStatus = feedStatus(fixture);
    const status = feedIsLive(rawStatus) ? "live" : /finished|full time|ended|match terminé|terminé|final|ft/i.test(rawStatus) ? "finished" : "scheduled";
    const scoreNumber = (value: unknown) => {
      const parsed = Number(value);
      return value === null || value === undefined || value === "" || !Number.isFinite(parsed) ? null : parsed;
    };
    const homeLogo = feedText(fixture.home_team_logo ?? fixture.strHomeTeamBadge ?? fixture.homeLogo, "");
    const awayLogo = feedText(fixture.away_team_logo ?? fixture.strAwayTeamBadge ?? fixture.awayLogo, "");
    const country = feedText(fixture.country ?? fixture.strCountry, "");
    const homeShortName = feedText(fixture.home_team_short, "").slice(0,30)||null;
    const awayShortName = feedText(fixture.away_team_short, "").slice(0,30)||null;
    const homeScore = scoreNumber(fixture.home_score ?? fixture.home_goals ?? fixture.intHomeScore ?? fixture.score_home);
    const awayScore = scoreNumber(fixture.away_score ?? fixture.away_goals ?? fixture.intAwayScore ?? fixture.score_away);
    const row: ProviderFixtureBundle = {
      competition:{id:competitionId,sportId:sport,name:competitionName,country:country||null,provider,providerCompetitionId:competitionProviderId},
      homeTeam:{id:homeId,sportId:sport,name:teams.home.slice(0,120),shortName:homeShortName,logoUrl:homeLogo||null,provider,providerTeamId:homeProviderId},
      awayTeam:{id:awayId,sportId:sport,name:teams.away.slice(0,120),shortName:awayShortName,logoUrl:awayLogo||null,provider,providerTeamId:awayProviderId},
      fixture:{id:sport+":"+provider+":fixture:"+fixtureId,competitionId,sportId:sport,homeTeamId:homeId,awayTeamId:awayId,startsAt,status,homeScore,awayScore,provider,providerFixtureId:fixtureId}
    };
    const mutations = [
      env.DB.prepare("INSERT INTO competitions (id, sport_id, name, country, provider, provider_competition_id) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(provider, provider_competition_id) DO UPDATE SET name = excluded.name, country = excluded.country")
        .bind(row.competition.id,row.competition.sportId,row.competition.name,row.competition.country,row.competition.provider,row.competition.providerCompetitionId),
      env.DB.prepare("INSERT INTO teams (id, sport_id, name, short_name, logo_url, provider, provider_team_id) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(provider, provider_team_id) DO UPDATE SET name = excluded.name, logo_url = COALESCE(excluded.logo_url, teams.logo_url)")
        .bind(row.homeTeam.id,row.homeTeam.sportId,row.homeTeam.name,row.homeTeam.shortName,row.homeTeam.logoUrl,row.homeTeam.provider,row.homeTeam.providerTeamId),
      env.DB.prepare("INSERT INTO teams (id, sport_id, name, short_name, logo_url, provider, provider_team_id) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(provider, provider_team_id) DO UPDATE SET name = excluded.name, logo_url = COALESCE(excluded.logo_url, teams.logo_url)")
        .bind(row.awayTeam.id,row.awayTeam.sportId,row.awayTeam.name,row.awayTeam.shortName,row.awayTeam.logoUrl,row.awayTeam.provider,row.awayTeam.providerTeamId),
      env.DB.prepare("INSERT INTO fixtures (id, competition_id, sport_id, home_team_id, away_team_id, starts_at, status, home_score, away_score, provider, provider_fixture_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP) ON CONFLICT(provider, provider_fixture_id) DO UPDATE SET competition_id = excluded.competition_id, home_team_id = excluded.home_team_id, away_team_id = excluded.away_team_id, starts_at = excluded.starts_at, status = excluded.status, home_score = excluded.home_score, away_score = excluded.away_score, updated_at = CURRENT_TIMESTAMP")
        .bind(row.fixture.id,row.fixture.competitionId,row.fixture.sportId,row.fixture.homeTeamId,row.fixture.awayTeamId,row.fixture.startsAt,row.fixture.status,row.fixture.homeScore,row.fixture.awayScore,row.fixture.provider,row.fixture.providerFixtureId)
    ];
    statements.push(...mutations);
    const rowKey=row.fixture.id;
    const operationId=await stableOperationId("provider_fixture_bundle|"+rowKey+"|"+JSON.stringify(row));
    bundles.push({bundle:row,mutations,entry:{operationId,entity:"provider_fixture_bundle",rowKey,operation:"insert",payload:row as unknown as Record<string,unknown>}});
  }

  if (env.NEON_DATABASE_URL && bundles.length) {
    try {
      const sql=neon(env.NEON_DATABASE_URL);
      // Batch several complete fixture bundles per HTTP transaction to avoid
      // one round-trip per match while preserving FK order and atomic receipts.
      let verifiedResultsWritten = false;
      for (let offset=0;offset<bundles.length;offset+=12) {
        const group=bundles.slice(offset,offset+12);
        const queries = [];
        for (const {bundle,entry} of group) {
          const payloadHash = (await stableOperationId(JSON.stringify(bundle))).slice(3);
          queries.push(
            sql`INSERT INTO database_sync_receipts (operation_id,entity,row_key,payload_sha256)
              VALUES (${entry.operationId},'provider_fixture_bundle',${entry.rowKey},${payloadHash})
              ON CONFLICT (operation_id) DO NOTHING`,
            sql`INSERT INTO competitions (id,sport_id,name,country,provider,provider_competition_id)
              VALUES (${bundle.competition.id},${bundle.competition.sportId},${bundle.competition.name},${bundle.competition.country},${bundle.competition.provider},${bundle.competition.providerCompetitionId})
              ON CONFLICT (provider,provider_competition_id) DO UPDATE SET name=EXCLUDED.name,country=EXCLUDED.country`,
            sql`INSERT INTO teams (id,sport_id,name,short_name,logo_url,provider,provider_team_id)
              VALUES (${bundle.homeTeam.id},${bundle.homeTeam.sportId},${bundle.homeTeam.name},${bundle.homeTeam.shortName},${bundle.homeTeam.logoUrl},${bundle.homeTeam.provider},${bundle.homeTeam.providerTeamId})
              ON CONFLICT (provider,provider_team_id) DO UPDATE SET name=EXCLUDED.name,logo_url=COALESCE(EXCLUDED.logo_url,teams.logo_url)`,
            sql`INSERT INTO teams (id,sport_id,name,short_name,logo_url,provider,provider_team_id)
              VALUES (${bundle.awayTeam.id},${bundle.awayTeam.sportId},${bundle.awayTeam.name},${bundle.awayTeam.shortName},${bundle.awayTeam.logoUrl},${bundle.awayTeam.provider},${bundle.awayTeam.providerTeamId})
              ON CONFLICT (provider,provider_team_id) DO UPDATE SET name=EXCLUDED.name,logo_url=COALESCE(EXCLUDED.logo_url,teams.logo_url)`,
            sql`INSERT INTO fixtures (id,competition_id,sport_id,home_team_id,away_team_id,starts_at,status,home_score,away_score,provider,provider_fixture_id,updated_at)
              VALUES (${bundle.fixture.id},${bundle.fixture.competitionId},${bundle.fixture.sportId},${bundle.fixture.homeTeamId},${bundle.fixture.awayTeamId},${bundle.fixture.startsAt},${bundle.fixture.status},${bundle.fixture.homeScore},${bundle.fixture.awayScore},${bundle.fixture.provider},${bundle.fixture.providerFixtureId},CURRENT_TIMESTAMP::text)
              ON CONFLICT (provider,provider_fixture_id) DO UPDATE SET competition_id=EXCLUDED.competition_id,home_team_id=EXCLUDED.home_team_id,away_team_id=EXCLUDED.away_team_id,starts_at=EXCLUDED.starts_at,status=EXCLUDED.status,home_score=EXCLUDED.home_score,away_score=EXCLUDED.away_score,updated_at=CURRENT_TIMESTAMP::text`
          );
          // Every confirmed provider score also enters the shared learning archive.
          // The provider-independent key prevents duplicate learning samples when
          // OddsPapi, API-Sports and ESPN report the same fixture.
          if (bundle.fixture.status === "finished" &&
              Number.isInteger(bundle.fixture.homeScore) && Number(bundle.fixture.homeScore) >= 0 &&
              Number.isInteger(bundle.fixture.awayScore) && Number(bundle.fixture.awayScore) >= 0) {
            const trainingFixtureKey = await stableOperationId([
              "verified-result", bundle.fixture.sportId,
              teamIdentity(bundle.homeTeam.name), teamIdentity(bundle.awayTeam.name),
              bundle.fixture.startsAt.slice(0, 16)
            ].join("|"));
            queries.push(sql`INSERT INTO m_sports_training_fixtures
              (fixture_key,sport,competition,home_team,away_team,starts_at,home_score,away_score,source,updated_at)
              VALUES (${trainingFixtureKey},${bundle.fixture.sportId},${bundle.competition.name},${bundle.homeTeam.name},${bundle.awayTeam.name},${bundle.fixture.startsAt},${bundle.fixture.homeScore},${bundle.fixture.awayScore},${bundle.fixture.provider + " · score vérifié"},CURRENT_TIMESTAMP::text)
              ON CONFLICT (fixture_key) DO UPDATE SET
                competition=EXCLUDED.competition,home_team=EXCLUDED.home_team,away_team=EXCLUDED.away_team,
                starts_at=EXCLUDED.starts_at,home_score=EXCLUDED.home_score,away_score=EXCLUDED.away_score,
                source=EXCLUDED.source,updated_at=CURRENT_TIMESTAMP::text
              WHERE m_sports_training_fixtures.home_score IS DISTINCT FROM EXCLUDED.home_score
                OR m_sports_training_fixtures.away_score IS DISTINCT FROM EXCLUDED.away_score
                OR m_sports_training_fixtures.competition IS DISTINCT FROM EXCLUDED.competition`);
          }
        }
        await sql.transaction(queries);
        if (group.some(({bundle}) => bundle.fixture.status === "finished" &&
            Number.isInteger(bundle.fixture.homeScore) && Number(bundle.fixture.homeScore) >= 0 &&
            Number.isInteger(bundle.fixture.awayScore) && Number(bundle.fixture.awayScore) >= 0)) {
          verifiedResultsWritten = true;
        }
      }
      if (verifiedResultsWritten) {
        try {
          const feedback = await settleNeonPredictionFeedback(env.NEON_DATABASE_URL, sport);
          if (feedback.newlySettled) console.log("M Sports shared result feedback", sport, feedback.newlySettled);
        } catch (feedbackError) {
          console.warn("M Sports result feedback will retry on the next sync", sport, String(feedbackError));
        }
        await env.CACHE.delete("m-sports:insights:v2:" + sport).catch(() => undefined);
      }
      if (await isD1DailyQuotaPaused(env)) {
        console.warn("D1 provider fixture mirror paused; Neon remains authoritative", sport, provider);
      } else try {
        for (let index=0;index<statements.length;index+=80) await env.DB.batch(statements.slice(index,index+80));
      } catch (mirrorError) {
        if (!(await pauseD1ForDailyReadQuota(env, mirrorError))) throw mirrorError;
        console.warn("Neon provider fixture data is committed; D1 mirror deferred until quota reset", sport, provider);
      }
    } catch (error) {
      if (!isTransientDatabaseFailure(error)) throw error;
      console.warn("Neon provider fixture write unavailable; persisting D1 fallback journal",sport,provider,String(error));
      await appendFallbackWriteGroups(env.DB as unknown as D1FailoverDatabase,bundles.map(({mutations,entry})=>({mutations:mutations as unknown as D1FailoverStatement[],entry})));
    }
  } else {
    for (let index=0;index<statements.length;index+=80) await env.DB.batch(statements.slice(index,index+80));
  }
  // Provider fixture writes can change competition membership/counts.
  await env.CACHE.delete("m-sports:competition-directory:v2:" + sport).catch(() => undefined);
  await cachePut(env, "m-sports:fixtures-version:" + sport, new Date().toISOString(), { expirationTtl: 7 * 86400 }).catch(() => undefined);
}

async function syncScheduledFixtures(env: Env, requestedSports?: string[], forceRefresh = false) {
  const date = doualaDateKey();
  const allSports = [...DAILY_SCHEDULE_SPORTS];
  const prioritySports = ["football", "basketball"].filter(sport => allSports.includes(sport));
  const rotatingSports = allSports.filter(sport => !prioritySports.includes(sport));
  const cursorKey = "sports-schedule:rotation-cursor";
  const priorityCursorKey = "sports-schedule:priority-cursor";
  const cursor = Number(await env.CACHE.get(cursorKey).catch(() => "0") || "0") % Math.max(1, rotatingSports.length);
  const priorityCursor = Number(await env.CACHE.get(priorityCursorKey).catch(() => "0") || "0") % Math.max(1, prioritySports.length);
  const rotateOtherSports = new Date().getUTCMinutes() % 15 === 1;
  const selectedSports = requestedSports?.length
    ? [...new Set(requestedSports.filter(sport => allSports.includes(sport)))]
    : [
        ...(prioritySports.length ? [prioritySports[priorityCursor]] : []),
        ...(rotatingSports.length && rotateOtherSports ? [rotatingSports[cursor]] : [])
      ];
  if (!requestedSports?.length) {
    await cachePut(env, priorityCursorKey, String((priorityCursor + 1) % Math.max(1, prioritySports.length)), { expirationTtl: 7 * 86400 }).catch(() => undefined);
    if (rotatingSports.length && rotateOtherSports) await cachePut(env, cursorKey, String((cursor + 1) % rotatingSports.length), { expirationTtl: 7 * 86400 }).catch(() => undefined);
  }

  const dedupe = (rows: FeedMatch[]) => {
    const seen = new Set<string>();
    return rows.filter(event => {
      const teams = feedTeams(event);
      if (teams.home === "Équipe à confirmer" || teams.away === "Équipe à confirmer") return false;
      const kickoff = feedText(event.start_time ?? event.dateEvent ?? event.date ?? event.date_utc, date).slice(0, 10);
      const key = [teamIdentity(teams.home), teamIdentity(teams.away), kickoff].join("|");
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };

  let scheduleNotificationsCreated = 0;
  for (const sport of selectedSports) {
    const attemptKey = "m-sports:fixtures:sync-attempt:" + sport + ":" + date;
    // Bound an on-demand retry to the same five-minute cadence as the scheduler.
    // A no-result provider response must not hide a new daily fixture for five minutes.
    // The source cache still protects the upstream APIs; this marker only throttles sync attempts.
    await cachePut(env, attemptKey, new Date().toISOString(), { expirationTtl: 90 }).catch(() => undefined);
    if (forceRefresh) {
      if (sport !== "football" && API_SPORTS_GAMES[sport]) await env.CACHE.delete("api-sports:" + sport + ":date:" + date).catch(() => undefined);
    }
    let provider = "Sources sportives";
    try {
      let apiSportsEvents: FeedMatch[] = [];
      let oddsPapiEvents: FeedMatch[] = [];
      let espnEvents: FeedMatch[] = [];
      let dailyEvents: FeedMatch[] = [];

      // The bookmaker directory must cover upcoming fixtures, not only matches
      // scheduled for today. Keep the horizon bounded to protect the free Worker
      // subrequest budget while making major-club searches useful for one week.
      const horizonDays = sport === "football" ? 7 : sport === "basketball" ? 3 : 1;
      const horizonEnd = new Date(Date.parse(date + "T00:00:00Z") + (horizonDays - 1) * 86400000).toISOString().slice(0, 10);
      // Include recently completed fixtures so score refreshes can settle today's and yesterday's predictions.
      const footballHistoryStart = new Date(Date.parse(date + "T00:00:00Z") - 2 * 86400000).toISOString().slice(0, 10);
      if ((sport === "football" || sport === "basketball") && env.ODDSPAPI_API_KEY && ODDS_PAPI_SPORT_IDS[sport]) {
        const allScheduleDates = Array.from({ length: horizonDays }, (_, index) =>
          new Date(Date.parse(date + "T00:00:00Z") + index * 86400000).toISOString().slice(0, 10)
        );
        // Spread the seven-day OddsPapi calendar over three scheduler cycles.
        // This keeps the complete Worker invocation under the free subrequest cap.
        const scheduleDates = selectRotatingWindow(allScheduleDates, 3, Math.floor(Date.now() / (15 * 60 * 1000)));
        const backoffKey = "oddspapi:schedule-backoff:v1:" + sport;
        const memoryBackoffUntil = oddsPapiScheduleBackoffUntil.get(sport) ?? 0;
        const storedBackoffUntil = Number(await env.CACHE.get(backoffKey).catch(() => "0") || "0");
        if (forceRefresh || Math.max(memoryBackoffUntil, storedBackoffUntil) <= Date.now()) {
          let providerFailed = false;
          const schedules = await Promise.all(scheduleDates.map(async scheduleDate => {
            try { return await fetchOddsPapiSchedule(env, sport, scheduleDate, forceRefresh); }
            catch (error) {
              providerFailed = true;
              console.warn("OddsPapi fixture schedule sync failed", sport, scheduleDate, String(error));
              return [];
            }
          }));
          oddsPapiEvents = schedules.flat();
          if (providerFailed) {
            // A provider outage/invalid key must not trigger seven retries every
            // five minutes. ESPN and API-Sports remain available as independent feeds.
            const backoffUntil = Date.now() + 30 * 60 * 1000;
            oddsPapiScheduleBackoffUntil.set(sport, backoffUntil);
            await cachePut(env, backoffKey, String(backoffUntil), { expirationTtl: 30 * 60 }).catch(() => undefined);
          }
        }
      }
      // API-Sports supports a bounded from/to range for football. Other sports
      // use the provider's daily endpoint, cached per date.
      if (sport === "football" && env.API_SPORTS_KEY) {
        try { apiSportsEvents = await fetchApiSportsFootball(env, footballHistoryStart, horizonEnd, false, forceRefresh); }
        catch (error) { console.warn("API-SPORTS football schedule sync failed", error); }
      } else if (API_SPORTS_GAMES[sport] && env.API_SPORTS_KEY) {
        try { apiSportsEvents = await fetchApiSportsGames(env, sport, date, horizonEnd); }
        catch (error) { console.warn("API-SPORTS game schedule sync failed", sport, error); }
      }
      if (ESPN_FEEDS[sport]) {
        const espnRangeStart = sport === "football" ? footballHistoryStart : date;
        const espnRange = horizonDays > 1 ? espnRangeStart + "-" + horizonEnd : date;
        // Use the complete configured ESPN football competition list, not the smaller training-only subset.
        try { espnEvents = await fetchEspnMatches(sport, espnRange, false, false); }
        catch (error) { console.warn("ESPN schedule sync failed", sport, error); }
      }

      if ((sport === "football" || sport === "basketball")
        ? (apiSportsEvents.length + espnEvents.length < 3 && oddsPapiEvents.length < 3)
        : (!apiSportsEvents.length && !espnEvents.length)) {
        // TheSportsDB free demo returns at most three events; use it as a supplement/fallback.
        try {
          const endpoint = "https://www.thesportsdb.com/api/v1/json/123/eventsday.php?d=" + date + "&s=" + encodeURIComponent(SPORTS[sport]);
          const response = await fetchWithTimeout(endpoint, { headers: { Accept: "application/json" } });
          if (response.ok) {
            const payload = await response.json() as { events?: FeedMatch[] | null };
            dailyEvents = Array.isArray(payload.events) ? payload.events.slice(0, 3) : [];
          }
        } catch (error) { console.warn("TheSportsDB supplemental schedule unavailable", sport, error); }
      }
      if (oddsPapiEvents.length) await persistProviderFixtures(env, sport, "OddsPapi", oddsPapiEvents);
      if (apiSportsEvents.length) await persistProviderFixtures(env, sport, "API-SPORTS", apiSportsEvents);
      if (espnEvents.length) await persistProviderFixtures(env, sport, "ESPN", espnEvents);
      if (dailyEvents.length) await persistProviderFixtures(env, sport, "TheSportsDB", dailyEvents);
      const events = dedupe([...oddsPapiEvents, ...apiSportsEvents, ...espnEvents, ...dailyEvents]);
      const providers = [oddsPapiEvents.length ? "OddsPapi" : "", apiSportsEvents.length ? "API-SPORTS" : "", espnEvents.length ? "ESPN" : "", dailyEvents.length ? "TheSportsDB" : ""].filter(Boolean);
      provider = providers.join(" + ") || "Sources sportives";
      // Keep the daily score feed strictly scoped to the selected date. The
      // complete 7-day catalogue is persisted to fixtures for picks and odds.
      const todayEvents = events.filter(event =>
        feedText(event.start_time ?? event.dateEvent ?? event.date ?? event.date_utc, date).slice(0, 10) === date
      );
      await cachePut(env, "thesportsdb:day:" + sport + ":" + date, JSON.stringify({ events: todayEvents, provider }), { expirationTtl: 1800 }).catch(() => undefined);

      const stateKey = "sport-schedule-state:" + sport + ":" + date;
      let previous: Record<string,boolean> = {};
      try { previous = JSON.parse(await env.CACHE.get(stateKey) || "{}") as Record<string,boolean>; } catch { /* state cache is an optimization */ }
      const next: Record<string, boolean> = {};
      for (const event of events) {
        const teams = feedTeams(event);
        const id = String(event.idEvent ?? event.id ?? event.eventId ?? (teams.home + "-" + teams.away)).slice(0, 120);
        if (!id) continue;
        const status = feedStatus(event);
        const eventDate = feedText(event.start_time ?? event.dateEvent ?? event.date, date).slice(0, 10);
        const stableEventKey = [normalizeOddsName(teams.home), normalizeOddsName(teams.away), eventDate].join("|");
        if (scheduleNotificationsCreated < 3 && previous[stableEventKey] === undefined && Object.keys(previous).length > 0 && eventDate >= date && !/finished|ended|terminé|final/i.test(status)) {
          scheduleNotificationsCreated += 1;
          await storeSportNotification(env, sport, "schedule:" + sport + ":" + stableEventKey, "fixture", "Nouvelle rencontre au programme", teams.home + " – " + teams.away + " · " + feedText(event.strLeague ?? event.competition, sport), "/?sport=" + encodeURIComponent(sport) + "&match=" + encodeURIComponent(id) + "#scores");
        }
        next[stableEventKey] = true;
      }
      await cachePut(env, stateKey, JSON.stringify(next), { expirationTtl: 4 * 86400 }).catch(() => undefined);
      if (events.length) {
        await recordProviderSyncStates(env, [...providers, provider], "ok");
      }
    } catch (error) {
      if (await pauseD1ForDailyReadQuota(env, error)) break;
      console.error("Scheduled fixture sync failed", sport, error);
      // A failed provider attempt must not suppress the next retry for ten minutes.
      await cachePut(env, attemptKey, new Date().toISOString(), { expirationTtl: 60 }).catch(() => undefined);
      await recordProviderSyncStates(env, [provider], "error", String(error).slice(0, 500));
    }
  }
}
async function fetchEspnMatches(sport: string, date: string, liveOnly = false, trainingOnly = false): Promise<FeedMatch[]> {
  const mapping = ESPN_FEEDS[sport];
  if (!mapping) return [];
  const range = date.match(/^(\d{4}-\d{2}-\d{2})-(\d{4}-\d{2}-\d{2})$/);
  const compactDate = range ? range[1].replace(/-/g, "") + "-" + range[2].replace(/-/g, "") : date.replace(/-/g, "");
  const configuredLeagues = Array.isArray(mapping.league) ? mapping.league : [mapping.league];
  const liveLeagues: Record<string,string[]> = {
    football: ["eng.1","eng.league_cup","eng.fa","esp.1","esp.copa_del_rey","uefa.champions","uefa.europa","uefa.euro","fifa.world","caf.nations","conmebol.america"],
    basketball: ["nba","euroleague","eurocup","mens-college-basketball"]
  };
  const trainingLeagues: Record<string, string[]> = {
    football: ["eng.1", "esp.1", "ger.1", "ita.1", "fra.1", "uefa.champions", "uefa.europa", "bra.1"]
  };
  const scheduleSlot = Math.floor(Date.now() / (15 * 60 * 1000));
  const leagues = trainingOnly && trainingLeagues[sport]
    ? configuredLeagues.filter(league => trainingLeagues[sport].includes(league))
    : liveOnly && liveLeagues[sport]
      ? configuredLeagues.filter(league => liveLeagues[sport].includes(league))
      : sport === "football"
        ? selectRotatingWindow(configuredLeagues, 9, scheduleSlot)
        : configuredLeagues;
  const results = await Promise.all(leagues.map(async (league) => {
    try {
      const extraParams = "&limit=500" + (league === "mens-college-basketball" || league === "womens-college-basketball" ? "&groups=50" : "");
      const endpoint = "https://site.api.espn.com/apis/site/v2/sports/" + mapping.sport + "/" + league + "/scoreboard?dates=" + compactDate + extraParams;
      const response = await fetchWithTimeout(endpoint, { headers: { Accept: "application/json" } });
      let events: Array<Record<string, unknown>> = [];
      let leagueName = league.toUpperCase();
      if (response.ok) {
        const payload = await response.json() as { events?: Array<Record<string, unknown>>; leagues?: Array<{ name?: string }> };
        events = Array.isArray(payload.events) ? payload.events : [];
        leagueName = payload.leagues?.[0]?.name ?? leagueName;
      }
      return events.flatMap((event) => {
        const competitions = Array.isArray(event.competitions) ? event.competitions as Array<Record<string, unknown>> : [];
        const competition = competitions[0] ?? {};
        const competitors = Array.isArray(competition.competitors) ? competition.competitors as Array<Record<string, unknown>> : [];
        const status = competition.status && typeof competition.status === "object" ? competition.status as Record<string, unknown> : {};
        const statusType = status.type && typeof status.type === "object" ? status.type as Record<string, unknown> : {};
        if (sport === "motorsport") {
          // A race is a multi-driver classification, not a two-team match.
          // Expand the official finishing order into pairwise driver comparisons.
          const ranked = competitors.map((item) => {
            const team = item.team && typeof item.team === "object" ? item.team as Record<string, unknown> : {};
            const athlete = item.athlete && typeof item.athlete === "object" ? item.athlete as Record<string, unknown> : {};
            const position = Number(item.order ?? item.position ?? item.score);
            return {
              id: feedText(item.id ?? team.id ?? athlete.id, ""),
              name: feedText(team.displayName ?? team.name ?? athlete.displayName ?? athlete.fullName ?? item.displayName, ""),
              position,
              status: feedText(item.status ?? item.displayStatus, "")
            };
          }).filter(row => row.id && row.name && Number.isInteger(row.position) && row.position > 0 &&
            !/dnf|dns|dsq|disqual|withdraw|retired/i.test(row.status));
          const pairings: FeedMatch[] = [];
          for (let i = 0; i < ranked.length; i += 1) {
            for (let j = i + 1; j < ranked.length; j += 1) {
              const first = ranked[i], second = ranked[j];
              if (first.position === second.position) continue;
              pairings.push({
                id: String(event.id) + ":" + first.id + ":" + second.id,
                home_team: first.name, away_team: second.name,
                home_score: first.position, away_score: second.position,
                competition: leagueName, competition_id: league,
                status: feedText(statusType.detail ?? statusType.description ?? statusType.name, "scheduled"),
                start_time: feedText(event.date, ""), provider: "ESPN"
              });
            }
          }
          return pairings;
        }
        const home = competitors.find((item) => item.homeAway === "home") ?? {};
        const away = competitors.find((item) => item.homeAway === "away") ?? {};
        const homeTeam = home.team && typeof home.team === "object" ? home.team as Record<string, unknown> : {};
        const awayTeam = away.team && typeof away.team === "object" ? away.team as Record<string, unknown> : {};
        return [{
          id: event.id,
          home_team: feedText(homeTeam.displayName ?? homeTeam.name, "Équipe à confirmer"),
          away_team: feedText(awayTeam.displayName ?? awayTeam.name, "Équipe à confirmer"),
          home_team_id: feedText(homeTeam.id, ""),
          away_team_id: feedText(awayTeam.id, ""),
          home_score: statusType.state === "pre" ? null : home.score ?? null,
          away_score: statusType.state === "pre" ? null : away.score ?? null,
          home_team_logo: feedText(homeTeam.logo, ""),
          away_team_logo: feedText(awayTeam.logo, ""),
          competition: leagueName,
          competition_id: league,
          status: feedText(statusType.detail ?? statusType.description ?? statusType.name, "scheduled"),
          start_time: feedText(event.date, ""),
          provider: "ESPN"
        }];
      });
    } catch {
      return [];
    }
  }));
  const seen = new Set<string>();
  return results.flat().filter((event) => {
    const id = feedText(event.id, "");
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

const SPORT_SCORE_HISTORY = new Set(["football", "basketball", "cricket", "tennis", "baseball", "hockey", "motorsport", "rugby"]);
async function fetchWithTimeout(input: RequestInfo | URL, init: RequestInit = {}, timeoutMs = 9000): Promise<Response> {
  // Keep the request bounded through body consumption, and preserve a caller's
  // shorter abort deadline instead of silently overwriting it with the default.
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
  return fetch(input, { ...init, signal });
}

async function fetchSportScoreHistory(env: Env, sport: string, from: string, to: string): Promise<FeedMatch[]> {
  if (!SPORT_SCORE_HISTORY.has(sport)) return [];
  const requestedStartMs = Date.parse(from + "T00:00:00Z");
  const endMs = Date.parse(to + "T00:00:00Z");
  const startMs = Math.max(requestedStartMs, endMs - 13 * 86400000);
  const dates = Array.from({ length: Math.floor((endMs - startMs) / 86400000) + 1 }, (_, index) =>
    new Date(startMs + index * 86400000).toISOString().slice(0, 10));
  const results: FeedMatch[] = [];
  for (let offset = 0; offset < dates.length; offset += 3) {
    const batch = await Promise.all(dates.slice(offset, offset + 3).map(async (date) => {
      const key = "sportscore:history:" + sport + ":" + date;
      const cached = await env.CACHE.get(key);
      if (cached) { try { return JSON.parse(cached) as FeedMatch[]; } catch { /* refresh corrupt cache */ } }
      try {
        const endpoint = "https://sportscore.com/api/v1/fixtures/?sport=" + encodeURIComponent(sport) + "&date=" + date + "&status=finished&limit=100";
        const response = await fetchWithTimeout(endpoint, { headers: { Accept: "application/json" } }, 7000);
        if (!response.ok) return [];
        const payload = await response.json() as Record<string, unknown>;
        const rows = [payload.data, payload.fixtures, payload.matches, payload.events, payload.results]
          .find((value) => Array.isArray(value)) as Array<Record<string, unknown>> | undefined;
        const normalized = (rows ?? []).map((row): FeedMatch => {
          const score = row.score && typeof row.score === "object" ? row.score as Record<string, unknown> : {};
          return {
            ...row,
            id: row.match_id ?? row.fixture_id ?? row.event_id ?? row.id,
            home_team: row.home_team_name ?? row.home_club_name ?? row.home_team ?? row.homeTeam ?? row.home,
            away_team: row.away_team_name ?? row.away_club_name ?? row.away_team ?? row.awayTeam ?? row.away,
            home_score: row.home_goals ?? row.home_score ?? row.homeScore ?? score.home,
            away_score: row.away_goals ?? row.away_score ?? row.awayScore ?? score.away,
            competition: row.competition_name ?? row.league_name ?? row.competition ?? row.league,
            start_time: row.kickoff_utc ?? row.kickoff_date ?? row.start_time ?? row.date,
            status: row.match_status ?? row.status ?? "finished",
            provider: "SportScore"
          };
        }).filter((match) => feedTeams(match).home !== "Équipe à confirmer" && feedTeams(match).away !== "Équipe à confirmer");
        await cachePut(env, key, JSON.stringify(normalized), { expirationTtl: 86400 }).catch(() => undefined);
        return normalized;
      } catch (error) {
        console.warn("SportScore historical day unavailable", sport, date, error);
        return [];
      }
    }));
    results.push(...batch.flat());
  }
  return results;
}



async function importOpenFootballHistory(env: Env): Promise<number> {
  const currentYear = new Date().getUTCFullYear();
  const currentSeason = new Date().getUTCMonth() >= 6 ? currentYear + "-" + String(currentYear + 1).slice(-2) : (currentYear - 1) + "-" + String(currentYear).slice(-2);
  const seasons = ["2026-27", "2025-26", "2024-25", "2023-24", "2022-23", "2021-22", "2020-21", "2019-20", "2018-19", "2017-18", "2016-17", "2015-16", "2014-15"];
  // OpenFootball is public-domain (CC0) and provides compact final scores. We deliberately
  // avoid importing event-level tracking data: it would add storage without helping this Elo
  // outcome model consume the information yet.
  const leagues = ["en.1", "de.1", "es.1", "it.1", "fr.1", "pt.1", "nl.1", "sco.1", "be.1", "tr.1", "uefa.cl"];
  const maxSeasonsPerRun = 2;
  let processedSeasons = 0;
  let imported = 0;
  for (const season of seasons) {
    const isCurrent = season === currentSeason;
    const seasonKey = "m-sports:openfootball:imported-v3:" + season;
    if (await env.CACHE.get(seasonKey)) continue;
    if (processedSeasons >= maxSeasonsPerRun) break;
    let successfulFiles = 0;
    for (const league of leagues) {
      try {
        const dataKey = "m-sports:openfootball:data:" + season + ":" + league;
        let payload: unknown = null;
        const cached = await env.CACHE.get(dataKey);
        if (cached) { try { payload = JSON.parse(cached); } catch { payload = null; } }
        if (!payload) {
          const response = await fetchWithTimeout("https://raw.githubusercontent.com/openfootball/football.json/master/" + season + "/" + league + ".json", {
            headers: { Accept: "application/json", "User-Agent": "MYTECK-SPORT/1.0 (open sports research)" }
          }, 8000);
          if (!response.ok) continue;
          const raw = await response.text();
          try { payload = JSON.parse(raw); } catch { continue; }
          await cachePut(env, dataKey, raw, { expirationTtl: isCurrent ? 20 * 3600 : 180 * 86400 });
        }
        const matches = parseOpenFootballSeason(season, league, payload);
        const statements: Array<ReturnType<typeof env.DB.prepare>> = [];
        for (let offset = 0; offset < matches.length; offset += 10) {
          const chunk = matches.slice(offset, offset + 10);
          if (!chunk.length) continue;
          const values: unknown[] = [];
          const placeholders = chunk.map(() => "(?,?,?,?,?,?,?,?,?)").join(",");
          for (const match of chunk) values.push(match.id, match.sport, match.competition, match.home, match.away, match.startsAt, match.homeScore, match.awayScore, match.source);
          const sql = "INSERT INTO m_sports_training_fixtures (fixture_key, sport, competition, home_team, away_team, starts_at, home_score, away_score, source) VALUES " + placeholders +
            " ON CONFLICT(fixture_key) DO UPDATE SET competition=excluded.competition, home_team=excluded.home_team, away_team=excluded.away_team, starts_at=excluded.starts_at, home_score=excluded.home_score, away_score=excluded.away_score, updated_at=CURRENT_TIMESTAMP";
          statements.push(env.DB.prepare(sql).bind(...values));
        }
        if (statements.length) {
          if (env.NEON_DATABASE_URL) {
            await appendFallbackWriteGroups(env.DB as unknown as D1FailoverDatabase, [{
              mutations: statements as unknown as D1FailoverStatement[],
              entry: {
                operationId: await stableOperationId("m_sports_training_fixture_batch|" + season + "|" + league + "|" + JSON.stringify(matches)),
                entity: "m_sports_training_fixture_batch",
                rowKey: season + ":" + league,
                operation: "insert",
                payload: { fixtures: matches }
              }
            }]);
          } else {
            await env.DB.batch(statements);
          }
        }
        successfulFiles += 1;
        imported += matches.length;
      } catch (error) { console.warn("OpenFootball import failed", season, league, String(error)); }
    }
    if (successfulFiles > 0) {
      await cachePut(env, seasonKey, String(successfulFiles), { expirationTtl: isCurrent ? 20 * 3600 : 365 * 86400 });
      processedSeasons += 1;
    }
  }
  return imported;
}


/**
 * Neon-first model refresh. All historical fixtures, ratings, diagnostics and
 * training runs are read/written in Neon. No D1 query is executed on this path.
 */
async function importOpenFootballHistoryToNeon(env: Env): Promise<NeonHistoricalFixture[]> {
  const currentYear = new Date().getUTCFullYear();
  const currentSeason = new Date().getUTCMonth() >= 6
    ? currentYear + "-" + String(currentYear + 1).slice(-2)
    : (currentYear - 1) + "-" + String(currentYear).slice(-2);
  // Expand beyond top flights: OpenFootball publishes several national
  // second/third tiers and regional competitions as CC0 JSON. Keep this list
  // bounded so a single Worker alarm stays within its subrequest budget.
  // Missing season files are normal and are skipped without failing training.
  const leagues = [
    "en.1", "en.2", "en.3", "en.4",
    "de.1", "de.2", "de.3",
    "es.1", "es.2",
    "it.1", "it.2",
    "fr.1", "fr.2",
    "pt.1", "nl.1", "sco.1", "be.1", "tr.1",
    "uefa.cl", "uefa.el", "uefa.conf",
    "br.1", "ar.1", "us.1", "mx.1", "jp.1", "cn.1"
  ];
  const fixtures: NeonHistoricalFixture[] = [];
  const cacheTtls = getOpenFootballCacheTtls(currentSeason, currentSeason);
  const seasonSlot = Math.floor(Date.now() / 86400000) % Math.ceil(leagues.length / 6);
  const seasonKey = "m-sports:neon-openfootball:imported:v3:" + currentSeason + ":window:" + seasonSlot;
  if (await env.CACHE.get(seasonKey)) return fixtures;
  // Import six leagues per training run; the daily slot rotates through the full catalogue.
  // This keeps KV, GitHub and Neon calls under the free Worker subrequest budget.
  let successfulFiles = 0;
  for (const league of selectRotatingWindow(leagues, 6, seasonSlot)) {
    try {
      const dataKey = "m-sports:neon-openfootball:data:v3:" + currentSeason + ":" + league;
      let payload: unknown = null;
      const cached = await env.CACHE.get(dataKey);
      if (cached) { try { payload = JSON.parse(cached); } catch { payload = null; } }
      if (!payload) {
        const response = await fetchWithTimeout(
          "https://raw.githubusercontent.com/openfootball/football.json/master/" + currentSeason + "/" + league + ".json",
          { headers: { Accept: "application/json", "User-Agent": "MYTECK-SPORT/1.0 (open sports research)" } },
          8000
        );
        if (!response.ok) continue;
        const raw = await response.text();
        try { payload = JSON.parse(raw); } catch { continue; }
        await cachePut(env, dataKey, raw, { expirationTtl: cacheTtls.dataTtlSeconds }).catch(() => undefined);
      }
      const rows = parseOpenFootballSeason(currentSeason, league, payload);
      fixtures.push(...rows.map(row => ({ ...row, competition: row.competition, source: row.source })));
      successfulFiles += 1;
    } catch (error) {
      console.warn("Neon OpenFootball active-season import failed", currentSeason, league, String(error));
    }
  }
  // Cache even a zero-result attempt for six hours; the active season is
  // rechecked regularly, but a missing source cannot exhaust every alarm.
  await cachePut(env, seasonKey, String(successfulFiles), { expirationTtl: cacheTtls.markerTtlSeconds }).catch(() => undefined);
  return fixtures;
}

function toNeonTrainingFixtures(sport: string, matches: FeedMatch[], source: string): NeonHistoricalFixture[] {
  const rows: NeonHistoricalFixture[] = [];
  const parseScore = (value: unknown): number | null => {
    const match = String(value ?? "").trim().match(/^-?\d+(?:\/\d+)?/);
    if (!match) return null;
    const parsed = Number(match[0].split("/")[0]);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  };
  for (const match of matches) {
    const status = feedStatus(match);
    if (!isFinishedMatch({ status }) || /cancel|postpon|abandon|walkover|retired|no.?result/i.test(status)) continue;
    const teams = feedTeams(match);
    if (teams.home === "Équipe à confirmer" || teams.away === "Équipe à confirmer") continue;
    let homeScore = parseScore(match.home_score ?? match.home_goals ?? match.homeScore ?? match.intHomeScore);
    let awayScore = parseScore(match.away_score ?? match.away_goals ?? match.awayScore ?? match.intAwayScore);
    if (homeScore === null || awayScore === null) {
      const score = feedScore(match).match(/^(-?\d+(?:\/\d+)?)\s*[–-]\s*(-?\d+(?:\/\d+)?)$/);
      if (score) {
        homeScore = Number(score[1].split("/")[0]);
        awayScore = Number(score[2].split("/")[0]);
      }
    }
    if (homeScore === null || awayScore === null) continue;
    // ESPN racing scoreboards publish finishing positions; lower place is better.
    // Invert the rank comparison so the shared Elo learner rewards the higher finisher.
    if (sport === "motorsport" && homeScore > 0 && awayScore > 0 && homeScore <= 20 && awayScore <= 20) {
      [homeScore, awayScore] = [awayScore, homeScore];
    }
    const startValue = match.start_time ?? match.date ?? match.dateEvent ?? match.date_utc ?? match.kickoff_utc;
    const timestamp = typeof startValue === "number"
      ? (startValue < 1e12 ? startValue * 1000 : startValue)
      : Date.parse(String(startValue ?? ""));
    if (!Number.isFinite(timestamp)) continue;
    const startsAt = new Date(timestamp).toISOString();
    const competition = feedText(match.competition ?? match.league, sport);
    const providerId = feedText(match.id ?? match.match_id ?? match.fixture_id ?? match.event_id, "");
    const fixtureId = providerId
      ? sport + ":" + source + ":" + providerId
      : sport + ":" + startsAt.slice(0, 10) + ":" + teamIdentity(teams.home) + ":" + teamIdentity(teams.away);
    rows.push({
      id: fixtureId, sport, home: teams.home, away: teams.away, homeScore, awayScore,
      startsAt, competition, source: feedText(match.provider, source)
    });
  }
  return rows;
}

async function fetchOddsPapiFootballTrainingHistory(env: Env): Promise<FeedMatch[]> {
  if (!env.ODDSPAPI_API_KEY) return [];
  const now = Date.now();
  const rangeStart = now - 7 * 86400000;
  const windowMs = 42 * 3600000; // OddsPapi requires sport-only date windows under 48 hours.
  const fixtureRows = new Map<string, Record<string, unknown>>();
  let fixtureRequests = 0;
  for (let cursor = rangeStart; cursor < now; cursor += windowMs) {
    const windowEnd = Math.min(cursor + windowMs, now);
    const from = new Date(cursor).toISOString();
    const to = new Date(windowEnd).toISOString();
    const cacheKey = "oddspapi:training:football-fixtures:v1:" + from.slice(0, 13);
    let payload: unknown = null;
    const cached = await env.CACHE.get(cacheKey);
    if (cached) { try { payload = JSON.parse(cached); } catch { payload = null; } }
    if (!payload) {
      if (fixtureRequests > 0) await new Promise(resolve => setTimeout(resolve, 2100));
      const endpoint = new URL("https://api.oddspapi.io/v4/fixtures");
      endpoint.searchParams.set("sportId", "10");
      endpoint.searchParams.set("from", from);
      endpoint.searchParams.set("to", to);
      endpoint.searchParams.set("statusId", "2");
      endpoint.searchParams.set("language", "en");
      endpoint.searchParams.set("apiKey", env.ODDSPAPI_API_KEY);
      try {
        const response = await fetchWithTimeout(endpoint.toString(), { headers: { Accept: "application/json" } }, 8000);
        fixtureRequests += 1;
        if (!response.ok) continue;
        payload = await response.json() as unknown;
        await cachePut(env, cacheKey, JSON.stringify(payload), { expirationTtl: 6 * 3600 }).catch(() => undefined);
      } catch (error) {
        console.warn("OddsPapi recent football fixtures unavailable", String(error));
        continue;
      }
    }
    if (!Array.isArray(payload)) continue;
    for (const row of payload as Array<Record<string, unknown>>) {
      const id = String(row.fixtureId ?? "").trim();
      if (id && (Number(row.statusId) === 2 || /finished/i.test(String(row.statusName ?? "")))) fixtureRows.set(id, row);
    }
  }

  const candidates = [...fixtureRows.values()].sort((a, b) =>
    Date.parse(String(b.startTime ?? "")) - Date.parse(String(a.startTime ?? ""))
  ).slice(0, 8);
  const results: FeedMatch[] = [];
  let scoreRequests = 0;
  for (const fixture of candidates) {
    const fixtureId = String(fixture.fixtureId ?? "");
    const scoreCacheKey = "oddspapi:training:football-score:v1:" + fixtureId;
    let scorePayload: unknown = null;
    const cached = await env.CACHE.get(scoreCacheKey);
    if (cached) { try { scorePayload = JSON.parse(cached); } catch { scorePayload = null; } }
    if (!scorePayload) {
      if (scoreRequests > 0) await new Promise(resolve => setTimeout(resolve, 1100));
      const endpoint = new URL("https://api.oddspapi.io/v4/scores");
      endpoint.searchParams.set("fixtureId", fixtureId);
      endpoint.searchParams.set("apiKey", env.ODDSPAPI_API_KEY);
      try {
        const response = await fetchWithTimeout(endpoint.toString(), { headers: { Accept: "application/json" } }, 8000);
        scoreRequests += 1;
        if (!response.ok) continue;
        scorePayload = await response.json() as unknown;
        await cachePut(env, scoreCacheKey, JSON.stringify(scorePayload), { expirationTtl: 30 * 86400 }).catch(() => undefined);
      } catch (error) {
        console.warn("OddsPapi football score unavailable", fixtureId, String(error));
        continue;
      }
    }
    const normalized = parseOddsPapiTrainingResult(fixture, scorePayload);
    if (normalized) results.push(normalized as FeedMatch);
  }
  return results;
}

async function runNeonMSportsTraining(env: Env, syncSport?: string, refreshHistory = true): Promise<void> {
  if (!env.NEON_DATABASE_URL) throw new Error("NEON_DATABASE_URL is not configured");
  const trainingSports = Object.keys(SPORT_MODEL_REGISTRY);
  const selectedSport = syncSport && trainingSports.includes(syncSport) ? syncSport : "football";
  const startedAt = new Date().toISOString();
  const runId = crypto.randomUUID();
  const incoming: NeonHistoricalFixture[] = [];
  let sourceLabel = selectedSport + " · Neon historical archive";
  if (refreshHistory) {
    const now = new Date();
    const to = now.toISOString().slice(0, 10);
    const from = new Date(now.getTime() - 2 * 86400000).toISOString().slice(0, 10);
    try {
      let matches = await fetchSportScoreHistory(env, selectedSport, from, to);
      let source = "SportScore-" + selectedSport;
      if (ESPN_FEEDS[selectedSport]) {
        const espnMatches = await fetchEspnMatches(selectedSport, from + "-" + to, false, true);
        if (espnMatches.length) {
          // Merge free public feeds; the chronological learner deduplicates cross-provider copies.
          matches = [...matches, ...espnMatches];
          source = "SportScore+ESPN-" + selectedSport;
        }
      }

      let normalizedHistory = toNeonTrainingFixtures(selectedSport, matches, source);

      // Supplement the free public SportScore/ESPN feeds with API-Sports when
      // their 14-day window is still sparse. One bounded date-range request adds
      // recent completed results without depending on D1 or replacing existing data.
      if (normalizedHistory.length < 100 && env.API_SPORTS_KEY) {
        const recentFrom = new Date(now.getTime() - 13 * 86400000).toISOString().slice(0, 10);
        try {
          const apiMatches = selectedSport === "football"
            ? await fetchApiSportsFootball(env, recentFrom, to)
            : await fetchApiSportsGames(env, selectedSport, recentFrom, to);
          if (apiMatches.length) {
            matches = [...matches, ...apiMatches];
            source += "+API-SPORTS";
            normalizedHistory = toNeonTrainingFixtures(selectedSport, matches, source);
          }
        } catch (error) {
          console.warn("Neon API-Sports history fallback unavailable", selectedSport, String(error));
        }
      }
      incoming.push(...normalizedHistory);
      if (normalizedHistory.length) sourceLabel = selectedSport + " · " + source;
    } catch (error) {
      console.warn("Neon sport history ingestion failed", selectedSport, String(error));
    }
    const seasonPackRows = await fetchSportsDataHqTrainingHistory(selectedSport, env.CACHE).catch(error => {
      console.warn("SportsDataHQ free season pack unavailable; preserving existing Neon history", selectedSport, String(error));
      return [];
    });
    if (seasonPackRows.length) {
      incoming.push(...seasonPackRows);
      const existingSource = sourceLabel.startsWith(selectedSport + " · ")
        ? sourceLabel.slice((selectedSport + " · ").length)
        : sourceLabel;
      sourceLabel = selectedSport + " · " + [existingSource, "SportsDataHQ licensed season pack"].filter(Boolean).join(" + ");
      console.log("SportsDataHQ historical season pack loaded", selectedSport, seasonPackRows.length);
    }
    if (selectedSport === "football") {
      incoming.push(...await importOpenFootballHistoryToNeon(env));
      const existingSources = sourceLabel.startsWith(selectedSport + " · ")
        ? sourceLabel.slice((selectedSport + " · ").length).split(" + ")
        : [sourceLabel];
      sourceLabel = selectedSport + " · " + [...new Set([...existingSources, "OpenFootball CC0"])].filter(Boolean).join(" + ");
    }
  }
  const result = await trainAndPublishNeonSportModel(
    env.NEON_DATABASE_URL, selectedSport, incoming, sourceLabel, runId, startedAt
  );
  console.log("Neon M Sports training", selectedSport, result.status, result.sampleCount, result.validationCount);
  await env.CACHE.delete("m-sports:ratings:v4:" + selectedSport).catch(() => undefined);
  await env.CACHE.delete("m-sports:insights:v2:" + selectedSport).catch(() => undefined);
  await Promise.all([env.CACHE.delete("m-sports:status:v2:" + selectedSport), env.CACHE.delete("m-sports:status:v3:" + selectedSport)]).catch(() => undefined);
  if (selectedSport === "football") await env.CACHE.delete("m-sports:football:active-model-version:v1").catch(() => undefined);
}

async function runMSportsTraining(env: Env, syncSport?: string, refreshHistory = true): Promise<void> {
  requireNeonTrainingDatabase(env.NEON_DATABASE_URL);
  await runNeonMSportsTraining(env, syncSport, refreshHistory);
}

async function fetchApiSportsFootball(env: Env, from: string, to: string, liveOnly = false, forceRefresh = false): Promise<FeedMatch[]> {
  if (!env.API_SPORTS_KEY) return [];
  const cacheKey = liveOnly ? "api-sports:football:live" : "api-sports:football:range:" + from + ":" + to;
  const cached = forceRefresh ? null : await env.CACHE.get(cacheKey);
  if (cached) { try { return JSON.parse(cached) as FeedMatch[]; } catch { /* refresh invalid cache */ } }
  const endpoint = new URL("https://v3.football.api-sports.io/fixtures");
  if (liveOnly) endpoint.searchParams.set("live", "all");
  else { endpoint.searchParams.set("from", from); endpoint.searchParams.set("to", to); }
  endpoint.searchParams.set("timezone", "Africa/Douala");
  const response = await fetchWithTimeout(endpoint.toString(), { headers: { "x-apisports-key": env.API_SPORTS_KEY, Accept: "application/json" } });
  if (!response.ok) throw new Error("API-SPORTS football HTTP " + response.status);
  const payload = await response.json() as { response?: Array<Record<string, unknown>>; errors?: unknown };
  if (!Array.isArray(payload.response)) return [];
  const matches = payload.response.map((item): FeedMatch => {
    const fixture = item.fixture && typeof item.fixture === "object" ? item.fixture as Record<string, unknown> : {};
    const league = item.league && typeof item.league === "object" ? item.league as Record<string, unknown> : {};
    const teams = item.teams && typeof item.teams === "object" ? item.teams as Record<string, unknown> : {};
    const home = teams.home && typeof teams.home === "object" ? teams.home as Record<string, unknown> : {};
    const away = teams.away && typeof teams.away === "object" ? teams.away as Record<string, unknown> : {};
    const goals = item.goals && typeof item.goals === "object" ? item.goals as Record<string, unknown> : {};
    const status = fixture.status && typeof fixture.status === "object" ? fixture.status as Record<string, unknown> : {};
    return { id: fixture.id, home_team: feedText(home.name, "Équipe à confirmer"), away_team: feedText(away.name, "Équipe à confirmer"), home_team_id: feedText(home.id, ""), away_team_id: feedText(away.id, ""), home_team_logo: feedText(home.logo, ""), away_team_logo: feedText(away.logo, ""), competition: feedText(league.name, "Football"), competition_id: feedText(league.id, ""), start_time: feedText(fixture.date, ""), status: feedText(status.long ?? status.short, "scheduled"), home_score: goals.home ?? null, away_score: goals.away ?? null, provider: "API-SPORTS" };
  }).filter((match) => feedTeams(match).home !== "Équipe à confirmer" && feedTeams(match).away !== "Équipe à confirmer");
  await cachePut(env, cacheKey, JSON.stringify(matches), { expirationTtl: liveOnly ? 1200 : 600 }).catch(() => undefined);
  return matches;
}
async function fetchApiSportsGames(env: Env, sport: string, from: string, to: string, liveOnly = false): Promise<FeedMatch[]> {
  const baseUrl = API_SPORTS_GAMES[sport];
  if (!env.API_SPORTS_KEY || !baseUrl) return [];
  const dates = liveOnly ? [from] : Array.from({ length: Math.floor((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86400000) + 1 }, (_, index) => new Date(Date.parse(from + "T00:00:00Z") + index * 86400000).toISOString().slice(0, 10));
  const daily = await Promise.all(dates.map(async (date) => {
    const cacheKey = liveOnly ? "api-sports:" + sport + ":live:" + date : "api-sports:" + sport + ":date:" + date;
    const cached = await env.CACHE.get(cacheKey);
    if (cached) { try { return JSON.parse(cached) as FeedMatch[]; } catch { /* refresh invalid cache */ } }
    const endpoint = new URL(baseUrl + "/games");
    endpoint.searchParams.set("date", date);
    endpoint.searchParams.set("timezone", "Africa/Douala");
    const response = await fetchWithTimeout(endpoint.toString(), { headers: { "x-apisports-key": env.API_SPORTS_KEY!, Accept: "application/json" } });
    if (!response.ok) throw new Error("API-SPORTS " + sport + " HTTP " + response.status);
    const payload = await response.json() as { response?: Array<Record<string, unknown>>; errors?: unknown };
    if (payload.errors && Object.keys(payload.errors as Record<string, unknown>).length) throw new Error("API-SPORTS " + sport + " returned provider errors");
    const rows = Array.isArray(payload.response) ? payload.response : [];
    const matches = rows.map((item): FeedMatch => {
      const game = item.game && typeof item.game === "object" ? item.game as Record<string, unknown> : item.fixture && typeof item.fixture === "object" ? item.fixture as Record<string, unknown> : item;
      const teams = item.teams && typeof item.teams === "object" ? item.teams as Record<string, unknown> : {};
      const home = teams.home && typeof teams.home === "object" ? teams.home as Record<string, unknown> : item.home_team && typeof item.home_team === "object" ? item.home_team as Record<string, unknown> : item.home && typeof item.home === "object" ? item.home as Record<string, unknown> : {};
      const away = teams.away && typeof teams.away === "object" ? teams.away as Record<string, unknown> : item.away_team && typeof item.away_team === "object" ? item.away_team as Record<string, unknown> : item.away && typeof item.away === "object" ? item.away as Record<string, unknown> : {};
      const league = item.league && typeof item.league === "object" ? item.league as Record<string, unknown> : {};
      const scores = item.scores && typeof item.scores === "object" ? item.scores as Record<string, unknown> : item.score && typeof item.score === "object" ? item.score as Record<string, unknown> : {};
      const homeScore = scores.home && typeof scores.home === "object" ? scores.home as Record<string, unknown> : {};
      const awayScore = scores.away && typeof scores.away === "object" ? scores.away as Record<string, unknown> : {};
      const status = game.status && typeof game.status === "object" ? game.status as Record<string, unknown> : {};
      return { id: game.id ?? item.id, home_team: feedText(home.name ?? home.team_name, "Équipe à confirmer"), away_team: feedText(away.name ?? away.team_name, "Équipe à confirmer"), home_team_id: feedText(home.id, ""), away_team_id: feedText(away.id, ""), home_team_logo: feedText(home.logo ?? home.image, ""), away_team_logo: feedText(away.logo ?? away.image, ""), competition: feedText(league.name ?? league.title, sport), competition_id: feedText(league.id, ""), start_time: feedText(game.date ?? game.timestamp ?? item.date ?? item.event_date, ""), status: feedText(status.long ?? status.short ?? game.status ?? item.status, "scheduled"), home_score: homeScore.total ?? homeScore.points ?? homeScore.score ?? scores.home ?? item.home_score ?? null, away_score: awayScore.total ?? awayScore.points ?? awayScore.score ?? scores.away ?? item.away_score ?? null, provider: "API-SPORTS" };
    }).filter((match) => feedTeams(match).home !== "Équipe à confirmer" && feedTeams(match).away !== "Équipe à confirmer");
    await cachePut(env, cacheKey, JSON.stringify(matches), { expirationTtl: liveOnly ? 1200 : 600 }).catch(() => undefined);
    return matches;
  }));
  return daily.flat();
}
let schedulerBootstrapPromise: Promise<void> | null = null;
async function ensureSportsScheduler(env: Env): Promise<void> {
  if (!schedulerBootstrapPromise) {
    schedulerBootstrapPromise = (async () => {
      const scheduler = env.SPORTS_SCHEDULER.get(env.SPORTS_SCHEDULER.idFromName("myteck-sport-global"));
      // Re-check the Durable Object on every request. start() is idempotent
      // for a near-term alarm and repairs stale or distant persisted alarms.
      await scheduler.start();
    })();
  }
  try {
    await schedulerBootstrapPromise;
  } catch (error) {
    schedulerBootstrapPromise = null;
    throw error;
  }
}

async function verifyBusinessReconciliation(env: Env): Promise<boolean> {
  if (!env.NEON_DATABASE_URL) return false;
  const sql = neon(env.NEON_DATABASE_URL);
  const [d1, neonRows] = await Promise.all([
    env.DB.prepare(`SELECT
      (SELECT COUNT(*) FROM sports) AS sports,
      (SELECT COUNT(*) FROM competitions) AS competitions,
      (SELECT COUNT(*) FROM teams) AS teams,
      (SELECT COUNT(*) FROM fixtures) AS fixtures,
      (SELECT COUNT(*) FROM ai_predictions) AS ai_predictions,
      (SELECT COUNT(*) FROM sport_daily_analyses) AS sport_daily_analyses,
      (SELECT COUNT(*) FROM m_sports_model_state) AS m_sports_model_state,
      (SELECT COUNT(*) FROM m_sports_team_ratings) AS m_sports_team_ratings,
      (SELECT COUNT(*) FROM sport_notifications) AS sport_notifications,
      (SELECT COUNT(*) FROM provider_daily_usage) AS provider_daily_usage`).first<Record<string, number>>(),
    sql`SELECT
      (SELECT COUNT(*)::int FROM sports) AS sports,
      (SELECT COUNT(*)::int FROM competitions) AS competitions,
      (SELECT COUNT(*)::int FROM teams) AS teams,
      (SELECT COUNT(*)::int FROM fixtures) AS fixtures,
      (SELECT COUNT(*)::int FROM ai_predictions) AS ai_predictions,
      (SELECT COUNT(*)::int FROM sport_daily_analyses) AS sport_daily_analyses,
      (SELECT COUNT(*)::int FROM m_sports_model_state) AS m_sports_model_state,
      (SELECT COUNT(*)::int FROM m_sports_team_ratings) AS m_sports_team_ratings,
      (SELECT COUNT(*)::int FROM sport_notifications) AS sport_notifications,
      (SELECT COUNT(*)::int FROM provider_daily_usage) AS provider_daily_usage`
  ]);
  if (!d1 || !neonRows.length) return false;
  const keys = ["sports","competitions","teams","fixtures","ai_predictions","sport_daily_analyses","m_sports_model_state","m_sports_team_ratings","sport_notifications","provider_daily_usage"];
  return keys.every(key => Number(d1[key] ?? -1) === Number(neonRows[0][key] ?? -2));
}

export class SportsScheduler extends DurableObject<Env> {
  async start(): Promise<number> {
    const now = Date.now();
    const storedD1Pause = Number(await this.ctx.storage.get<number>("d1-daily-read-limit-paused-until") ?? 0);
    const cachedD1Pause = Number(await this.env.CACHE.get(D1_DAILY_QUOTA_PAUSE_KEY).catch(() => "0") || "0");
    const storedKvPause = Number(await this.ctx.storage.get<number>(KV_DAILY_QUOTA_PAUSE_STORAGE_KEY) ?? 0);
    const kvPausedUntil = Math.max(storedKvPause, kvDailyWritePausedUntilMemory);
    const d1PausedUntil = Math.max(storedD1Pause, cachedD1Pause, d1DailyQuotaPausedUntilMemory);
    const pausedUntil = Math.max(d1PausedUntil, kvPausedUntil);
    if (pausedUntil > now) {
      if (d1PausedUntil > now) await this.ctx.storage.put("d1-daily-read-limit-paused-until", d1PausedUntil);
      if (kvPausedUntil > now) await this.ctx.storage.put(KV_DAILY_QUOTA_PAUSE_STORAGE_KEY, kvPausedUntil);
      // D1/KV quota pauses only disable the affected persistence path. Keep the
      // Durable Object awake so Neon-only training and provider work can continue.
      const current = await this.ctx.storage.getAlarm();
      const decision = ensureNearTermSchedulerAlarm(current, now);
      if (decision.reset) await this.ctx.storage.setAlarm(decision.alarmAt);
      return decision.alarmAt;
    }
    if (storedD1Pause) await this.ctx.storage.delete("d1-daily-read-limit-paused-until");
    if (storedKvPause) await this.ctx.storage.delete(KV_DAILY_QUOTA_PAUSE_STORAGE_KEY);
    if (cachedD1Pause) await this.env.CACHE.delete(D1_DAILY_QUOTA_PAUSE_KEY).catch(() => undefined);
    if (d1DailyQuotaPausedUntilMemory) d1DailyQuotaPausedUntilMemory = 0;
    if (kvDailyWritePausedUntilMemory) kvDailyWritePausedUntilMemory = 0;
    const current = await this.ctx.storage.getAlarm();
    const decision = ensureNearTermSchedulerAlarm(current, now);
    if (decision.reset) await this.ctx.storage.setAlarm(decision.alarmAt);
    return decision.alarmAt;
  }

  async status(): Promise<number | null> {
    return this.ctx.storage.getAlarm();
  }

  async alarm(): Promise<void> {
    const now = new Date();
    const storedD1Pause = Number(await this.ctx.storage.get<number>("d1-daily-read-limit-paused-until") ?? 0);
    const cachedD1Pause = Number(await this.env.CACHE.get(D1_DAILY_QUOTA_PAUSE_KEY).catch(() => "0") || "0");
    const storedKvPause = Number(await this.ctx.storage.get<number>(KV_DAILY_QUOTA_PAUSE_STORAGE_KEY) ?? 0);
    const kvPausedUntil = Math.max(storedKvPause, kvDailyWritePausedUntilMemory);
    const d1PausedUntil = Math.max(storedD1Pause, cachedD1Pause, d1DailyQuotaPausedUntilMemory);
    const d1QuotaPaused = d1PausedUntil > now.getTime();
    const kvQuotaPaused = kvPausedUntil > now.getTime();
    if (d1QuotaPaused) await this.ctx.storage.put("d1-daily-read-limit-paused-until", d1PausedUntil);
    else {
      if (storedD1Pause) await this.ctx.storage.delete("d1-daily-read-limit-paused-until");
      if (cachedD1Pause) await this.env.CACHE.delete(D1_DAILY_QUOTA_PAUSE_KEY).catch(() => undefined);
      if (d1DailyQuotaPausedUntilMemory) d1DailyQuotaPausedUntilMemory = 0;
    }
    if (kvQuotaPaused) await this.ctx.storage.put(KV_DAILY_QUOTA_PAUSE_STORAGE_KEY, kvPausedUntil);
    else {
      if (storedKvPause) await this.ctx.storage.delete(KV_DAILY_QUOTA_PAUSE_STORAGE_KEY);
      if (kvDailyWritePausedUntilMemory) kvDailyWritePausedUntilMemory = 0;
    }
    // Do not return on a D1 quota pause: Neon remains healthy and is the source
    // of truth for model training, predictions and the primary sports feed.
    try {
        let trainingJobHandled = false;
        const trainingSports = ["football", "basketball", "tennis", "cricket", "baseball", "hockey", "motorsport", "rugby"];
        // Neon is the source of truth for model training requests. This queue is
        // intentionally independent of D1 so a D1 outage cannot block learning.
        if (this.env.NEON_DATABASE_URL) {
          const requestedRows = await neon(this.env.NEON_DATABASE_URL)`SELECT state_key, state_value
            FROM m_sports_model_state
            WHERE state_key LIKE 'training_requested_%' AND state_value <> ''
            ORDER BY CASE state_value
              WHEN 'football' THEN 1 WHEN 'basketball' THEN 2 WHEN 'tennis' THEN 3
              WHEN 'baseball' THEN 4 WHEN 'cricket' THEN 5 WHEN 'hockey' THEN 6
              WHEN 'rugby' THEN 7 WHEN 'motorsport' THEN 8 ELSE 99 END
            LIMIT 8`;
          // A sport temporarily in retry backoff must not block the other
          // queued sports. Select the first eligible job and run only one per alarm.
          for (const requestedRow of requestedRows) {
            const requestedKey = String(requestedRow.state_key ?? "");
            const requestedSport = String(requestedRow.state_value ?? "").trim().toLowerCase();
            if (requestedKey !== "training_requested_" + requestedSport || !trainingSports.includes(requestedSport)) continue;
            const retryKey = "neon-training-retry-until:" + requestedSport;
            const retryUntil = Number(await this.ctx.storage.get<number>(retryKey) ?? 0);
            if (retryUntil > Date.now()) continue;
            trainingJobHandled = true;
            try {
              await runMSportsTraining(this.env, requestedSport, true);
              await neon(this.env.NEON_DATABASE_URL)`UPDATE m_sports_model_state
                SET state_value = '', updated_at = ${new Date().toISOString()}
                WHERE state_key = ${requestedKey} AND state_value = ${requestedSport}`;
              await this.ctx.storage.delete(retryKey).catch(() => undefined);
              console.log("Completed queued Neon-only M Sports training", requestedSport);
            } catch (trainingError) {
              await this.ctx.storage.put(retryKey, Date.now() + 300_000).catch(() => undefined);
              console.error("Queued Neon-only M Sports training failed", requestedSport, String(trainingError).slice(0, 500));
            }
            break;
          }
          // Training can perform full-history reads, ingestion and atomic publish.
          // Yield this alarm before journal replay, reconciliation and provider fan-out;
          // the finally block schedules the next minute for the remaining work.
          if (trainingJobHandled) return;
        }
        // Do not poll D1 for training requests; Neon is the source of truth.
      // Drain the durable D1 outbox on the recurring scheduler, not only when a
      // user opens the predictions page. Unregistered entities remain quarantined.
      if (this.env.NEON_DATABASE_URL && !d1QuotaPaused) {
        try {
          const failoverDb = this.env.DB as unknown as D1FailoverDatabase;
          const replay = await replayPendingSportsJournal(this.env.NEON_DATABASE_URL, failoverDb, 100);
          const currentState = await readFailoverState(failoverDb);
          const reconciliationCacheKey = "sports:database:reconciliation:v1";
          const cachedReconciliation = await this.env.CACHE.get(reconciliationCacheKey).catch(() => null);
          const reconciliationDecision = decideReconciliationCheck(replay, cachedReconciliation);
          if (reconciliationDecision.invalidateCache) await this.env.CACHE.delete(reconciliationCacheKey).catch(() => undefined);
          let reconciliationVerified = reconciliationDecision.verified;
          if (reconciliationDecision.shouldRun) {
            let quotaPaused = false;
            reconciliationVerified = await verifyBusinessReconciliation(this.env).catch(async error => {
              quotaPaused = await pauseD1ForDailyReadQuota(this.env, error);
              console.warn("Independent D1/Neon reconciliation check deferred", String(error));
              return false;
            });
            if (!quotaPaused) {
              await cachePut(this.env, reconciliationCacheKey, reconciliationVerified ? "1" : "0", {
                expirationTtl: reconciliationVerified ? 3600 : 900
              }).catch(() => undefined);
            }
          }
          const mode = nextDatabaseMode({current:currentState.mode,neonHealthy:true,pendingWrites:replay.pending,reconciliationVerified});
          await persistFailoverState(failoverDb,mode,true);
          if (replay.applied || replay.pending) console.log("Scheduled sports journal replay", {...replay,mode});
        } catch (replayError) {
          const quotaPaused = await pauseD1ForDailyReadQuota(this.env, replayError);
          if (quotaPaused) {
            console.warn("Scheduled sports journal replay paused until the D1 UTC quota reset");
          } else {
            if (isTransientDatabaseFailure(replayError)) {
              await persistFailoverState(this.env.DB as unknown as D1FailoverDatabase,"d1_fallback",false).catch(stateError=>console.warn("Could not persist D1 fallback state",String(stateError)));
            }
            console.warn("Scheduled sports journal replay deferred", String(replayError));
          }
        }
      }
      const retentionKey = "sports-scheduler:notification-retention:" + now.toISOString().slice(0, 13);
      if (now.getUTCMinutes() === 0 && !(await isD1DailyQuotaPaused(this.env)) && !(await this.env.CACHE.get(retentionKey))) {
        await expireSportNotifications(this.env);
        await cachePut(this.env, retentionKey, "1", { expirationTtl: 2 * 3600 });
      }
      const initialSyncKey = "sports-scheduler:initial-fixtures-v4";
      if (!kvQuotaPaused && !(await this.env.CACHE.get(initialSyncKey))) {
        await syncScheduledFixtures(this.env);
        await cachePut(this.env, initialSyncKey, "1", { expirationTtl: 7 * 86400 });
      }
      const nativeBootstrapKey = "m-sports:training:native-v7";
      const expandedHistoryBootstrapKey = "m-sports:training:openfootball-v3-bootstrap";
      const dedicatedModelsBootstrapKey = "m-sports:training:dedicated-models-neon-history-v3-bootstrap";
      const dedicatedModelsRetryKey = "m-sports:training:dedicated-models-neon-history-v3-retry";
      // One-time historical bootstrap for older deployments.
      if (!kvQuotaPaused && (!(await this.env.CACHE.get(nativeBootstrapKey)) || !(await this.env.CACHE.get(expandedHistoryBootstrapKey)))) {
        await runMSportsTraining(this.env, undefined, Boolean(this.env.NEON_DATABASE_URL));
        await cachePut(this.env, nativeBootstrapKey, "1", { expirationTtl: 365 * 86400 });
        await cachePut(this.env, expandedHistoryBootstrapKey, "1", { expirationTtl: 365 * 86400 });
      }
      // The dedicated sport profiles change Elo calibration. Rebuild the ratings
      // once from the complete local archive so production never mixes old and new
      // rating scales. Retry after a cooldown if the training archive is temporarily
      // unavailable; never erase the previous ratings on an unsuccessful run.
      if (!kvQuotaPaused && !(await this.env.CACHE.get(dedicatedModelsBootstrapKey)) && !(await this.env.CACHE.get(dedicatedModelsRetryKey))) {
        await runMSportsTraining(this.env, undefined, false);
        const latestTraining = this.env.NEON_DATABASE_URL
          ? await getLatestNeonTrainingRun(this.env.NEON_DATABASE_URL)
          : await this.env.DB.prepare("SELECT status FROM m_sports_training_runs ORDER BY started_at DESC LIMIT 1").first<{status:string}>();
        if (latestTraining?.status === "completed" || latestTraining?.status === "provisional") {
          await cachePut(this.env, dedicatedModelsBootstrapKey, "1", { expirationTtl: 365 * 86400 });
        } else {
          await cachePut(this.env, dedicatedModelsRetryKey, "1", { expirationTtl: 6 * 3600 });
        }
      }
      const minute = now.getUTCMinutes();

      if (!kvQuotaPaused && minute % 5 === 0) await syncLiveEvents(this.env);
      else if (!kvQuotaPaused && minute % 5 === 1) await syncScheduledFixtures(this.env);
      else if (!kvQuotaPaused && minute === 16) await syncNewsEvents(this.env);
      else if (minute === 6 && now.getUTCHours() % 3 === 0) {
        // Train one sport every three hours. The eight dedicated profiles are
        // each refreshed once per day, cutting repeated full-history D1 scans
        // by about 3x while retaining a daily learning cycle.
        const sport = trainingSports[Math.floor(now.getUTCHours() / 3) % trainingSports.length];
        const dayKey = now.toISOString().slice(0, 10);
        const learningKey = "m-sports:training:daily:" + dayKey + ":" + sport;
        if (!(await this.env.CACHE.get(learningKey))) {
          await runMSportsTraining(this.env, sport);
          await cachePut(this.env, learningKey, "1", { expirationTtl: 36 * 3600 });
        }
        if (now.getUTCHours() === 6) await generateDailyAnalyses(this.env);
      }

      // Reconcile completed match results independently of page visits. The
      // scheduler runs every minute; a durable timestamp bounds Neon work to
      // one reconciliation cycle every ten minutes, even across Worker restarts.
      const predictionReconcileKey = "m-sports:prediction-results:last-reconcile";
      const lastPredictionReconcile = Number(await this.ctx.storage.get<number>(predictionReconcileKey) ?? 0);
      if (this.env.NEON_DATABASE_URL && now.getTime() - lastPredictionReconcile >= 10 * 60 * 1000) {
        try {
          const reconciled = await reconcileNeonAiPredictionHistory(
            this.env.NEON_DATABASE_URL, "all", now.toISOString()
          );
          let feedbackSports = 0;
          if (reconciled > 0) {
            for (const sport of Object.keys(SPORT_MODEL_REGISTRY)) {
              try {
                await settleNeonPredictionFeedback(this.env.NEON_DATABASE_URL, sport);
                feedbackSports += 1;
              } catch (feedbackError) {
                console.warn("Scheduled M Sports prediction feedback deferred", sport, String(feedbackError).slice(0, 350));
              }
            }
          }
          await this.ctx.storage.put(predictionReconcileKey, now.getTime());
          await this.env.CACHE.delete("ai-predictions:v3:history:all").catch(() => undefined);
          for (const sport of Object.keys(SPORT_MODEL_REGISTRY)) {
            await this.env.CACHE.delete("ai-predictions:v3:history:" + sport).catch(() => undefined);
            await this.env.CACHE.delete("m-sports:insights:v2:" + sport).catch(() => undefined);
          }
          await this.env.CACHE.delete("m-sports:insights:v2:all").catch(() => undefined);
          console.log("Scheduled M Sports prediction bilan reconciliation", { reconciled, feedbackSports });
        } catch (reconcileError) {
          console.warn("Scheduled M Sports result reconciliation will retry", String(reconcileError).slice(0, 500));
        }
      }
    } catch (error) {
      if (await pauseD1ForDailyReadQuota(this.env, error)) {
        const resumeAt = Math.max(d1DailyQuotaPausedUntilMemory, nextUtcMidnightWithBuffer(new Date()));
        await this.ctx.storage.put("d1-daily-read-limit-paused-until", resumeAt);
        console.warn("D1-backed work paused until UTC quota reset; Neon scheduler tasks remain active.");
      } else {
        console.error("Myteck Sport scheduler alarm failed", error);
      }
    } finally {
      const storedD1Pause = Number(await this.ctx.storage.get<number>("d1-daily-read-limit-paused-until") ?? 0);
      const cachedD1Pause = Number(await this.env.CACHE.get(D1_DAILY_QUOTA_PAUSE_KEY).catch(() => "0") || "0");
      const storedKvPause = Number(await this.ctx.storage.get<number>(KV_DAILY_QUOTA_PAUSE_STORAGE_KEY) ?? 0);
      const d1PausedUntil = Math.max(storedD1Pause, cachedD1Pause, d1DailyQuotaPausedUntilMemory);
      const kvPausedUntil = Math.max(storedKvPause, kvDailyWritePausedUntilMemory);
      if (d1PausedUntil > Date.now()) await this.ctx.storage.put("d1-daily-read-limit-paused-until", d1PausedUntil);
      if (kvPausedUntil > Date.now()) await this.ctx.storage.put(KV_DAILY_QUOTA_PAUSE_STORAGE_KEY, kvPausedUntil);
      // Keep one-minute alarms running; only D1-dependent work is gated above.
      await this.ctx.storage.setAlarm(Math.floor(Date.now() / 60000 + 1) * 60000);
    }
  }
}
