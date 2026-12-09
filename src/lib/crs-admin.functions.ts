// CR operations that aren't part of BA/ITPM scoping — CR Size Management
// and the CR Repository's status-update dialog. Reads are open to any
// logged-in user; writes are restricted to Admin/PMO/BA/ITPM (Testers only
// use the Test Case Management module and have no business reason to edit
// CR data). RLS is locked down, so these go through the service-role
// client instead of the anon client.
//
// CR Size Management specifically (listAllCrsForSizeManagement/
// updateCrSizeAndNotes/bulkUpdateCrSize/bulkDropCrs) is further scoped for
// ITPM/BA: they only see and can only modify CRs where they're the CR's
// ba/itpm — same ownership rule used for Deployment Planning's assign/
// remove-CR actions (see deployment.functions.ts). PMO keeps unrestricted
// visibility/edit here, matching PMO's "sees all CRs" rule elsewhere
// (scoped-data.functions.ts). updateCrWorkflowStatus (the CR Repository's
// status dialog, a separate screen) is intentionally NOT scoped this way.
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSessionUser, assertHasRoleOrAdmin } from "@/lib/gate.functions";
import { text, optionalText, validated } from "@/lib/validation";

// No .min(1) — bulkUpdateCrSize/bulkDropCrs treat an empty array as a
// no-op success (existing behavior, not something to start rejecting).
const crNumbers = z.array(text).max(1000);

// Deliberately does NOT include isAdmin — CR size/notes/workflow-status
// edits are a PMO/BA/ITPM function-of-record, not an Admin one.
async function assertCrEditAccess() {
  const session = await requireSessionUser();
  if (session.role !== "PMO" && session.role !== "BA" && session.role !== "ITPM") {
    throw new Error("Forbidden: only PMO, BA, or ITPM can modify CR data");
  }
  return session;
}

export const listAllCrsForSizeManagement = createServerFn({ method: "GET" }).handler(async () => {
  const session = await requireSessionUser();
  assertHasRoleOrAdmin(session);
  const { role, userName } = session;
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { data, error } = await supabaseAdmin
    .from("crs")
    .select(
      "cr_number, title, application, cr_size, manual_notes, is_dropped, ba, itpm, workflow_status",
    )
    .order("cr_number");
  if (error) throw new Error(error.message);

  // ITPM/BA only see CRs where they're the ba/itpm; PMO and Admin see all.
  if (role === "ITPM" || role === "BA") {
    return (data ?? []).filter((c) => c.ba === userName || c.itpm === userName);
  }
  return data;
});

export const updateCrSizeAndNotes = createServerFn({ method: "POST" })
  .validator(
    validated(z.object({ crNumber: text, cr_size: optionalText, manual_notes: optionalText })),
  )
  .handler(async ({ data }) => {
    const { role, userName } = await assertCrEditAccess();
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    if (role === "ITPM" || role === "BA") {
      const { data: cr, error: crErr } = await supabaseAdmin
        .from("crs")
        .select("ba, itpm")
        .eq("cr_number", data.crNumber)
        .maybeSingle();
      if (crErr) throw new Error(crErr.message);
      if (!cr || (cr.ba !== userName && cr.itpm !== userName)) {
        throw new Error(`Forbidden: you are not the BA/ITPM for ${data.crNumber}`);
      }
    }

    const payload: Record<string, unknown> = {};
    if (data.cr_size !== undefined) payload.cr_size = data.cr_size;
    if (data.manual_notes !== undefined) payload.manual_notes = data.manual_notes;
    const { auditedAdminClient } = await import("@/lib/audited-db.server");
    const db = await auditedAdminClient(userName, "manual");
    const { error } = await db
      .from("crs")
      .update(payload as never)
      .eq("cr_number", data.crNumber);
    if (error) throw new Error(error.message);
    return { ok: true as const };
  });

