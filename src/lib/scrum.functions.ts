// Scrum page (Phase 3) — staff-facing server functions.
//
// One scrum per day. The page shows, for any date:
//   Reminders     milestone reminders (today only; computed live)
//   Agenda        points open going into that day, by bucket Dev / ITPM / Tester
//   Notes         free text typed during the call — editable on the current
//                 day only, read-only once the day has passed
//   Actions taken cr_field_history rows tagged with that scrum date
//   Carried fwd   points open going in and still open going out
//
// Access: PMO, ITPM and BA write (notes, points, delay reasons); Admin and
// Testers can view.
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSessionUser, assertHasRoleOrAdmin } from "@/lib/gate.functions";
import { assertFeatureEnabled } from "@/lib/release-config";
import { text, optionalText, validated } from "@/lib/validation";

const dateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD");
// Scrum notes are a whole call's worth of free text — well past the
// 500-character cap used for single-field inputs.
const NOTES_MAX = 20_000;
const bucket = z.enum(["dev", "itpm", "tester"]);

async function assertScrumViewer() {
  assertFeatureEnabled("scrum");
  const session = await requireSessionUser();
  assertHasRoleOrAdmin(session);
  return session;
}

async function assertScrumWriter() {
  assertFeatureEnabled("scrum");
  const session = await requireSessionUser();
  if (session.role !== "PMO" && session.role !== "ITPM" && session.role !== "BA") {
    throw new Error("Forbidden: only PMO, ITPM or BA can edit the scrum");
  }
  return session;
}

async function deps() {
  const [{ getDb }, data, ist] = await Promise.all([
    import("@/lib/ai-api/db.server"),
    import("@/lib/scrum-data.server"),
    import("@/lib/ist-time"),
  ]);
  return { db: await getDb(), ...data, ...ist };
}

// ─────────────────────────── Reads ───────────────────────────

/** Days in [from, to] that have a scrum session, for the calendar. */
export const listScrumDays = createServerFn({ method: "GET" })
  .validator(validated(z.object({ from: dateKey, to: dateKey })))
  .handler(async ({ data }) => {
    await assertScrumViewer();
    const { db, istDateKey } = await deps();
    const { data: rows, error } = await db
      .from("scrum_sessions")
      .select("scrum_date, status, notes_raw")
      .gte("scrum_date", data.from)
      .lte("scrum_date", data.to)
      .order("scrum_date");
    if (error) throw new Error(error.message);
    return {
      today: istDateKey(),
      days: (rows ?? []).map(
        (r: { scrum_date: string; status: string; notes_raw: string | null }) => ({
          date: r.scrum_date,
          status: r.status,
          hasNotes: !!r.notes_raw?.trim(),
        }),
      ),
    };
  });

export const getScrumDay = createServerFn({ method: "GET" })
  .validator(validated(z.object({ date: dateKey })))
  .handler(async ({ data }) => {
    const session = await assertScrumViewer();
    const d = await deps();
    const today = d.istDateKey();
    const [scrum, points, actions] = await Promise.all([
      d.getScrumSession(d.db, data.date),
      d.loadPointsForDay(d.db, data.date),
      d.loadActionsForScrum(d.db, data.date),
    ]);

    const crNumbers = [
      ...new Set(
        [...points.map((p) => p.cr_number), ...actions.map((a) => a.cr_number)].filter(Boolean),
      ),
    ] as string[];
    const titles = new Map<string, string | null>();
    if (crNumbers.length) {
      const { data: crs, error } = await d.db
        .from("crs")
        .select("cr_number, title")
        .in("cr_number", crNumbers);
      if (error) throw new Error(error.message);
      for (const c of (crs ?? []) as { cr_number: string; title: string | null }[])
        titles.set(c.cr_number, c.title);
    }

    const toPoint = (p: (typeof points)[number]) => ({
      id: p.id,
      crNumber: p.cr_number,
      crTitle: p.cr_number ? (titles.get(p.cr_number) ?? null) : null,
      bucket: p.bucket,
      text: p.point_text,
      owner: p.owner,
      state: p.state,
      openedOn: p.opened_on,
      closedOn: p.closed_on,
      source: p.source,
      createdBy: p.created_by,
      closedBy: p.closed_by,
    });

    // Open going in: opened before the day, not closed before it.
    const agenda = points.filter((p) => p.opened_on < data.date).map(toPoint);
    const carriedForward = points
      .filter((p) => p.opened_on < data.date && (p.closed_on == null || p.closed_on > data.date))
      .map(toPoint);
    const openedToday = points.filter((p) => p.opened_on === data.date).map(toPoint);
    const closedToday = points.filter((p) => p.closed_on === data.date).map(toPoint);

    const isToday = data.date === today;
    const canWrite = session.role === "PMO" || session.role === "ITPM" || session.role === "BA";
    return {
      date: data.date,
      today,
      isToday,
      canWrite,
      canEditNotes: canWrite && isToday && scrum?.status !== "locked",
      session: scrum
        ? {
            status: scrum.status,
            notes: scrum.notes_raw ?? "",
            capturedBy: scrum.captured_by,
            capturedAt: scrum.captured_at,
            processedAt: scrum.processed_at,
          }
        : null,
      agenda,
      carriedForward,
      openedToday,
      closedToday,
      actions: actions.map((a) => ({
        id: a.id,
        crNumber: a.cr_number,
        crTitle: a.cr_number ? (titles.get(a.cr_number) ?? null) : null,
        table: a.table_name,
        field: a.field_name,
        oldValue: a.old_value,
        newValue: a.new_value,
        changedBy: a.changed_by,
        source: a.change_source,
        changedAt: a.changed_at,
      })),
    };
  });

