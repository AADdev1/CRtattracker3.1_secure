// Test Case Management — Tester upload + BA/ITPM approver review.
//
// Per-tester CR assignment (crs.tester, assigned via CR Allocation — see
// cr-allocation.functions.ts's assignTester): a Tester only sees, and only
// acts on, CRs assigned to them (assertAssignedTesterForCr below); Admin
// keeps the app-wide "read-only everywhere" oversight bypass. Assignment
// lasts through the whole testing cycle — upload, submit, approval, and
// execution — and is released back to null (reappearing in CR Allocation's
// needs-a-tester pool) once every test case has a final execution outcome.
// No versioning/audit history: re-uploading a CR's test cases deletes the
// existing rows and inserts the new set fresh at 'Pending' — the current
// rows are the only rows that ever exist for a CR.
//
// Uses the service-role client (RLS locked down — see
// supabase/migrations/20260703000000_lock_down_rls.sql), loaded dynamically
// so client.server.ts never reaches the client bundle (this file is
// reachable from route components). Excel parsing (XLSX.read) is safe to
// keep as a static import — the xlsx package works in both environments —
// but is only ever invoked client-side, mirroring the Papa.parse split in
// csv-import.ts.
import * as XLSX from "xlsx";
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import {
  requireSessionUser,
  assertHasRoleOrAdmin,
  assertCanViewTestResults,
  assertCanSeeCrTestResults,
} from "@/lib/gate.functions";
import { canApproveTestCases } from "@/lib/roles";
import { releaseTesterIfDone } from "@/lib/tester-release";
import { loadCr, openObservationCounts, permissionsFor } from "@/lib/observations.functions";
import { normalizeDigits } from "@/lib/test-result-screenshots.functions";
import { assertFeatureEnabled } from "@/lib/release-config";
import { assertFileSizeOk, assertPayloadSizeOk, assertRowCountOk } from "@/lib/upload-limits";
import { text, optionalText, validated } from "@/lib/validation";
import type { Database } from "@/integrations/supabase/types";
import type { SupabaseClient } from "@supabase/supabase-js";

const testCaseUploadRowSchema = z.object({
  test_priority: optionalText,
  test_case_number: text,
  test_case_name: text,
  test_condition: text,
  expected_result: text,
  tester_comments: optionalText,
});

export type TestCaseRow = Database["public"]["Tables"]["test_cases"]["Row"];

export interface TestCaseUploadRow {
  test_priority?: string | null;
  test_case_number: string;
  test_case_name: string;
  test_condition: string;
  expected_result: string;
  tester_comments?: string | null;
}

// Open to any authenticated user — used by CR Repository to show the real,
// test-case-derived testing percentage (tested / total) instead of a
// manually-entered number. Unscoped like the rest of test case management:
// a CR's completion isn't tied to who's viewing it.
export const getTestCaseCompletionByCr = createServerFn({ method: "GET" }).handler(async () => {
  assertFeatureEnabled("testing");
  assertHasRoleOrAdmin(await requireSessionUser());
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { data: testCases, error } = await supabaseAdmin
    .from("test_cases")
    .select("cr_number, execution_status, signed_off_at");
  if (error) throw new Error(error.message);

  const countByCr = new Map<string, number>();
  const testedCountByCr = new Map<string, number>();
  const signedOffCountByCr = new Map<string, number>();
  for (const t of testCases ?? []) {
    countByCr.set(t.cr_number, (countByCr.get(t.cr_number) ?? 0) + 1);
    if (t.execution_status === "Tested") {
      testedCountByCr.set(t.cr_number, (testedCountByCr.get(t.cr_number) ?? 0) + 1);
    }
    if (t.signed_off_at) {
      signedOffCountByCr.set(t.cr_number, (signedOffCountByCr.get(t.cr_number) ?? 0) + 1);
    }
  }

  return Array.from(countByCr.entries()).map(([crNumber, total]) => ({
    cr_number: crNumber,
    testCaseCount: total,
    testedCount: testedCountByCr.get(crNumber) ?? 0,
    /** UAT sign-off: test cases whose results the BA / Business User signed off. */
    signedOffCount: signedOffCountByCr.get(crNumber) ?? 0,
  }));
});

