// CR Planner — standalone Dev/SIT/UAT/Production timeline planning for
// ITPM. Deliberately independent of every other module: crs is read-only
// reference data here (never written to), and this imports nothing from
// deployment.functions.ts — if this module were deleted, nothing else in
// the app would need to change. One deliberate, explicitly-requested
// exception: PROD Date options are read (SELECT only, never written) from
// the Deployment Planning module's deployment_schedule table, filtered to
// status = 'Planned' — CR Planner has no "add a date" capability of its
// own, it just mirrors what's already scheduled there.
//
// Visibility is scoped to assigned CRs: listActiveCrsForPlanner (ITPM-only)
// and listPlannerGrid only show CRs where the caller is the CR's assigned
// itpm. Admin keeps the app-wide "read-only everywhere" baseline on the
// planner grid and sees every entry regardless of itpm. Both also exclude
// CRs at a closed/terminal workflow status (PLANNER_EXCLUDED_WORKFLOW_STATUSES)
// — for listPlannerGrid this applies even to Admin, since a closed CR has
// nothing left to plan.
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSessionUser } from "@/lib/gate.functions";
import { assertFeatureEnabled } from "@/lib/release-config";
import { addWorkingDays, toIsoDateKey } from "@/lib/working-days";
import { text, optionalText, validated } from "@/lib/validation";
import type { Database } from "@/integrations/supabase/types";

type PlannerRow = Database["public"]["Tables"]["cr_planner"]["Row"];

// ITPM only — no Admin bypass. Editing the planner stays a PMO/BA/ITPM-
// style function-of-record, not an Admin one, matching the spec's
// "Visible only for ITPM users" literally for the write path.
async function assertPlannerActor() {
  assertFeatureEnabled("planner");
  const session = await requireSessionUser();
  if (session.role !== "ITPM") {
    throw new Error("Forbidden: CR Planner is available to ITPM only");
  }
  return session;
}

// ITPM or Admin — Admin gets the app-wide "read-only everywhere" baseline
// on the planner grid and PROD Date list, without unlocking any of the
// edit/add actions above (those still go through assertPlannerActor).
async function assertPlannerViewer() {
  assertFeatureEnabled("planner");
  const session = await requireSessionUser();
  if (session.role !== "ITPM" && !session.isAdmin) {
    throw new Error("Forbidden: CR Planner is available to ITPM and Admin only");
  }
  return session;
}

// Every planner WRITE is limited to CRs where the caller is the assigned
// ITPM — the same scope the grid and remarks list already apply to reads.
// Without this, any ITPM could edit any CR's plan by calling the server
// function directly.
async function assertAssignedItpm(crNumbers: string[], userName: string) {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { data, error } = await supabaseAdmin
    .from("crs")
    .select("cr_number, itpm")
    .in("cr_number", crNumbers);
  if (error) throw new Error(error.message);
  const byNumber = new Map((data ?? []).map((c) => [c.cr_number, c.itpm]));
  const missing = crNumbers.filter((cr) => !byNumber.has(cr));
  if (missing.length > 0) throw new Error(`CR not found: ${missing.join(", ")}`);
  const notOwned = crNumbers.filter((cr) => byNumber.get(cr) !== userName);
  if (notOwned.length > 0) {
    throw new Error(`Forbidden: you are not the assigned ITPM for ${notOwned.join(", ")}`);
  }
}

// Same terminal-status idea as deployment.functions.ts's
// DEPLOYMENT_TERMINAL_WORKFLOW_STATUSES, but a separate, self-contained
// copy — this module intentionally shares no code with the Deployment
// Management module. workflow_status is inconsistently formatted in live
// data (CSV import sometimes writes the raw CMS code with underscores,
// sometimes the space-separated label), so both forms are listed.
const PLANNER_EXCLUDED_WORKFLOW_STATUSES = new Set([
  "28_Deployed in Production",
  "28 Deployed in Production",
  "28_Tech Go Delpoyed in Production",
  "28 Tech Go - Deployed in Production",
  "29_Live and Closed",
  "29 Live and Closed",
  "30_Issue in production",
  "30 Issue in Production",
]);

