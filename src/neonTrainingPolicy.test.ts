import { describe, expect, it } from "vitest";
import { getOpenFootballCacheTtls, requireNeonTrainingDatabase } from "./neonTrainingPolicy";

describe("Neon-only M Sports training policy", () => {
  it("requires Neon and never silently accepts a missing training database", () => {
    expect(requireNeonTrainingDatabase("postgres://neon")).toBe("postgres://neon");
    expect(() => requireNeonTrainingDatabase(undefined)).toThrow(/never falls back to D1/);
    expect(() => requireNeonTrainingDatabase("   ")).toThrow(/never falls back to D1/);
  });

  it("refreshes the active football season every six hours", () => {
    expect(getOpenFootballCacheTtls("2026-27", "2026-27")).toEqual({
      dataTtlSeconds: 21600,
      markerTtlSeconds: 21600
    });
  });

  it("keeps archived seasons cached longer without freezing the current season", () => {
    expect(getOpenFootballCacheTtls("2025-26", "2026-27")).toEqual({
      dataTtlSeconds: 15552000,
      markerTtlSeconds: 31536000
    });
  });
});