// Tester sees only their own bucket — CRs with crs.tester = them (see
// cr-allocation.functions.ts's assignTester); Admin keeps the app-wide
// "read-only everywhere" baseline and sees every CR regardless of
// assignment, for oversight.
export const listAllCrsForTesting = createServerFn({ method: "GET" }).handler(async () => {
  assertFeatureEnabled("testing");
  const { isAdmin, userName, role } = await requireSessionUser();
  if (!isAdmin && role !== "Tester")
    throw new Error("Forbidden: only Testers can view this screen");
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

  const [{ data: crsRaw, error: crErr }, { data: testCases, error: tcErr }] = await Promise.all([
    supabaseAdmin
      .from("crs")
      .select("cr_number, title, application, ba, itpm, tester, workflow_status, is_dropped")
      .order("cr_number"),
    supabaseAdmin
      .from("test_cases")
      .select(
        "cr_number, status, execution_status, uploaded_date, uploaded_by, approved_by, needs_retest, signed_off_at",
      ),
  ]);
  if (crErr) throw new Error(crErr.message);
  if (tcErr) throw new Error(tcErr.message);

  const crs = isAdmin ? crsRaw : (crsRaw ?? []).filter((c) => c.tester === userName);
  const crNumbers = (crs ?? []).map((c) => c.cr_number);

  // Screenshot and open-observation counts for the bucket's columns.
  const [{ data: shots, error: shotErr }, openObs] = await Promise.all([
    crNumbers.length
      ? supabaseAdmin.from("test_result_screenshots").select("cr_number").in("cr_number", crNumbers)
      : Promise.resolve({ data: [] as { cr_number: string }[], error: null }),
    openObservationCounts(supabaseAdmin, crNumbers),
  ]);
  if (shotErr) throw new Error(shotErr.message);
  const shotsByCr = new Map<string, number>();
  for (const r of shots ?? []) shotsByCr.set(r.cr_number, (shotsByCr.get(r.cr_number) ?? 0) + 1);

  const statusByCr = new Map<string, string>();
  const countByCr = new Map<string, number>();
  const testedCountByCr = new Map<string, number>();
  const signedOffCountByCr = new Map<string, number>();
  const lastUploadByCr = new Map<string, string>();
  const uploadedByCr = new Map<string, string>();
  const approvedByCr = new Map<string, string | null>();
  const needsRetestByCr = new Map<string, boolean>();
  for (const t of testCases ?? []) {
    statusByCr.set(t.cr_number, t.status);
    countByCr.set(t.cr_number, (countByCr.get(t.cr_number) ?? 0) + 1);
    if (t.execution_status === "Tested") {
      testedCountByCr.set(t.cr_number, (testedCountByCr.get(t.cr_number) ?? 0) + 1);
    }
    if (t.signed_off_at) {
      signedOffCountByCr.set(t.cr_number, (signedOffCountByCr.get(t.cr_number) ?? 0) + 1);
    }
    const prev = lastUploadByCr.get(t.cr_number);
    if (!prev || t.uploaded_date > prev) {
      lastUploadByCr.set(t.cr_number, t.uploaded_date);
      uploadedByCr.set(t.cr_number, t.uploaded_by);
      approvedByCr.set(t.cr_number, t.approved_by);
    }
    if (t.needs_retest) needsRetestByCr.set(t.cr_number, true);
  }

  return (crs ?? []).map((cr) => ({
    ...cr,
    testCaseStatus: statusByCr.get(cr.cr_number) ?? "Pending",
    testCaseCount: countByCr.get(cr.cr_number) ?? 0,
    testedCount: testedCountByCr.get(cr.cr_number) ?? 0,
    signedOffCount: signedOffCountByCr.get(cr.cr_number) ?? 0,
    lastUploadedDate: lastUploadByCr.get(cr.cr_number) ?? null,
    uploadedBy: uploadedByCr.get(cr.cr_number) ?? null,
    approvedBy: approvedByCr.get(cr.cr_number) ?? null,
    hasNeedsRetest: needsRetestByCr.get(cr.cr_number) ?? false,
    screenshotCount: shotsByCr.get(cr.cr_number) ?? 0,
    openObservationCount: openObs.get(cr.cr_number) ?? 0,
  }));
});

// A caller passes if they're the CR's assigned Tester (crs.tester — see
// cr-allocation.functions.ts's assignTester), or Admin. Shared by every
// Tester-side write below, so a CR's bucket assignment is a real ownership
// boundary rather than just a filtered view — the "any Tester, shared
// pool" model this file used to document no longer applies once a CR has
// an assigned Tester.
async function assertAssignedTesterForCr(
  supabaseAdmin: SupabaseClient<Database>,
  crNumber: string,
  userName: string,
  isAdmin: boolean,
): Promise<void> {
  if (isAdmin) return;
  const { data: cr, error } = await supabaseAdmin
    .from("crs")
    .select("tester")
    .eq("cr_number", crNumber)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!cr) throw new Error("CR not found");
  if (cr.tester !== userName) {
    throw new Error("Forbidden: this CR is not assigned to you");
  }
}

