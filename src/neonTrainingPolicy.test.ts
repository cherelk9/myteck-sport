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


import { decodeNeonModelStateValue } from "./neonSportsLearning";

describe("Neon model-state scalar decoding", () => {
  it("decodes JSON-encoded strings written by the Python trainer", () => {
    expect(decodeNeonModelStateValue('"m-football 2.0.0"')).toBe("m-football 2.0.0");
    expect(decodeNeonModelStateValue('"completed"')).toBe("completed");
    expect(decodeNeonModelStateValue('"2026-12-16T14:10:34.179064+00:00"')).toBe("2026-12-16T14:10:34.179064+00:00");
  });

  it("preserves ordinary strings and JSON objects used for structured metrics", () => {
    expect(decodeNeonModelStateValue("m-basketball 1.2.0")).toBe("m-basketball 1.2.0");
    expect(decodeNeonModelStateValue('{"football":{"sampleCount":23112}}')).toBe('{"football":{"sampleCount":23112}}');
    expect(decodeNeonModelStateValue("")).toBe("");
  });
});
