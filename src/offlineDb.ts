export const OFFLINE_TTL_MS = 48 * 60 * 60 * 1000;
const DB_NAME = "myteck-sport-local";
const STORE = "daily-snapshots";
export interface Snapshot<T> { key: string; payload: T; savedAt: number; expiresAt: number; sourceUpdatedAt: number; }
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
export async function saveSnapshot<T>(key: string, payload: T): Promise<void> {
  if (!("indexedDB" in window)) return;
  const db = await openDb();
  const now = Date.now();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put({ key, payload, savedAt: now, expiresAt: now + OFFLINE_TTL_MS, sourceUpdatedAt: now });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
  await pruneExpiredSnapshots();
}
export async function readSnapshot<T>(key: string): Promise<Snapshot<T> | null> {
  if (!("indexedDB" in window)) return null;
  const db = await openDb();
  const value = await new Promise<Snapshot<T> | undefined>((resolve, reject) => {
    const request = db.transaction(STORE, "readonly").objectStore(STORE).get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  db.close();
  if (!value || value.expiresAt <= Date.now()) {
    if (value) await deleteSnapshot(key);
    return null;
  }
  return value;
}
async function deleteSnapshot(key: string): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}
export async function pruneExpiredSnapshots(): Promise<void> {
  if (!("indexedDB" in window)) return;
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    const request = tx.objectStore(STORE).openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      if ((cursor.value as Snapshot<unknown>).expiresAt <= Date.now()) cursor.delete();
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