// Tester (or Admin) only, and only the Tester this CR is assigned to (see
// assertAssignedTesterForCr). Deletes any existing rows for the CR and
// inserts the new set fresh — a full re-upload replaces the batch outright.
export const uploadTestCases = createServerFn({ method: "POST" })
  .validator(validated(z.object({ crNumber: text, rows: z.array(testCaseUploadRowSchema) })))
  .handler(async ({ data }) => {
    assertFeatureEnabled("testing");
    const { userName, isAdmin, role } = await requireSessionUser();
    if (!isAdmin && role !== "Tester")
      throw new Error("Forbidden: only Testers can upload test cases");
    if (data.rows.length === 0) throw new Error("No test case rows to upload");
    assertRowCountOk(data.rows.length);
    assertPayloadSizeOk(data.rows);

    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    await assertAssignedTesterForCr(supabaseAdmin, data.crNumber, userName, isAdmin);

    const { data: cr, error: crErr } = await supabaseAdmin
      .from("crs")
      .select("cr_number")
      .eq("cr_number", data.crNumber)
      .maybeSingle();
    if (crErr) throw new Error(crErr.message);
    if (!cr) throw new Error("CR not found");

    const { data: existing, error: existingErr } = await supabaseAdmin
      .from("test_cases")
      .select("status")
      .eq("cr_number", data.crNumber)
      .limit(1);
    if (existingErr) throw new Error(existingErr.message);
    const currentStatus = existing?.[0]?.status ?? null;
    if (currentStatus === "Submitted" || currentStatus === "Approved") {
      throw new Error(`Cannot upload: test cases for this CR are already ${currentStatus}`);
    }

    data.rows.forEach((row, i) => {
      if (
        !row.test_case_number?.trim() ||
        !row.test_case_name?.trim() ||
        !row.test_condition?.trim() ||
        !row.expected_result?.trim()
      ) {
        throw new Error(
          `Row ${i + 1}: Test Case No, Test Case Name, Test Condition, and Expected Result are required`,
        );
      }
    });

    const { error: deleteErr } = await supabaseAdmin
      .from("test_cases")
      .delete()
      .eq("cr_number", data.crNumber);
    if (deleteErr) throw new Error(deleteErr.message);

    const nowIso = new Date().toISOString();
    const insertRows = data.rows.map((row) => ({
      cr_number: data.crNumber,
      test_priority: row.test_priority?.trim() || null,
      test_case_number: row.test_case_number.trim(),
      test_case_name: row.test_case_name.trim(),
      test_condition: row.test_condition.trim(),
      expected_result: row.expected_result.trim(),
      tester_comments: row.tester_comments?.trim() || null,
      uploaded_by: userName,
      uploaded_date: nowIso,
      status: "Pending" as const,
    }));

    const { error: insertErr } = await supabaseAdmin.from("test_cases").insert(insertRows as never);
    if (insertErr) throw new Error(insertErr.message);

    return { ok: true as const, count: insertRows.length };
  });

// Tester (or Admin) only, and only the Tester this CR is assigned to (see
// assertAssignedTesterForCr). Only rows currently Pending move to
// Submitted.
export const submitTestCases = createServerFn({ method: "POST" })
  .validator(validated(z.object({ crNumber: text })))
  .handler(async ({ data }) => {
    assertFeatureEnabled("testing");
    const { userName, isAdmin, role } = await requireSessionUser();
    if (!isAdmin && role !== "Tester")
      throw new Error("Forbidden: only Testers can submit test cases");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    await assertAssignedTesterForCr(supabaseAdmin, data.crNumber, userName, isAdmin);
    const { data: updated, error } = await supabaseAdmin
      .from("test_cases")
      .update({ status: "Submitted" } as never)
      .eq("cr_number", data.crNumber)
      .eq("status", "Pending")
      .select("id");
    if (error) throw new Error(error.message);
    if (!updated || updated.length === 0) {
      throw new Error("No pending test cases to submit for this CR");
    }
    return { ok: true as const };
  });

