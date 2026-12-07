interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  DB: D1Database;
  CACHE: KVNamespace;
}

const SPORTS: Record<string, string> = {
  football: "Soccer",
  basketball: "Basketball",
  cricket: "Cricket",
  tennis: "Tennis",
  rugby: "Rugby",
  volleyball: "Volleyball",
  handball: "Handball",
  baseball: "Baseball",
  motorsport: "Motorsport"
};
const LIVE_SPORTS = new Set(["football", "basketball", "cricket", "tennis"]);
// TheSportsDB free Schedule Day endpoint allows only 3 calls per day.
// Restrict it to three priority sports and cache each daily result for 24h.
const DAILY_SCHEDULE_SPORTS = new Set(["football", "basketball", "rugby"]);
const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store"
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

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
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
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
  }
};