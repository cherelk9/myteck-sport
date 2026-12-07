const PBKDF2_MAX_ITERATIONS = 100_000;
const PASSWORD_DERIVATION_CONTEXT = new TextEncoder().encode("MYTECK-SPORT-PASSWORD-V2");

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
}

function decodeBase64Url(value: string): Uint8Array {
  const padded = value + "=".repeat((4 - value.length % 4) % 4);
  const binary = atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function pbkdf2(passwordBytes: Uint8Array, salt: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", passwordBytes, "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: PBKDF2_MAX_ITERATIONS },
    key,
    256
  );
  return new Uint8Array(bits);
}

/**
 * Cloudflare Workers currently caps a single PBKDF2 operation at 100,000
 * iterations. Two domain-separated PBKDF2 stages preserve a 200,000-round
 * work factor without asking Web Crypto to exceed that runtime limit.
 */
async function derivePasswordHash(password: string, salt: Uint8Array): Promise<string> {
  const firstStage = await pbkdf2(new TextEncoder().encode(password), salt);
  const secondSalt = new Uint8Array(salt.length + PASSWORD_DERIVATION_CONTEXT.length);
  secondSalt.set(salt);
  secondSalt.set(PASSWORD_DERIVATION_CONTEXT, salt.length);
  const finalHash = await pbkdf2(firstStage, secondSalt);
  return encodeBase64Url(finalHash);
}

export async function verifyStoredPassword(password: string, salt: string, expected: string): Promise<boolean> {
  const actual = await derivePasswordHash(password, decodeBase64Url(salt));
  if (actual.length !== expected.length) return false;
  let difference = 0;
  for (let index = 0; index < actual.length; index += 1) {
    difference |= actual.charCodeAt(index) ^ expected.charCodeAt(index);
  }
  return difference === 0;
}

export async function createStoredPassword(password: string): Promise<{ salt: string; hash: string }> {
  const salt = encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)));
  return { salt, hash: await derivePasswordHash(password, decodeBase64Url(salt)) };
}