// Tester only — deliberately no Admin bypass, unlike every other function
// in this file — and only the Tester this CR is assigned to (see
// assertAssignedTesterForCr; called with isAdmin hardcoded false, since
// there's no Admin bypass to extend here). Only once the CR's test cases
// are Approved — per-row execution outcome, separate from the approval
// workflow status above. Defect Raised requires a defect id; any other
// status clears it.
//
// Once every row for the CR has a final outcome (Tested or Defect Raised —
// i.e. nothing left at the 'Pending' execution default) and no test result
// observation is still open (see tester-release.ts), crs.tester is
// released back to null: the Tester's work on this CR is done, and it
// reappears in CR Allocation's needs-a-tester pool (assignTester,
// cr-allocation.functions.ts). A later defect-import reset
// (defect-import.ts, closing a referenced defect) can put a row back to
// 'Pending' after that — that's fine; the CR simply sits unassigned in the
// pool until someone assigns a tester to pick the retest back up.
export const updateExecutionStatus = createServerFn({ method: "POST" })
  .validator(
    validated(z.object({ testCaseId: text, executionStatus: text, defectId: optionalText })),
  )
  .handler(async ({ data }) => {
    assertFeatureEnabled("testing");
    const { userName, role } = await requireSessionUser();
    if (role !== "Tester") {
      throw new Error("Forbidden: only Testers can update execution status");
    }
    if (data.executionStatus === "Defect Raised" && !data.defectId?.trim()) {
      throw new Error("Defect ID is required when marking a test case as Defect Raised");
    }

    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: row, error: fetchErr } = await supabaseAdmin
      .from("test_cases")
      .select("status, cr_number, test_case_number, signed_off_at")
      .eq("id", data.testCaseId)
      .maybeSingle();
    if (fetchErr) throw new Error(fetchErr.message);
    if (!row) throw new Error("Test case not found");
    if (row.status !== "Approved") {
      throw new Error("Execution status can only be set once the CR's test cases are Approved");
    }
    if (row.signed_off_at) {
      throw new Error(`TC${row.test_case_number} is signed off: its result can't be changed`);
    }
    await assertAssignedTesterForCr(supabaseAdmin, row.cr_number, userName, false);
    // "Tested" here means the same as Submit for evaluation on Test Results.
    const tested = data.executionStatus === "Tested";
    if (tested) await assertHasScreenshot(supabaseAdmin, row.cr_number, row.test_case_number);

    const { error } = await supabaseAdmin
      .from("test_cases")
      .update({
        execution_status: data.executionStatus,
        defect_id: data.executionStatus === "Defect Raised" ? data.defectId!.trim() : null,
        // Any Tester edit counts as "handled" — clears the auto-reset flag
        // set when a defect import found the previously-referenced defect
        // had closed.
        needs_retest: false,
        submitted_for_evaluation_at: tested ? new Date().toISOString() : null,
        submitted_for_evaluation_by: tested ? userName : null,
      } as never)
      .eq("id", data.testCaseId)
      .is("signed_off_at", null);
    if (error) throw new Error(error.message);

    await releaseTesterIfDone(supabaseAdmin, row.cr_number);

    return { ok: true as const };
  });

// ── Test results: submit for evaluation, then sign-off ──────────────────
//
// Once the CR's test case list is Approved and the Tester has uploaded
// screenshots for a test case, the Tester submits that test case's
// results for evaluation: it counts as Tested (the Tested count and
// Testing % everywhere). The CR's BA, or a Business User of its
// application, then signs the results off — one of them is enough — but
// only when none of the test case's observations is still open. A
// sign-off can't be undone: the database keeps a signed-off test case,
// its screenshots and observations as they are, and keeps the CR's
// uat_signoff_percentage (signed off ÷ all test cases) up to date
// (20261218000000_test_result_sign_off.sql). BAs can raise observations
// at any time before the sign-off, also before the Tester submits.

async function assertHasScreenshot(
  supabaseAdmin: SupabaseClient<Database>,
  crNumber: string,
  testCaseNumber: string,
): Promise<void> {
  const { data, error } = await supabaseAdmin
    .from("test_result_screenshots")
    .select("id")
    .eq("cr_number", crNumber)
    .eq("test_case_number_normalized", normalizeDigits(testCaseNumber))
    .limit(1);
  if (error) throw new Error(error.message);
  if (!data || data.length === 0) {
    throw new Error(
      `Upload at least one screenshot for TC${testCaseNumber} before submitting it for evaluation`,
    );
  }
}