// ─────────────────────────── Reads ───────────────────────────

// Active CRs eligible to be added to the planner: not dropped, not at a
// Deployed/Closed terminal status, not already in cr_planner, and — since
// this list is ITPM-only (assertPlannerActor) — scoped to CRs where the
// caller is actually the assigned ITPM.
export const listActiveCrsForPlanner = createServerFn({ method: "GET" }).handler(async () => {
  const { userName } = await assertPlannerActor();
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

  // is_dropped is nullable in the live table (not every row has it
  // explicitly set to false) — matching the convention already used in
  // kpi-engine.ts (!cr.is_dropped), NULL counts as "not dropped", not
  // "unknown/excluded". .eq("is_dropped", false) would silently drop
  // every NULL row too, since SQL's NULL = false is never true.
  const [{ data: crs, error: crsErr }, { data: planned, error: plannedErr }] = await Promise.all([
    supabaseAdmin
      .from("crs")
      .select("cr_number, title, workflow_status, itpm")
      .or("is_dropped.is.null,is_dropped.eq.false"),
    supabaseAdmin.from("cr_planner").select("cr_number"),
  ]);
  if (crsErr) throw new Error(crsErr.message);
  if (plannedErr) throw new Error(plannedErr.message);

  const alreadyPlanned = new Set((planned ?? []).map((p) => p.cr_number));

  return (crs ?? [])
    .filter((c) => c.itpm === userName)
    .filter((c) => !alreadyPlanned.has(c.cr_number))
    .filter((c) => !c.workflow_status || !PLANNER_EXCLUDED_WORKFLOW_STATUSES.has(c.workflow_status))
    .map((c) => ({ cr_number: c.cr_number, title: c.title }));
});

// The planner grid — every cr_planner row, merged with its read-only
// display fields from crs (no SQL join, same client-side-merge style
// already used throughout this codebase, e.g. crs.tsx's defectStats map).
// ITPM only sees entries for CRs where they're the assigned ITPM; Admin
// keeps the app-wide "read-only everywhere" baseline and sees every entry.
// A CR that's reached a closed/terminal status (PLANNER_EXCLUDED_WORKFLOW_STATUSES
// — same set listActiveCrsForPlanner uses to block new additions) is
// hidden here too, even if it was added to the planner earlier while still
// active — there's nothing left to plan once a CR has gone live or closed.
export const listPlannerGrid = createServerFn({ method: "GET" }).handler(async () => {
  const { userName, isAdmin } = await assertPlannerViewer();
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

  const { data: planner, error: plannerErr } = await supabaseAdmin.from("cr_planner").select("*");
  if (plannerErr) throw new Error(plannerErr.message);
  if (!planner || planner.length === 0) return [];

  const { data: crs, error: crsErr } = await supabaseAdmin
    .from("crs")
    .select(
      "cr_number, title, application, date_created, date_modified, created_user, workflow_status, itpm",
    )
    .in(
      "cr_number",
      planner.map((p) => p.cr_number),
    );
  if (crsErr) throw new Error(crsErr.message);

  const crByNumber = new Map((crs ?? []).map((c) => [c.cr_number, c]));

  const visible = (
    isAdmin ? planner : planner.filter((p) => crByNumber.get(p.cr_number)?.itpm === userName)
  ).filter((p) => {
    // A hard-dropped CR isn't in "crs" any more — hide its planner row too.
    if (!crByNumber.has(p.cr_number)) return false;
    const status = crByNumber.get(p.cr_number)?.workflow_status;
    return !status || !PLANNER_EXCLUDED_WORKFLOW_STATUSES.has(status);
  });

  return visible.map((p) => {
    const cr = crByNumber.get(p.cr_number);
    return {
      plannerId: p.planner_id,
      crNumber: p.cr_number,
      title: cr?.title ?? null,
      application: cr?.application ?? null,
      dateCreated: cr?.date_created ?? null,
      dateModified: cr?.date_modified ?? null,
      createdUser: cr?.created_user ?? null,
      workflowStatus: cr?.workflow_status ?? null,
      devResource: p.dev_resource,
      devEffort: p.dev_effort,
      devStartDate: p.dev_start_date,
      devEndDate: p.dev_end_date,
      sitEffort: p.sit_effort,
      sitStartDate: p.sit_start_date,
      uatDate: p.uat_date,
      uatSignOffDate: p.uat_sign_off_date,
      finalCrObservationDate: p.final_cr_observation_date,
      prodDate: p.prod_date,
      // Demo dates: read via a loose cast so this works before the
      // migration adding the columns has been run (they're then null).
      brdDemoDate: ((p as Record<string, unknown>).brd_demo_date as string | null) ?? null,
      uatDemoDate: ((p as Record<string, unknown>).uat_demo_date as string | null) ?? null,
      remarks: p.remarks,
    };
  });
});