/** Milestone reminders as of today (every application — the scrum is team-wide). */
export const getScrumReminders = createServerFn({ method: "GET" }).handler(async () => {
  await assertScrumViewer();
  const [{ getDb }, { loadReminders }, { loadScrumSettings }, { loadHolidaySet }] =
    await Promise.all([
      import("@/lib/ai-api/db.server"),
      import("@/lib/ai-api/reminders.server"),
      import("@/lib/scrum-settings.server"),
      import("@/lib/holidays.server"),
    ]);
  const db = await getDb();
  const [settings, holidays] = await Promise.all([loadScrumSettings(db), loadHolidaySet(db)]);
  return loadReminders(db, null, settings, holidays);
});

// ─────────────────────────── Writes ───────────────────────────

export const saveScrumNotes = createServerFn({ method: "POST" })
  .validator(validated(z.object({ date: dateKey, notes: z.string().max(NOTES_MAX) })))
  .handler(async ({ data }) => {
    const { userName } = await assertScrumWriter();
    const d = await deps();
    if (data.date !== d.istDateKey()) {
      throw new Error("Notes can only be edited on the day of the scrum");
    }
    const existing = await d.getScrumSession(d.db, data.date);
    if (existing?.status === "locked") throw new Error("This scrum is locked");
    const { error } = await d.db.from("scrum_sessions").upsert(
      {
        scrum_date: data.date,
        notes_raw: data.notes,
        captured_by: userName,
        captured_at: new Date().toISOString(),
      },
      { onConflict: "scrum_date" },
    );
    if (error) throw new Error(error.message);
    return { ok: true as const };
  });

export const addScrumPoint = createServerFn({ method: "POST" })
  .validator(
    validated(
      z.object({ date: dateKey, crNumber: optionalText, bucket, text, owner: optionalText }),
    ),
  )
  .handler(async ({ data }) => {
    const { userName } = await assertScrumWriter();
    const d = await deps();
    if (data.date !== d.istDateKey())
      throw new Error("Points can only be added on the day of the scrum");
    const pointText = data.text.trim();
    if (!pointText) throw new Error("Point text is required");
    const crNumber = data.crNumber?.trim() || null;
    if (crNumber) {
      const { data: cr, error } = await d.db
        .from("crs")
        .select("cr_number")
        .eq("cr_number", crNumber)
        .maybeSingle();
      if (error) throw new Error(error.message);
      if (!cr) throw new Error(`CR ${crNumber} not found`);
    }
    const scrum = await d.ensureScrumSession(d.db, data.date);
    if (scrum.status === "locked") throw new Error("This scrum is locked");
    const { error } = await d.db.from("scrum_points").insert({
      scrum_id: scrum.id,
      cr_number: crNumber,
      bucket: data.bucket,
      point_text: pointText,
      owner: data.owner?.trim() || null,
      opened_on: data.date,
      source: "manual",
      created_by: userName,
    });
    if (error) throw new Error(error.message);
    return { ok: true as const };
  });

export const closeScrumPoint = createServerFn({ method: "POST" })
  .validator(validated(z.object({ pointId: z.string().uuid() })))
  .handler(async ({ data }) => {
    const { userName } = await assertScrumWriter();
    const d = await deps();
    const { data: rows, error } = await d.db
      .from("scrum_points")
      .update({ state: "closed", closed_on: d.istDateKey(), closed_by: userName })
      .eq("id", data.pointId)
      .eq("state", "open")
      .select("id");
    if (error) throw new Error(error.message);
    if (!rows || rows.length === 0) throw new Error("Point not found or already closed");
    return { ok: true as const };
  });

/**
 * A delay reason typed against a reminder. Goes into cr_updates like any
 * other remark (no separate table), tagged with the scrum date in the
 * text, so it shows in the CR's remarks history and the AI sees it in
 * recent_remarks. It does NOT clear the reminder — only a date change or a
 * status move does.
 */
export const addDelayReason = createServerFn({ method: "POST" })
  .validator(validated(z.object({ crNumber: text, date: dateKey, reason: text })))
  .handler(async ({ data }) => {
    const { userName } = await assertScrumWriter();
    const reason = data.reason.trim();
    if (!reason) throw new Error("Reason is required");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: cr, error: crErr } = await supabaseAdmin
      .from("crs")
      .select("cr_number")
      .eq("cr_number", data.crNumber)
      .maybeSingle();
    if (crErr) throw new Error(crErr.message);
    if (!cr) throw new Error("CR not found");
    const { error } = await supabaseAdmin.from("cr_updates").insert({
      cr_number: data.crNumber,
      update_text: `[Scrum ${data.date}] ${reason}`,
      created_by: userName,
    } as never);
    if (error) throw new Error(error.message);
    return { ok: true as const };
  });
