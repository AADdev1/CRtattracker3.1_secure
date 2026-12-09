// POST /api/auth/token — exchange the same email/password a user logs in
// to Kpisavvy with for a short-lived Bearer access token, to call the
// other REST endpoints (e.g. GET /api/active-crs).
//
// Credentials are checked by authenticateWithPassword — the exact same
// code path as the app's login screen: the Supabase Auth user store, the
// per-email lockout in public.login_attempts (5 failures in 15 minutes
// locks the account for 15 minutes), security-event logging, and the
// single-session-per-user rule — so issuing an API token ends that
// account's session anywhere else (e.g. the browser), exactly as a second
// browser login would. On top of that the account must exist and be
// active in User Management (public.user_management).
//
// Per the TAGIC API guidelines (section 4): credentials travel only in
// the JSON request body, never the URL; no Basic Auth — callers get a JWT
// and send it as "Authorization: Bearer <token>"; JSON-only (415/406);
// POST only (405); generic error messages.
import { createFileRoute } from "@tanstack/react-router";
import { authenticateWithPassword, LoginError } from "@/lib/auth.functions";
import { acceptsJson, json, methodNotAllowed, notAcceptable } from "@/lib/api-http";

const MAX_BODY_BYTES = 4 * 1024;

export const Route = createFileRoute("/api/auth/token")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        if (!acceptsJson(request)) return notAcceptable();

        const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
        if (!contentType.startsWith("application/json")) {
          return json(415, { error: "Unsupported Media Type: send application/json" });
        }

        let email: unknown;
        let password: unknown;
        try {
          const raw = await request.text();
          if (raw.length > MAX_BODY_BYTES) {
            return json(413, { error: "Payload Too Large" });
          }
          ({ email, password } = JSON.parse(raw) ?? {});
        } catch {
          return json(400, { error: "Bad Request: body must be valid JSON" });
        }
        if (typeof email !== "string" || typeof password !== "string" || !email || !password) {
          return json(400, { error: "Bad Request: email and password are required" });
        }

        try {
          const tokens = await authenticateWithPassword(email, password);

          // Same "active staff account" rule requireSessionUser applies on
          // every API call — reject up front so callers get a clear answer
          // instead of a token that will only ever produce 401s.
          const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
          const { data: profile, error: profileError } = await supabaseAdmin
            .from("user_management")
            .select("is_active")
            .eq("email", email.trim().toLowerCase())
            .maybeSingle();
          if (profileError) throw profileError;
          if (!profile || !profile.is_active) {
            return json(403, { error: "Forbidden: account is not active in User Management" });
          }

          return json(200, {
            token_type: "Bearer",
            access_token: tokens.access_token,
            expires_in: tokens.expires_in,
            refresh_token: tokens.refresh_token,
          });
        } catch (error) {
          if (error instanceof LoginError) {
            if (error.kind === "locked") {
              return json(
                429,
                { error: error.message },
                { "Retry-After": String(error.retryAfterSeconds ?? 900) },
              );
            }
            if (error.kind === "invalid_input") {
              return json(400, { error: "Bad Request: email and password are required" });
            }
            return json(401, { error: "Invalid email or password" });
          }
          console.error(error);
          return json(500, { error: "Internal Server Error" });
        }
      },
      GET: methodNotAllowed("POST"),
      PUT: methodNotAllowed("POST"),
      PATCH: methodNotAllowed("POST"),
      DELETE: methodNotAllowed("POST"),
    },
  },
});
