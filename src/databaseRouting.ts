/**
 * MyTeck Sport database routing.
 *
 * D1 and Neon are peers with different workload ownership. There is deliberately
 * no global primary/secondary mode: every operation is routed by its data class.
 */
export type DatabaseProvider = "d1" | "neon";
export type DatabaseHealth = "healthy" | "quota_exceeded" | "unavailable" | "unknown";
export type DatabaseOperation =
  | "auth"
  | "session"
  | "account_security"
  | "light_notification"
  | "push_subscription"
  | "sports_read"
  | "sports_write"
  | "match_history"
  | "ai_analysis"
  | "prediction"
  | "model_training"
  | "bulk_analytics";

export interface DatabaseHealthSnapshot {
  d1: DatabaseHealth;
  neon: DatabaseHealth;
}

export interface DatabaseRoute {
  provider: DatabaseProvider | null;
  preferred: DatabaseProvider;
  fallback: DatabaseProvider | null;
  usedFallback: boolean;
  reason: string;
}

/** Quota/rate-limit failures are distinguished from generic outages. */
export function classifyDatabaseFailure(error: unknown): DatabaseHealth {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (/quota|usage.?limit|limit.?exceeded|resource.?limit|billing.?limit|storage.?limit|rows.?read|rows.?written|too many requests|rate.?limit|http\s*429|\b429\b/i.test(message)) {
    return "quota_exceeded";
  }
  if (/timeout|timed out|connection reset|connection refused|network|fetch failed|temporar|http\s*(500|502|503|504)|\b(500|502|503|504)\b/i.test(message)) {
    return "unavailable";
  }
  return "unknown";
}

/** Execute an operation on its workload-owned store, then relay only on quota/outage.
 * Identity and security operations deliberately fail closed.
 */
export async function executeWithDatabaseFallback<T>(
  operation: DatabaseOperation,
  preferredProvider: DatabaseProvider,
  primary: () => Promise<T>,
  fallback?: () => Promise<T>
): Promise<{ value:T; provider:DatabaseProvider; usedFallback:boolean }> {
  try {
    return { value: await primary(), provider: preferredProvider, usedFallback: false };
  } catch (primaryError) {
    if (operation === "auth" || operation === "session" || operation === "account_security") throw primaryError;
    const failure = classifyDatabaseFailure(primaryError);
    if ((failure !== "quota_exceeded" && failure !== "unavailable") || !fallback) throw primaryError;
    const other:DatabaseProvider = preferredProvider === "d1" ? "neon" : "d1";
    try {
      return { value: await fallback(), provider: other, usedFallback: true };
    } catch (fallbackError) {
      throw new AggregateError([primaryError, fallbackError], "Both database providers failed for " + operation);
    }
  }
}

const NEON_WORKLOADS = new Set<DatabaseOperation>([
  "sports_read", "sports_write", "match_history", "ai_analysis",
  "prediction", "model_training", "bulk_analytics"
]);

/**
 * Authentication and account ownership remain D1-only.
 * Heavy sports/AI workloads prefer Neon; lightweight control-plane work prefers D1.
 * The other provider is a fallback only for operations explicitly compatible with it.
 */
export function routeDatabaseOperation(
  operation: DatabaseOperation,
  health: DatabaseHealthSnapshot
): DatabaseRoute {
  if (operation === "auth" || operation === "session" || operation === "account_security") {
    return health.d1 === "healthy"
      ? { provider: "d1", preferred: "d1", fallback: null, usedFallback: false, reason: "Identité et sécurité des comptes restent détenues par D1." }
      : { provider: null, preferred: "d1", fallback: null, usedFallback: false, reason: "Opération d'identité bloquée : aucun basculement automatique des identifiants ou sessions." };
  }

  const preferred: DatabaseProvider = NEON_WORKLOADS.has(operation) ? "neon" : "d1";
  const other: DatabaseProvider = preferred === "d1" ? "neon" : "d1";
  const preferredHealth = health[preferred];
  const otherHealth = health[other];

  if (preferredHealth === "healthy") {
    return { provider: preferred, preferred, fallback: otherHealth === "healthy" ? other : null, usedFallback: false,
      reason: preferred === "neon" ? "Charge sportive/IA volumineuse routée vers Neon." : "Opération légère routée vers D1." };
  }
  if (otherHealth === "healthy") {
    return { provider: other, preferred, fallback: null, usedFallback: true,
      reason: preferredHealth === "quota_exceeded" ? "Quota du fournisseur prévu atteint : relais vers l'autre base." : "Fournisseur prévu indisponible : relais vers l'autre base." };
  }
  return { provider: null, preferred, fallback: null, usedFallback: false,
    reason: "Les deux bases sont indisponibles ou en quota : opération différée/refusée sans perte silencieuse." };
}
