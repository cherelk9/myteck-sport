import { describe, expect, it } from "vitest";
import { getSportModelProfile, SPORT_MODEL_REGISTRY } from "./mSportsModels";

describe("isolated sport model registry", () => {
  it("provides a distinct identity and calibration for every trained discipline", () => {
    const models = Object.values(SPORT_MODEL_REGISTRY);
    expect(models.length).toBeGreaterThanOrEqual(8);
    expect(new Set(models.map(model => model.id)).size).toBe(models.length);
    expect(new Set(models.map(model => model.sport)).size).toBe(models.length);
    expect(models.every(model => model.name.startsWith("M "))).toBe(true);
    expect(models.every(model => model.kFactor > 0 && model.minimumTeamMatches >= 3)).toBe(true);
  });

  it("keeps draw markets specific to sports where draws are valid", () => {
    expect(getSportModelProfile("football")?.drawBase).toBeGreaterThan(0);
    expect(getSportModelProfile("rugby")?.drawBase).toBeGreaterThan(0);
    for (const sport of ["basketball", "tennis", "baseball", "cricket", "hockey"]) {
      expect(getSportModelProfile(sport)?.drawBase).toBe(0);
    }
  });

  it("does not silently route unknown sports into a different sport model", () => {
    expect(getSportModelProfile("unknown-sport")).toBeNull();
  });
});
