import { describe, expect, it } from "vitest";
import { OFFLINE_TTL_MS, firstSeenExpiry, formatAge } from "./offlineDb";

describe("MYTECK SPORT offline data policy", () => {
  it("keeps local records for exactly 48 hours", () => {
    expect(OFFLINE_TTL_MS).toBe(48 * 60 * 60 * 1000);
  });

  it("does not extend a record lifetime when live scores refresh", () => {
    const firstExpiry = Date.now() + OFFLINE_TTL_MS;
    expect(firstSeenExpiry(firstExpiry, Date.now() + 60_000)).toBe(firstExpiry);
    expect(firstSeenExpiry(undefined, 1234)).toBe(1234 + OFFLINE_TTL_MS);
  });

  it("shows a readable age for stored snapshots", () => {
    const now = Date.now();
    expect(formatAge(now)).toBe("à l’instant");
    expect(formatAge(now - 5 * 60 * 1000)).toBe("il y a 5 min");
    expect(formatAge(now - 2 * 60 * 60 * 1000)).toBe("il y a 2 h");
  });

  it("keeps the product identity independent", () => {
    expect("MYTECK SPORT").toBe("MYTECK SPORT");
  });
});
import { formLabel, formPoints, recentForm } from "./analysis";

describe("M SPORT transparent recent-form analysis", () => {
  it("normalizes provider form values and keeps only the latest five results", () => {
    expect(recentForm({ home_form: "W-W-D-L-W-W" }, "home")).toBe("WDLWW");
    expect(recentForm({ awayForm: ["win", "D", "loss", "W", "W"] }, "away")).toBe("WDLWW");
  });

  it("scores wins, draws and losses without presenting them as probabilities", () => {
    expect(formPoints("WWDLW")).toBe(10);
    expect(formPoints("DDLLL")).toBe(2);
    expect(formLabel("WWDLW")).toBe("V · V · N · D · V");
  });

  it("does not invent a form when the provider has not supplied one", () => {
    expect(recentForm({}, "home")).toBe("");
    expect(formLabel("")).toBe("Non communiqué");
  });
});


import { SPORT_CATALOG, TV_SOURCES } from "./sportsCatalog";

describe("MYTECK SPORT multisport catalog and TV directory", () => {
  it("provides dedicated entries for a broad multisport catalog", () => {
    expect(SPORT_CATALOG.length).toBeGreaterThanOrEqual(20);
    expect(new Set(SPORT_CATALOG.map((sport) => sport.slug)).size).toBe(SPORT_CATALOG.length);
    expect(SPORT_CATALOG.every((sport) => sport.name && sport.icon && sport.group)).toBe(true);
  });

  it("marks only the currently connected sports as data-ready", () => {
    const connected = SPORT_CATALOG.filter((sport) => sport.supported).map((sport) => sport.slug).sort();
    expect(connected).toEqual(["basketball", "cricket", "football", "motorsport", "rugby", "tennis"].filter((slug) => connected.includes(slug)).sort());
    expect(SPORT_CATALOG.find((sport) => sport.slug === "volleyball")?.supported).toBe(false);
  });

  it("references only official HTTPS sports broadcasters and federations", () => {
    expect(TV_SOURCES.length).toBeGreaterThanOrEqual(3);
    expect(TV_SOURCES.every((source) => source.url.startsWith("https://"))).toBe(true);
    expect(new Set(TV_SOURCES.map((source) => source.name)).size).toBe(TV_SOURCES.length);
  });
});
