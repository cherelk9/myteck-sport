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
      return Response.json({
        status: "ok",
        app: "MYTECK SPORT",
        services: { database: Boolean(env.DB), cache: Boolean(env.CACHE) },
        offline: "IndexedDB 48h on device"
      }, { headers: JSON_HEADERS });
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
            const endpoint = "https://www.thesportsdb.com/api/v1/json/123/eventsday.php?d=" + date + "&s=" + encodeURIComponent(SPORTS[sport]);
            const upstream = await fetch(endpoint, { headers: { Accept: "application/json" } });
            if (!upstream.ok) throw new Error("TheSportsDB HTTP " + upstream.status);
            const payload = await upstream.json() as { events?: unknown[] | null };
            dayEvents = Array.isArray(payload.events) ? payload.events : [];
            scheduleSource = "TheSportsDB";
            await env.CACHE.put(scheduleCacheKey, JSON.stringify({ events: dayEvents }), { expirationTtl: 86400 }).catch(() => undefined);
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