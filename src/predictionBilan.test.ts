import { describe, expect, it } from "vitest";
import { classifyPredictionOutcome, summarizePredictionBilan } from "./predictionBilan";

const row = (selection: string, predictionResult: string | null = null, resultStatus = "pending", market = "Résultat du match · 1X2") => ({
  game: "Canon Yaoundé – Coton Sport", market, selection, predictionResult, resultStatus
});

describe("M Sports prediction bilan categories", () => {
  it("classifies draws, home wins and away wins from 1X2 selections", () => {
    expect(classifyPredictionOutcome(row("Match nul"))).toBe("draw");
    expect(classifyPredictionOutcome(row("Canon Yaoundé"))).toBe("home");
    expect(classifyPredictionOutcome(row("Coton Sport"))).toBe("away");
    expect(classifyPredictionOutcome(row("2"))).toBe("away");
  });

  it("does not mix unrelated markets into the 1X2 bilan", () => {
    expect(classifyPredictionOutcome(row("Plus de 2,5", null, "pending", "Total de buts"))).toBeNull();
  });

  it("builds separate draw, home/away victory and mixed summaries", () => {
    const summary = summarizePredictionBilan([
      row("Match nul", "won", "settled"),
      row("Match nul", "lost", "settled"),
      row("Canon Yaoundé", "won", "settled"),
      row("Coton Sport", "lost", "settled"),
      row("Canon Yaoundé")
    ]);
    expect(summary.draws).toMatchObject({ total: 2, evaluated: 2, won: 1, lost: 1, pending: 0, accuracyPct: 50 });
    expect(summary.wins).toMatchObject({ total: 3, evaluated: 2, won: 1, lost: 1, pending: 1, accuracyPct: 50 });
    expect(summary.wins.home.total).toBe(2);
    expect(summary.wins.away.total).toBe(1);
    expect(summary.mixed).toMatchObject({ total: 5, evaluated: 4, won: 2, lost: 2, pending: 1, accuracyPct: 50 });
  });

  it("keeps confirmed but unsupported outcomes separate from pending", () => {
    const summary = summarizePredictionBilan([row("Sélection inconnue", "unrated", "settled")]);
    expect(summary.mixed.total).toBe(0);
  });

  it("normalizes accents in team names", () => {
    expect(classifyPredictionOutcome({ ...row("Canon Yaounde"), game: "Canon Yaoundé – Coton Sport" })).toBe("home");
  });
});
