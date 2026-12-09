// Current CR state for the AI (GET /api/v1/crs): the CR, its planner row,
// the last update, the last three remarks with dates, and the computed
// days_since_last_remark / days_in_current_status plus stuck / slipping /
// silent signals.
//
// Remarks come from both append-only logs, newest first:
//   cr_updates          — CR Repository "Updates", AI update remarks, scrum delay reasons
//   cr_planner_remarks  — CR Planner remarks
import type { SupabaseClient } from "@supabase/supabase-js";
import { chunk, fetchAll } from "@/lib/ai-api/db.server";
import {
  looseKey,
  resolveStoredStatus,
  type WorkflowStatusRow,
} from "@/lib/ai-api/update-validate";
import { DEPLOYMENT_TERMINAL_WORKFLOW_STATUSES } from "@/lib/deployment.functions";
import { daysBetween, istDateKey, toIstIso } from "@/lib/ist-time";
import type { ScrumSettings } from "@/lib/scrum-settings.server";

export type CrDbRow = Record<string, unknown> & {
  cr_number: string;
  title: string | null;
  application: string | null;
  workflow_status: string | null;
  cr_size: string | null;
  ba: string | null;
  itpm: string | null;
  tester: string | null;
  is_dropped: boolean | null;
  deployment_stage: string | null;
  deployment_date: string | null;
};

export type PlannerDbRow = {
  cr_number: string;
  dev_resource: string | null;
  dev_effort: number | null;
  dev_start_date: string | null;
  dev_end_date: string | null;
  sit_effort: number | null;
  sit_start_date: string | null;
  uat_date: string | null;
  uat_sign_off_date: string | null;
  final_cr_observation_date: string | null;
  prod_date: string | null;
  brd_demo_date: string | null;
  uat_demo_date: string | null;
  remarks: string | null;
};

export interface Remark {
  text: string;
  on: string; // yyyy-MM-dd (IST)
  at: string | null; // full timestamp, +05:30
  by: string;
  source: "cr_updates" | "planner_remarks";
}

export async function loadStatuses(db: SupabaseClient): Promise<WorkflowStatusRow[]> {
  const { data, error } = await db
    .from("workflow_statuses")
    .select("code, label, db_column, sort_order")
    .order("sort_order");
  if (error) throw new Error(error.message);
  return (data ?? []) as WorkflowStatusRow[];
}

export function isClosedStatus(stored: string | null): boolean {
  return !!stored && DEPLOYMENT_TERMINAL_WORKFLOW_STATUSES.has(stored.trim());
}

/** CR numbers may be sent as "CR12345" while the tracker stores "12345". */
export function crNumberCandidates(input: string): string[] {
  const v = input.trim();
  const m = /^CR[\s_-]*(\d+)$/i.exec(v);
  return m ? [v, m[1]] : [v];
}

export async function loadCrsByNumbers(
  db: SupabaseClient,
  crNumbers: string[],
): Promise<CrDbRow[]> {
  const out: CrDbRow[] = [];
  for (const part of chunk([...new Set(crNumbers)], 150)) {
    const { data, error } = await db.from("crs").select("*").in("cr_number", part);
    if (error) throw new Error(error.message);
    out.push(...((data ?? []) as CrDbRow[]));
  }
  return out;
}

/** `applications` null = every application (staff-facing Scrum page). */
export async function loadCrsByApplications(
  db: SupabaseClient,
  applications: string[] | null,
  openOnly: boolean,
): Promise<CrDbRow[]> {
  if (applications && applications.length === 0) return [];
  const rows = await fetchAll<CrDbRow>(() => {
    let q = db.from("crs").select("*").order("cr_number");
    if (applications) q = q.in("application", applications);
    if (openOnly) q = q.or("is_dropped.is.null,is_dropped.eq.false");
    return q;
  });
  return openOnly ? rows.filter((r) => !isClosedStatus(r.workflow_status)) : rows;
}

export async function loadPlanners(
  db: SupabaseClient,
  crNumbers: string[],
): Promise<Map<string, PlannerDbRow>> {
  const map = new Map<string, PlannerDbRow>();
  for (const part of chunk(crNumbers, 150)) {
    // "*" so the demo-date columns are picked up once they exist (and
    // nothing breaks before the migration adding them has been run).
    const { data, error } = await db.from("cr_planner").select("*").in("cr_number", part);
    if (error) throw new Error(error.message);
    for (const r of (data ?? []) as PlannerDbRow[]) {
      map.set(r.cr_number, {
        ...r,
        brd_demo_date: r.brd_demo_date ?? null,
        uat_demo_date: r.uat_demo_date ?? null,
      });
    }
  }
  return map;
}