export const bulkUpdateCrSize = createServerFn({ method: "POST" })
  .validator(validated(z.object({ crNumbers, cr_size: text.nullable() })))
  .handler(async ({ data }) => {
    const { role, userName } = await assertCrEditAccess();
    if (data.crNumbers.length === 0) return { ok: true as const };
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    if (role === "ITPM" || role === "BA") {
      const { data: crs, error: crsErr } = await supabaseAdmin
        .from("crs")
        .select("cr_number, ba, itpm")
        .in("cr_number", data.crNumbers);
      if (crsErr) throw new Error(crsErr.message);
      const notOwned = (crs ?? []).filter((c) => c.ba !== userName && c.itpm !== userName);
      if (notOwned.length > 0) {
        throw new Error(
          `Forbidden: you are not the BA/ITPM for ${notOwned.map((c) => c.cr_number).join(", ")}`,
        );
      }
    }

    const { auditedAdminClient } = await import("@/lib/audited-db.server");
    const db = await auditedAdminClient(userName, "manual");
    const { error } = await db
      .from("crs")
      .update({ cr_size: data.cr_size } as never)
      .in("cr_number", data.crNumbers);
    if (error) throw new Error(error.message);
    return { ok: true as const };
  });

export const bulkDropCrs = createServerFn({ method: "POST" })
  .validator(validated(z.object({ crNumbers })))
  .handler(async ({ data }) => {
    const { role, userName } = await assertCrEditAccess();
    if (data.crNumbers.length === 0) return { ok: true as const };
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    if (role === "ITPM" || role === "BA") {
      const { data: crs, error: crsErr } = await supabaseAdmin
        .from("crs")
        .select("cr_number, ba, itpm")
        .in("cr_number", data.crNumbers);
      if (crsErr) throw new Error(crsErr.message);
      const notOwned = (crs ?? []).filter((c) => c.ba !== userName && c.itpm !== userName);
      if (notOwned.length > 0) {
        throw new Error(
          `Forbidden: you are not the BA/ITPM for ${notOwned.map((c) => c.cr_number).join(", ")}`,
        );
      }
    }

    const { auditedAdminClient } = await import("@/lib/audited-db.server");
    const db = await auditedAdminClient(userName, "manual");
    const { error } = await db
      .from("crs")
      .update({ is_dropped: true } as never)
      .in("cr_number", data.crNumbers);
    if (error) throw new Error(error.message);
    return { ok: true as const };
  });

export const updateCrWorkflowStatus = createServerFn({ method: "POST" })
  .validator(validated(z.object({ crNumber: text, code: text })))
  .handler(async ({ data }) => {
    const { userName } = await assertCrEditAccess();
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    // The status is looked up by its code, and the code form is what gets
    // stored — the same form the CSV import writes, so crs.workflow_status
    // has one format (see migration 20261209000000_workflow_status_code_form).
    // db_column comes from the lookup row, never from the caller, so the
    // dynamic key below can only ever be a real workflow-status column.
    const { data: statusRow, error: statusErr } = await supabaseAdmin
      .from("workflow_statuses")
      .select("code, db_column")
      .eq("code", data.code)
      .maybeSingle();
    if (statusErr) throw new Error(statusErr.message);
    if (!statusRow) throw new Error("Invalid workflow status");

    const nowIso = new Date().toISOString();
    const payload: Record<string, unknown> = {
      workflow_status: statusRow.code,
      date_modified: nowIso,
      [statusRow.db_column]: nowIso,
    };
    const { auditedAdminClient } = await import("@/lib/audited-db.server");
    const db = await auditedAdminClient(userName, "manual");
    const { error } = await db
      .from("crs")
      .update(payload as never)
      .eq("cr_number", data.crNumber);
    if (error) throw new Error(error.message);
    return { ok: true as const };
  });

// ─────────────────────────── Hard drop ───────────────────────────
// A hard-dropped CR is hidden everywhere: "crs" is a view that leaves
// those rows out (migration 20261211010000_crs_hard_drop.sql), so these
// functions work on the underlying table crs_all. Its KPI results are
// deleted; a restore brings the CR back and the caller recalculates KPIs.

