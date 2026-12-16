import { describe, expect, it } from "vitest";
import { teamIdentity } from "./analysis";

describe("football club identity aliases", () => {
  it("matches common abbreviated names to the historical club identity", () => {
    expect(teamIdentity("Man City")).toBe(teamIdentity("Manchester City FC"));
    expect(teamIdentity("Man Utd")).toBe(teamIdentity("Manchester United"));
    expect(teamIdentity("Barça")).toBe(teamIdentity("FC Barcelona"));
    expect(teamIdentity("PSG")).toBe(teamIdentity("Paris Saint-Germain"));
    expect(teamIdentity("Dortmund")).toBe(teamIdentity("Borussia Dortmund"));
    expect(teamIdentity("Bayern")).toBe(teamIdentity("Bayern Munich"));
  });

  it("keeps unrelated football clubs distinct", () => {
    expect(teamIdentity("Manchester City")).not.toBe(teamIdentity("Manchester United"));
    expect(teamIdentity("AC Milan")).not.toBe(teamIdentity("Inter Milan"));
    expect(teamIdentity("Barcelona")).not.toBe(teamIdentity("Real Madrid"));
  });
});
