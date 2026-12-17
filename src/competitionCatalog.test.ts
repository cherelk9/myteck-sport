import { describe, expect, it } from "vitest";
import { mergeFeaturedFootballCompetitions, type CompetitionCatalogRow } from "./competitionCatalog";

const rows: CompetitionCatalogRow[] = [
  { id: "ucl-1", name: "UEFA Champions League", country: null, fixture_count: 18 },
  { id: "pl-1", name: "Premier League", country: "England", fixture_count: 38 }
];

describe("featured football competition directory", () => {
  it("always includes the five major international competitions", () => {
    const result = mergeFeaturedFootballCompetitions("football", []);
    expect(result.map(row => row.name)).toEqual(expect.arrayContaining([
      "Ligue des Champions UEFA", "Coupe du Monde FIFA",
      "Coupe d’Afrique des Nations (CAN)", "Euro (UEFA)", "Copa América"
    ]));
  });
  it("does not duplicate a real competition already returned by the provider", () => {
    const result = mergeFeaturedFootballCompetitions("football", rows);
    expect(result.filter(row => /champions league|ligue des champions/i.test(row.name))).toHaveLength(1);
    expect(result.find(row => row.id === "ucl-1")?.fixture_count).toBe(18);
  });
  it("leaves non-football competition results unchanged", () => {
    expect(mergeFeaturedFootballCompetitions("basketball", rows)).toBe(rows);
  });
});