async function loadTestCaseForResults(supabaseAdmin: SupabaseClient<Database>, testCaseId: string) {
  const { data, error } = await supabaseAdmin
    .from("test_cases")
    .select(
      "id, cr_number, test_case_number, status, execution_status, submitted_for_evaluation_at, signed_off_at, signed_off_by",
    )
    .eq("id", testCaseId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error("Test case not found");
  return data;
}

// The CR's assigned Tester only (no Admin bypass, like
// updateExecutionStatus).
export const submitForEvaluation = createServerFn({ method: "POST" })
  .validator(validated(z.object({ testCaseId: text })))
  .handler(async ({ data }) => {
    assertFeatureEnabled("testing");
    const { userName, role } = await requireSessionUser();
    if (role !== "Tester") {
      throw new Error("Forbidden: only the CR's Tester can submit results for evaluation");
    }
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const tc = await loadTestCaseForResults(supabaseAdmin, data.testCaseId);
    await assertAssignedTesterForCr(supabaseAdmin, tc.cr_number, userName, false);
    if (tc.status !== "Approved") {
      throw new Error("The CR's test case list must be approved before results can be submitted");
    }
    if (tc.signed_off_at) throw new Error(`TC${tc.test_case_number} is already signed off`);
    if (tc.execution_status === "Tested" && tc.submitted_for_evaluation_at) {
      throw new Error(`TC${tc.test_case_number} is already submitted for evaluation`);
    }
    await assertHasScreenshot(supabaseAdmin, tc.cr_number, tc.test_case_number);

    const { data: updated, error } = await supabaseAdmin
      .from("test_cases")
      .update({
        execution_status: "Tested",
        defect_id: null,
        needs_retest: false,
        submitted_for_evaluation_at: new Date().toISOString(),
        submitted_for_evaluation_by: userName,
      } as never)
      .eq("id", tc.id)
      .is("signed_off_at", null)
      .select("id");
    if (error) throw new Error(error.message);
    if (!updated || updated.length === 0) {
      throw new Error("Someone else just changed this test case. Refresh and try again.");
    }
    await releaseTesterIfDone(supabaseAdmin, tc.cr_number);
    return { ok: true as const };
  });

// The CR's BA, or a Business User of its application. Irreversible.
export const signOffTestCase = createServerFn({ method: "POST" })
  .validator(validated(z.object({ testCaseId: text })))
  .handler(async ({ data }) => {
    assertFeatureEnabled("testing");
    const session = await requireSessionUser();
    assertCanViewTestResults(session);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const tc = await loadTestCaseForResults(supabaseAdmin, data.testCaseId);
    await assertCanSeeCrTestResults(supabaseAdmin, tc.cr_number, session);
    const cr = await loadCr(supabaseAdmin, tc.cr_number);
    if (!permissionsFor(session, cr).canSignOff) {
      throw new Error(
        "Forbidden: only the CR's BA or a Business User of its application can sign off test results",
      );
    }
    const label = `TC${tc.test_case_number}`;
    if (tc.signed_off_at) {
      throw new Error(
        `${label} is already signed off${tc.signed_off_by ? ` by ${tc.signed_off_by}` : ""}`,
      );
    }
    if (tc.execution_status !== "Tested") {
      throw new Error(`${label} hasn't been submitted for evaluation yet`);
    }
    const { data: open, error: openErr } = await supabaseAdmin
      .from("test_result_observations")
      .select("id")
      .eq("cr_number", tc.cr_number)
      .eq("test_case_number_normalized", normalizeDigits(tc.test_case_number))
      .eq("status", "Open");
    if (openErr) throw new Error(openErr.message);
    const openCount = open?.length ?? 0;
    if (openCount > 0) {
      throw new Error(
        `Close the ${openCount} open observation${openCount === 1 ? "" : "s"} on ${label} before signing it off`,
      );
    }

    const { data: updated, error } = await supabaseAdmin
      .from("test_cases")
      .update({
        signed_off_at: new Date().toISOString(),
        signed_off_by: session.userName,
        signed_off_by_role: session.role ?? "Admin",
      } as never)
      .eq("id", tc.id)
      .eq("execution_status", "Tested")
      .is("signed_off_at", null)
      .select("id");
    if (error) throw new Error(error.message);
    if (!updated || updated.length === 0) {
      throw new Error("Someone else just changed this test case. Refresh and try again.");
    }
    const { data: crRow } = await supabaseAdmin
      .from("crs")
      .select("uat_signoff_percentage")
      .eq("cr_number", tc.cr_number)
      .maybeSingle();
    return { ok: true as const, uatSignoffPercentage: crRow?.uat_signoff_percentage ?? null };
  });

// Approver (BA/ITPM, or application SPOC, flagged is_test_case_approver)
// or Admin only. Reuses the existing ba/itpm relation match — same
// mechanism as scoped-data.functions.ts — plus spoc_applications, rather
// than a new per-CR approver table.
export const listSubmittedForApproval = createServerFn({ method: "GET" }).handler(async () => {
  assertFeatureEnabled("testing");
  const { userName, isAdmin, role, isTestCaseApprover, spocApplications } =
    await requireSessionUser();
  // A no-role account can't use the approver flag to get in — the flag is
  // only meaningful paired with an actual staff role.
  if (!canApproveTestCases({ isAdmin, role, isTestCaseApprover })) throw new Error("Forbidden");
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

  const { data: testCases, error: tcErr } = await supabaseAdmin
    .from("test_cases")
    .select("cr_number, uploaded_date, uploaded_by")
    .eq("status", "Submitted");
  if (tcErr) throw new Error(tcErr.message);

  const crNumbers = Array.from(new Set((testCases ?? []).map((t) => t.cr_number)));
  if (crNumbers.length === 0) return [];

  const { data: crs, error: crErr } = await supabaseAdmin
    .from("crs")
    .select("cr_number, title, application, ba, itpm")
    .in("cr_number", crNumbers);
  if (crErr) throw new Error(crErr.message);

  const countByCr = new Map<string, number>();
  const lastUploadByCr = new Map<string, string>();
  const uploadedByCr = new Map<string, string>();
  for (const t of testCases ?? []) {
    countByCr.set(t.cr_number, (countByCr.get(t.cr_number) ?? 0) + 1);
    const prev = lastUploadByCr.get(t.cr_number);
    if (!prev || t.uploaded_date > prev) {
      lastUploadByCr.set(t.cr_number, t.uploaded_date);
      uploadedByCr.set(t.cr_number, t.uploaded_by);
    }
  }

  return (crs ?? [])
    .filter(
      (cr) =>
        isAdmin ||
        cr.ba === userName ||
        cr.itpm === userName ||
        (!!cr.application && spocApplications.includes(cr.application)),
    )
    .map((cr) => ({
      ...cr,
      testCaseCount: countByCr.get(cr.cr_number) ?? 0,
      lastUploadedDate: lastUploadByCr.get(cr.cr_number) ?? null,
      uploadedBy: uploadedByCr.get(cr.cr_number) ?? null,
    }));
});

// Approver or Admin only — per-row inline edit (auto-save on blur, same UX
// as manual_notes in cr-sizes.tsx).
export const updateApproverComment = createServerFn({ method: "POST" })
  .validator(validated(z.object({ testCaseId: text, comment: text.nullable() })))
  .handler(async ({ data }) => {
    assertFeatureEnabled("testing");
    const { userName, isAdmin, role, isTestCaseApprover, spocApplications } =
      await requireSessionUser();
    // A no-role account can't use the approver flag to get in — the flag
    // is only meaningful paired with an actual staff role.
    if (!canApproveTestCases({ isAdmin, role, isTestCaseApprover })) throw new Error("Forbidden");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { data: row, error: fetchErr } = await supabaseAdmin
      .from("test_cases")
      .select("cr_number")
      .eq("id", data.testCaseId)
      .maybeSingle();
    if (fetchErr) throw new Error(fetchErr.message);
    if (!row) throw new Error("Test case not found");

    // Same per-CR ownership check approveTestCases/sendBackTestCases use —
    // being an approver in general doesn't mean you're the BA/ITPM (or
    // application SPOC) for this specific CR.
    await assertApproverForCr(supabaseAdmin, row.cr_number, userName, isAdmin, spocApplications);

    const { error } = await supabaseAdmin
      .from("test_cases")
      .update({ approver_comments: data.comment } as never)
      .eq("id", data.testCaseId);
    if (error) throw new Error(error.message);
    return { ok: true as const };
  });

// A caller passes if they're the CR's BA/ITPM, or if they're a SPOC for
// the CR's application (spoc_applications on user_management) — either
// grants the same approval rights.
async function assertApproverForCr(
  supabaseAdmin: SupabaseClient<Database>,
  crNumber: string,
  userName: string,
  isAdmin: boolean,
  spocApplications: string[],
) {
  if (isAdmin) return;
  const { data: cr, error } = await supabaseAdmin
    .from("crs")
    .select("ba, itpm, application")
    .eq("cr_number", crNumber)
    .maybeSingle();
  if (error) throw new Error(error.message);
  const isSpoc = !!cr?.application && spocApplications.includes(cr.application);
  if (!cr || (cr.ba !== userName && cr.itpm !== userName && !isSpoc)) {
    throw new Error("Forbidden: you are not the BA/ITPM or an application SPOC for this CR");
  }
}

// Approver or Admin only — every Submitted row for the CR moves to
// Approved, stamped with who/when.
export const approveTestCases = createServerFn({ method: "POST" })
  .validator(validated(z.object({ crNumber: text })))
  .handler(async ({ data }) => {
    assertFeatureEnabled("testing");
    const { userName, isAdmin, role, isTestCaseApprover, spocApplications } =
      await requireSessionUser();
    // A no-role account can't use the approver flag to get in — the flag
    // is only meaningful paired with an actual staff role.
    if (!canApproveTestCases({ isAdmin, role, isTestCaseApprover })) throw new Error("Forbidden");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    await assertApproverForCr(supabaseAdmin, data.crNumber, userName, isAdmin, spocApplications);

    const { data: updated, error } = await supabaseAdmin
      .from("test_cases")
      .update({
        status: "Approved",
        approved_by: userName,
        approval_date: new Date().toISOString(),
      } as never)
      .eq("cr_number", data.crNumber)
      .eq("status", "Submitted")
      .select("id");
    if (error) throw new Error(error.message);
    if (!updated || updated.length === 0)
      throw new Error("No submitted test cases to approve for this CR");
    return { ok: true as const };
  });

// Approver or Admin only — every Submitted row for the CR moves to Sent
// Back for Revision. overallComment (if given) fills any row missing its
// own approver_comments; rows with an existing comment keep it as-is.
export const sendBackTestCases = createServerFn({ method: "POST" })
  .validator(validated(z.object({ crNumber: text, overallComment: optionalText })))
  .handler(async ({ data }) => {
    assertFeatureEnabled("testing");
    const { userName, isAdmin, role, isTestCaseApprover, spocApplications } =
      await requireSessionUser();
    // A no-role account can't use the approver flag to get in — the flag
    // is only meaningful paired with an actual staff role.
    if (!canApproveTestCases({ isAdmin, role, isTestCaseApprover })) throw new Error("Forbidden");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    await assertApproverForCr(supabaseAdmin, data.crNumber, userName, isAdmin, spocApplications);

    const { data: rows, error: fetchErr } = await supabaseAdmin
      .from("test_cases")
      .select("id, approver_comments")
      .eq("cr_number", data.crNumber)
      .eq("status", "Submitted");
    if (fetchErr) throw new Error(fetchErr.message);
    if (!rows || rows.length === 0)
      throw new Error("No submitted test cases to send back for this CR");

    const overallComment = data.overallComment?.trim() || null;
    const idsMissingComment = rows.filter((r) => !r.approver_comments?.trim()).map((r) => r.id);
    const idsWithComment = rows.filter((r) => r.approver_comments?.trim()).map((r) => r.id);

    if (idsWithComment.length > 0) {
      const { error } = await supabaseAdmin
        .from("test_cases")
        .update({ status: "Sent Back for Revision" } as never)
        .in("id", idsWithComment);
      if (error) throw new Error(error.message);
    }
    if (idsMissingComment.length > 0) {
      const { error } = await supabaseAdmin
        .from("test_cases")
        .update({ status: "Sent Back for Revision", approver_comments: overallComment } as never)
        .in("id", idsMissingComment);
      if (error) throw new Error(error.message);
    }
    return { ok: true as const };
  });

// Unscoped CR header lookup (cr_number/title/application/ba/itpm/status)
// for the test-case review screen — deliberately NOT relation-scoped like
// getScopedCrs, since any Tester/approver can look at any CR's test cases.
export const getCrTestingHeader = createServerFn({ method: "GET" })
  .validator(validated(z.object({ crNumber: text })))
  .handler(async ({ data }) => {
    assertFeatureEnabled("testing");
    assertHasRoleOrAdmin(await requireSessionUser());
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: cr, error } = await supabaseAdmin
      .from("crs")
      .select("cr_number, title, application, ba, itpm, workflow_status")
      .eq("cr_number", data.crNumber)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!cr) throw new Error("CR not found");
    return cr;
  });

