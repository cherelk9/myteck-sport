import { describe, expect, it } from "vitest";
import { formatPredictionSelection } from "./predictionDisplay";

describe("prediction selection labels", () => {
  const base = { game: "Paris Saint-Germain – Olympique de Marseille", market: "1X2", sport: "football" };

  it("resolves home aliases to the home club name", () => {
    expect(formatPredictionSelection({ ...base, selection: "home" })).toBe("V1 · Paris Saint-Germain");
    expect(formatPredictionSelection({ ...base, selection: "1" })).toBe("V1 · Paris Saint-Germain");
  });

  it("resolves away aliases to the away club name", () => {
    expect(formatPredictionSelection({ ...base, selection: "away" })).toBe("V2 · Olympique de Marseille");
    expect(formatPredictionSelection({ ...base, selection: "2" })).toBe("V2 · Olympique de Marseille");
  });

  it("renders draw aliases in French, never as raw Draw", () => {
    expect(formatPredictionSelection({ ...base, selection: "draw" })).toBe("N · Match nul");
    expect(formatPredictionSelection({ ...base, selection: "X" })).toBe("N · Match nul");
  });

  it("preserves an already-resolved team name", () => {
    expect(formatPredictionSelection({ ...base, selection: "Paris Saint-Germain" })).toBe("Paris Saint-Germain");
  });

  it("supports explicit team fields and away-at-home fixture order", () => {
    expect(formatPredictionSelection({ game: "Olympique de Marseille @ Paris Saint-Germain", market: "Match Winner", selection: "home" })).toBe("V1 · Paris Saint-Germain");
    expect(formatPredictionSelection({ game: "PSG vs OM", market: "1X2", selection: "away", homeTeam: "PSG", awayTeam: "OM" })).toBe("V2 · OM");
  });

  it("does not rewrite non-result markets", () => {
    expect(formatPredictionSelection({ game: base.game, market: "Over/Under 2.5", selection: "Over 2.5" })).toBe("Over 2.5");
  });
});
