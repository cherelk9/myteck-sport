import { buildPushPayload, type PushSubscription, type VapidKeys } from "@block65/webcrypto-web-push";

interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  DB: D1Database;
  CACHE: KVNamespace;
  AI: { run(model: string, input: Record<string, unknown>): Promise<unknown> };
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
}

const SPORTS: Record<string, string> = {
  football: "Soccer", basketball: "Basketball", cricket: "Cricket", tennis: "Tennis",
  rugby: "Rugby", volleyball: "Volleyball", handball: "Handball", baseball: "Baseball",
  motorsport: "Motorsport", boxing: "Fighting", mma: "Fighting", cycling: "Cycling",
  athletics: "Athletics", swimming: "Swimming", golf: "Golf", hockey: "Ice Hockey",
  "table-tennis": "Table Tennis", badminton: "Badminton", esports: "Esports", ski: "Winter Sports"
};
const LIVE_SPORTS = new Set(["football", "basketball", "cricket", "tennis"]);
// TheSportsDB's free V1 tier allows 30 requests/minute; Schedule Day returns at most
// three events per request. We therefore sync all mapped sports once daily, not every minute.
const DAILY_SCHEDULE_SPORTS = new Set(Object.keys(SPORTS));
const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store"
};

type SportEvent = Record<string, unknown>;
type PushBody = { title: string; body: string; url: string; tag: string; icon: string };