// Returns every test case row for a CR. Open to any authenticated user —
// used both by the Tester's read-only "View Status" and the approver's
// review screen; each route enforces its own authorization on top.
export const getTestCases = createServerFn({ method: "GET" })
  .validator(validated(z.object({ crNumber: text })))
  .handler(async ({ data }) => {
    assertFeatureEnabled("testing");
    const session = await requireSessionUser();
    assertCanViewTestResults(session);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    await assertCanSeeCrTestResults(supabaseAdmin, data.crNumber, session);
    const { data: rows, error } = await supabaseAdmin
      .from("test_cases")
      .select("*")
      .eq("cr_number", data.crNumber)
      .order("test_case_number");
    if (error) throw new Error(error.message);
    return rows ?? [];
  });

const TEST_CASE_FIELD_MAP: Record<string, keyof TestCaseUploadRow> = {
  "Test Priority": "test_priority",
  Priority: "test_priority",
  "Test Case No": "test_case_number",
  "Test Case No.": "test_case_number",
  "Test Case Number": "test_case_number",
  "Test Case Name": "test_case_name",
  "Test Condition": "test_condition",
  "Expected Result": "expected_result",
  "Tester Comments": "tester_comments",
  Comments: "tester_comments",
};

function parseTestCaseWorkbook(buffer: ArrayBuffer): TestCaseUploadRow[] {
  const workbook = XLSX.read(buffer, { type: "array" });
  const firstSheetName = workbook.SheetNames[0];
  if (!firstSheetName) return [];
  const sheet = workbook.Sheets[firstSheetName];
  const json = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: "" });

  return json
    .map((row) => {
      const mapped: TestCaseUploadRow = {
        test_case_number: "",
        test_case_name: "",
        test_condition: "",
        expected_result: "",
      };
      for (const [header, value] of Object.entries(row)) {
        const col = TEST_CASE_FIELD_MAP[header.trim()];
        if (col) mapped[col] = String(value ?? "").trim();
      }
      return mapped;
    })
    .filter((r) => r.test_case_number || r.test_case_name || r.test_condition || r.expected_result);
}

