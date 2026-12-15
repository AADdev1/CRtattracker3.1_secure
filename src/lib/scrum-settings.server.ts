// Tunable thresholds for reminders, scrum signals and the update API,
// read from public.scrum_settings with code defaults for any missing key
// (so the app works before the table is seeded, and a bad value can't take
// a request down).
import type { SupabaseClient } from "@supabase/supabase-js";
import { DEFAULT_TEAM_ROSTER, parseTeamRoster, type TeamRoster } from "@/lib/scrum-summary";

export interface ScrumSettings {
  reminderLeadWorkingDays: Record<string, number>;
  overdueLookbackDays: number;
  slippingDaysBySize: Record<string, number>;
  stuckRepeatCount: number;
  silentDays: number;
  maxFutureDays: number;
  maxPastDays: number;
  remarksMaxLength: number;
  /** Dev / QA / ITPM members, for the Actionables tables (key team_roster). */
  teamRoster: TeamRoster;
}

export const DEFAULT_SCRUM_SETTINGS: ScrumSettings = {
  reminderLeadWorkingDays: {
    brd_demo_date: 2,
    uat_demo_date: 2,
    dev_end_date: 2,
    sit_start_date: 1,
    uat_date: 2,
    uat_sign_off_date: 2,
    final_cr_observation_date: 2,
    prod_date: 3,
  },
  overdueLookbackDays: 30,
  slippingDaysBySize: { Small: 3, Medium: 7, Large: 14 },
  stuckRepeatCount: 3,
  silentDays: 5,
  maxFutureDays: 90,
  maxPastDays: 30,
  remarksMaxLength: 2000,
  teamRoster: DEFAULT_TEAM_ROSTER,
};

function num(v: unknown, fallback: number, min = 0, max = 100_000): number {
  return typeof v === "number" && Number.isFinite(v) && v >= min && v <= max
    ? Math.floor(v)
    : fallback;
}

function numRecord(v: unknown, fallback: Record<string, number>): Record<string, number> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return fallback;
  const out: Record<string, number> = { ...fallback };
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === "number" && Number.isFinite(val) && val >= 0) out[k] = Math.floor(val);
  }
  return out;
}

export async function loadScrumSettings(db: SupabaseClient): Promise<ScrumSettings> {
  const d = DEFAULT_SCRUM_SETTINGS;
  let rows: { key: string; value: unknown }[] = [];
  try {
    const { data, error } = await db.from("scrum_settings").select("key, value");
    if (!error && data) rows = data as { key: string; value: unknown }[];
  } catch {
    // defaults
  }
  const get = (k: string) => rows.find((r) => r.key === k)?.value;
  const window = get("update_date_window") as Record<string, unknown> | undefined;
  return {
    reminderLeadWorkingDays: numRecord(
      get("reminder_lead_working_days"),
      d.reminderLeadWorkingDays,
    ),
    overdueLookbackDays: num(get("overdue_lookback_days"), d.overdueLookbackDays, 1, 3650),
    slippingDaysBySize: numRecord(get("slipping_days_by_size"), d.slippingDaysBySize),
    stuckRepeatCount: num(get("stuck_repeat_count"), d.stuckRepeatCount, 2, 20),
    silentDays: num(get("silent_days"), d.silentDays, 1, 365),
    maxFutureDays: num(window?.max_future_days, d.maxFutureDays, 1, 3650),
    maxPastDays: num(window?.max_past_days, d.maxPastDays, 0, 3650),
    remarksMaxLength: num(get("remarks_max_length"), d.remarksMaxLength, 50, 20_000),
    teamRoster: parseTeamRoster(get("team_roster")),
  };
}
