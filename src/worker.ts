interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  DB: D1Database;
  CACHE: KVNamespace;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return Response.json({
        status: "ok",
        app: "MYTECK SPORT",
        services: { database: Boolean(env.DB), cache: Boolean(env.CACHE) }
      }, { headers: { "Cache-Control": "no-store" } });
    }

    return env.ASSETS.fetch(request);
  }
};