// PROD Date options — read-only, sourced from the Deployment Planning
// module's deployment_schedule table (status = 'Planned' only). This is a
// self-contained copy of the same query deployment.functions.ts's
// listPlannedSchedules runs, not an import of it, so this file still has
// zero code-level dependency on deployment.functions.ts.
export const listPlannedDeploymentDates = createServerFn({ method: "GET" }).handler(async () => {
  await assertPlannerViewer();
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { data, error } = await supabaseAdmin
    .from("deployment_schedule")
    .select("id, deployment_name, application, deployment_date")
    .eq("status", "Planned")
    .order("deployment_date", { ascending: true });
  if (error) throw new Error(error.message);
  return data;
});

// ─────────────────────────── Writes ───────────────────────────

// Adds each selected CR to the planner. Duplicates are skipped (not a
// hard error for the whole batch) — the route surfaces `skipped` as a
// "already exists in planner" message per the spec.
export const addCrsToPlanner = createServerFn({ method: "POST" })
  .validator(validated(z.object({ crNumbers: z.array(text).max(1000) })))
  .handler(async ({ data }) => {
    const { userName } = await assertPlannerActor();
    if (data.crNumbers.length === 0) throw new Error("Select at least one CR");
    await assertAssignedItpm(data.crNumbers, userName);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { data: existing, error: existingErr } = await supabaseAdmin
      .from("cr_planner")
      .select("cr_number")
      .in("cr_number", data.crNumbers);
    if (existingErr) throw new Error(existingErr.message);
    const existingSet = new Set((existing ?? []).map((e) => e.cr_number));

    const toInsert = data.crNumbers.filter((cr) => !existingSet.has(cr));
    const skipped = data.crNumbers.filter((cr) => existingSet.has(cr));

    if (toInsert.length > 0) {
      const { error: insertErr } = await supabaseAdmin.from("cr_planner").insert(
        toInsert.map((crNumber) => ({
          cr_number: crNumber,
          created_by: userName,
          modified_by: userName,
        })) as never,
      );
      if (insertErr) throw new Error(insertErr.message);
    }

    return { added: toInsert, skipped };
  });

const optionalNumber = z.number().nullable().optional();

