// Holiday set for server-side working-day maths: the public.holidays table
// merged with the hardcoded list in working-days.ts, so maintaining the
// table never loses the dates that shipped in code. Falls back to the
// hardcoded list alone if the table is unreachable, so a lookup problem
// degrades to "weekends only + 2026 list" rather than failing a request.
import type { SupabaseClient } from "@supabase/supabase-js";
import { HARDCODED_HOLIDAYS_2026 } from "@/lib/working-days";

export async function loadHolidaySet(db: SupabaseClient): Promise<Set<string>> {
  const set = new Set<string>(HARDCODED_HOLIDAYS_2026);
  try {
    const { data, error } = await db.from("holidays").select("holiday_date");
    if (!error)
      for (const row of (data ?? []) as { holiday_date: string }[]) set.add(row.holiday_date);
  } catch {
    // keep the hardcoded set
  }
  return set;
}
