// Hashing for AI API client credentials. WebCrypto only (no node:crypto),
// so it runs unchanged on Node (Vercel), Cloudflare Workers and in the
// scripts/create-api-client.mjs helper.
//
//   client_secret -> "pbkdf2_sha256$<iterations>$<salt b64url>$<hash b64url>"
//   access_token  -> "sha256$<hex>"   (tokens are long random values, so a
//                                      fast hash is enough and lets them be
//                                      rotated freely)

const PBKDF2_ITERATIONS = 210_000;

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/** Constant-time comparison of two byte arrays. */
export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

async function pbkdf2(secret: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations },
    key,
    256,
  );
  return new Uint8Array(bits);
}

export async function hashClientSecret(secret: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(secret, salt, PBKDF2_ITERATIONS);
  return `pbkdf2_sha256$${PBKDF2_ITERATIONS}$${b64url(salt)}$${b64url(hash)}`;
}

export async function verifyClientSecret(secret: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 10_000 || iterations > 5_000_000) return false;
  const expected = fromB64url(parts[3]);
  const actual = await pbkdf2(secret, fromB64url(parts[2]), iterations);
  return timingSafeEqualBytes(actual, expected);
}

export async function hashAccessToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return `sha256$${Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export async function verifyAccessToken(token: string, stored: string): Promise<boolean> {
  const actual = new TextEncoder().encode(await hashAccessToken(token));
  return timingSafeEqualBytes(actual, new TextEncoder().encode(stored));
}

// A real-looking hash to verify against when the client id is unknown, so
// an unknown id and a wrong secret take the same time (no client-id
// enumeration by timing). The secret it encodes is random and discarded.
let dummyHash: Promise<string> | null = null;
export function dummySecretHash(): Promise<string> {
  dummyHash ??= hashClientSecret(b64url(crypto.getRandomValues(new Uint8Array(24))));
  return dummyHash;
}
