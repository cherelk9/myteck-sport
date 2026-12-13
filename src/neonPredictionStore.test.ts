import { describe, expect, it } from "vitest";
import { predictionValueSignal } from "./neonPredictionStore";

describe("predictionValueSignal", () => {
  it("does not imply value when no bookmaker price exists", () => {
    expect(predictionValueSignal({ bookmakerOdds: null, valueEdgePct: 9, expectedValuePct: 12 }))
      .toBe("Cote réelle indisponible");
  });

  it("marks a material positive edge for review, not as a guarantee", () => {
    expect(predictionValueSignal({ bookmakerOdds: 2.1, valueEdgePct: 2, expectedValuePct: 3 }))
      .toBe("Écart positif à surveiller");
  });

  it("keeps a small positive expected value distinct", () => {
    expect(predictionValueSignal({ bookmakerOdds: 2.1, valueEdgePct: 1, expectedValuePct: 0.5 }))
      .toBe("Potentiel positif faible");
  });

  it("does not label negative expected value as positive", () => {
    expect(predictionValueSignal({ bookmakerOdds: 2.1, valueEdgePct: -2, expectedValuePct: -4 }))
      .toBe("Pas de valeur détectée");
  });
});