// Client-side parse (needs the browser File object) → server write, same
// split as importCrCsv in csv-import.ts.
export async function uploadTestCaseExcel(crNumber: string, file: File) {
  assertFileSizeOk(file);
  const buffer = await file.arrayBuffer();
  const rows = parseTestCaseWorkbook(buffer);
  if (rows.length === 0) throw new Error("The uploaded file has no test case rows");
  return uploadTestCases({ data: { crNumber, rows } });
}

// Neutralizes spreadsheet formula injection (CWE-1236): a leading
// =, +, -, @, tab, or CR makes Excel/Sheets interpret a cell as a formula
// rather than text. Test case fields are free text supplied by Testers and
// this workbook is opened by a higher-trust BA/ITPM/Admin approver, so a
// malicious value here would execute in the approver's spreadsheet app.
// Prefixing with a leading apostrophe is the standard "force text" marker
// — Excel/Sheets render it as literal text and never evaluate it; values
// that don't start with a risky character pass through unchanged.
const FORMULA_TRIGGER = /^[=+\-@\t\r]/;

function sanitizeCell(value: string): string {
  return FORMULA_TRIGGER.test(value) ? `'${value}` : value;
}

// Builds a workbook client-side from already-fetched rows and triggers a
// browser download — no server round trip (XLSX.writeFile detects the
// browser environment and saves via a Blob, per SheetJS docs).
export function downloadTestCasesExcel(crNumber: string, rows: TestCaseRow[]) {
  const worksheet = XLSX.utils.json_to_sheet(
    rows.map((r) => ({
      "Test Case No": sanitizeCell(r.test_case_number),
      "Test Priority": sanitizeCell(r.test_priority ?? ""),
      "Test Case Name": sanitizeCell(r.test_case_name),
      "Test Condition": sanitizeCell(r.test_condition),
      "Expected Result": sanitizeCell(r.expected_result),
      "Tester Comments": sanitizeCell(r.tester_comments ?? ""),
      "Approver Comments": sanitizeCell(r.approver_comments ?? ""),
      Status: r.status,
      "Uploaded By": sanitizeCell(r.uploaded_by),
      "Uploaded Date": r.uploaded_date,
      "Approved By": sanitizeCell(r.approved_by ?? ""),
      "Approval Date": r.approval_date ?? "",
      "Execution Status": r.execution_status,
      "Defect ID": sanitizeCell(r.defect_id ?? ""),
    })),
  );
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, "Test Cases");
  XLSX.writeFile(workbook, `${crNumber}-test-cases.xlsx`);
}