function eventText(event: SportEvent, keys: string[], fallback = ""): string {
  for (const key of keys) {
    const value = event[key];
    if (typeof value === "string" || typeof value === "number") return String(value);
  }
  return fallback;
}
function eventSnapshot(event: SportEvent) {
  const home = eventText(event, ["strHomeTeam", "home_team", "homeTeam", "team1"], "Équipe à confirmer");
  const away = eventText(event, ["strAwayTeam", "away_team", "awayTeam", "team2"], "Équipe à confirmer");
  const homeRaw = eventText(event, ["intHomeScore", "home_score", "homeScore", "score_home"]);
  const awayRaw = eventText(event, ["intAwayScore", "away_score", "awayScore", "score_away"]);
  const status = eventText(event, ["strStatus", "status", "state", "status_short"], "Programmé");
  const id = eventText(event, ["idEvent", "id", "eventId", "fixture_id"], [home, away, eventText(event, ["dateEvent", "date"], "")].join(":"));
  return { id, home, away, homeScore: homeRaw, awayScore: awayRaw, status, score: homeRaw !== "" || awayRaw !== "" ? (homeRaw || "0") + "–" + (awayRaw || "0") : "" };
}
function isLiveStatus(status: string) {
  return /live|in progress|1st half|2nd half|first half|second half|quarter|period|en cours|mi-temps|playing/i.test(status);
}
function isFinishedStatus(status: string) {
  return /finished|complete|full.?time|after.?extra|final|terminé|match.?ended|ended/i.test(status);
}
async function sendSportsPush(env: Env, body: PushBody) {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY || !env.VAPID_SUBJECT) return;
  const rows = await env.DB.prepare("SELECT id, endpoint, subscription_json FROM sports_push_subscriptions").all<{id:string;endpoint:string;subscription_json:string}>();
  const vapid: VapidKeys = { subject: env.VAPID_SUBJECT, publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY };
  const data = JSON.stringify(body);
  await Promise.all((rows.results ?? []).map(async (row) => {
    try {
      const subscription = JSON.parse(row.subscription_json) as PushSubscription;
      const payload = await buildPushPayload({ data, options: { ttl: 3600, urgency: "high" } }, subscription, vapid);
      const response = await fetch(row.endpoint, payload);
      if (response.status === 404 || response.status === 410) {
        await env.DB.prepare("DELETE FROM sports_push_subscriptions WHERE id=?").bind(row.id).run();
      }
    } catch { /* A stale device must not block notifications to other devices. */ }
  }));
}
async function publishSportsNotification(env: Env, input: {
  key: string; type: string; title: string; body: string; href: string; sport?: string;
}) {
  const id = crypto.randomUUID();
  const result = await env.DB.prepare(
    "INSERT OR IGNORE INTO sports_notifications (id,event_key,notification_type,title,body,href,sport) VALUES (?,?,?,?,?,?,?)"
  ).bind(id, input.key, input.type, input.title, input.body, input.href, input.sport ?? null).run();
  if ((result.meta?.changes ?? 0) > 0) {
    await sendSportsPush(env, { title: input.title, body: input.body, url: input.href, tag: input.key, icon: "/icons/icon-192.svg" });
  }
}
async function observeSportEvent(env: Env, sport: string, event: SportEvent, source: string, date: string) {
  const current = eventSnapshot(event);
  if (!current.id || !current.home || !current.away) return;
  const key = "sports:event:" + sport + ":" + current.id;
  const raw = await env.CACHE.get(key);
  const previous = raw ? JSON.parse(raw) as ReturnType<typeof eventSnapshot> : null;
  const href = "/?sport=" + encodeURIComponent(sport) + "#scores";
  const eventDate = eventText(event, ["dateEvent", "date", "start_time"], date).slice(0, 10);
  if (!previous && eventDate >= date && !isFinishedStatus(current.status)) {
    await publishSportsNotification(env, {
      key: "fixture:new:" + sport + ":" + current.id, type: "new_match",
      title: "Nouveau rendez-vous sportif",
      body: current.home + " – " + current.away + " · " + sport.toUpperCase(),
      href, sport
    });
  }
  if (previous && !isLiveStatus(previous.status) && isLiveStatus(current.status)) {
    await publishSportsNotification(env, {
      key: "fixture:start:" + sport + ":" + current.id, type: "match_start",
      title: "🔴 Le match commence",
      body: current.home + " – " + current.away + " vient de commencer.",
      href, sport
    });
  }
  if (previous && current.score && previous.score && current.score !== previous.score) {
    const homeNow = Number(current.homeScore), homeBefore = Number(previous.homeScore);
    const awayNow = Number(current.awayScore), awayBefore = Number(previous.awayScore);
    const scorer = Number.isFinite(homeNow) && homeNow > homeBefore ? current.home
      : Number.isFinite(awayNow) && awayNow > awayBefore ? current.away : "Une équipe";
    await publishSportsNotification(env, {
      key: "fixture:score:" + sport + ":" + current.id + ":" + current.score,
      type: "goal", title: "⚽ BUT ! " + scorer + " marque",
      body: current.home + " " + current.score + " " + current.away,
      href, sport
    });
  }
  if (previous && !isFinishedStatus(previous.status) && isFinishedStatus(current.status)) {
    await publishSportsNotification(env, {
      key: "fixture:end:" + sport + ":" + current.id, type: "match_end",
      title: "Fin du match",
      body: current.home + " " + (current.score || "–") + " " + current.away,
      href, sport
    });
  }
  await env.CACHE.put(key, JSON.stringify(current), { expirationTtl: 4 * 86400 });
}
async function syncSports(env: Env) {
  const now = new Date();
  const date = now.toISOString().slice(0, 10);
  const dailyKey = "sports:daily-schedule:" + date;
  if (!await env.CACHE.get(dailyKey)) {
    await Promise.all([...DAILY_SCHEDULE_SPORTS].map(async (sport) => {
      try {
        const endpoint = "https://www.thesportsdb.com/api/v1/json/123/eventsday.php?d=" + date + "&s=" + encodeURIComponent(SPORTS[sport]);
        const response = await fetch(endpoint, { headers: { Accept: "application/json" } });
        if (!response.ok) return;
        const payload = await response.json() as { events?: SportEvent[] | null };
        for (const event of (payload.events ?? []).slice(0, 3)) await observeSportEvent(env, sport, event, "TheSportsDB", date);
      } catch { /* Continue syncing other sports if one provider request fails. */ }
    }));
    await env.CACHE.put(dailyKey, "1", { expirationTtl: 86400 });
  }
  await Promise.all([...LIVE_SPORTS].map(async (sport) => {
    try {
      const endpoint = "https://sportscore.com/api/widget/matches/?sport=" + sport + "&limit=50&src=myteck-sport";
      const response = await fetch(endpoint, { headers: { Accept: "application/json" } });
      if (!response.ok) return;
      const payload = await response.json() as { matches?: SportEvent[] };
      for (const event of (payload.matches ?? []).slice(0, 50)) await observeSportEvent(env, sport, event, "SportScore", date);
    } catch { /* Keep the scheduled task resilient to provider outages. */ }
  }));
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api/notifications" && request.method === "GET") {
      const rows = await env.DB.prepare("SELECT id,notification_type AS type,title,body,href,sport,created_at,read_at FROM sports_notifications ORDER BY created_at DESC LIMIT 60").all();
      return Response.json({ notifications: rows.results ?? [] }, { headers: JSON_HEADERS });
    }
    if (url.pathname === "/api/notifications" && request.method === "PATCH") {
      const body = await request.json() as { id?: string; all?: boolean };
      if (body.all) await env.DB.prepare("UPDATE sports_notifications SET read_at=CURRENT_TIMESTAMP WHERE read_at IS NULL").run();
      else if (body.id) await env.DB.prepare("UPDATE sports_notifications SET read_at=CURRENT_TIMESTAMP WHERE id=?").bind(body.id).run();
      else return Response.json({ error: "Notification manquante." }, { status: 400, headers: JSON_HEADERS });
      return Response.json({ updated: true }, { headers: JSON_HEADERS });
    }
    if (url.pathname === "/api/push/public-key" && request.method === "GET") {
      const enabled = Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY && env.VAPID_SUBJECT);
      return Response.json({ enabled, publicKey: enabled ? env.VAPID_PUBLIC_KEY : "" }, { headers: JSON_HEADERS });
    }
    if (url.pathname === "/api/push/subscribe" && request.method === "POST") {
      const body = await request.json() as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
      if (!body.endpoint?.startsWith("https://") || !body.keys?.p256dh || !body.keys?.auth) {
        return Response.json({ error: "Abonnement Push invalide." }, { status: 400, headers: JSON_HEADERS });
      }
      const id = crypto.randomUUID();
      await env.DB.prepare("INSERT INTO sports_push_subscriptions (id,endpoint,subscription_json) VALUES (?,?,?) ON CONFLICT(endpoint) DO UPDATE SET subscription_json=excluded.subscription_json,updated_at=CURRENT_TIMESTAMP")
        .bind(id, body.endpoint, JSON.stringify(body)).run();
      return Response.json({ subscribed: true }, { headers: JSON_HEADERS });
    }
    if (url.pathname === "/api/push/subscribe" && request.method === "DELETE") {
      const body = await request.json() as { endpoint?: string };
      if (!body.endpoint) return Response.json({ error: "Abonnement manquant." }, { status: 400, headers: JSON_HEADERS });
      await env.DB.prepare("DELETE FROM sports_push_subscriptions WHERE endpoint=?").bind(body.endpoint).run();
      return Response.json({ unsubscribed: true }, { headers: JSON_HEADERS });
    }

    if (url.pathname === "/api/health") {
      try {
        const count = await env.DB.prepare("SELECT COUNT(*) AS count FROM sports WHERE is_active = 1").first<{ count: number }>();
        return Response.json({
          status: "ok",
          app: "MYTECK SPORT",
          services: { database: "connected", cache: Boolean(env.CACHE) },
          sportsCatalog: count?.count ?? 0,
          offline: "IndexedDB with per-record 48h retention"
        }, { headers: JSON_HEADERS });
      } catch {
        return Response.json({ status: "degraded", app: "MYTECK SPORT", services: { database: "unavailable" } }, { status: 503, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/api/sports") {
      try {
        const result = await env.DB.prepare("SELECT id, name, slug FROM sports WHERE is_active = 1 ORDER BY name").all();
        return Response.json({ sports: result.results ?? [] }, { headers: JSON_HEADERS });
      } catch {
        return Response.json({ error: "Le catalogue sportif est momentanément indisponible." }, { status: 503, headers: JSON_HEADERS });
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
        if (!env.AI) return Response.json({ error: "Le service IA n'est pas encore activé sur ce Worker." }, { status: 503, headers: JSON_HEADERS });
        const usageDay = new Date().toISOString().slice(0, 10);
        const reservation = await env.DB.prepare(
          "INSERT INTO ai_daily_usage (usage_day, request_count) VALUES (?, 1) ON CONFLICT(usage_day) DO UPDATE SET request_count = request_count + 1, updated_at = CURRENT_TIMESTAMP WHERE request_count < 5 RETURNING request_count"
        ).bind(usageDay).first<{ request_count: number }>();
        if (!reservation) {
          return Response.json({ error: "Le quota gratuit de M SPORT pour aujourd'hui est atteint. Réessaie demain." }, { status: 429, headers: JSON_HEADERS });
        }
        const result = await env.AI.run("@cf/zai-org/glm-4.7-flash", {
          messages: [
            {
              role: "system",
              content: "Tu es M SPORT, analyste sportif multisport. Étudie les formes récentes et les statistiques réellement fournies. Pour une rencontre future, donne un pronostic indicatif et les scénarios de résultat potentiels. N'invente jamais blessures, compositions, statistiques, confrontations, cotes, résultats ou probabilités. Ne donne des pourcentages que si au moins trois résultats récents sont disponibles pour chaque adversaire ; précise qu'ils sont indicatifs et non calibrés. Pour le football et le rugby, considère le nul si pertinent ; pour les sports sans nul, compare les deux adversaires. Si les données sont insuffisantes, refuse le pronostic chiffré et explique les données manquantes. Distingue faits, estimation et inconnues. Aucun conseil de pari ni certitude. Réponds en français avec : Rencontre et contexte, Données étudiées, Pronostic et scénarios possibles (ou insuffisance), Fiabilité des données, Limites."
            },
            {
              role: "user",
              content: "Produis une étude multisport et un pronostic prudent pour cette rencontre à partir des seules informations disponibles : " + JSON.stringify(matchData)
            }
          ],
          max_tokens: 300,
          temperature: 0.2
        });
        const response = result as { response?: string; choices?: Array<{ message?: { content?: string } }> };
        const answer = response.choices?.[0]?.message?.content ?? response.response ?? "";
        if (!answer) throw new Error("Réponse IA vide");
        return Response.json({ answer, model: "@cf/zai-org/glm-4.7-flash", quota: { dailyLimit: 5, used: reservation.request_count } }, { headers: JSON_HEADERS });
      } catch {
        return Response.json({ error: "M SPORT ne peut pas répondre pour le moment. Le quota réservé n'est pas remboursé automatiquement en cas d'échec." }, { status: 503, headers: JSON_HEADERS });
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
      if (!LIVE_SPORTS.has(sport)) {
        return Response.json({ error: "Cette source détaillée ne couvre pas encore cette discipline." }, { status: 400, headers: JSON_HEADERS });
      }
      if (!/^[a-z0-9-]{2,80}$/.test(identifier)) {
        return Response.json({ error: "Identifiant de compétition, équipe, joueur ou match invalide." }, { status: 400, headers: JSON_HEADERS });
      }
      const stat = url.searchParams.get("stat") === "assists" ? "assists" : "goals";
      const requestedLimit = Number(url.searchParams.get("limit") || 20);
      const limit = Number.isFinite(requestedLimit) ? Math.min(50, Math.max(1, Math.floor(requestedLimit))) : 20;
      const cacheKey = "sportscore:" + detail.endpoint + ":" + sport + ":" + identifier + (detail.endpoint === "topscorers" ? ":" + stat + ":" + limit : detail.endpoint === "team" ? ":" + limit : "");
      try {
        const cached = await env.CACHE.get(cacheKey);
        if (cached) return new Response(cached, { headers: JSON_HEADERS });
        const upstreamUrl = new URL("https://sportscore.com/api/widget/" + detail.endpoint + "/");
        upstreamUrl.searchParams.set("sport", sport);
        upstreamUrl.searchParams.set(detail.needs, identifier);
        upstreamUrl.searchParams.set("src", "myteck-sport");
        if (detail.endpoint === "topscorers") {
          upstreamUrl.searchParams.set("stat", stat);
          upstreamUrl.searchParams.set("limit", String(limit));
        }
        if (detail.endpoint === "team") upstreamUrl.searchParams.set("limit", String(Math.min(30, limit)));
        const upstream = await fetch(upstreamUrl.toString(), { headers: { Accept: "application/json" } });
        if (!upstream.ok) throw new Error("SportScore HTTP " + upstream.status);
        const body = await upstream.text();
        await env.CACHE.put(cacheKey, body, { expirationTtl: detail.cacheSeconds }).catch(() => undefined);
        return new Response(body, { headers: JSON_HEADERS });
      } catch {
        return Response.json({ error: "Les données détaillées sont momentanément indisponibles." }, { status: 502, headers: JSON_HEADERS });
      }
    }

    if (url.pathname === "/api/matches") {
      const sport = (url.searchParams.get("sport") || "football").toLowerCase();
      const date = url.searchParams.get("date") || new Date().toISOString().slice(0, 10);

      if (!SPORTS[sport]) {
        return Response.json({ error: "Sport non pris en charge." }, { status: 400, headers: JSON_HEADERS });
      }
      const parsedDate = new Date(date + "T00:00:00Z");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date) {
        return Response.json({ error: "Date invalide." }, { status: 400, headers: JSON_HEADERS });
      }

      const liveCacheKey = "sportscore:matches:" + sport;
      const scheduleCacheKey = "thesportsdb:day:" + sport + ":" + date;
      let liveMatches: unknown[] = [];
      let dayEvents: unknown[] = [];
      let liveSource = "aucun flux live configuré";
      let scheduleSource = "non inclus dans les 3 calendriers gratuits quotidiens";

      if (LIVE_SPORTS.has(sport)) {
        try {
          const cached = await env.CACHE.get(liveCacheKey);
          if (cached) {
            const parsed = JSON.parse(cached) as { matches?: unknown[] };
            liveMatches = Array.isArray(parsed.matches) ? parsed.matches : [];
            liveSource = "SportScore · cache";
          } else {
            const endpoint = "https://sportscore.com/api/widget/matches/?sport=" + sport + "&limit=50&src=myteck-sport";
            const upstream = await fetch(endpoint, { headers: { Accept: "application/json" } });
            if (!upstream.ok) throw new Error("SportScore HTTP " + upstream.status);
            const payload = await upstream.json() as { matches?: unknown[] };
            liveMatches = Array.isArray(payload.matches) ? payload.matches : [];
            liveSource = "SportScore";
            await env.CACHE.put(liveCacheKey, JSON.stringify({ matches: liveMatches }), { expirationTtl: 60 }).catch(() => undefined);
          }
        } catch {
          liveSource = "SportScore indisponible";
        }
      }

      if (DAILY_SCHEDULE_SPORTS.has(sport)) {
        try {
          const cached = await env.CACHE.get(scheduleCacheKey);
          if (cached) {
            const parsed = JSON.parse(cached) as { events?: unknown[] };
            dayEvents = Array.isArray(parsed.events) ? parsed.events : [];
            scheduleSource = "TheSportsDB · cache";
          } else {
            const usageDay = new Date().toISOString().slice(0, 10);
            const callKey = sport + ":" + date;
            const reservation = await env.DB.prepare(
              "INSERT OR IGNORE INTO provider_daily_usage (provider, usage_day, call_key) SELECT ?, ?, ? WHERE (SELECT COUNT(*) FROM provider_daily_usage WHERE provider = ? AND usage_day = ?) < 3"
            ).bind("thesportsdb", usageDay, callKey, "thesportsdb", usageDay).run();
            if ((reservation.meta?.changes ?? 0) < 1) {
              const racedCache = await env.CACHE.get(scheduleCacheKey);
              if (racedCache) {
                const parsed = JSON.parse(racedCache) as { events?: unknown[] };
                dayEvents = Array.isArray(parsed.events) ? parsed.events : [];
                scheduleSource = "TheSportsDB · cache";
              } else {
                scheduleSource = "quota gratuite quotidienne atteinte (3 appels)";
              }
            } else {
              const endpoint = "https://www.thesportsdb.com/api/v1/json/123/eventsday.php?d=" + date + "&s=" + encodeURIComponent(SPORTS[sport]);
              const upstream = await fetch(endpoint, { headers: { Accept: "application/json" } });
              if (!upstream.ok) throw new Error("TheSportsDB HTTP " + upstream.status);
              const payload = await upstream.json() as { events?: unknown[] | null };
              dayEvents = Array.isArray(payload.events) ? payload.events : [];
              scheduleSource = "TheSportsDB";
              await env.CACHE.put(scheduleCacheKey, JSON.stringify({ events: dayEvents }), { expirationTtl: 86400 }).catch(() => undefined);
            }
          }
        } catch {
          scheduleSource = "TheSportsDB indisponible";
        }
      }

      const provider = [
        LIVE_SPORTS.has(sport) ? "SportScore" : null,
        DAILY_SCHEDULE_SPORTS.has(sport) ? "TheSportsDB" : null
      ].filter(Boolean).join(" + ") || "Aucune source gratuite configurée";
      return Response.json({
        sport,
        date,
        matches: liveMatches,
        events: dayEvents,
        provider,
        sources: { live: liveSource, schedule: scheduleSource },
        notice: !liveMatches.length && !dayEvents.length
          ? "Aucune rencontre disponible depuis les sources gratuites pour cette discipline et cette journée."
          : undefined,
        fetchedAt: new Date().toISOString(),
        stale: false
      }, { headers: JSON_HEADERS });
    }

    return env.ASSETS.fetch(request);
  },
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(syncSports(env));
  }
};