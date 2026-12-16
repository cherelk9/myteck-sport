export type SportsDataHqSport = "hockey" | "basketball" | "baseball" | "tennis";

export type SportsDataHqFixture = {
  id: string;
  sport: SportsDataHqSport;
  home: string;
  away: string;
  homeScore: number;
  awayScore: number;
  startsAt: string;
  competition: string;
  source: string;
};

type CsvRow = Record<string, string>;
type PackFile = { name: string; url: string };
type PackConfig = { attribution: string; files: PackFile[] };

const HF = "https://huggingface.co/datasets/sportsdatahq";

const PACKS: Record<SportsDataHqSport, PackConfig> = {
  hockey: {
    attribution: "SportsDataHQ 2025-26 season pack · Data: PuckAPI (puckapi.com)",
    files: ["ahl", "echl", "nhl", "ohl", "pwhl", "qmjhl", "ushl", "whl"].map(league => {
      const name = `puckapi-${league}-2025-2026-games.csv`;
      return { name, url: `${HF}/hockey-nhl-ahl-junior-2025-26/resolve/main/${name}` };
    })
  },
  basketball: {
    attribution: "SportsDataHQ 2025-26 season pack · Data: DunkAPI (dunkapi.com)",
    files: ["nba", "nbl", "ncaam", "ncaaw", "wnba"].map(league => {
      const name = `dunkapi-${league}-2026-games.csv`;
      return { name, url: `${HF}/basketball-nba-wnba-ncaa-2025-26/resolve/main/${name}` };
    })
  },
  baseball: {
    attribution: "SportsDataHQ 2026 season pack · Data: FastballAPI (fastballapi.com)",
    files: ["mlb", "ncaabase"].map(league => {
      const name = `fastballapi-${league}-2026-games.csv`;
      return { name, url: `${HF}/baseball-mlb-ncaa-2026/resolve/main/${name}` };
    })
  },
  tennis: {
    attribution: "SportsDataHQ 2025 season pack · Data: AcesAPI (acesapi.com)",
    files: ["atp", "wta"].map(tour => {
      const name = `acesapi-${tour}-2025-matches.csv`;
      return { name, url: `${HF}/tennis-atp-wta-2025/resolve/main/${name}` };
    })
  }
};

function parseCsvRecords(csv: string): string[][] {
  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;

  for (let index = 0; index < csv.length; index += 1) {
    const char = csv[index];
    if (quoted) {
      if (char === '"') {
        if (csv[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
      continue;
    }

    if (char === '"' && field.length === 0) {
      quoted = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n") {
      row.push(field.replace(/\r$/, ""));
      if (row.some(value => value.trim() !== "")) records.push(row);
      row = [];
      field = "";
    } else {
      field += char;
    }
  }

  if (field.length || row.length) {
    row.push(field.replace(/\r$/, ""));
    if (row.some(value => value.trim() !== "")) records.push(row);
  }
  return records;
}

function csvObjects(csv: string): CsvRow[] {
  const [header, ...records] = parseCsvRecords(csv);
  if (!header?.length) return [];
  const columns = header.map(value => value.trim().replace(/^\uFEFF/, "").toLowerCase());
  return records.map(values => Object.fromEntries(columns.map((column, index) => [column, (values[index] ?? "").trim()])));
}

function integer(value: string | undefined): number | null {
  if (value == null || value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function matchDate(value: string | undefined): string | null {
  const date = (value ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const timestamp = Date.parse(date + "T12:00:00.000Z");
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function normalizeRow(sport: SportsDataHqSport, row: CsvRow, file: PackFile, rowIndex: number, attribution: string): SportsDataHqFixture | null {
  const startsAt = matchDate(row.date);
  if (!startsAt) return null;

  let home = "";
  let away = "";
  let homeScore: number | null = null;
  let awayScore: number | null = null;
  let competition = "";

  if (sport === "tennis") {
    if (row.outcome !== "completed") return null;
    home = row.player1 ?? "";
    away = row.player2 ?? "";
    homeScore = integer(row.sets1);
    awayScore = integer(row.sets2);
    if (!row.winner || ![home, away].includes(row.winner) || homeScore === null || awayScore === null || homeScore === awayScore) return null;
    competition = [row.league?.toUpperCase(), row.tournament, row.surface, row.round].filter(Boolean).join(" · ");
  } else {
    home = row.home_team ?? "";
    away = row.away_team ?? "";
    homeScore = integer(row.home_score);
    awayScore = integer(row.away_score);
    competition = [row.league?.toUpperCase(), row.season, row.stage ?? row.game_type].filter(Boolean).join(" · ");
  }

  home = home.trim();
  away = away.trim();
  if (!home || !away || home.toLocaleLowerCase() === away.toLocaleLowerCase()) return null;
  if (homeScore === null || awayScore === null || homeScore < 0 || awayScore < 0) return null;

  const stableKey = [sport, file.name, rowIndex, startsAt.slice(0, 10), home, away].join(":");
  return {
    id: "sportsdatahq:" + stableKey,
    sport,
    home,
    away,
    homeScore,
    awayScore,
    startsAt,
    competition: competition || sport,
    source: attribution
  };
}

export function parseSportsDataHqCsv(
  sport: SportsDataHqSport,
  csv: string,
  fileName: string,
  attribution = PACKS[sport].attribution
): SportsDataHqFixture[] {
  const file = PACKS[sport].files.find(item => item.name === fileName) ?? { name: fileName, url: "" };
  return csvObjects(csv)
    .map((row, index) => normalizeRow(sport, row, file, index + 1, attribution))
    .filter((fixture): fixture is SportsDataHqFixture => fixture !== null);
}

export type SportsDataHqTextCache = {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<unknown>;
};

export async function fetchSportsDataHqTrainingHistory(
  sport: string,
  cache: SportsDataHqTextCache,
  fetcher: typeof fetch = fetch
): Promise<SportsDataHqFixture[]> {
  if (!(sport in PACKS)) return [];
  const selected = sport as SportsDataHqSport;
  const pack = PACKS[selected];
  const all: SportsDataHqFixture[] = [];

  for (const file of pack.files) {
    const cacheKey = `sportsdatahq:season-pack:v1:${selected}:${file.name}`;
    let csv = await cache.get(cacheKey);
    if (!csv) {
      const response = await fetcher(file.url, {
        headers: { Accept: "text/csv", "User-Agent": "MyTeck Sport historical model training" },
        signal: AbortSignal.timeout(15000)
      });
      if (!response.ok) throw new Error(`SportsDataHQ ${file.name} returned HTTP ${response.status}`);
      csv = await response.text();
      if (!csv.includes("\n") || csv.length < 40) throw new Error(`SportsDataHQ ${file.name} returned an invalid CSV payload`);
      await cache.put(cacheKey, csv, { expirationTtl: 30 * 86400 }).catch(() => undefined);
    }
    all.push(...parseSportsDataHqCsv(selected, csv, file.name, pack.attribution));
  }

  return all;
}
