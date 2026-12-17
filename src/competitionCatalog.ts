export type CompetitionCatalogRow = { id: string; name: string; country: string | null; fixture_count: number };

const FEATURED_FOOTBALL_COMPETITIONS: Array<{ row: CompetitionCatalogRow; aliases: string[] }> = [
  { row: { id: "featured:football:uefa-champions", name: "Ligue des Champions UEFA", country: "Europe", fixture_count: 0 }, aliases: ["uefa champions league", "champions league", "ligue des champions uefa"] },
  { row: { id: "featured:football:fifa-world-cup", name: "Coupe du Monde FIFA", country: "International", fixture_count: 0 }, aliases: ["fifa world cup", "world cup", "coupe du monde", "coupe du monde fifa"] },
  { row: { id: "featured:football:africa-cup", name: "Coupe d’Afrique des Nations (CAN)", country: "Afrique", fixture_count: 0 }, aliases: ["africa cup of nations", "afcon", "coupe d afrique des nations", "coupe d afrique des nations can"] },
  { row: { id: "featured:football:uefa-euro", name: "Euro (UEFA)", country: "Europe", fixture_count: 0 }, aliases: ["uefa european championship", "european championship", "uefa euro", "euro cup", "euro"] },
  { row: { id: "featured:football:copa-america", name: "Copa América", country: "Amérique du Sud", fixture_count: 0 }, aliases: ["copa america"] }
];

function normalizeCompetitionName(value: string): string {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** Always expose the major international football cups, even between tournament windows. */
export function mergeFeaturedFootballCompetitions(sport: string, rows: CompetitionCatalogRow[]): CompetitionCatalogRow[] {
  if (sport !== "football") return rows;
  const names = rows.map(row => normalizeCompetitionName(row.name));
  const merged = [...rows];
  for (const featured of FEATURED_FOOTBALL_COMPETITIONS) {
    const exists = featured.aliases.some(alias => {
      const normalizedAlias = normalizeCompetitionName(alias);
      return names.some(name => name === normalizedAlias || (normalizedAlias.length > 8 && name.includes(normalizedAlias)));
    });
    if (!exists) {
      merged.push(featured.row);
      names.push(normalizeCompetitionName(featured.row.name));
    }
  }
  return merged.sort((left, right) => left.name.localeCompare(right.name));
}
