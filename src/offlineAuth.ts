const DB_NAME = "myteck-sport-device-auth";
const STORE = "credential-verifiers";
const GRANT_STORE = "offline-access-grants";
const DB_VERSION = 2;
const ALLOWED_EMAILS = new Set(["ongouda.lionel.cherel@gmail.com", "cherel.elembe@facsciences-uy1.cm"]);
const ITERATIONS = 310000;
type LocalCredential = { email: string; salt: string; verifier: string; updatedAt: number };
function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE, { keyPath: "email" });
      if (!request.result.objectStoreNames.contains(GRANT_STORE)) request.result.createObjectStore(GRANT_STORE, { keyPath: "email" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Stockage sécurisé local indisponible."));
  });
}
function encode(bytes: Uint8Array): string {
  let binary = "";
  bytes.forEach(value => { binary += String.fromCharCode(value); });
  return btoa(binary);
}
function decode(value: string): Uint8Array {
  return Uint8Array.from(atob(value), character => character.charCodeAt(0));
}
async function derive(password: string, salt: Uint8Array): Promise<string> {
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: ITERATIONS }, material, 256);
  return encode(new Uint8Array(bits));
}
export async function saveOfflineCredential(emailInput: string, password: string): Promise<void> {
  const email = emailInput.trim().toLowerCase();
  if (!ALLOWED_EMAILS.has(email) || password.length < 8 || !crypto?.subtle) throw new Error("Authentification locale non prise en charge.");
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const row: LocalCredential = { email, salt: encode(salt), verifier: await derive(password, salt), updatedAt: Date.now() };
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(row);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  db.close();
}
export async function verifyOfflineCredential(emailInput: string, password: string): Promise<boolean> {
  const email = emailInput.trim().toLowerCase();
  if (!ALLOWED_EMAILS.has(email) || !password || !crypto?.subtle) return false;
  const db = await openDb();
  const row = await new Promise<LocalCredential | undefined>((resolve, reject) => {
    const tx = db.transaction(STORE, "readonly");
    const request = tx.objectStore(STORE).get(email);
    request.onsuccess = () => resolve(request.result as LocalCredential | undefined);
    request.onerror = () => reject(request.error);
  });
  db.close();
  if (!row) return false;
  const candidate = await derive(password, decode(row.salt));
  const left = new TextEncoder().encode(candidate);
  const right = new TextEncoder().encode(row.verifier);
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index++) difference |= left[index] ^ right[index];
  return difference === 0;
}
export async function hasOfflineCredential(emailInput: string): Promise<boolean> {
  const email = emailInput.trim().toLowerCase();
  if (!ALLOWED_EMAILS.has(email)) return false;
  try {
    const db = await openDb();
    const exists = await new Promise<boolean>((resolve, reject) => {
      const tx = db.transaction(STORE, "readonly");
      const request = tx.objectStore(STORE).get(email);
      request.onsuccess = () => resolve(Boolean(request.result));
      request.onerror = () => reject(request.error);
    });
    db.close();
    return exists;
  } catch { return false; }
}
export async function hasOfflineCredentials(): Promise<boolean> {
  try {
    const db = await openDb();
    const count = await new Promise<number>((resolve, reject) => {
      const tx = db.transaction(STORE, "readonly");
      const request = tx.objectStore(STORE).count();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.close();
    return count > 0;
  } catch { return false; }
}

const LOCAL_SESSION_KEY = "myteck-sport-local-session-v1";
export function saveOfflineSession(emailInput: string): void {
  const email = emailInput.trim().toLowerCase();
  if (ALLOWED_EMAILS.has(email)) {
    try { localStorage.setItem(LOCAL_SESSION_KEY, email); } catch { /* local session persistence may be disabled */ }
  }
}
export function readOfflineSession(): string {
  try {
    const email = (localStorage.getItem(LOCAL_SESSION_KEY) || "").trim().toLowerCase();
    return ALLOWED_EMAILS.has(email) ? email : "";
  } catch { return ""; }
}
export function clearOfflineSession(): void {
  try { localStorage.removeItem(LOCAL_SESSION_KEY); } catch { /* local storage may be disabled */ }
}
/** Resolve the last locally trusted account without asking for its password again. */
export async function findOfflineCredentialEmail(preferredEmailInput = ""): Promise<string> {
  const preferred = preferredEmailInput.trim().toLowerCase() || readOfflineSession();
  if (preferred && await hasOfflineCredential(preferred)) {
    saveOfflineSession(preferred);
    return preferred;
  }
  for (const email of ALLOWED_EMAILS) {
    if (await hasOfflineCredential(email)) {
      saveOfflineSession(email);
      return email;
    }
  }
  return "";
}


type OfflineAccessGrant = { email: string; ticket: string; issuedAt: number; expiresAt: number };

/** Persist a short-lived offline authorization issued by the server after a valid online session. */
export async function saveOfflineAccessGrant(emailInput: string, ticket: string, expiresAt: number): Promise<void> {
  const email = emailInput.trim().toLowerCase();
  if (!ALLOWED_EMAILS.has(email) || ticket.length < 32 || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    throw new Error("Autorisation hors ligne invalide.");
  }
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(GRANT_STORE, "readwrite");
    tx.objectStore(GRANT_STORE).put({ email, ticket, issuedAt: Date.now(), expiresAt } satisfies OfflineAccessGrant);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  db.close();
  saveOfflineSession(email);
}

/** Return an account only while a server-issued local authorization remains valid. */
export async function findOfflineAccessGrantEmail(preferredEmailInput = ""): Promise<string> {
  const preferred = preferredEmailInput.trim().toLowerCase() || readOfflineSession();
  const db = await openDb();
  const rows = await new Promise<OfflineAccessGrant[]>((resolve, reject) => {
    const tx = db.transaction(GRANT_STORE, "readonly");
    const request = tx.objectStore(GRANT_STORE).getAll();
    request.onsuccess = () => resolve(request.result as OfflineAccessGrant[]);
    request.onerror = () => reject(request.error);
  });
  db.close();
  const now = Date.now();
  const valid = rows.filter(row => ALLOWED_EMAILS.has(row.email) && typeof row.ticket === "string" && row.ticket.length >= 32 && Number.isFinite(row.expiresAt) && row.expiresAt > now);
  const selected = valid.find(row => row.email === preferred) || valid.sort((a, b) => b.issuedAt - a.issuedAt)[0];
  if (!selected) return "";
  saveOfflineSession(selected.email);
  return selected.email;
}

export async function clearOfflineAccessGrant(emailInput = ""): Promise<void> {
  const email = emailInput.trim().toLowerCase();
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(GRANT_STORE, "readwrite");
    if (email && ALLOWED_EMAILS.has(email)) tx.objectStore(GRANT_STORE).delete(email);
    else tx.objectStore(GRANT_STORE).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  db.close();
}