export const updatePlannerEntry = createServerFn({ method: "POST" })
  .validator(
    validated(
      z.object({
        crNumber: text,
        devResource: optionalText,
        devEffort: optionalNumber,
        devStartDate: optionalText,
        sitEffort: optionalNumber,
        sitStartDate: optionalText,
        uatSignOffDate: optionalText,
        finalCrObservationDate: optionalText,
        prodDate: optionalText,
        brdDemoDate: optionalText,
        uatDemoDate: optionalText,
      }),
    ),
  )
  .handler(async ({ data }) => {
    const { userName } = await assertPlannerActor();
    await assertAssignedItpm([data.crNumber], userName);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    // Partial update: a field the caller leaves out (undefined) keeps its
    // stored value; an explicit null clears it. The planner screen always
    // sends every field, so it behaves exactly as before; a caller that
    // sends only { crNumber, prodDate } no longer wipes the rest of the row.
    const { data: existing, error: fetchErr } = await supabaseAdmin
      .from("cr_planner")
      .select("*")
      .eq("cr_number", data.crNumber)
      .maybeSingle();
    if (fetchErr) throw new Error(fetchErr.message);

    const pick = <T>(sent: T | null | undefined, stored: T | null | undefined): T | null =>
      sent === undefined ? (stored ?? null) : (sent ?? null);
    const merged = {
      devResource: pick(data.devResource, existing?.dev_resource),
      devEffort: pick(data.devEffort, existing?.dev_effort),
      devStartDate: pick(data.devStartDate, existing?.dev_start_date),
      sitEffort: pick(data.sitEffort, existing?.sit_effort),
      sitStartDate: pick(data.sitStartDate, existing?.sit_start_date),
      uatSignOffDate: pick(data.uatSignOffDate, existing?.uat_sign_off_date),
      finalCrObservationDate: pick(
        data.finalCrObservationDate,
        existing?.final_cr_observation_date,
      ),
      prodDate: pick(data.prodDate, existing?.prod_date),
    };

    if (merged.devResource != null && merged.devResource !== "R1" && merged.devResource !== "R2") {
      throw new Error("Developer must be R1 or R2");
    }
    if (
      merged.devEffort != null &&
      (!Number.isInteger(merged.devEffort) || merged.devEffort <= 0)
    ) {
      throw new Error("Dev Effort must be a whole number greater than zero");
    }
    if (
      merged.sitEffort != null &&
      (!Number.isInteger(merged.sitEffort) || merged.sitEffort <= 0)
    ) {
      throw new Error("SIT Effort must be a whole number greater than zero");
    }
    if (merged.devEffort != null && !merged.devStartDate) {
      throw new Error("Dev Start Date is required when Dev Effort is entered");
    }
    if (merged.sitEffort != null && !merged.sitStartDate) {
      throw new Error("SIT Start Date is required when SIT Effort is entered");
    }
    // Only re-check PROD Date when it is being changed, so an unrelated
    // edit isn't blocked by a schedule that has since completed. It must be
    // a Planned deployment for the CR's own application (same rule as the
    // AI update API).
    if (merged.prodDate && merged.prodDate !== (existing?.prod_date ?? null)) {
      const { data: crApp, error: crAppErr } = await supabaseAdmin
        .from("crs")
        .select("application")
        .eq("cr_number", data.crNumber)
        .maybeSingle();
      if (crAppErr) throw new Error(crAppErr.message);
      if (!crApp?.application)
        throw new Error("This CR has no application, so no deployment can be matched");
      const { data: planned, error: plannedErr } = await supabaseAdmin
        .from("deployment_schedule")
        .select("deployment_date")
        .eq("deployment_date", merged.prodDate)
        .eq("application", crApp.application)
        .eq("status", "Planned")
        .limit(1);
      if (plannedErr) throw new Error(plannedErr.message);
      if (!planned || planned.length === 0)
        throw new Error(
          `PROD Date must be a Planned deployment date for ${crApp.application} (Deployment Schedule)`,
        );
    }

    const { loadHolidaySet } = await import("@/lib/holidays.server");
    const holidays = await loadHolidaySet(supabaseAdmin as never);
    const devEndDate =
      merged.devEffort != null && merged.devStartDate
        ? toIsoDateKey(
            addWorkingDays(new Date(`${merged.devStartDate}T00:00:00`), merged.devEffort, holidays),
          )
        : null;
    const uatDate =
      merged.sitEffort != null && merged.sitStartDate
        ? toIsoDateKey(
            addWorkingDays(new Date(`${merged.sitStartDate}T00:00:00`), merged.sitEffort, holidays),
          )
        : null;

    const payload: Partial<PlannerRow> = {
      dev_resource: merged.devResource,
      dev_effort: merged.devEffort,
      dev_start_date: merged.devStartDate,
      dev_end_date: devEndDate,
      sit_effort: merged.sitEffort,
      sit_start_date: merged.sitStartDate,
      uat_date: uatDate,
      uat_sign_off_date: merged.uatSignOffDate,
      final_cr_observation_date: merged.finalCrObservationDate,
      prod_date: merged.prodDate,
      modified_by: userName,
      modified_at: new Date().toISOString(),
    };
    // Demo dates: only written once the columns exist (the stored row has
    // them) or when a value is actually set, so the planner keeps working
    // before the migration adding them has been run.
    const stored = (existing ?? {}) as Record<string, unknown>;
    const demo: Record<string, string | null> = {};
    for (const [key, col] of [
      ["brdDemoDate", "brd_demo_date"],
      ["uatDemoDate", "uat_demo_date"],
    ] as const) {
      const sent = data[key];
      if (sent === undefined) continue;
      const v = sent ? sent.trim() || null : null;
      if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new Error("Demo dates must be YYYY-MM-DD");
      if (col in stored || v) demo[col] = v;
    }
    Object.assign(payload, demo);

    const { auditedAdminClient } = await import("@/lib/audited-db.server");
    const db = await auditedAdminClient(userName, "manual");
    if (existing) {
      const { error } = await db
        .from("cr_planner")
        .update(payload as never)
        .eq("cr_number", data.crNumber);
      if (error) throw new Error(error.message);
    } else {
      const { error } = await db.from("cr_planner").insert({
        cr_number: data.crNumber,
        created_by: userName,
        ...payload,
      } as never);
      if (error) throw new Error(error.message);
    }

    return { ok: true as const, devEndDate, uatDate };
  });

