// Test result observations: a point a BA or Business User raises on a test
// result, with a thread of remarks under it. See
// supabase/migrations/20261216010000_test_result_observations.sql.
//
// Who can do what, per CR:
//   - View:          everyone who can view the CR's test results
//                    (Business Users: only their own applications).
//   - Raise:         the CR's BA, or a Business User of its application.
//   - Remark:        the above, plus the CR's assigned Tester and its ITPM.
//   - Close/Reopen:  the CR's BA, or a Business User of its application,
//                    always with a remark.
//   - Sign off a test case's results (test-cases.functions.ts): the same
//     people as Close; submitting results for evaluation: the CR's Tester.
//   - PMO and Admin: read-only.
//   - Once a test case is signed off, nothing on it changes any more: no
//     new observation, remark, reopening or screenshot (the database
//     refuses these too: 20261218000000_test_result_sign_off.sql).
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import {
  requireSessionUser,
  assertCanViewTestResults,
  assertCanSeeCrTestResults,
  type StaffRole,
} from "@/lib/gate.functions";
import { assertFeatureEnabled } from "@/lib/release-config";
import { validated, text, optionalText } from "@/lib/validation";
import { normalizeDigits } from "@/lib/test-result-screenshots.functions";
import { releaseTesterIfDone } from "@/lib/tester-release";
import type { Database } from "@/integrations/supabase/types";
import type { SupabaseClient } from "@supabase/supabase-js";

// Observation subjects and remarks are short notes, but longer than the
// 500-character single-field cap.
const REMARK_MAX = 4000;
const remarkText = z.string().trim().min(1, "Remark can't be empty").max(REMARK_MAX);

type Session = Awaited<ReturnType<typeof requireSessionUser>>;
type CrForObservations = {
  cr_number: string;
  application: string | null;
  ba: string | null;
  itpm: string | null;
  tester: string | null;
};

export type ObservationRemark =
  Database["public"]["Tables"]["test_result_observation_remarks"]["Row"];
export type Observation = Database["public"]["Tables"]["test_result_observations"]["Row"] & {
  remarks: ObservationRemark[];
};

export type ObservationPermissions = {
  canRaise: boolean;
  canRemark: boolean;
  canClose: boolean;
  /** Sign off a submitted test case's results (BA / Business User). */
  canSignOff: boolean;
  /** Submit a test case's results for evaluation (the CR's Tester). */
  canSubmit: boolean;
};

export function permissionsFor(session: Session, cr: CrForObservations): ObservationPermissions {
  const role: StaffRole | null = session.role;
  const isCrBa = role === "BA" && !!cr.ba && cr.ba === session.userName;
  const isAppBusinessUser =
    role === "Business User" &&
    !!cr.application &&
    session.spocApplications.includes(cr.application);
  const isCrTester = role === "Tester" && !!cr.tester && cr.tester === session.userName;
  const isCrItpm = role === "ITPM" && !!cr.itpm && cr.itpm === session.userName;
  const owner = isCrBa || isAppBusinessUser;
  return {
    canRaise: owner,
    canRemark: owner || isCrTester || isCrItpm,
    canClose: owner,
    canSignOff: owner,
    canSubmit: isCrTester,
  };
}

/** The test case of this CR whose number has these digits, if it is signed off. */
export async function signedOffTestCase(
  supabaseAdmin: SupabaseClient<Database>,
  crNumber: string,
  tcNormalized: string,
): Promise<{ test_case_number: string; signed_off_by: string | null } | null> {
  const { data, error } = await supabaseAdmin
    .from("test_cases")
    .select("test_case_number, signed_off_at, signed_off_by")
    .eq("cr_number", crNumber)
    .not("signed_off_at", "is", null);
  if (error) throw new Error(error.message);
  return (data ?? []).find((t) => normalizeDigits(t.test_case_number) === tcNormalized) ?? null;
}

