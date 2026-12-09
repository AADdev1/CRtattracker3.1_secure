// Server-mediated sign-in. The browser no longer calls Supabase Auth
// directly (supabase.auth.signInWithPassword) — it calls this function,
// which enforces a per-email lockout (public.login_attempts) before ever
// contacting Supabase, then hands the resulting session tokens back to the
// client to hydrate via supabase.auth.setSession(). This is app-owned
// brute-force protection for traffic that actually goes through the app's
// own login form (see H5 in the security review) — it does not replace
// Supabase Auth's own platform-level rate limiting, which still matters
// for anyone calling Supabase's endpoint directly with the public key.
import { createServerFn, createServerOnlyFn } from "@tanstack/react-start";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import type { Database } from "@/integrations/supabase/types";
import { logSecurityEvent } from "@/lib/gate.functions";
import { text, validated } from "@/lib/validation";

const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MINUTES = 15;
const ATTEMPT_WINDOW_MINUTES = 15;

function isNewSupabaseApiKey(value: string): boolean {
  return value.startsWith('sb_publishable_') || value.startsWith('sb_secret_');
}

function createSupabaseFetch(supabaseKey: string): typeof fetch {
  return (input, init) => {
    const headers = new Headers(
      typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined,
    );
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => headers.set(key, value));
    }
    if (isNewSupabaseApiKey(supabaseKey) && headers.get('Authorization') === `Bearer ${supabaseKey}`) {
      headers.delete('Authorization');
    }
    headers.set('apikey', supabaseKey);
    return fetch(input, { ...init, headers });
  };
}

type AttemptRow = { failed_count: number; first_failed_at: string | null; locked_until: string | null };

async function recordFailedAttempt(
  supabaseAdmin: SupabaseClient<Database>,
  email: string,
  existing: AttemptRow | null,
) {
  const nowIso = new Date().toISOString();
  const windowExpired =
    !!existing?.first_failed_at &&
    Date.now() - new Date(existing.first_failed_at).getTime() > ATTEMPT_WINDOW_MINUTES * 60_000;

  const priorCount = windowExpired ? 0 : (existing?.failed_count ?? 0);
  const nextCount = priorCount + 1;

  await supabaseAdmin.from("login_attempts").upsert(
    {
      email,
      failed_count: nextCount,
      first_failed_at: priorCount === 0 ? nowIso : existing!.first_failed_at,
      updated_at: nowIso,
      locked_until:
        nextCount >= MAX_FAILED_ATTEMPTS
          ? new Date(Date.now() + LOCKOUT_MINUTES * 60_000).toISOString()
          : null,
    } as never,
    { onConflict: "email" },
  );
}

// Thrown for the expected, user-facing sign-in failures. `kind` lets the
// REST token endpoint (src/routes/api.auth.token.ts) map each one to the
// right HTTP status; the app's signIn server function just surfaces the
// message, exactly as before.
export class LoginError extends Error {
  constructor(
    message: string,
    readonly kind: "invalid_input" | "locked" | "invalid_credentials",
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "LoginError";
  }
}

// The one place email/password credentials are checked — shared by the
// app's login form (signIn below) and the REST token endpoint, so both go
// through the same Supabase Auth user store, the same per-email lockout
// (public.login_attempts), the same security-event logging and the same
// single-session-per-user rule. Server-only: never bundled for the browser.
export const authenticateWithPassword = createServerOnlyFn(
  async (
    rawEmail: string,
    password: string,
  ): Promise<{
    access_token: string;
    refresh_token: string;
    expires_in: number;
    previousLastSignInAt: string | null;
  }> => {
    const email = (rawEmail ?? "").trim().toLowerCase();
    if (!email || !password) {
      throw new LoginError("Email and password are required", "invalid_input");
    }

    const SUPABASE_URL = process.env.SUPABASE_URL;
    const SUPABASE_PUBLISHABLE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY;
    if (!SUPABASE_URL || !SUPABASE_PUBLISHABLE_KEY) {
      throw new Error("Supabase environment variables are not configured");
    }

    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { data: attempt } = await supabaseAdmin
      .from("login_attempts")
      .select("failed_count, first_failed_at, locked_until")
      .eq("email", email)
      .maybeSingle<AttemptRow>();

    // L1 — capture the account's last sign-in time BEFORE this login
    // overwrites it, so it reflects the *previous* session, not this one.
    // Supabase updates auth.users.last_sign_in_at as part of processing
    // signInWithPassword below, so this has to happen first or the value
    // returned would just be "now." Best-effort: a lookup failure here
    // must never block sign-in itself.
    let previousLastSignInAt: string | null = null;
    const { data: existingProfile } = await supabaseAdmin
      .from("user_management")
      .select("auth_user_id")
      .eq("email", email)
      .maybeSingle();
    if (existingProfile?.auth_user_id) {
      const { data: authUser } = await supabaseAdmin.auth.admin.getUserById(
        existingProfile.auth_user_id,
      );
      previousLastSignInAt = authUser?.user?.last_sign_in_at ?? null;
    }

    // Reject immediately, without ever contacting Supabase, if this email
    // is currently locked out from too many recent failures.
    if (attempt?.locked_until && new Date(attempt.locked_until) > new Date()) {
      const msLeft = new Date(attempt.locked_until).getTime() - Date.now();
      const minutesLeft = Math.ceil(msLeft / 60_000);
      throw new LoginError(
        `Too many failed attempts. Try again in ${minutesLeft} minute${minutesLeft === 1 ? "" : "s"}.`,
        "locked",
        Math.ceil(msLeft / 1000),
      );
    }

    const supabase = createClient<Database>(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
      global: { fetch: createSupabaseFetch(SUPABASE_PUBLISHABLE_KEY) },
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { data: signInData, error } = await supabase.auth.signInWithPassword({
      email,
      password,
    });

    if (error || !signInData.session) {
      await recordFailedAttempt(supabaseAdmin, email, attempt ?? null);
      throw new LoginError("Invalid email or password", "invalid_credentials");
    }

    // Success — clear any prior failure record for this email.
    await supabaseAdmin.from("login_attempts").delete().eq("email", email);
    await logSecurityEvent("login_success", email);

    // Single-session-per-user (M9): every Supabase Auth JWT carries a
    // unique session_id claim per login. Recording this login's session_id
    // as the account's sole recognized one is what "revokes" any prior
    // login elsewhere — requireSessionUser (gate.functions.ts) rejects any
    // request whose JWT session_id doesn't match it.
    const { data: newClaims } = await supabase.auth.getClaims(signInData.session.access_token);
    const sessionId = newClaims?.claims?.session_id;
    if (sessionId) {
      await supabaseAdmin
        .from("user_management")
        .update({ current_session_id: sessionId } as never)
        .eq("email", email);
    }

    return {
      access_token: signInData.session.access_token,
      refresh_token: signInData.session.refresh_token,
      expires_in: signInData.session.expires_in,
      previousLastSignInAt,
    };
  },
);

export const signIn = createServerFn({ method: "POST" })
  .validator(validated(z.object({ email: text, password: text })))
  .handler(async ({ data }) => {
    const { access_token, refresh_token, previousLastSignInAt } = await authenticateWithPassword(
      data.email,
      data.password,
    );
    return { access_token, refresh_token, previousLastSignInAt };
  });
