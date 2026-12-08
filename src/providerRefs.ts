const PUBLIC_PROVIDER_REFS: Record<string, string> = {
  "API-SPORTS": "source-a",
  "API-FOOTBALL": "source-a",
  "ESPN": "source-b",
  "SPORTSCORE": "source-c",
  "THESPORTSDB": "source-d",
  "CLOUDFLARE D1": "source-e"
};

const INTERNAL_PROVIDER_REFS: Record<string, string> = {
  "source-a": "API-SPORTS",
  "source-b": "ESPN",
  "source-c": "SportScore",
  "source-d": "TheSportsDB",
  "source-e": "Cloudflare D1"
};

export function publicProviderRef(provider: unknown): string {
  const value = String(provider ?? "").trim().toUpperCase();
  const match = Object.keys(PUBLIC_PROVIDER_REFS).find(name => value.includes(name));
  return match ? PUBLIC_PROVIDER_REFS[match] : "";
}

export function internalProviderRef(reference: string): string {
  return INTERNAL_PROVIDER_REFS[reference.trim().toLowerCase()] ?? "";
}