async function assertNotSignedOff(
  supabaseAdmin: SupabaseClient<Database>,
  crNumber: string,
  tcNormalized: string,
  what: string,
) {
  const tc = await signedOffTestCase(supabaseAdmin, crNumber, tcNormalized);
  if (tc) throw new Error(`TC${tc.test_case_number} is signed off: ${what}`);
}

export async function loadCr(
  supabaseAdmin: SupabaseClient<Database>,
  crNumber: string,
): Promise<CrForObservations> {
  const { data, error } = await supabaseAdmin
    .from("crs")
    .select("cr_number, application, ba, itpm, tester")
    .eq("cr_number", crNumber)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error("CR not found");
  return data as CrForObservations;
}

async function sessionAndCr(crNumber: string) {
  assertFeatureEnabled("testing");
  const session = await requireSessionUser();
  assertCanViewTestResults(session);
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  await assertCanSeeCrTestResults(supabaseAdmin, crNumber, session);
  const cr = await loadCr(supabaseAdmin, crNumber);
  return { session, cr, supabaseAdmin, perms: permissionsFor(session, cr) };
}

async function loadObservation(supabaseAdmin: SupabaseClient<Database>, observationId: string) {
  const { data, error } = await supabaseAdmin
    .from("test_result_observations")
    .select("*")
    .eq("id", observationId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error("Observation not found");
  return data;
}

// A screenshot named on an observation or remark must belong to the same
// CR and test case.
async function assertScreenshotBelongs(
  supabaseAdmin: SupabaseClient<Database>,
  screenshotId: string,
  crNumber: string,
  tcNormalized: string,
) {
  const { data, error } = await supabaseAdmin
    .from("test_result_screenshots")
    .select("id, cr_number, test_case_number_normalized")
    .eq("id", screenshotId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data || data.cr_number !== crNumber || data.test_case_number_normalized !== tcNormalized) {
    throw new Error("Screenshot not found for this test case");
  }
}

function roleLabel(session: Session): string {
  return session.role ?? (session.isAdmin ? "Admin" : "Unknown");
}

// When an observation is raised or reopened on a CR whose Tester was
// already released, the CR goes back to the Tester who uploaded the
// evidence, so the observation lands in someone's bucket.
async function restoreTesterIfReleased(
  supabaseAdmin: SupabaseClient<Database>,
  cr: CrForObservations,
  screenshotId: string | null,
) {
  if (cr.tester) return;
  let uploader: string | null = null;
  if (screenshotId) {
    const { data } = await supabaseAdmin
      .from("test_result_screenshots")
      .select("uploaded_by")
      .eq("id", screenshotId)
      .maybeSingle();
    uploader = data?.uploaded_by ?? null;
  }
  if (!uploader) {
    const { data } = await supabaseAdmin
      .from("test_result_screenshots")
      .select("uploaded_by")
      .eq("cr_number", cr.cr_number)
      .order("uploaded_date", { ascending: false })
      .limit(1);
    uploader = data?.[0]?.uploaded_by ?? null;
  }
  if (!uploader) return;
  const { data: tester } = await supabaseAdmin
    .from("user_management")
    .select("user_name")
    .eq("user_name", uploader)
    .eq("role", "Tester")
    .eq("is_active", true)
    .maybeSingle();
  if (!tester) return;
  const { error } = await supabaseAdmin
    .from("crs")
    .update({ tester: tester.user_name } as never)
    .eq("cr_number", cr.cr_number)
    .is("tester", null);
  if (error) throw new Error(error.message);
}

// Every observation on the CR, with its remarks in order, plus what the
// caller may do on this CR.
export const listObservationsForCr = createServerFn({ method: "GET" })
  .validator(validated(z.object({ crNumber: text })))
  .handler(async ({ data }) => {
    const { supabaseAdmin, perms } = await sessionAndCr(data.crNumber);
    const { data: obs, error } = await supabaseAdmin
      .from("test_result_observations")
      .select("*")
      .eq("cr_number", data.crNumber)
      .order("created_at", { ascending: true });
    if (error) throw new Error(error.message);
    const ids = (obs ?? []).map((o) => o.id);
    const { data: remarks, error: rErr } = ids.length
      ? await supabaseAdmin
          .from("test_result_observation_remarks")
          .select("*")
          .in("observation_id", ids)
          .order("created_at", { ascending: true })
      : { data: [] as ObservationRemark[], error: null };
    if (rErr) throw new Error(rErr.message);
    const byObs = new Map<string, ObservationRemark[]>();
    for (const r of remarks ?? []) {
      const list = byObs.get(r.observation_id) ?? [];
      list.push(r);
      byObs.set(r.observation_id, list);
    }
    const observations: Observation[] = (obs ?? []).map((o) => ({
      ...o,
      remarks: byObs.get(o.id) ?? [],
    }));
    return { observations, permissions: perms };
  });

export const raiseObservation = createServerFn({ method: "POST" })
  .validator(
    validated(
      z.object({
        crNumber: text,
        testCaseId: text,
        screenshotId: optionalText,
        subject: remarkText,
      }),
    ),
  )
  .handler(async ({ data }) => {
    const { session, cr, supabaseAdmin, perms } = await sessionAndCr(data.crNumber);
    if (!perms.canRaise) {
      throw new Error(
        "Forbidden: only the CR's BA or a Business User of its application can raise observations",
      );
    }
    const { data: tc, error: tcErr } = await supabaseAdmin
      .from("test_cases")
      .select("id, test_case_number")
      .eq("id", data.testCaseId)
      .eq("cr_number", data.crNumber)
      .maybeSingle();
    if (tcErr) throw new Error(tcErr.message);
    if (!tc) throw new Error("Test case not found for this CR");
    const tcNormalized = normalizeDigits(tc.test_case_number);
    await assertNotSignedOff(
      supabaseAdmin,
      data.crNumber,
      tcNormalized,
      "no more observations can be added.",
    );
    const screenshotId = data.screenshotId?.trim() || null;
    if (screenshotId) {
      await assertScreenshotBelongs(supabaseAdmin, screenshotId, data.crNumber, tcNormalized);
    }

    const { data: created, error } = await supabaseAdmin
      .from("test_result_observations")
      .insert({
        cr_number: data.crNumber,
        test_case_number_normalized: tcNormalized,
        test_case_number_raw: tc.test_case_number,
        screenshot_id: screenshotId,
        subject: data.subject,
        raised_by: session.userName,
        raised_by_role: roleLabel(session),
      })
      .select("id")
      .single();
    if (error) throw new Error(error.message);

    // The subject is also the first remark, so the thread reads from the top.
    const { error: rErr } = await supabaseAdmin.from("test_result_observation_remarks").insert({
      observation_id: created.id,
      remark_text: data.subject,
      kind: "remark",
      screenshot_id: screenshotId,
      created_by: session.userName,
      created_by_role: roleLabel(session),
    });
    if (rErr) throw new Error(rErr.message);

    await restoreTesterIfReleased(supabaseAdmin, cr, screenshotId);
    return { id: created.id };
  });

export const addObservationRemark = createServerFn({ method: "POST" })
  .validator(
    validated(z.object({ observationId: text, remark: remarkText, screenshotId: optionalText })),
  )
  .handler(async ({ data }) => {
    assertFeatureEnabled("testing");
    assertCanViewTestResults(await requireSessionUser());
    const { supabaseAdmin: db } = await import("@/integrations/supabase/client.server");
    const obs = await loadObservation(db, data.observationId);
    const { session, supabaseAdmin, perms } = await sessionAndCr(obs.cr_number);
    if (!perms.canRemark) {
      throw new Error("Forbidden: you can't add remarks on this CR's observations");
    }
    await assertNotSignedOff(
      supabaseAdmin,
      obs.cr_number,
      obs.test_case_number_normalized,
      "no more remarks can be added.",
    );
    if (obs.status !== "Open")
      throw new Error("This observation is closed. Reopen it to add remarks.");
    const screenshotId = data.screenshotId?.trim() || null;
    if (screenshotId) {
      await assertScreenshotBelongs(
        supabaseAdmin,
        screenshotId,
        obs.cr_number,
        obs.test_case_number_normalized,
      );
    }
    const { error } = await supabaseAdmin.from("test_result_observation_remarks").insert({
      observation_id: obs.id,
      remark_text: data.remark,
      kind: "remark",
      screenshot_id: screenshotId,
      created_by: session.userName,
      created_by_role: roleLabel(session),
    });
    if (error) throw new Error(error.message);
    // Touch the observation so "latest activity" sorts work.
    await supabaseAdmin
      .from("test_result_observations")
      .update({ updated_at: new Date().toISOString() })
      .eq("id", obs.id);
    return { ok: true as const };
  });

export const setObservationStatus = createServerFn({ method: "POST" })
  .validator(
    validated(
      z.object({
        observationId: text,
        status: z.enum(["Open", "Closed"]),
        remark: remarkText,
      }),
    ),
  )
  .handler(async ({ data }) => {
    assertFeatureEnabled("testing");
    assertCanViewTestResults(await requireSessionUser());
    const { supabaseAdmin: db } = await import("@/integrations/supabase/client.server");
    const obs = await loadObservation(db, data.observationId);
    const { session, cr, supabaseAdmin, perms } = await sessionAndCr(obs.cr_number);
    if (!perms.canClose) {
      throw new Error(
        "Forbidden: only the CR's BA or a Business User of its application can close or reopen observations",
      );
    }
    if (obs.status === data.status) {
      throw new Error(`This observation is already ${data.status === "Open" ? "open" : "closed"}`);
    }
    await assertNotSignedOff(
      supabaseAdmin,
      obs.cr_number,
      obs.test_case_number_normalized,
      "its observations can't be reopened.",
    );
    const closing = data.status === "Closed";
    // Guarded on the current status so two people closing at once can't
    // both write a closing remark.
    const { data: updated, error } = await supabaseAdmin
      .from("test_result_observations")
      .update({
        status: data.status,
        closed_by: closing ? session.userName : null,
        closed_at: closing ? new Date().toISOString() : null,
      })
      .eq("id", obs.id)
      .eq("status", obs.status)
      .select("id");
    if (error) throw new Error(error.message);
    if (!updated || updated.length === 0) {
      throw new Error("Someone else just changed this observation. Refresh and try again.");
    }
    const { error: rErr } = await supabaseAdmin.from("test_result_observation_remarks").insert({
      observation_id: obs.id,
      remark_text: data.remark,
      kind: closing ? "close" : "reopen",
      created_by: session.userName,
      created_by_role: roleLabel(session),
    });
    if (rErr) throw new Error(rErr.message);

    if (closing) await releaseTesterIfDone(supabaseAdmin, obs.cr_number);
    else await restoreTesterIfReleased(supabaseAdmin, cr, obs.screenshot_id);
    return { ok: true as const };
  });

// Open-observation counts for a set of CRs (the Tester's bucket). Same
// visibility rule as the testing view: no Business User scope here, since
// callers already pass only CRs the session may see.
export async function openObservationCounts(
  supabaseAdmin: SupabaseClient<Database>,
  crNumbers: string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (crNumbers.length === 0) return counts;
  const { data, error } = await supabaseAdmin
    .from("test_result_observations")
    .select("cr_number")
    .in("cr_number", crNumbers)
    .eq("status", "Open");
  if (error) throw new Error(error.message);
  for (const r of data ?? []) counts.set(r.cr_number, (counts.get(r.cr_number) ?? 0) + 1);
  return counts;
}
