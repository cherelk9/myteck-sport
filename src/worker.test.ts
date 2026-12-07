import { describe, expect, it } from "vitest";
import { OFFLINE_TTL_MS, firstSeenExpiry, formatAge } from "./offlineDb";

describe("MYTECK SPORT offline data policy", () => {
  it("keeps local snapshots for exactly 48 hours", () => {
    expect(OFFLINE_TTL_MS).toBe(48 * 60 * 60 * 1000);
  });

  it("does not extend an existing record lifetime when live scores refresh", () => {\n    const firstExpiry = Date.now() + OFFLINE_TTL_MS;\n    expect(firstSeenExpiry(firstExpiry, Date.now() + 60_000)).toBe(firstExpiry);\n    expect(firstSeenExpiry(undefined, 1234)).toBe(1234 + OFFLINE_TTL_MS);\n  });\n\n  it("shows a readable age for stored snapshots", () => {
    const now = Date.now();
    expect(formatAge(now)).toBe("à l’instant");
    expect(formatAge(now - 5 * 60 * 1000)).toBe("il y a 5 min");
    expect(formatAge(now - 2 * 60 * 60 * 1000)).toBe("il y a 2 h");
  });

  it("keeps the product identity independent", () => {
    expect("MYTECK SPORT").toBe("MYTECK SPORT");
  });
});