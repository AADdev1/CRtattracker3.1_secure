#!/usr/bin/env node
// Creates (or rotates) an AI API client for the /api/v1/* endpoints.
//
//   node scripts/create-api-client.mjs --client-id ai-scrum-bot --apps RAS [options]
//
// Options:
//   --client-id <id>        required; lowercase letters, digits, . _ -
//   --apps <A,B>            applications the client may read/write (required for create)
//   --name "<text>"         display name (default: the client id)
//   --scopes read,write     default: read,write
//   --with-token            also issue an optional X-Access-Token
//   --rotate-secret         print SQL that only replaces the secret
//   --rotate-token          print SQL that only replaces the access token
//
// Prints the SQL to run in the Supabase SQL editor on stdout, and the
// generated secret/token ONCE on stderr. Only hashes go into the database;
// nothing is written to disk. Hash formats match src/lib/ai-api/credentials.ts.
// New clients start in write_mode 'log_only'; switch to live writes with
//   update public.api_clients set write_mode = 'live' where client_id = '<id>';
import { webcrypto as crypto } from "node:crypto";

const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const opt = (n) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const clientId = opt("client-id");
if (!clientId || !/^[a-z0-9][a-z0-9._-]{2,63}$/.test(clientId)) {
  console.error("--client-id is required (3-64 chars: lowercase letters, digits, . _ -)");
  process.exit(1);
}

const b64url = (bytes) => Buffer.from(bytes).toString("base64url");
const sql = (s) => `'${String(s).replace(/'/g, "''")}'`;

async function hashSecret(secret) {
  const iterations = 210000;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    key,
    256,
  );
  return `pbkdf2_sha256$${iterations}$${b64url(salt)}$${b64url(new Uint8Array(bits))}`;
}

async function hashToken(token) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return `sha256$${Buffer.from(d).toString("hex")}`;
}

const newSecret = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
const newToken = () => `cr360_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;

const shown = [];
if (flag("rotate-secret")) {
  const secret = newSecret();
  shown.push(["X-Client-Secret", secret]);
  console.log(
    `update public.api_clients set secret_hash = ${sql(await hashSecret(secret))}, updated_at = now() where client_id = ${sql(clientId)};`,
  );
} else if (flag("rotate-token")) {
  const token = newToken();
  shown.push(["X-Access-Token", token]);
  console.log(
    `update public.api_clients set access_token_hash = ${sql(await hashToken(token))}, access_token_rotated_at = now(), updated_at = now() where client_id = ${sql(clientId)};`,
  );
} else {
  const apps = (opt("apps") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (apps.length === 0) {
    console.error("--apps is required when creating a client, e.g. --apps RAS");
    process.exit(1);
  }
  const scopes = (opt("scopes") ?? "read,write")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s === "read" || s === "write");
  const secret = newSecret();
  shown.push(["X-Client-Id", clientId], ["X-Client-Secret", secret]);
  let tokenHash = "null";
  let rotatedAt = "null";
  if (flag("with-token")) {
    const token = newToken();
    shown.push(["X-Access-Token", token]);
    tokenHash = sql(await hashToken(token));
    rotatedAt = "now()";
  }
  const arr = (xs) => `array[${xs.map(sql).join(", ")}]::text[]`;
  console.log(
    "insert into public.api_clients (client_id, display_name, secret_hash, access_token_hash, access_token_rotated_at, allowed_applications, scopes, write_mode)\n" +
      `values (${sql(clientId)}, ${sql(opt("name") ?? clientId)}, ${sql(await hashSecret(secret))}, ${tokenHash}, ${rotatedAt}, ${arr(apps)}, ${arr(scopes)}, 'log_only');`,
  );
}

console.error("\n--- Credentials (shown once; store them in the AI service's secret store) ---");
for (const [k, v] of shown) console.error(`${k}: ${v}`);
