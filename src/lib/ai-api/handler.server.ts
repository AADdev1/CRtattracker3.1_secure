// One wrapper for every AI API endpoint: content negotiation, body
// parsing, client-credential authentication, scope check, full request /
// response logging to ai_api_log, and generic error handling.
//
// Authentication (spec "Authentication and API logging"):
//   X-Client-Id      required
//   X-Client-Secret  required (verified against api_clients.secret_hash)
//   X-Access-Token   required only when api_clients.access_token_hash is set
// This is deliberately separate from human logins: the AI never holds a
// Supabase session, so the single-session-per-user rule cannot sign
// anyone out.
import type { SupabaseClient } from "@supabase/supabase-js";
import { acceptsJson, json } from "@/lib/api-http";
import { getDb } from "@/lib/ai-api/db.server";
import { dummySecretHash, verifyAccessToken, verifyClientSecret } from "@/lib/ai-api/credentials";

export interface ApiClient {
  client_id: string;
  display_name: string;
  allowed_applications: string[];
  scopes: string[];
  write_mode: "log_only" | "live";
  max_batch_crs: number;
  max_update_calls_per_day: number;
}

export interface EndpointContext {
  db: SupabaseClient;
  client: ApiClient;
  request: Request;
  url: URL;
  body: unknown;
  requestId: string;
}

export interface EndpointResult {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
  scrumDate?: string | null;
  idempotencyKey?: string | null;
}

const MAX_BODY_BYTES = 256 * 1024;
const FAILED_AUTH_WINDOW_MINUTES = 15;
const FAILED_AUTH_LIMIT = 10;
const REDACTED_HEADERS = new Set([
  "x-client-secret",
  "x-access-token",
  "authorization",
  "cookie",
  "apikey",
]);
const LOGGED_HEADERS = new Set([
  "x-client-id",
  "x-client-secret",
  "x-access-token",
  "authorization",
  "content-type",
  "accept",
  "user-agent",
  "idempotency-key",
  "x-forwarded-for",
  "x-request-id",
]);

function redactHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    const k = key.toLowerCase();
    if (!LOGGED_HEADERS.has(k)) return;
    out[k] = REDACTED_HEADERS.has(k) ? "[REDACTED]" : value.slice(0, 500);
  });
  return out;
}

async function writeLog(
  db: SupabaseClient | null,
  row: {
    client_id: string;
    endpoint: string;
    http_method: string;
    request_query: Record<string, string> | null;
    request_body: unknown;
    request_headers: Record<string, string>;
    response_body: unknown;
    response_status: number;
    idempotency_key: string | null;
    scrum_date: string | null;
    duration_ms: number;
    request_id: string;
  },
): Promise<void> {
  if (!db) return;
  try {
    const { error } = await db.from("ai_api_log").insert(row);
    if (error) console.error("[ai-api] log insert failed:", error.message);
  } catch (e) {
    console.error("[ai-api] log insert failed:", e instanceof Error ? e.message : e);
  }
}

async function authenticate(
  db: SupabaseClient,
  request: Request,
): Promise<{ ok: true; client: ApiClient } | { ok: false; status: number; error: string }> {
  const clientId = request.headers.get("x-client-id")?.trim() ?? "";
  const secret = request.headers.get("x-client-secret") ?? "";
  const token = request.headers.get("x-access-token");
  const unauthorized = { ok: false as const, status: 401, error: "Unauthorized" };

  if (!clientId || !secret || clientId.length > 64 || secret.length > 512) {
    return unauthorized;
  }

  // Throttle repeated failures for one client id.
  const since = new Date(Date.now() - FAILED_AUTH_WINDOW_MINUTES * 60_000).toISOString();
  const { count } = await db
    .from("ai_api_log")
    .select("id", { count: "exact", head: true })
    .eq("client_id", clientId)
    .eq("response_status", 401)
    .gte("called_at", since);
  if ((count ?? 0) >= FAILED_AUTH_LIMIT) {
    return { ok: false, status: 429, error: "Too many failed attempts. Try again later." };
  }

  const { data, error } = await db
    .from("api_clients")
    .select(
      "client_id, display_name, secret_hash, access_token_hash, allowed_applications, scopes, write_mode, max_batch_crs, max_update_calls_per_day, is_active",
    )
    .eq("client_id", clientId)
    .maybeSingle();
  if (error) throw new Error(error.message);

  const row = data as
    | (ApiClient & {
        secret_hash: string;
        access_token_hash: string | null;
        is_active: boolean;
      })
    | null;

  const secretOk = await verifyClientSecret(secret, row?.secret_hash ?? (await dummySecretHash()));
  if (!row || !row.is_active || !secretOk) return unauthorized;

  if (row.access_token_hash) {
    if (!token || token.length > 1024 || !(await verifyAccessToken(token, row.access_token_hash))) {
      return unauthorized;
    }
  }

  void db
    .from("api_clients")
    .update({ last_used_at: new Date().toISOString() })
    .eq("client_id", row.client_id)
    .then(
      () => undefined,
      () => undefined,
    );

  return {
    ok: true,
    client: {
      client_id: row.client_id,
      display_name: row.display_name,
      allowed_applications: row.allowed_applications ?? [],
      scopes: row.scopes ?? [],
      write_mode: row.write_mode,
      max_batch_crs: row.max_batch_crs,
      max_update_calls_per_day: row.max_update_calls_per_day,
    },
  };
}

