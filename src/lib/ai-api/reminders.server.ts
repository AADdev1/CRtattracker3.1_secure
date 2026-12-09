// Milestone reminders (spec "Reminders"; GET /api/v1/reminders and the
// Scrum page's Reminders block).
//
// For each open, in-scope CR with a planner row, each date field raises:
//   upcoming  — from <lead> working days before the date until the day before
//   due_today — on the date
//   overdue   — the date has passed and the CR's status has not moved since
//               (current status entered on or before the date). Overdue
//               reminders sort first and stay until the date changes or the
//               status moves; writing a remark explains the slip but does
//               not clear it (has_remark_since_due tells the two apart).
// Lead times come from scrum_settings.reminder_lead_working_days; working
// days skip weekends and holidays.
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  currentStatusSince,
  loadCrsByApplications,
  loadPlanners,
  loadRemarks,
  loadStatuses,
  type CrDbRow,
  type PlannerDbRow,
  type Remark,
} from "@/lib/ai-api/cr-state.server";
import type { WorkflowStatusRow } from "@/lib/ai-api/update-validate";
import { daysBetween, istDateKey, toIstIso } from "@/lib/ist-time";
import type { ScrumSettings } from "@/lib/scrum-settings.server";
import { parseIsoDateKey, subtractWorkingDays, toIsoDateKey } from "@/lib/working-days";

export type ReminderState = "overdue" | "due_today" | "upcoming";

export interface Reminder {
  cr_number: string;
  title: string | null;
  application: string | null;
  itpm: string | null;
  ba: string | null;
  workflow_status: string | null;
  field: string;
  field_label: string;
  date: string;
  state: ReminderState;
  lead_working_days: number;
  raise_from: string;
  days_overdue: number;
  message: string;
  has_remark_since_due: boolean;
  latest_remark: { text: string; on: string; by: string } | null;
}

export const REMINDER_FIELDS: {
  field: keyof PlannerDbRow;
  label: string;
  upcoming: (when: string) => string;
}[] = [
  {
    field: "brd_demo_date",
    label: "BRD demo",
    upcoming: (w) => `BRD demo ${w} — business invited, BRD shared?`,
  },
  { field: "dev_end_date", label: "Dev end", upcoming: (w) => `Dev due ${w} — on track?` },
  {
    field: "sit_start_date",
    label: "SIT start",
    upcoming: (w) => `SIT starts ${w} — build ready?`,
  },
  {
    field: "uat_date",
    label: "SIT end (UAT date)",
    upcoming: (w) => `SIT ends ${w} — UAT demo planned?`,
  },
  {
    field: "uat_demo_date",
    label: "UAT demo",
    upcoming: (w) => `UAT demo ${w} — environment and users ready?`,
  },
  {
    field: "uat_sign_off_date",
    label: "UAT sign-off",
    upcoming: (w) => `UAT sign-off due ${w} — business lined up?`,
  },
  {
    field: "final_cr_observation_date",
    label: "Final CR observation",
    upcoming: (w) => `Final CR observation ${w} — observations closed?`,
  },
  {
    field: "prod_date",
    label: "Production deployment",
    upcoming: (w) => `Deployment ${w} — approvals in place?`,
  },
];

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function describeWhen(date: string, today: string): string {
  const diff = daysBetween(today, date);
  const d = parseIsoDateKey(date)!;
  const day = WEEKDAYS[d.getDay()];
  if (diff === 0) return "today";
  if (diff === 1) return "tomorrow";
  if (diff < 7) return day;
  if (diff < 14) return `next ${day}`;
  return `on ${date}`;
}

export function computeRemindersForCr(
  cr: CrDbRow,
  planner: PlannerDbRow,
  remarks: Remark[],
  statuses: WorkflowStatusRow[],
  settings: ScrumSettings,
  holidays: Set<string>,
  today: string,
): Reminder[] {
  const out: Reminder[] = [];
  const { row: statusRow, since } = currentStatusSince(cr, statuses);
  const oldestOverdue = toIsoDateKey(
    (() => {
      const d = parseIsoDateKey(today)!;
      d.setDate(d.getDate() - settings.overdueLookbackDays);
      return d;
    })(),
  );

  for (const def of REMINDER_FIELDS) {
    const date = planner[def.field] as string | null;
    if (!date || !parseIsoDateKey(date)) continue;
    const lead = settings.reminderLeadWorkingDays[def.field] ?? 0;
    const raiseFrom = toIsoDateKey(subtractWorkingDays(parseIsoDateKey(date)!, lead, holidays));

    let state: ReminderState | null = null;
    if (date === today) state = "due_today";
    else if (date > today) state = today >= raiseFrom ? "upcoming" : null;
    else if (date >= oldestOverdue) {
      // Status moved after the date -> treated as handled.
      const moved = since != null && since > date;
      state = moved ? null : "overdue";
    }
    if (!state) continue;

    const remarksAfterDue = remarks.filter((r) => r.on > date);
    const latest = (state === "overdue" ? remarksAfterDue[0] : remarks[0]) ?? null;
    const daysOverdue = state === "overdue" ? daysBetween(date, today) : 0;
    const message =
      state === "overdue"
        ? `Overdue — ${def.label} was ${date} (${daysOverdue} day${daysOverdue === 1 ? "" : "s"} ago) and the status has not moved. Needs a reason.`
        : def.upcoming(describeWhen(date, today));

    out.push({
      cr_number: cr.cr_number,
      title: cr.title,
      application: cr.application,
      itpm: cr.itpm,
      ba: cr.ba,
      workflow_status: statusRow?.code ?? cr.workflow_status,
      field: def.field,
      field_label: def.label,
      date,
      state,
      lead_working_days: lead,
      raise_from: raiseFrom,
      days_overdue: daysOverdue,
      message,
      has_remark_since_due: remarksAfterDue.length > 0,
      latest_remark: latest ? { text: latest.text, on: latest.on, by: latest.by } : null,
    });
  }
  return out;
}

const STATE_RANK: Record<ReminderState, number> = { overdue: 0, due_today: 1, upcoming: 2 };

export function sortReminders(list: Reminder[]): Reminder[] {
  return list.sort(
    (a, b) =>
      STATE_RANK[a.state] - STATE_RANK[b.state] ||
      (a.state === "overdue" ? b.days_overdue - a.days_overdue : a.date.localeCompare(b.date)) ||
      a.cr_number.localeCompare(b.cr_number, undefined, { numeric: true }),
  );
}

/** Reminders for every open CR in the given applications (empty list = all applications). */
export async function loadReminders(
  db: SupabaseClient,
  applications: string[] | null,
  settings: ScrumSettings,
  holidays: Set<string>,
  today: string = istDateKey(),
): Promise<{ as_of: string | null; today: string; reminders: Reminder[] }> {
  const crs = await loadCrsByApplications(db, applications, true);
  const planners = await loadPlanners(
    db,
    crs.map((c) => c.cr_number),
  );
  const withPlanner = crs.filter((c) => planners.has(c.cr_number));
  const [statuses, remarks] = await Promise.all([
    loadStatuses(db),
    loadRemarks(
      db,
      withPlanner.map((c) => c.cr_number),
    ),
  ]);
  const reminders: Reminder[] = [];
  for (const cr of withPlanner) {
    reminders.push(
      ...computeRemindersForCr(
        cr,
        planners.get(cr.cr_number)!,
        remarks.get(cr.cr_number) ?? [],
        statuses,
        settings,
        holidays,
        today,
      ),
    );
  }
  return { as_of: toIstIso(new Date()), today, reminders: sortReminders(reminders) };
}
