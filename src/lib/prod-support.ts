// Production Support — shared (client + server) definitions: statuses,
// priorities, the resolution trail, and CSV row parsing. Pure: no server
// imports, so the page and the server functions use the same rules.

export const TICKET_PRIORITIES = ["Critical", "High", "Medium", "Low"] as const;
export type TicketPriority = (typeof TICKET_PRIORITIES)[number];

export const TICKET_STATUSES = [
  "Open",
  "In Progress",
  "RCA Pending",
  "Temporary Fix Applied",
  "Permanent Fix In Progress",
  "SIT Testing",
  "Ready for Deployment",
  "Deployed",
  "Closed",
  "On Hold",
] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

/** Statuses that take a ticket off the Scrum board (work finished). */
export const TICKET_DONE_STATUSES: ReadonlySet<string> = new Set(["Closed"]);

/** The resolution trail: each step has a text column and a date column. */
export const RESOLUTION_STEPS = [
  { key: "issue_details", dateKey: "issue_date", label: "Issue" },
  { key: "rca", dateKey: "rca_date", label: "RCA" },
  { key: "temporary_solution", dateKey: "temporary_solution_date", label: "Temporary solution" },
  { key: "permanent_solution", dateKey: "permanent_solution_date", label: "Permanent solution" },
  { key: "sit_testing", dateKey: "sit_testing_date", label: "SIT testing" },
  { key: "deployment_notes", dateKey: "deployment_date", label: "Deployment" },
] as const;

export const TEXT_FIELDS = [
  "title",
  "description",
  "application",
  "assigned_to",
  "issue_details",
  "rca",
  "temporary_solution",
  "permanent_solution",
  "sit_testing",
  "deployment_notes",
] as const;

export const DATE_FIELDS = [
  "raised_date",
  "target_date",
  "issue_date",
  "rca_date",
  "temporary_solution_date",
  "permanent_solution_date",
  "sit_testing_date",
  "deployment_date",
] as const;

export type TicketTextField = (typeof TEXT_FIELDS)[number];
export type TicketDateField = (typeof DATE_FIELDS)[number];

/** Editable ticket values, as the form and the CSV import send them. */
export type TicketInput = {
  ticket_number?: string | null;
  priority?: TicketPriority;
  status?: TicketStatus;
} & Partial<Record<TicketTextField, string | null>> &
  Partial<Record<TicketDateField, string | null>>;

export const MAX_TEXT = 4000;

// ─────────────── matching helpers ───────────────

const loose = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

export function matchPriority(v: string): TicketPriority | null {
  const k = loose(v);
  const aliases: Record<string, TicketPriority> = {
    p1: "Critical",
    p2: "High",
    p3: "Medium",
    p4: "Low",
  };
  return TICKET_PRIORITIES.find((p) => loose(p) === k) ?? aliases[k] ?? null;
}

export function matchStatus(v: string): TicketStatus | null {
  const k = loose(v);
  return TICKET_STATUSES.find((s) => loose(s) === k) ?? null;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Accepts YYYY-MM-DD, DD-MM-YYYY, DD/MM/YYYY, DD-MMM-YYYY (and 2-digit years). */
export function parseFlexibleDate(raw: string): string | null {
  const v = raw.trim();
  if (!v) return null;
  let y: number, m: number, d: number;
  let r = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(v);
  if (r) [y, m, d] = [+r[1], +r[2], +r[3]];
  else if ((r = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/.exec(v)))
    [d, m, y] = [+r[1], +r[2], +r[3]];
  else if ((r = /^(\d{1,2})[-\s/]([A-Za-z]{3})[A-Za-z]*[-\s/](\d{2,4})$/.exec(v))) {
    d = +r[1];
    m = MONTHS.indexOf(r[2].toLowerCase()) + 1;
    y = +r[3];
  } else return null;
  if (y < 100) y += 2000;
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1) return null;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

// ─────────────── CSV import ───────────────

/** CSV header (loosely matched) → ticket field. */
const HEADER_MAP: Record<string, keyof TicketInput> = {
  ticketnumber: "ticket_number",
  ticketno: "ticket_number",
  ticket: "ticket_number",
  ticketid: "ticket_number",
  incident: "ticket_number",
  incidentnumber: "ticket_number",
  number: "ticket_number",
  title: "title",
  summary: "title",
  shortdescription: "title",
  description: "description",
  details: "description",
  application: "application",
  app: "application",
  priority: "priority",
  status: "status",
  assignedto: "assigned_to",
  assignee: "assigned_to",
  owner: "assigned_to",
  raiseddate: "raised_date",
  raisedon: "raised_date",
  createddate: "raised_date",
  opened: "raised_date",
  targetdate: "target_date",
  duedate: "target_date",
  issue: "issue_details",
  issuedetails: "issue_details",
  issuedate: "issue_date",
  rca: "rca",
  rootcause: "rca",
  rcadate: "rca_date",
  temporarysolution: "temporary_solution",
  tempsolution: "temporary_solution",
  workaround: "temporary_solution",
  temporarysolutiondate: "temporary_solution_date",
  permanentsolution: "permanent_solution",
  permanentfix: "permanent_solution",
  permanentsolutiondate: "permanent_solution_date",
  sittesting: "sit_testing",
  sit: "sit_testing",
  sittestingdate: "sit_testing_date",
  deployment: "deployment_notes",
  deploymentnotes: "deployment_notes",
  deploymentdate: "deployment_date",
};

export function mapCsvHeader(h: string): keyof TicketInput | null {
  return HEADER_MAP[loose(h)] ?? null;
}

export interface ParsedRow {
  line: number;
  ticket?: TicketInput;
  error?: string;
}

/** Turns CSV records (header → value) into ticket inputs, with per-row errors. */
export function parseTicketRows(records: Record<string, string>[]): ParsedRow[] {
  return records.map((rec, i) => {
    const line = i + 2; // header is line 1
    const t: TicketInput = {};
    const problems: string[] = [];
    for (const [header, rawVal] of Object.entries(rec)) {
      const field = mapCsvHeader(header);
      if (!field) continue;
      const v = String(rawVal ?? "").trim();
      if (!v) continue;
      if (field === "priority") {
        const p = matchPriority(v);
        if (p) t.priority = p;
        else problems.push(`priority "${v}" (use ${TICKET_PRIORITIES.join("/")})`);
      } else if (field === "status") {
        const s = matchStatus(v);
        if (s) t.status = s;
        else problems.push(`status "${v}"`);
      } else if ((DATE_FIELDS as readonly string[]).includes(field)) {
        const d = parseFlexibleDate(v);
        if (d) (t as Record<string, string>)[field] = d;
        else problems.push(`${header} "${v}" is not a date`);
      } else {
        (t as Record<string, string>)[field] = v.slice(0, MAX_TEXT);
      }
    }
    if (!t.ticket_number) problems.push("ticket number is missing");
    // Title is only needed for a new ticket; the server checks that.
    return problems.length ? { line, error: problems.join("; ") } : { line, ticket: t };
  });
}
