export const OFFLINE_TTL_MS = Number.MAX_SAFE_INTEGER;
const DB_NAME = "myteck-sport-local";
const STORE = "daily-snapshots";

export interface Snapshot<T> {
  key: string;
  sport: string;
  day: string;
  bucket: "matches" | "events";
  item: T;
  metadata: Record<string, unknown>;
  savedAt: number;
  expiresAt: number;
}
export interface DaySnapshot<T> {
  payload: { matches: T[]; events: T[]; [key: string]: unknown };
  savedAt: number;
}
export function firstSeenExpiry(existingExpiry: number | undefined, _now: number): number {
  return Math.max(existingExpiry ?? 0, OFFLINE_TTL_MS);
}
function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "key" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
function itemKey(item: Record<string, unknown>, sport: string, day: string, bucket: string, index: number): string {
  const identity = item.id ?? item.eventId ?? item.idEvent ?? item.fixture_id ?? item.slug;
  const home = item.home_team ?? item.homeTeam ?? item.strHomeTeam ?? item.strHome ?? item.team1 ?? "";
  const away = item.away_team ?? item.awayTeam ?? item.strAwayTeam ?? item.strAway ?? item.team2 ?? "";
  const time = item.start_time ?? item.date ?? item.dateEvent ?? item.time ?? "";
  const stable = identity ?? [home, away, time, index].join("-");
  return [sport, day, bucket, String(stable)].join(":").toLowerCase();
}

/**
 * Store each fixture independently and keep it on this device indefinitely.
 * A record is only removed when the user clears this app's browser storage.
 */
export async function saveDaySnapshot<T>(sport: string, day: string, payload: { matches?: T[]; events?: T[]; [key: string]: unknown }): Promise<void> {
  if (!("indexedDB" in window)) return;
  const db = await openDb();
  const now = Date.now();
  const metadata = { ...payload };
  delete metadata.matches;
  delete metadata.events;
  const records: Snapshot<T>[] = [];
  for (const bucket of ["matches", "events"] as const) {
    const items = Array.isArray(payload[bucket]) ? payload[bucket] as T[] : [];
    items.forEach((item, index) => {
      const record = item as Record<string, unknown>;
      records.push({
        key: itemKey(record, sport, day, bucket, index),
        sport, day, bucket, item, metadata,
        savedAt: now, expiresAt: Number.MAX_SAFE_INTEGER
      });
    });
  }
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    const store = tx.objectStore(STORE);
    for (const record of records) {
      const get = store.get(record.key);
      get.onsuccess = () => {
        const existing = get.result as Snapshot<T> | undefined;
        store.put({
          ...record,
          savedAt: existing?.savedAt ?? now,
          expiresAt: firstSeenExpiry(existing?.expiresAt, now)
        });
      };
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
  await pruneExpiredSnapshots();
}

export async function readDaySnapshot<T>(sport: string, day: string): Promise<DaySnapshot<T> | null> {
  if (!("indexedDB" in window)) return null;
  const db = await openDb();
  const records = await new Promise<Snapshot<T>[]>((resolve, reject) => {
    const tx = db.transaction(STORE, "readonly");
    const request = tx.objectStore(STORE).openCursor();
    const found: Snapshot<T>[] = [];
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const value = cursor.value as Snapshot<T>;
      if (value.sport === sport && value.day === day) found.push(value);
      cursor.continue();
    };
    tx.oncomplete = () => resolve(found);
    tx.onerror = () => reject(tx.error);
  });
  db.close();
  if (!records.length) return null;
  const metadata = records.reduce((latest, record) => record.savedAt > latest.savedAt ? record : latest, records[0]).metadata;
  return {
    payload: {
      ...metadata,
      matches: records.filter((record) => record.bucket === "matches").map((record) => record.item),
      events: records.filter((record) => record.bucket === "events").map((record) => record.item)
    },
    savedAt: Math.max(...records.map((record) => record.savedAt))
  };
}

export async function pruneExpiredSnapshots(): Promise<void> {
  // Keep locally cached fixtures and results available across outages.
  // Records are only removed when the user clears this app's browser storage.
  if (!("indexedDB" in window)) return;
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    const request = tx.objectStore(STORE).openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const value = cursor.value as Snapshot<unknown>;
      if (value.expiresAt !== Number.MAX_SAFE_INTEGER) cursor.update({ ...value, expiresAt: Number.MAX_SAFE_INTEGER });
      cursor.continue();
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

export function formatAge(savedAt: number): string {
  const minutes = Math.max(0, Math.floor((Date.now() - savedAt) / 60000));
  if (minutes < 1) return "à l’instant";
  if (minutes < 60) return "il y a " + minutes + " min";
  return "il y a " + Math.floor(minutes / 60) + " h";
}