// ─────────────────────────── Remarks history ───────────────────────────
// Append-only running log of remarks against a planner entry (its own
// cr_planner_remarks table, same shape/convention as cr_updates.functions.ts's
// CR Repository Updates log). cr_planner.remarks itself keeps holding the
// latest entry's text — addPlannerRemark updates both in the same call — so
// grid display, sort, and Excel export keep reading that single column
// unchanged; the history table is purely additive.

// Full remarks history for one planner CR, newest first. Same visibility
// rule as listPlannerGrid: ITPM only sees history for CRs where they're the
// assigned ITPM, Admin sees everything.
export const listPlannerRemarks = createServerFn({ method: "GET" })
  .validator(validated(z.object({ crNumber: text })))
  .handler(async ({ data }) => {
    const { userName, isAdmin } = await assertPlannerViewer();
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    if (!isAdmin) {
      const { data: cr, error: crErr } = await supabaseAdmin
        .from("crs")
        .select("itpm")
        .eq("cr_number", data.crNumber)
        .maybeSingle();
      if (crErr) throw new Error(crErr.message);
      if (!cr || cr.itpm !== userName) {
        throw new Error("Forbidden: not the assigned ITPM for this CR");
      }
    }

    const { data: rows, error } = await supabaseAdmin
      .from("cr_planner_remarks")
      .select("id, remark_text, created_by, created_at")
      .eq("cr_number", data.crNumber)
      .order("created_at", { ascending: false });
    if (error) throw new Error(error.message);
    return rows ?? [];
  });

// Adds a remark to the history and mirrors it onto cr_planner.remarks as
// the latest value. ITPM only, same as every other planner write.
export const addPlannerRemark = createServerFn({ method: "POST" })
  .validator(validated(z.object({ crNumber: text, remarkText: text })))
  .handler(async ({ data }) => {
    const { userName } = await assertPlannerActor();
    const remarkText = data.remarkText.trim();
    if (!remarkText) throw new Error("Remark text is required");
    await assertAssignedItpm([data.crNumber], userName);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { data: planner, error: plannerErr } = await supabaseAdmin
      .from("cr_planner")
      .select("planner_id")
      .eq("cr_number", data.crNumber)
      .maybeSingle();
    if (plannerErr) throw new Error(plannerErr.message);
    if (!planner) throw new Error("CR is not in the planner");

    const { data: row, error: insertErr } = await supabaseAdmin
      .from("cr_planner_remarks")
      .insert({ cr_number: data.crNumber, remark_text: remarkText, created_by: userName } as never)
      .select("id, remark_text, created_by, created_at")
      .single();
    if (insertErr) throw new Error(insertErr.message);

    const { auditedAdminClient } = await import("@/lib/audited-db.server");
    const db = await auditedAdminClient(userName, "manual");
    const { error: updateErr } = await db
      .from("cr_planner")
      .update({
        remarks: remarkText,
        modified_by: userName,
        modified_at: new Date().toISOString(),
      } as never)
      .eq("cr_number", data.crNumber);
    if (updateErr) throw new Error(updateErr.message);

    return row;
  });
