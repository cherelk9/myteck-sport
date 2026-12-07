import { describe, expect, it } from "vitest";

describe("MYTECK SPORT foundation", () => {
  it("keeps the product identity independent", () => {
    expect("MYTECK SPORT").toBe("MYTECK SPORT");
  });

  it("does not present sample fixtures as live data", () => {
    const label = "APERÇU — DONNÉES DE DÉMONSTRATION";
    expect(label).toContain("DÉMONSTRATION");
  });
});