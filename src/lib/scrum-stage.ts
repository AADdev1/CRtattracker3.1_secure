// Scrum board — the "current stage" shown in the CR cell: the CR's workflow
// status, the start/end dates of the phase it is in, and when the next
// phase starts. Phase dates come from the CR Planner; when the planner has
// no date for a phase, the date the CR entered its status is the start.
//
//   Phase        statuses (by sort order)              start → end                  next phase
//   Pre-Dev      01 … 16 (concept, BRD, timelines)     status since → —             Dev start
//   Dev          17 … 19                               Dev start → Dev end          SIT start
//   SIT          20 … 22 (released for UAT, UAT WIP)   SIT start → UAT date         UAT sign-off
//   UAT sign-off 23 … 24                               UAT date → UAT sign-off      PROD
//   Release      24A … 27                              UAT sign-off → PROD          PROD
//   Production   28 … 30                               status since → —             —
//
// Pure (no server imports) so the page and the server share it.

export type ScrumPhase = "pre_dev" | "dev" | "sit" | "uat_signoff" | "release" | "production";

export const PHASE_ORDER: ScrumPhase[] = [
  "dev",
  "sit",
  "uat_signoff",
  "release",
  "pre_dev",
  "production",
];

export const PHASE_LABEL: Record<ScrumPhase, string> = {
  pre_dev: "Pre-Dev (Concept / BRD)",
  dev: "Development",
  sit: "SIT / UAT testing",
  uat_signoff: "UAT sign-off",
  release: "Release",
  production: "In production",
};

export interface StagePlanner {
  dev_start_date: string | null;
  dev_end_date: string | null;
  sit_start_date: string | null;
  uat_date: string | null;
  uat_sign_off_date: string | null;
  prod_date: string | null;
}

export interface CrStage {
  phase: ScrumPhase;
  /** Workflow status without its number prefix, e.g. "Dev WIP". */
  stageLabel: string;
  start: string | null;
  end: string | null;
  nextLabel: string | null;
  nextDate: string | null;
}

export function phaseForSortOrder(sortOrder: number | null | undefined): ScrumPhase {
  const s = sortOrder ?? 0;
  if (s < 200) return "pre_dev";
  if (s < 230) return "dev";
  if (s < 260) return "sit";
  if (s < 271) return "uat_signoff";
  if (s < 310) return "release";
  return "production";
}

/** "18 Dev WIP" → "Dev WIP"; "14A CR ON CR" → "CR ON CR". */
export function stripStatusNumber(label: string): string {
  return label.replace(/^\s*\d+[A-Za-z]?[\s_.-]+/, "").trim() || label;
}

export function computeStage(
  status: { label: string; sort_order: number } | null,
  rawStatus: string | null,
  statusSince: string | null,
  p: StagePlanner | null | undefined,
): CrStage {
  const phase = phaseForSortOrder(status?.sort_order);
  const stageLabel = status ? stripStatusNumber(status.label) : (rawStatus ?? "No status");
  const d = (v: string | null | undefined) => (v ? String(v).slice(0, 10) : null);
  const pl = p ?? null;
  switch (phase) {
    case "pre_dev":
      return {
        phase,
        stageLabel,
        start: statusSince,
        end: null,
        nextLabel: "Dev start",
        nextDate: d(pl?.dev_start_date),
      };
    case "dev":
      return {
        phase,
        stageLabel,
        start: d(pl?.dev_start_date) ?? statusSince,
        end: d(pl?.dev_end_date),
        nextLabel: "SIT start",
        nextDate: d(pl?.sit_start_date),
      };
    case "sit":
      return {
        phase,
        stageLabel,
        start: d(pl?.sit_start_date) ?? statusSince,
        end: d(pl?.uat_date),
        nextLabel: "UAT sign-off",
        nextDate: d(pl?.uat_sign_off_date),
      };
    case "uat_signoff":
      return {
        phase,
        stageLabel,
        start: d(pl?.uat_date) ?? statusSince,
        end: d(pl?.uat_sign_off_date),
        nextLabel: "PROD",
        nextDate: d(pl?.prod_date),
      };
    case "release":
      return {
        phase,
        stageLabel,
        start: d(pl?.uat_sign_off_date) ?? statusSince,
        end: d(pl?.prod_date),
        nextLabel: "PROD",
        nextDate: d(pl?.prod_date),
      };
    default:
      return { phase, stageLabel, start: statusSince, end: null, nextLabel: null, nextDate: null };
  }
}

/** Tag that marks a remark as a scrum discussion note for that day. */
export function scrumTag(date: string): string {
  return `[Scrum ${date}]`;
}