async function crsAllDb(userName: string) {
  const { auditedAdminClient } = await import("@/lib/audited-db.server");
  // crs_all isn't in the generated types; use an untyped handle.
  return (await auditedAdminClient(
    userName,
    "manual",
  )) as unknown as import("@supabase/supabase-js").SupabaseClient;
}

function hardDropSetupError(message: string): Error {
  return /crs_all|is_hard_dropped/.test(message)
    ? new Error("Hard drop isn't set up yet: run the 11-Dec Supabase SQL script first.")
    : new Error(message);
}

async function assertOwnsAll(
  db: import("@supabase/supabase-js").SupabaseClient,
  role: string | null,
  userName: string,
  crNumbers: string[],
) {
  if (role !== "ITPM" && role !== "BA") return;
  const { data, error } = await db
    .from("crs_all")
    .select("cr_number, ba, itpm")
    .in("cr_number", crNumbers);
  if (error) throw hardDropSetupError(error.message);
  const notOwned = (
    (data ?? []) as { cr_number: string; ba: string | null; itpm: string | null }[]
  ).filter((c) => c.ba !== userName && c.itpm !== userName);
  if (notOwned.length > 0) {
    throw new Error(
      `Forbidden: you are not the BA/ITPM for ${notOwned.map((c) => c.cr_number).join(", ")}`,
    );
  }
}

export const hardDropCrs = createServerFn({ method: "POST" })
  .validator(
    validated(
      z.object({
        crNumbers: z.array(text).min(1).max(1000),
        reason: z.string().trim().min(1, "A reason is required").max(500),
      }),
    ),
  )
  .handler(async ({ data }) => {
    const { role, userName } = await assertCrEditAccess();
    const db = await crsAllDb(userName);
    await assertOwnsAll(db, role, userName, data.crNumbers);
    const { error } = await db
      .from("crs_all")
      .update({
        is_hard_dropped: true,
        hard_dropped_at: new Date().toISOString(),
        hard_dropped_by: userName,
        hard_drop_reason: data.reason,
      })
      .in("cr_number", data.crNumbers);
    if (error) throw hardDropSetupError(error.message);
    // No KPIs for a hard-dropped CR.
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { error: kErr } = await supabaseAdmin
      .from("kpi_results")
      .delete()
      .in("cr_number", data.crNumbers);
    if (kErr) throw new Error(kErr.message);
    return { ok: true as const, count: data.crNumbers.length };
  });

export const listHardDroppedCrs = createServerFn({ method: "GET" }).handler(async () => {
  const session = await requireSessionUser();
  assertHasRoleOrAdmin(session);
  const { getDb } = await import("@/lib/ai-api/db.server");
  const db = await getDb();
  const { data, error } = await db
    .from("crs_all")
    .select(
      "cr_number, title, application, workflow_status, ba, itpm, hard_dropped_at, hard_dropped_by, hard_drop_reason",
    )
    .eq("is_hard_dropped", true)
    .order("hard_dropped_at", { ascending: false });
  if (error) return { available: false as const, rows: [] };
  return {
    available: true as const,
    rows: (data ?? []) as {
      cr_number: string;
      title: string | null;
      application: string | null;
      workflow_status: string | null;
      ba: string | null;
      itpm: string | null;
      hard_dropped_at: string | null;
      hard_dropped_by: string | null;
      hard_drop_reason: string | null;
    }[],
  };
});

export const restoreHardDroppedCrs = createServerFn({ method: "POST" })
  .validator(validated(z.object({ crNumbers: z.array(text).min(1).max(1000) })))
  .handler(async ({ data }) => {
    const { role, userName } = await assertCrEditAccess();
    const db = await crsAllDb(userName);
    await assertOwnsAll(db, role, userName, data.crNumbers);
    const { error } = await db
      .from("crs_all")
      .update({
        is_hard_dropped: false,
        hard_dropped_at: null,
        hard_dropped_by: null,
        hard_drop_reason: null,
      })
      .in("cr_number", data.crNumbers);
    if (error) throw hardDropSetupError(error.message);
    return { ok: true as const, count: data.crNumbers.length };
  });
