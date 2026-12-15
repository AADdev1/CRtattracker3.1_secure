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

/**
 * The after-scrum analysis for a day ("Actionables" button): what the AI
 * posted through POST /api/v1/scrum/summary, newest first, with the
 * client's display name and the titles of the CRs it mentions.
 */
export const getScrumSummary = createServerFn({ method: "GET" })
  .validator(validated(z.object({ date: dateKey })))
  .handler(async ({ data }) => {
    await assertScrumViewer();
    const { db } = await deps();
    const [{ normalizeSummaryContent }, { loadScrumSettings }] = await Promise.all([
      import("@/lib/scrum-summary"),
      import("@/lib/scrum-settings.server"),
    ]);
    const { teamRoster } = await loadScrumSettings(db);
    const { data: rows, error } = await db
      .from("scrum_summaries")
      .select("client_id, headline, content, created_at, updated_at")
      .eq("scrum_date", data.date)
      .order("updated_at", { ascending: false });
    if (error) {
      if (/scrum_summaries/.test(error.message))
        return {
          available: false,
          summaries: [],
          titles: {} as Record<string, string | null>,
          roster: teamRoster,
        };
      throw new Error(error.message);
    }
    const list = (rows ?? []) as {
      client_id: string;
      content: unknown;
      created_at: string;
      updated_at: string;
    }[];
    const names = new Map<string, string>();
    const titles: Record<string, string | null> = {};
    if (list.length) {
      const { data: clients } = await db
        .from("api_clients")
        .select("client_id, display_name")
        .in(
          "client_id",
          list.map((r) => r.client_id),
        );
      for (const c of (clients ?? []) as { client_id: string; display_name: string | null }[])
        if (c.display_name) names.set(c.client_id, c.display_name);
    }
    const summaries = list.map((r) => ({
      clientId: r.client_id,
      clientName: names.get(r.client_id) ?? r.client_id,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      content: normalizeSummaryContent(r.content),
    }));
    const crNumbers = [
      ...new Set(
        summaries.flatMap((s) => [
          ...s.content.actionables.map((a) => a.cr_number),
          ...s.content.discussed.map((d) => d.cr_number),
          ...s.content.cr_changes.map((c) => c.cr_number),
        ]),
      ),
    ].filter((v): v is string => !!v);
    if (crNumbers.length) {
      const { data: crs } = await db
        .from("crs")
        .select("cr_number, title")
        .in("cr_number", crNumbers);
      for (const c of (crs ?? []) as { cr_number: string; title: string | null }[])
        titles[c.cr_number] = c.title;
    }
    return { available: true, summaries, titles, roster: teamRoster };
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

/**
 * The Scrum board for one day: one row per active CR (not dropped, not
 * deployed/closed) with its current stage, the points to discuss and the
 * discussion notes recorded that day. A past day also lists CRs that had
 * points or notes that day even if they have since closed.
 *
 * Discussion notes are remarks tagged "[Scrum YYYY-MM-DD] …" (see
 * saveScrumDiscussion), so they also show in the CR's remarks history.
 */
export const getScrumBoard = createServerFn({ method: "GET" })
  .validator(validated(z.object({ date: dateKey })))
  .handler(async ({ data }) => {
    const session = await assertScrumViewer();
    const d = await deps();
    const [cs, rem, settingsMod, holidaysMod, stage] = await Promise.all([
      import("@/lib/ai-api/cr-state.server"),
      import("@/lib/ai-api/reminders.server"),
      import("@/lib/scrum-settings.server"),
      import("@/lib/holidays.server"),
      import("@/lib/scrum-stage"),
    ]);
    const today = d.istDateKey();
    const isToday = data.date === today;

    const [activeCrs, statuses, points, discussionRows, scrum] = await Promise.all([
      cs.loadCrsByApplications(d.db, null, true),
      cs.loadStatuses(d.db),
      d.loadPointsForDay(d.db, data.date),
      d.loadScrumDiscussions(d.db, data.date),
      d.getScrumSession(d.db, data.date),
    ]);

    // Past days: add CRs that had points/notes that day but are no longer active.
    const activeSet = new Set(activeCrs.map((c) => c.cr_number));
    const extra = [
      ...new Set(
        [...points.map((p) => p.cr_number), ...discussionRows.map((r) => r.cr_number)].filter(
          (n): n is string => !!n && !activeSet.has(n),
        ),
      ),
    ];
    const extraCrs = extra.length ? await cs.loadCrsByNumbers(d.db, extra) : [];
    const crs = [...activeCrs, ...extraCrs.filter((c) => c.is_dropped !== true)];
    const crNumbers = crs.map((c) => c.cr_number);
    const planners = await cs.loadPlanners(d.db, crNumbers);

    // Milestone reminders (today only — they are computed live).
    const remindersByCr = new Map<string, ReturnType<typeof rem.sortReminders>>();
    if (isToday) {
      const withPlanner = activeCrs.filter((c) => planners.has(c.cr_number));
      const [settings, holidays, remarks] = await Promise.all([
        settingsMod.loadScrumSettings(d.db),
        holidaysMod.loadHolidaySet(d.db),
        cs.loadRemarks(
          d.db,
          withPlanner.map((c) => c.cr_number),
        ),
      ]);
      for (const cr of withPlanner) {
        const list = rem.computeRemindersForCr(
          cr,
          planners.get(cr.cr_number)!,
          remarks.get(cr.cr_number) ?? [],
          statuses,
          settings,
          holidays,
          today,
        );
        if (list.length) remindersByCr.set(cr.cr_number, rem.sortReminders(list));
      }
    }

    const toPoint = (p: (typeof points)[number]) => ({
      id: p.id,
      crNumber: p.cr_number,
      bucket: p.bucket,
      text: p.point_text,
      owner: p.owner,
      state: p.closed_on && p.closed_on <= data.date ? ("closed" as const) : ("open" as const),
      openedOn: p.opened_on,
      closedOn: p.closed_on,
      source: p.source,
      createdBy: p.created_by,
      closedBy: p.closed_by,
    });
    const { loadTicketBoard } = await import("@/lib/scrum-tickets.server");
    const ticketBoard = await loadTicketBoard(d.db, data.date, isToday);
    const pointsByCr = new Map<string, ReturnType<typeof toPoint>[]>();
    const generalPoints: ReturnType<typeof toPoint>[] = [];
    for (const p of points) {
      const dto = toPoint(p);
      if (!p.cr_number) {
        // Points raised against a ticket show in the tickets table instead.
        if (!ticketBoard.ticketPointIds.has(p.id)) generalPoints.push(dto);
      } else pointsByCr.set(p.cr_number, [...(pointsByCr.get(p.cr_number) ?? []), dto]);
    }
    const discussionsByCr = new Map<
      string,
      { id: string; text: string; by: string; at: string }[]
    >();
    for (const r of discussionRows) {
      const list = discussionsByCr.get(r.cr_number) ?? [];
      list.push({ id: r.id, text: r.text, by: r.by, at: r.at });
      discussionsByCr.set(r.cr_number, list);
    }

    const liveRows = crs.map((cr) => {
      const { row: statusRow, since } = cs.currentStatusSince(cr, statuses);
      const p = planners.get(cr.cr_number);
      const st = stage.computeStage(statusRow, cr.workflow_status, since, p);
      return {
        crNumber: cr.cr_number,
        title: cr.title,
        application: cr.application,
        itpm: cr.itpm,
        ba: cr.ba,
        tester: cr.tester ?? null,
        devResource: p?.dev_resource ?? null,
        crSize: cr.cr_size,
        statusCode: statusRow?.code ?? cr.workflow_status,
        statusOrder: statusRow?.sort_order ?? 0,
        stage: st,
        active: activeSet.has(cr.cr_number),
        points: pointsByCr.get(cr.cr_number) ?? [],
        discussions: discussionsByCr.get(cr.cr_number) ?? [],
        reminders: (remindersByCr.get(cr.cr_number) ?? []).map((r) => ({
          field: r.field,
          label: r.field_label,
          date: r.date,
          state: r.state,
          message: r.message,
          hasRemarkSinceDue: r.has_remark_since_due,
        })),
      };
    });

    // Daily snapshot (scrum_board_snapshots): while the day is today, every
    // view saves each active CR's row, so the last view of the day wins.
    // A past day shows the rows as saved that day, with that day's points
    // and notes; days before snapshots existed fall back to current values.
    type LiveRow = (typeof liveRows)[number];
    type SnapRow = Omit<LiveRow, "points" | "discussions" | "active">;
    const toSnap = ({ points: _p, discussions: _d, active: _a, ...rest }: LiveRow): SnapRow => rest;
    let rows: LiveRow[] = liveRows;
    let snapshot: "live" | "saved" | "none" = isToday ? "live" : "none";
    try {
      if (isToday) {
        const snapRows = liveRows
          .filter((r) => r.active)
          .map((r) => ({
            scrum_date: data.date,
            cr_number: r.crNumber,
            row_data: toSnap(r),
            captured_at: new Date().toISOString(),
          }));
        for (const part of chunkRows(snapRows, 200)) {
          const { error } = await d.db
            .from("scrum_board_snapshots")
            .upsert(part, { onConflict: "scrum_date,cr_number" });
          if (error) throw error;
        }
      } else {
        const { data: snaps, error } = await d.db
          .from("scrum_board_snapshots")
          .select("cr_number, row_data")
          .eq("scrum_date", data.date);
        if (error) throw error;
        const saved = (snaps ?? []) as { cr_number: string; row_data: SnapRow }[];
        if (saved.length) {
          snapshot = "saved";
          const savedSet = new Set(saved.map((x) => x.cr_number));
          rows = [
            ...saved.map((x) => ({
              ...x.row_data,
              active: true,
              points: pointsByCr.get(x.cr_number) ?? [],
              discussions: discussionsByCr.get(x.cr_number) ?? [],
            })),
            // CRs with points/notes that day that weren't in the snapshot.
            ...liveRows.filter(
              (r) => !savedSet.has(r.crNumber) && (r.points.length || r.discussions.length),
            ),
          ];
        }
      }
    } catch (e) {
      // Snapshot table missing (SQL not run yet) or unreachable: the board
      // still works on current values.
      console.warn("scrum snapshot skipped:", e instanceof Error ? e.message : e);
    }

    rows.sort(
      (a, b) =>
        stage.PHASE_ORDER.indexOf(a.stage.phase) - stage.PHASE_ORDER.indexOf(b.stage.phase) ||
        b.statusOrder - a.statusOrder ||
        a.crNumber.localeCompare(b.crNumber, undefined, { numeric: true }),
    );

    const canWrite = session.role === "PMO" || session.role === "ITPM" || session.role === "BA";
    return {
      date: data.date,
      today,
      isToday,
      canWrite: canWrite && isToday && scrum?.status !== "locked",
      rows,
      generalPoints,
      snapshot,
      tickets: ticketBoard.rows,
      ticketsAvailable: ticketBoard.available,
    };
  });

function chunkRows<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** Everything about one CR, for the popup opened from the CR number. */
export const getScrumCrDetail = createServerFn({ method: "GET" })
  .validator(validated(z.object({ crNumber: text })))
  .handler(async ({ data }) => {
    await assertScrumViewer();
    const d = await deps();
    const cs = await import("@/lib/ai-api/cr-state.server");
    const [crRows, statuses] = await Promise.all([
      cs.loadCrsByNumbers(d.db, [data.crNumber]),
      cs.loadStatuses(d.db),
    ]);
    const cr = crRows[0];
    if (!cr) throw new Error(`CR ${data.crNumber} not found`);
    const [plannerRes, remarks, pointsRes, historyRes] = await Promise.all([
      d.db.from("cr_planner").select("*").eq("cr_number", cr.cr_number).maybeSingle(),
      cs.loadRemarks(d.db, [cr.cr_number]),
      d.db
        .from("scrum_points")
        .select("id, point_text, bucket, owner, state, opened_on, closed_on, source, created_by")
        .eq("cr_number", cr.cr_number)
        .order("opened_on", { ascending: false })
        .limit(30),
      d.db
        .from("cr_field_history")
        .select(
          "id, table_name, field_name, old_value, new_value, changed_by, change_source, changed_at",
        )
        .eq("cr_number", cr.cr_number)
        .order("changed_at", { ascending: false })
        .limit(50),
    ]);
    for (const r of [plannerRes, pointsRes, historyRes])
      if (r.error) throw new Error(r.error.message);

    // Status timeline from the s##_* timestamp columns.
    const timeline = statuses
      .map((s) => ({ code: s.code, label: s.label, at: String(cr[s.db_column] ?? "") }))
      .filter((t) => !!t.at)
      .sort((a, b) => String(a.at).localeCompare(String(b.at)));
    const statusRow = cs.currentStatusSince(cr, statuses).row;
    type Scalar = string | number | boolean | null;
    const scalar = (v: unknown): Scalar =>
      v == null || typeof v === "string" || typeof v === "number" || typeof v === "boolean"
        ? ((v ?? null) as Scalar)
        : String(v);
    const fields: Record<string, Scalar> = {};
    for (const [k, v] of Object.entries(cr)) if (!/^s\d/.test(k)) fields[k] = scalar(v);
    let plannerFields: Record<string, Scalar> | null = null;
    if (plannerRes.data) {
      plannerFields = {};
      for (const [k, v] of Object.entries(plannerRes.data as Record<string, unknown>))
        plannerFields[k] = scalar(v);
    }

    return {
      crNumber: cr.cr_number,
      statusLabel: statusRow?.label ?? cr.workflow_status,
      cr: fields,
      planner: plannerFields,
      timeline,
      remarks: (remarks.get(cr.cr_number) ?? []).slice(0, 30),
      points: (pointsRes.data ?? []) as {
        id: string;
        point_text: string;
        bucket: string;
        owner: string | null;
        state: string;
        opened_on: string;
        closed_on: string | null;
        source: string;
        created_by: string | null;
      }[],
      history: (historyRes.data ?? []) as {
        id: string;
        table_name: string;
        field_name: string;
        old_value: string | null;
        new_value: string | null;
        changed_by: string | null;
        change_source: string;
        changed_at: string;
      }[],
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
      z.object({
        date: dateKey,
        crNumber: optionalText,
        ticketId: z.string().uuid().nullable().optional(),
        bucket,
        text,
        owner: optionalText,
      }),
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
    const ticketId = data.ticketId ?? null;
    if (ticketId) {
      const { data: t, error } = await d.db
        .from("prod_support_tickets")
        .select("id")
        .eq("id", ticketId)
        .maybeSingle();
      if (error) throw new Error(error.message);
      if (!t) throw new Error("Ticket not found");
    }
    const scrum = await d.ensureScrumSession(d.db, data.date);
    if (scrum.status === "locked") throw new Error("This scrum is locked");
    const { error } = await d.db.from("scrum_points").insert({
      scrum_id: scrum.id,
      cr_number: crNumber,
      ...(ticketId ? { ticket_id: ticketId } : {}),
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
 * Saves the discussion note for a CR on today's scrum ("Discussion Notes"
 * column) — one note per CR per day: saving again replaces it, saving it
 * empty removes it. Stored as a remark tagged "[Scrum YYYY-MM-DD]": in the
 * CR Planner remarks log (and as the planner's current remark) when the CR
 * is in the planner, otherwise in the CR Repository updates log. Either
 * way it shows in the CR's remarks history and the AI reads it.
 */
export const saveScrumDiscussion = createServerFn({ method: "POST" })
  .validator(validated(z.object({ crNumber: text, date: dateKey, note: z.string().max(2000) })))
  .handler(async ({ data }) => {
    const { userName } = await assertScrumWriter();
    const d = await deps();
    if (data.date !== d.istDateKey())
      throw new Error("Discussion notes can only be edited on the day of the scrum");
    const note = data.note.trim();
    const existingSession = await d.getScrumSession(d.db, data.date);
    if (existingSession?.status === "locked") throw new Error("This scrum is locked");
    const { data: cr, error: crErr } = await d.db
      .from("crs")
      .select("cr_number")
      .eq("cr_number", data.crNumber)
      .maybeSingle();
    if (crErr) throw new Error(crErr.message);
    if (!cr) throw new Error("CR not found");
    const { data: planner, error: pErr } = await d.db
      .from("cr_planner")
      .select("planner_id")
      .eq("cr_number", data.crNumber)
      .maybeSingle();
    if (pErr) throw new Error(pErr.message);

    const { scrumTag } = await import("@/lib/scrum-stage");
    const tagged = `${scrumTag(data.date)} ${note}`;
    const [existing] = await d.loadScrumDiscussions(d.db, data.date, data.crNumber);
    const col = (t: string) => (t === "cr_planner_remarks" ? "remark_text" : "update_text");

    if (existing) {
      if (!note) {
        const { error } = await d.db.from(existing.table).delete().eq("id", existing.id);
        if (error) throw new Error(error.message);
      } else {
        const { error } = await d.db
          .from(existing.table)
          .update({ [col(existing.table)]: tagged })
          .eq("id", existing.id);
        if (error) throw new Error(error.message);
      }
    } else if (note) {
      await d.ensureScrumSession(d.db, data.date);
      const table = planner ? "cr_planner_remarks" : "cr_updates";
      const { error } = await d.db
        .from(table)
        .insert({ cr_number: data.crNumber, [col(table)]: tagged, created_by: userName });
      if (error) throw new Error(error.message);
    } else {
      return { ok: true as const };
    }

    // Keep the planner's "current remark" in step, as addPlannerRemark does.
    if (planner && note) {
      const { auditedAdminClient } = await import("@/lib/audited-db.server");
      const adb = await auditedAdminClient(userName, "manual");
      const { error } = await adb
        .from("cr_planner")
        .update({
          remarks: tagged,
          modified_by: userName,
          modified_at: new Date().toISOString(),
        } as never)
        .eq("cr_number", data.crNumber);
      if (error) throw new Error(error.message);
    }
    return { ok: true as const };
  });

/**
 * Discussion note for a production support ticket on today's scrum — one
 * per ticket per day (saving again replaces it, empty removes it), stored
 * in the ticket's remarks tagged "[Scrum YYYY-MM-DD]".
 */
export const saveTicketDiscussion = createServerFn({ method: "POST" })
  .validator(
    validated(z.object({ ticketId: z.string().uuid(), date: dateKey, note: z.string().max(2000) })),
  )
  .handler(async ({ data }) => {
    const { userName } = await assertScrumWriter();
    const d = await deps();
    if (data.date !== d.istDateKey())
      throw new Error("Discussion notes can only be edited on the day of the scrum");
    const existingSession = await d.getScrumSession(d.db, data.date);
    if (existingSession?.status === "locked") throw new Error("This scrum is locked");
    const note = data.note.trim();
    const { scrumTag } = await import("@/lib/scrum-stage");
    const tag = scrumTag(data.date);
    const { data: existing, error: exErr } = await d.db
      .from("prod_support_ticket_remarks")
      .select("id")
      .eq("ticket_id", data.ticketId)
      .like("remark_text", `${tag}%`)
      .limit(1);
    if (exErr) throw new Error(exErr.message);
    const row = (existing ?? [])[0] as { id: string } | undefined;
    if (row && !note) {
      const { error } = await d.db.from("prod_support_ticket_remarks").delete().eq("id", row.id);
      if (error) throw new Error(error.message);
    } else if (row) {
      const { error } = await d.db
        .from("prod_support_ticket_remarks")
        .update({ remark_text: `${tag} ${note}` })
        .eq("id", row.id);
      if (error) throw new Error(error.message);
    } else if (note) {
      await d.ensureScrumSession(d.db, data.date);
      const { error } = await d.db.from("prod_support_ticket_remarks").insert({
        ticket_id: data.ticketId,
        remark_text: `${tag} ${note}`,
        created_by: userName,
      });
      if (error) throw new Error(error.message);
    }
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
