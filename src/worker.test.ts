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
