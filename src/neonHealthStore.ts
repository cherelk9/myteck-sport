import { neon } from "@neondatabase/serverless";

export type NeonHealthCounts = {
  sports: number;
  fixtures: number;
  competitions: number;
  teams: number;
};

/** Read-only operational counts from Neon; never falls back to D1. */
export async function getNeonHealthCounts(databaseUrl: string, now = new Date()): Promise<NeonHealthCounts> {
  if (!databaseUrl) throw new Error("NEON_DATABASE_URL is required");
  const sql = neon(databaseUrl);
  const cutoff = new Date(now.getTime() - 48 * 60 * 60 * 1000).toISOString();
  const [sports, fixtures, competitions, teams] = await Promise.all([
    sql`SELECT COUNT(*)::integer AS count FROM sports WHERE is_active = 1`,
    sql`SELECT COUNT(*)::integer AS count FROM fixtures WHERE starts_at >= ${cutoff}`,
    sql`SELECT COUNT(*)::integer AS count FROM competitions`,
    sql`SELECT COUNT(*)::integer AS count FROM teams`
  ]);
  return {
    sports: Number(sports[0]?.count ?? 0),
    fixtures: Number(fixtures[0]?.count ?? 0),
    competitions: Number(competitions[0]?.count ?? 0),
    teams: Number(teams[0]?.count ?? 0)
  };
}