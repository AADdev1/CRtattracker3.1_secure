// Shared DB helpers for the AI API. The new tables (api_clients,
// ai_api_log, cr_field_history, scrum_*, holidays) are not in the
// generated Database types until Lovable regenerates them from the
// migrations, so this module hands out an untyped view of the service-role
// client for those queries.
import type { SupabaseClient } from "@supabase/supabase-js";

export async function getDb(): Promise<SupabaseClient> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return supabaseAdmin as unknown as SupabaseClient;
}

/** Splits `items` into chunks of `size` (PostgREST URLs get long with big IN lists). */
export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Pages through a query 1000 rows at a time (PostgREST's default cap), so
 * a large application never silently truncates. `build` must return a
 * fresh query each call.
 */
export async function fetchAll<T>(
  build: () => {
    range: (
      from: number,
      to: number,
    ) => PromiseLike<{ data: unknown; error: { message: string } | null }>;
  },
  pageSize = 1000,
): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await build().range(from, from + pageSize - 1);
    if (error) throw new Error(error.message);
    const page = (data ?? []) as T[];
    rows.push(...page);
    if (page.length < pageSize) return rows;
  }
}