/** All remarks for the given CRs, newest first, per CR. */
export async function loadRemarks(
  db: SupabaseClient,
  crNumbers: string[],
): Promise<Map<string, Remark[]>> {
  const map = new Map<string, Remark[]>();
  const add = (cr: string, r: Remark) => {
    const list = map.get(cr) ?? [];
    list.push(r);
    map.set(cr, list);
  };
  for (const part of chunk(crNumbers, 100)) {
    const [updates, plannerRemarks] = await Promise.all([
      fetchAll<{ cr_number: string; update_text: string; created_by: string; created_at: string }>(
        () =>
          db
            .from("cr_updates")
            .select("cr_number, update_text, created_by, created_at")
            .in("cr_number", part)
            .order("created_at", { ascending: false }),
      ),
      fetchAll<{ cr_number: string; remark_text: string; created_by: string; created_at: string }>(
        () =>
          db
            .from("cr_planner_remarks")
            .select("cr_number, remark_text, created_by, created_at")
            .in("cr_number", part)
            .order("created_at", { ascending: false }),
      ),
    ]);
    for (const u of updates) {
      add(u.cr_number, {
        text: u.update_text,
        on: istDateKey(new Date(u.created_at)),
        at: toIstIso(u.created_at),
        by: u.created_by,
        source: "cr_updates",
      });
    }
    for (const p of plannerRemarks) {
      add(p.cr_number, {
        text: p.remark_text,
        on: istDateKey(new Date(p.created_at)),
        at: toIstIso(p.created_at),
        by: p.created_by,
        source: "planner_remarks",
      });
    }
  }
  for (const list of map.values()) list.sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));
  return map;
}

/** IST date the CR entered its current status (from the s##_* timestamp), if known. */
export function currentStatusSince(
  cr: CrDbRow,
  statuses: WorkflowStatusRow[],
): { row: WorkflowStatusRow | null; since: string | null } {
  const row = resolveStoredStatus(cr.workflow_status, statuses);
  const ts = row ? (cr[row.db_column] as string | null | undefined) : null;
  return { row, since: ts ? istDateKey(new Date(ts)) : null };
}

export function buildCrState(
  cr: CrDbRow,
  planner: PlannerDbRow | undefined,
  remarks: Remark[],
  statuses: WorkflowStatusRow[],
  settings: ScrumSettings,
  today: string = istDateKey(),
) {
  const { row: statusRow, since } = currentStatusSince(cr, statuses);
  const latestUpdate = remarks.find((r) => r.source === "cr_updates") ?? null;
  const recent = remarks.slice(0, 3);
  const daysSinceLastRemark = remarks[0] ? daysBetween(remarks[0].on, today) : null;
  const daysInCurrentStatus = since ? daysBetween(since, today) : null;

  const lastN = remarks.slice(0, settings.stuckRepeatCount);
  const stuck =
    lastN.length >= settings.stuckRepeatCount &&
    lastN.every((r) => looseKey(r.text) === looseKey(lastN[0].text));
  const slipThreshold = cr.cr_size ? settings.slippingDaysBySize[cr.cr_size] : undefined;
  const slipping =
    slipThreshold != null && daysInCurrentStatus != null && daysInCurrentStatus > slipThreshold;
  const silent =
    (daysSinceLastRemark == null || daysSinceLastRemark >= settings.silentDays) &&
    (daysInCurrentStatus == null || daysInCurrentStatus >= settings.silentDays);

  return {
    cr_number: cr.cr_number,
    title: cr.title,
    application: cr.application,
    // Always the code form (legacy label-form values are mapped to their code).
    workflow_status: statusRow?.code ?? cr.workflow_status,
    workflow_status_label: statusRow?.label ?? null,
    cr_size: cr.cr_size,
    ba: cr.ba,
    itpm: cr.itpm,
    tester: cr.tester ?? null,
    is_dropped: cr.is_dropped === true,
    deployment_stage: cr.deployment_stage,
    deployment_date: cr.deployment_date ? String(cr.deployment_date).slice(0, 10) : null,
    planner: planner
      ? {
          dev_resource: planner.dev_resource,
          dev_effort: planner.dev_effort,
          dev_start_date: planner.dev_start_date,
          dev_end_date: planner.dev_end_date,
          sit_effort: planner.sit_effort,
          sit_start_date: planner.sit_start_date,
          uat_date: planner.uat_date,
          uat_sign_off_date: planner.uat_sign_off_date,
          final_cr_observation_date: planner.final_cr_observation_date,
          prod_date: planner.prod_date,
          brd_demo_date: planner.brd_demo_date,
          uat_demo_date: planner.uat_demo_date,
          remarks: planner.remarks,
        }
      : null,
    last_update: latestUpdate
      ? { update_text: latestUpdate.text, created_at: latestUpdate.at, created_by: latestUpdate.by }
      : null,
    current_remark: planner?.remarks ?? remarks[0]?.text ?? null,
    recent_remarks: recent.map((r) => ({ text: r.text, on: r.on, by: r.by, source: r.source })),
    current_status_since: since,
    days_since_last_remark: daysSinceLastRemark,
    days_in_current_status: daysInCurrentStatus,
    signals: { stuck, slipping, silent },
  };
}
