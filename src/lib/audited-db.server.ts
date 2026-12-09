// Service-role Supabase client that tells the cr_field_history trigger who
// is writing and from where, via two request headers the trigger reads
// (see supabase/migrations/20261209010000_cr_field_history.sql):
//   x-cr360-changed-by     the acting user's name
//   x-cr360-change-source  manual | csv_import | system
// Only the server holds the service-role key and RLS blocks every other
// role from these tables, so only server code can set them. Use it for
// writes to crs / cr_planner / deployment_schedule; plain supabaseAdmin
// still works but its changes are recorded as 'unknown'.
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";

export type ChangeSource = "manual" | "csv_import" | "system";

function isNewSupabaseApiKey(value: string): boolean {
  return value.startsWith("sb_publishable_") || value.startsWith("sb_secret_");
}

export async function auditedAdminClient(
  changedBy: string,
  source: ChangeSource,
): Promise<SupabaseClient<Database>> {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    // Same failure the generated client raises; keeps behaviour identical.
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    return supabaseAdmin;
  }
  // Header values must be ByteString-safe: plain ASCII names go as-is,
  // anything else is percent-encoded rather than dropped.
  const safeName = (
    /^[\x20-\x7E]*$/.test(changedBy) ? changedBy : encodeURIComponent(changedBy)
  ).slice(0, 200);
  return createClient<Database>(url, key, {
    global: {
      headers: {
        "x-cr360-changed-by": safeName,
        "x-cr360-change-source": source,
      },
      // Mirrors client.server.ts: new-style keys are not bearer JWTs.
      fetch: (input, init) => {
        const headers = new Headers(init?.headers);
        if (isNewSupabaseApiKey(key) && headers.get("Authorization") === `Bearer ${key}`) {
          headers.delete("Authorization");
        }
        headers.set("apikey", key);
        return fetch(input, { ...init, headers });
      },
    },
    auth: { storage: undefined, persistSession: false, autoRefreshToken: false },
  });
}
