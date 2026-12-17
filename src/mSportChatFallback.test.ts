import { describe, expect, it } from "vitest";
import { buildMSportChatFallback } from "./mSportChatFallback";

describe("M Sports local chat fallback", () => {
  it("returns the supplied local report without inventing predictions", () => {
    const result = buildMSportChatFallback("football", "Version 2.0.0 · 24 pronostics en attente.");
    expect(result.degraded).toBe(true);
    expect(result.model).toBe("M Sports · repli local");
    expect(result.answer).toContain("football");
    expect(result.answer).toContain("Version 2.0.0 · 24 pronostics en attente.");
    expect(result.answer).toContain("Je ne vais pas inventer");
  });

  it("gives a useful safe message when no local report is supplied", () => {
    const result = buildMSportChatFallback("basketball", "");
    expect(result.answer).toContain("basketball");
    expect(result.answer).toContain("restent consultables");
  });

  it("bounds the returned report context", () => {
    const result = buildMSportChatFallback("football", "x".repeat(4000));
    expect(result.answer.length).toBeLessThan(2700);
  });
});
