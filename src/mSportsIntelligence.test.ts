import { describe, expect, it } from "vitest";
import { isLiveMatch } from "./mSportsIntelligence";

describe("provider fixture status classification", () => {
  it("keeps pre-match provider statuses out of the live list", () => {
    for (const status of ["Not Started", "Scheduled", "Pre-Game", "Upcoming", "NS", "TBD"]) {
      expect(isLiveMatch({ status }), status).toBe(false);
    }
  });

  it("recognizes explicit live and overtime statuses", () => {
    for (const status of ["Live", "In Progress", "First Half", "Second Half", "Q2", "OT", "Overtime", "En cours"]) {
      expect(isLiveMatch({ status }), status).toBe(true);
    }
  });
});
