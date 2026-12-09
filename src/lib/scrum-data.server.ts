// Scrum sessions / points queries shared by the AI API
// (/api/v1/scrum/*) and the staff Scrum page (scrum.functions.ts).
import type { SupabaseClient } from "@supabase/supabase-js";
import { chunk } from "@/lib/ai-api/db.server";
import { toIstIso } from "@/lib/ist-time";

export type ScrumBucket = "dev" | "itpm" | "tester";
export const SCRUM_BUCKETS: ScrumBucket[] = ["dev", "itpm", "tester"];

export interface ScrumSessionRow {
  id: string;
  scrum_date: string;
  notes_raw: string | null;
  status: "open" | "processed" | "locked";
  captured_by: string | null;
  captured_at: string | null;
  processed_at: string | null;
}

export interface ScrumPointRow {
  id: string;
  scrum_id: string;
  cr_number: string | null;
  bucket: ScrumBucket;
  point_text: string;
  owner: string | null;
  state: "open" | "closed" | "carried";
  opened_on: string;
  closed_on: string | null;
  source: "ai" | "manual";
  created_by: string | null;
  closed_by: string | null;
  created_at: string;
}

const SESSION_COLUMNS = "id, scrum_date, notes_raw, status, captured_by, captured_at, processed_at";
const POINT_COLUMNS =
  "id, scrum_id, cr_number, bucket, point_text, owner, state, opened_on, closed_on, source, created_by, closed_by, created_at";

export async function getScrumSession(
  db: SupabaseClient,
  date: string,
): Promise<ScrumSessionRow | null> {
  const { data, error } = await db
    .from("scrum_sessions")
    .select(SESSION_COLUMNS)
    .eq("scrum_date", date)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (data as ScrumSessionRow | null) ?? null;
}

/** Returns the session for `date`, creating an empty one if needed. */
export async function ensureScrumSession(
  db: SupabaseClient,
  date: string,
): Promise<ScrumSessionRow> {
  const existing = await getScrumSession(db, date);
  if (existing) return existing;
  const { error } = await db
    .from("scrum_sessions")
    .upsert({ scrum_date: date }, { onConflict: "scrum_date", ignoreDuplicates: true });
  if (error) throw new Error(error.message);
  const created = await getScrumSession(db, date);
  if (!created) throw new Error("Could not create scrum session");
  return created;
}

