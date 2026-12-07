interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  DB: D1Database;
  CACHE: KVNamespace;
}
const SPORTS = new Set(["football", "basketball", "cricket", "tennis"]);
const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/api/health") {
      return Response.json({ status: "ok", app: "MYTECK SPORT", services: { database: Boolean(env.DB), cache: Boolean(env.CACHE) }, offline: "IndexedDB 48h on device" }, { headers: JSON_HEADERS });
    }
    if (url.pathname === "/api/matches") {
      const sport = (url.searchParams.get("sport") || "football").toLowerCase();
      if (!SPORTS.has(sport)) return Response.json({ error: "Sport non pris en charge." }, { status: 400, headers: JSON_HEADERS });
      const cacheKey = "sportscore:matches:" + sport;
      try {
        const cached = await env.CACHE.get(cacheKey);
        if (cached) return new Response(cached, { headers: { ...JSON_HEADERS, "X-Data-Source": "kv-cache" } });
      } catch { /* provider fallback remains available */ }
      try {
        const upstream = await fetch("https://sportscore.com/api/widget/matches/?sport=" + sport + "&limit=50&src=myteck-sport", { headers: { Accept: "application/json" }, cf: { cacheTtl: 60, cacheEverything: true } });
        if (!upstream.ok) throw new Error("SportScore HTTP " + upstream.status);
        const payload = await upstream.json() as Record<string, unknown>;
        const responseBody = JSON.stringify({ ...payload, sport, provider: "SportScore", fetchedAt: new Date().toISOString(), attribution: "Powered by SportScore", stale: false });
        try { await env.CACHE.put(cacheKey, responseBody, { expirationTtl: 60 }); } catch { /* cache is optional */ }
        return new Response(responseBody, { headers: { ...JSON_HEADERS, "X-Data-Source": "SportScore" } });
      } catch (error) {
        return Response.json({ error: "Les données sportives sont momentanément indisponibles.", detail: error instanceof Error ? error.message : "Erreur fournisseur", sport }, { status: 502, headers: JSON_HEADERS });
      }
    }
    return env.ASSETS.fetch(request);
  }
};