export async function handleAiRequest(
  request: Request,
  opts: {
    endpoint: string;
    scope: "read" | "write";
    run: (ctx: EndpointContext) => Promise<EndpointResult>;
  },
): Promise<Response> {
  const started = Date.now();
  const requestId = crypto.randomUUID();
  const url = new URL(request.url);
  const query = Object.fromEntries(url.searchParams.entries());
  const presentedClientId =
    (request.headers.get("x-client-id") ?? "").trim().slice(0, 64) || "(none)";
  const headersForLog = redactHeaders(request.headers);

  let db: SupabaseClient | null = null;
  let loggedBody: unknown = null;
  let result: EndpointResult;

  try {
    db = await getDb();

    if (!acceptsJson(request)) {
      result = {
        status: 406,
        body: { error: "Not Acceptable: this endpoint only returns application/json" },
      };
    } else {
      // Body (POST only)
      let body: unknown = null;
      let bodyError: EndpointResult | null = null;
      if (request.method === "POST") {
        const contentType = request.headers.get("content-type") ?? "";
        if (!/^application\/json\b/i.test(contentType)) {
          bodyError = {
            status: 415,
            body: { error: "Unsupported Media Type: send application/json" },
          };
        } else {
          const raw = await request.text();
          if (raw.length > MAX_BODY_BYTES) {
            bodyError = { status: 413, body: { error: "Payload Too Large" } };
            loggedBody = { _truncated: raw.slice(0, 4000) };
          } else {
            try {
              body = JSON.parse(raw);
              loggedBody = body;
            } catch {
              bodyError = { status: 400, body: { error: "Bad Request: body is not valid JSON" } };
              loggedBody = { _raw: raw.slice(0, 4000) };
            }
          }
        }
      }

      const auth = await authenticate(db, request);
      if (!auth.ok) {
        result = {
          status: auth.status,
          body: { error: auth.error },
          headers: auth.status === 429 ? { "Retry-After": String(15 * 60) } : undefined,
        };
      } else if (!auth.client.scopes.includes(opts.scope)) {
        result = {
          status: 403,
          body: { error: `Forbidden: this client does not have the '${opts.scope}' scope` },
        };
      } else if (bodyError) {
        result = bodyError;
      } else {
        result = await opts.run({ db, client: auth.client, request, url, body, requestId });
      }
    }
  } catch (e) {
    console.error(`[ai-api] ${opts.endpoint} failed:`, e instanceof Error ? e.message : e);
    result = { status: 500, body: { error: "Internal Server Error", request_id: requestId } };
  }

  await writeLog(db, {
    client_id: presentedClientId,
    endpoint: opts.endpoint,
    http_method: request.method,
    request_query: Object.keys(query).length ? query : null,
    request_body: loggedBody,
    request_headers: headersForLog,
    response_body: result.body,
    response_status: result.status,
    idempotency_key: result.idempotencyKey ?? null,
    scrum_date: result.scrumDate ?? null,
    duration_ms: Date.now() - started,
    request_id: requestId,
  });

  return json(result.status, result.body, {
    "X-Request-Id": requestId,
    ...(result.status === 401 ? { "WWW-Authenticate": 'ClientCredentials realm="cr360-ai"' } : {}),
    ...(result.headers ?? {}),
  });
}