export function notesLines(notes: string | null): { line_no: number; text: string }[] {
  return (notes ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((text, i) => ({ line_no: i + 1, text }));
}

/** Body of GET /api/v1/scrum/notes. An absent day is an empty day, not an error. */
export function notesResponse(date: string, s: ScrumSessionRow | null) {
  return {
    scrum_date: date,
    status: s?.status ?? null,
    notes_raw: s?.notes_raw ?? "",
    notes_lines: notesLines(s?.notes_raw ?? null),
    captured_by: s?.captured_by ?? null,
    captured_at: toIstIso(s?.captured_at ?? null),
  };
}

/** Every currently open point, oldest first. */
export async function loadOpenPoints(db: SupabaseClient): Promise<ScrumPointRow[]> {
  const { data, error } = await db
    .from("scrum_points")
    .select(POINT_COLUMNS)
    .eq("state", "open")
    .order("opened_on", { ascending: true })
    .order("created_at", { ascending: true });
  if (error) throw new Error(error.message);
  return (data ?? []) as ScrumPointRow[];
}

/**
 * Points relevant to one scrum day: open going in (opened before the day
 * and not closed before it), plus anything opened or closed on the day.
 */
export async function loadPointsForDay(db: SupabaseClient, date: string): Promise<ScrumPointRow[]> {
  const { data, error } = await db
    .from("scrum_points")
    .select(POINT_COLUMNS)
    .lte("opened_on", date)
    .or(`closed_on.is.null,closed_on.gte.${date}`)
    .order("opened_on", { ascending: true })
    .order("created_at", { ascending: true });
  if (error) throw new Error(error.message);
  return (data ?? []) as ScrumPointRow[];
}

/** CR number -> application, for scoping points to an API client. */
export async function applicationsForCrs(
  db: SupabaseClient,
  crNumbers: string[],
): Promise<Map<string, string | null>> {
  const map = new Map<string, string | null>();
  for (const part of chunk([...new Set(crNumbers)], 150)) {
    const { data, error } = await db
      .from("crs")
      .select("cr_number, application")
      .in("cr_number", part);
    if (error) throw new Error(error.message);
    for (const r of (data ?? []) as { cr_number: string; application: string | null }[]) {
      map.set(r.cr_number, r.application);
    }
  }
  return map;
}

export function pointDto(p: ScrumPointRow) {
  return {
    id: p.id,
    cr_number: p.cr_number,
    bucket: p.bucket,
    point: p.point_text,
    owner: p.owner,
    state: p.state,
    open_since: p.opened_on,
    closed_on: p.closed_on,
    source: p.source,
  };
}

export function bucketize<T extends { bucket: ScrumBucket }>(
  points: T[],
): Record<ScrumBucket, T[]> {
  const out: Record<ScrumBucket, T[]> = { dev: [], itpm: [], tester: [] };
  for (const p of points) out[p.bucket]?.push(p);
  return out;
}

export interface FieldChangeRow {
  id: string;
  table_name: string;
  record_key: string;
  cr_number: string | null;
  field_name: string;
  old_value: string | null;
  new_value: string | null;
  changed_by: string | null;
  change_source: string;
  changed_at: string;
}

/** "Actions taken" for a scrum day: every field change tagged with that scrum date. */
export async function loadActionsForScrum(
  db: SupabaseClient,
  date: string,
): Promise<FieldChangeRow[]> {
  const { data, error } = await db
    .from("cr_field_history")
    .select(
      "id, table_name, record_key, cr_number, field_name, old_value, new_value, changed_by, change_source, changed_at",
    )
    .eq("scrum_date", date)
    .order("changed_at", { ascending: true })
    .limit(2000);
  if (error) throw new Error(error.message);
  return (data ?? []) as FieldChangeRow[];
}

export interface ScrumDiscussionRow {
  id: string;
  table: "cr_planner_remarks" | "cr_updates";
  cr_number: string;
  text: string;
  by: string;
  at: string;
}

/**
 * Discussion notes typed on the Scrum board for a day: one per CR per day,
 * stored as a remark tagged "[Scrum YYYY-MM-DD] …" — in the CR Planner
 * remarks log when the CR is in the planner (so it shows there), otherwise
 * in the CR Repository updates log.
 */
export async function loadScrumDiscussions(
  db: SupabaseClient,
  date: string,
  crNumber?: string,
): Promise<ScrumDiscussionRow[]> {
  const tag = `[Scrum ${date}]`;
  const q = (table: "cr_planner_remarks" | "cr_updates", col: "remark_text" | "update_text") => {
    let query = db
      .from(table)
      .select(`id, cr_number, ${col}, created_by, created_at`)
      .like(col, `${tag}%`)
      .order("created_at", { ascending: true });
    if (crNumber) query = query.eq("cr_number", crNumber);
    return query;
  };
  const [planner, updates] = await Promise.all([
    q("cr_planner_remarks", "remark_text"),
    q("cr_updates", "update_text"),
  ]);
  if (planner.error) throw new Error(planner.error.message);
  if (updates.error) throw new Error(updates.error.message);
  type R = Record<string, string>;
  return [
    ...((planner.data ?? []) as unknown as R[]).map((r) => ({
      id: r.id,
      table: "cr_planner_remarks" as const,
      cr_number: r.cr_number,
      text: r.remark_text.slice(tag.length).trim(),
      by: r.created_by,
      at: r.created_at,
    })),
    ...((updates.data ?? []) as unknown as R[]).map((r) => ({
      id: r.id,
      table: "cr_updates" as const,
      cr_number: r.cr_number,
      text: r.update_text.slice(tag.length).trim(),
      by: r.created_by,
      at: r.created_at,
    })),
  ].sort((a, b) => a.at.localeCompare(b.at));
}
