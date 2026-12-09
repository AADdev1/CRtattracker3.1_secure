// Validation + change planning for POST /api/v1/crs/update.
//
// Pure: no DB, no framework imports. update.server.ts loads the context
// (current CR rows, planner rows, statuses, Planned schedules, holidays,
// settings) and hands it here; this returns either a list of errors (the
// whole batch is rejected) or the exact per-CR operations for
// public.ai_apply_cr_updates plus a human-readable change list.
//
// Rules implemented (spec "CR-360 AI Scrum Automation — History Triggers
// & API Spec", sections "Update API" and "Validation the update API must
// enforce"):
//   * fixed field allow-list, unknown field fails the batch (with a
//     nearest-name suggestion)
//   * enums checked exactly (workflow_status against workflow_statuses.code)
//   * end dates recalculate efforts (start date = day 1, weekends and
//     holidays skipped); an end date with no start date is rejected
//   * date order dev_start <= dev_end <= sit_start <= uat_date(sit end) <= prod_date
//   * no date > N days in the future or > M days in the past
//   * no move backwards out of 28_* / 29_*; no drop statuses from the AI;
//     nothing at all on a dropped CR
//   * CR must have a BA or ITPM; CR application must be in the client's scope
//   * remarks required on every update, length-capped
import {
  addWorkingDays,
  countWorkingDays,
  isWorkingDay,
  parseIsoDateKey,
  toIsoDateKey,
} from "@/lib/working-days";

// ─────────────────────────── Types ───────────────────────────

export type ErrorCode =
  | "INVALID_PAYLOAD"
  | "BATCH_TOO_LARGE"
  | "DUPLICATE_CR"
  | "CR_NOT_FOUND"
  | "OUT_OF_SCOPE"
  | "CR_DROPPED"
  | "CR_UNOWNED"
  | "UNKNOWN_FIELD"
  | "INVALID_TYPE"
  | "ENUM_MISMATCH"
  | "INVALID_DATE"
  | "DATE_OUT_OF_WINDOW"
  | "DATE_ORDER"
  | "NON_WORKING_DAY"
  | "START_DATE_MISSING"
  | "STATUS_REGRESSION"
  | "DROP_NOT_ALLOWED"
  | "AUTO_STAGE_NOT_ALLOWED"
  | "STAGE_NOT_EDITABLE"
  | "NO_PLANNED_SCHEDULE"
  | "SCHEDULE_LOCKED"
  | "REMARKS_REQUIRED"
  | "TEXT_TOO_LONG"
  | "OUT_OF_RANGE"
  | "CONFLICTING_FIELDS";

export interface ApiError {
  cr_number: string | null;
  field: string | null;
  value: unknown;
  code: ErrorCode;
  message: string;
}

export interface WorkflowStatusRow {
  code: string;
  label: string;
  db_column: string;
  sort_order: number;
}

export interface CrRow {
  cr_number: string;
  application: string | null;
  workflow_status: string | null;
  cr_size: string | null;
  is_dropped: boolean | null;
  deployment_stage: string | null;
  deployment_date: string | null;
  ba: string | null;
  itpm: string | null;
  [column: string]: unknown;
}

export interface PlannerRow {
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
}

export interface PlannedSchedule {
  id: string;
  application: string;
  deployment_date: string;
  status: string;
}

export interface ValidationContext {
  clientId: string;
  today: string; // yyyy-MM-dd, Asia/Kolkata
  nowIso: string;
  holidays: Set<string>;
  statuses: WorkflowStatusRow[];
  crs: Map<string, CrRow>;
  planners: Map<string, PlannerRow>;
  /** Every deployment_schedule row for the applications involved (any status). */
  schedules: PlannedSchedule[];
  allowedApplications: string[];
  maxBatchCrs: number;
  maxFutureDays: number;
  maxPastDays: number;
  remarksMaxLength: number;
}

export interface ApplyOp {
  cr_number: string;
  expect: Record<string, unknown>;
  crs: Record<string, unknown>;
  planner: Record<string, unknown>;
  planner_remark: string | null;
  update_remark: string;
  audit: {
    event_type: string;
    deployment_schedule_id: string | null;
    old_value: Record<string, unknown> | null;
    new_value: Record<string, unknown> | null;
  }[];
}

export interface PlannedChange {
  cr_number: string;
  table: "crs" | "cr_planner" | "cr_planner_remarks" | "cr_updates";
  field: string;
  old_value: string | null;
  new_value: string | null;
  derived?: boolean; // computed by the system (effort recalculation etc.), not sent by the AI
}

export interface ValidationResult {
  errors: ApiError[];
  ops: ApplyOp[];
  changes: PlannedChange[];
  scrumDate: string | null;
  idempotencyKey: string | null;
}

// ─────────────────────────── Field allow-list ───────────────────────────

type FieldKind = "status" | "enum" | "bool" | "date" | "text" | "number";

interface FieldDef {
  table: "crs" | "planner";
  kind: FieldKind;
  column: string; // real column name
  values?: readonly string[];
  maxLength?: number;
  nullable?: boolean;
  /** number fields */
  min?: number;
  max?: number;
  integer?: boolean;
}

export const CR_SIZES = ["Small", "Medium", "Large"] as const;
export const MANUAL_STAGES = [
  "Code Merging Done",
  "Deployed to MO",
  "MO Testing Done",
  "MO Signed Off",
] as const;
export const AUTO_STAGES = ["UAT Signed Off", "Deployed to Production"] as const;
export const DEV_RESOURCES = ["R1", "R2"] as const;

// Codes the AI may never set — dropping a CR stays a human decision.
export const DROP_STATUS_CODES = new Set([
  "03_Concept dropped",
  "05_Requirement Dropped",
  "09_BRD Dropped",
]);

// Once a CR is at one of these, it cannot move to a status that sorts
// before the group's first member.
const NO_REGRESSION_GROUPS: { codes: string[]; label: string }[] = [
  { codes: ["29_Live and Closed"], label: "29_Live and Closed" },
  {
    codes: ["28_Deployed in Production", "28_Tech Go Delpoyed in Production"],
    label: "28_Deployed in Production",
  },
];

const TEXT_500 = { kind: "text" as const, maxLength: 500, nullable: true };
const CRS_DATE = { table: "crs" as const, kind: "date" as const, nullable: true };

export const FIELD_DEFS: Record<string, FieldDef> = {
  // crs — AI-writable status fields
  workflow_status: { table: "crs", kind: "status", column: "workflow_status" },
  cr_size: { table: "crs", kind: "enum", column: "cr_size", values: CR_SIZES, nullable: true },
  is_dropped: { table: "crs", kind: "bool", column: "is_dropped" },
  deployment_stage: {
    table: "crs",
    kind: "enum",
    column: "deployment_stage",
    values: MANUAL_STAGES,
  },
  deployment_date: { ...CRS_DATE, column: "deployment_date" },
  // crs — CSV-sourced fields (the next CSV import overwrites these)
  title: { table: "crs", column: "title", ...TEXT_500 },
  application: { table: "crs", column: "application", kind: "text", maxLength: 500 },
  department: { table: "crs", column: "department", ...TEXT_500 },
  lob: { table: "crs", column: "lob", ...TEXT_500 },
  product: { table: "crs", column: "product", ...TEXT_500 },
  ba: { table: "crs", column: "ba", ...TEXT_500 },
  itpm: { table: "crs", column: "itpm", ...TEXT_500 },
  severity: { table: "crs", column: "severity", ...TEXT_500 },
  brd_start_date: { ...CRS_DATE, column: "brd_start_date" },
  brd_signoff_awaited_by_ba: { ...CRS_DATE, column: "brd_signoff_awaited_by_ba" },
  brd_signoff_date_by_ba: { ...CRS_DATE, column: "brd_signoff_date_by_ba" },
  uat_signoff_awaited_by_ba: { ...CRS_DATE, column: "uat_signoff_awaited_by_ba" },
  uat_signoff_date_by_ba: { ...CRS_DATE, column: "uat_signoff_date_by_ba" },
  // crs — the remaining editable CR fields (people, module, notes)
  module_name: { table: "crs", column: "module_name", ...TEXT_500 },
  tester: { table: "crs", column: "tester", ...TEXT_500 },
  assigned_team: { table: "crs", column: "assigned_team", ...TEXT_500 },
  assigned_user: { table: "crs", column: "assigned_user", ...TEXT_500 },
  hod: { table: "crs", column: "hod", ...TEXT_500 },
  it_vertical_head: { table: "crs", column: "it_vertical_head", ...TEXT_500 },
  kom: { table: "crs", column: "kom", ...TEXT_500 },
  kom_department: { table: "crs", column: "kom_department", ...TEXT_500 },
  deployment_remarks: {
    table: "crs",
    column: "deployment_remarks",
    kind: "text",
    maxLength: 2000,
    nullable: true,
  },
  manual_notes: {
    table: "crs",
    column: "manual_notes",
    kind: "text",
    maxLength: 2000,
    nullable: true,
  },
  testing_percentage: {
    table: "crs",
    column: "testing_percentage",
    kind: "number",
    min: 0,
    max: 100,
    nullable: true,
  },
  planned_development_date: { ...CRS_DATE, column: "planned_development_date" },
  planned_uat_release_date: { ...CRS_DATE, column: "planned_uat_release_date" },
  planned_production_date: { ...CRS_DATE, column: "planned_production_date" },
  expected_go_live_date: { ...CRS_DATE, column: "expected_go_live_date" },
  // cr_planner
  dev_resource: {
    table: "planner",
    kind: "enum",
    column: "dev_resource",
    values: DEV_RESOURCES,
    nullable: true,
  },
  dev_start_date: { table: "planner", kind: "date", column: "dev_start_date", nullable: true },
  // Effort in working days. Sending an effort (without the end date) moves
  // the end date to start + effort, like the planner screen.
  dev_effort: {
    table: "planner",
    kind: "number",
    column: "dev_effort",
    min: 1,
    max: 365,
    integer: true,
    nullable: true,
  },
  sit_effort: {
    table: "planner",
    kind: "number",
    column: "sit_effort",
    min: 1,
    max: 365,
    integer: true,
    nullable: true,
  },
  dev_end_date: { table: "planner", kind: "date", column: "dev_end_date", nullable: true },
  sit_start_date: { table: "planner", kind: "date", column: "sit_start_date", nullable: true },
  // uat_date is the SIT end date. Only this name is accepted (the older
  // sit_end_date alias was removed; sending it gets UNKNOWN_FIELD → uat_date).
  uat_date: { table: "planner", kind: "date", column: "uat_date", nullable: true },
  uat_sign_off_date: {
    table: "planner",
    kind: "date",
    column: "uat_sign_off_date",
    nullable: true,
  },
  final_cr_observation_date: {
    table: "planner",
    kind: "date",
    column: "final_cr_observation_date",
    nullable: true,
  },
  prod_date: { table: "planner", kind: "date", column: "prod_date", nullable: true },
  // Demo dates (reminders like the other planner dates).
  brd_demo_date: { table: "planner", kind: "date", column: "brd_demo_date", nullable: true },
  uat_demo_date: { table: "planner", kind: "date", column: "uat_demo_date", nullable: true },
  planner_remarks: { table: "planner", kind: "text", column: "remarks" },
};

export const ALLOWED_FIELD_NAMES = Object.keys(FIELD_DEFS);

// ─────────────────────────── Helpers ───────────────────────────

export function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

/** Case/spacing/punctuation-insensitive form used for "did you mean". */
export function looseKey(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

export function nearest(value: string, candidates: readonly string[]): string | null {
  if (candidates.length === 0) return null;
  const key = looseKey(value);
  const exactLoose = candidates.find((c) => looseKey(c) === key);
  if (exactLoose) return exactLoose;
  let best: string | null = null;
  let bestScore = Infinity;
  for (const c of candidates) {
    const score = levenshtein(key, looseKey(c));
    if (score < bestScore) {
      bestScore = score;
      best = c;
    }
  }
  // Only suggest when reasonably close, so the message never points at
  // something unrelated.
  return best && bestScore <= Math.max(3, Math.floor(looseKey(best).length / 3)) ? best : null;
}

/** Maps a stored workflow_status (code or legacy label form) to its status row. */
export function resolveStoredStatus(
  stored: string | null,
  statuses: WorkflowStatusRow[],
): WorkflowStatusRow | null {
  if (!stored) return null;
  const v = stored.trim();
  return statuses.find((s) => s.code === v) ?? statuses.find((s) => s.label === v) ?? null;
}

function addDaysKey(key: string, days: number): string {
  const d = parseIsoDateKey(key)!;
  d.setDate(d.getDate() + days);
  return toIsoDateKey(d);
}

function str(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  return typeof v === "string" ? v : JSON.stringify(v);
}

function dateOnly(v: unknown): string | null {
  // crs date columns may come back as full timestamps; compare by day.
  const s = str(v);
  return s ? s.slice(0, 10) : null;
}

// ─────────────────────────── Payload shape ───────────────────────────

interface RawUpdate {
  cr_number: string;
  fields: Record<string, unknown>;
  remarks: string;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function err(
  code: ErrorCode,
  message: string,
  cr_number: string | null = null,
  field: string | null = null,
  value: unknown = null,
): ApiError {
  return { cr_number, field, value: value === undefined ? null : value, code, message };
}

/**
 * Checks the top-level payload shape. Returns the parsed updates, or
 * errors. Does not need the DB context except for the client id and dates.
 */
export function parsePayload(
  body: unknown,
  ctx: Pick<
    ValidationContext,
    "clientId" | "today" | "maxBatchCrs" | "maxPastDays" | "remarksMaxLength"
  >,
): {
  errors: ApiError[];
  updates: RawUpdate[];
  scrumDate: string | null;
  idempotencyKey: string | null;
} {
  const errors: ApiError[] = [];
  const updates: RawUpdate[] = [];
  if (!isPlainObject(body)) {
    return {
      errors: [err("INVALID_PAYLOAD", "Body must be a JSON object")],
      updates,
      scrumDate: null,
      idempotencyKey: null,
    };
  }

  const known = new Set(["source", "changed_by", "scrum_date", "idempotency_key", "updates"]);
  for (const k of Object.keys(body)) {
    if (!known.has(k)) {
      errors.push(err("INVALID_PAYLOAD", `Unknown top-level property "${k}"`, null, k));
    }
  }

  if (body.source !== "ai") {
    errors.push(err("INVALID_PAYLOAD", 'source must be "ai"', null, "source", body.source));
  }
  if (body.changed_by !== ctx.clientId) {
    errors.push(
      err(
        "INVALID_PAYLOAD",
        `changed_by must be the authenticated client id "${ctx.clientId}"`,
        null,
        "changed_by",
        body.changed_by,
      ),
    );
  }

  let scrumDate: string | null = null;
  if (typeof body.scrum_date !== "string" || !parseIsoDateKey(body.scrum_date)) {
    errors.push(
      err("INVALID_DATE", "scrum_date must be YYYY-MM-DD", null, "scrum_date", body.scrum_date),
    );
  } else if (body.scrum_date > ctx.today) {
    errors.push(
      err(
        "DATE_OUT_OF_WINDOW",
        "scrum_date cannot be in the future",
        null,
        "scrum_date",
        body.scrum_date,
      ),
    );
  } else if (body.scrum_date < addDaysKey(ctx.today, -ctx.maxPastDays)) {
    errors.push(
      err(
        "DATE_OUT_OF_WINDOW",
        `scrum_date cannot be more than ${ctx.maxPastDays} days in the past`,
        null,
        "scrum_date",
        body.scrum_date,
      ),
    );
  } else {
    scrumDate = body.scrum_date;
  }

  let idempotencyKey: string | null = null;
  if (body.idempotency_key !== undefined && body.idempotency_key !== null) {
    if (
      typeof body.idempotency_key !== "string" ||
      !/^[A-Za-z0-9._:-]{8,128}$/.test(body.idempotency_key)
    ) {
      errors.push(
        err(
          "INVALID_PAYLOAD",
          "idempotency_key must be 8-128 characters of letters, digits, . _ : -",
          null,
          "idempotency_key",
        ),
      );
    } else {
      idempotencyKey = body.idempotency_key;
    }
  }

  if (!Array.isArray(body.updates) || body.updates.length === 0) {
    errors.push(err("INVALID_PAYLOAD", "updates must be a non-empty array", null, "updates"));
    return { errors, updates, scrumDate, idempotencyKey };
  }
  if (body.updates.length > ctx.maxBatchCrs) {
    errors.push(
      err(
        "BATCH_TOO_LARGE",
        `At most ${ctx.maxBatchCrs} CRs per call (got ${body.updates.length})`,
        null,
        "updates",
      ),
    );
    return { errors, updates, scrumDate, idempotencyKey };
  }

  const seen = new Set<string>();
  body.updates.forEach((u, i) => {
    if (!isPlainObject(u)) {
      errors.push(err("INVALID_PAYLOAD", `updates[${i}] must be an object`));
      return;
    }
    const crNumber = typeof u.cr_number === "string" ? u.cr_number.trim() : "";
    if (!crNumber || crNumber.length > 64) {
      errors.push(err("INVALID_PAYLOAD", `updates[${i}].cr_number is required`, null, "cr_number"));
      return;
    }
    for (const k of Object.keys(u)) {
      if (k !== "cr_number" && k !== "fields" && k !== "remarks") {
        errors.push(
          err(
            "INVALID_PAYLOAD",
            `Unknown property "${k}" in update (expected cr_number, fields, remarks)`,
            crNumber,
            k,
          ),
        );
      }
    }
    if (seen.has(crNumber)) {
      errors.push(
        err("DUPLICATE_CR", "Each CR may appear only once per batch; merge its fields", crNumber),
      );
      return;
    }
    seen.add(crNumber);

    const fields = u.fields === undefined ? {} : u.fields;
    if (!isPlainObject(fields)) {
      errors.push(err("INVALID_PAYLOAD", "fields must be an object", crNumber, "fields"));
      return;
    }
    const remarks = typeof u.remarks === "string" ? u.remarks.trim() : "";
    if (!remarks) {
      errors.push(
        err("REMARKS_REQUIRED", "remarks is required on every update", crNumber, "remarks"),
      );
      return;
    }
    if (remarks.length > ctx.remarksMaxLength) {
      errors.push(
        err(
          "TEXT_TOO_LONG",
          `remarks is limited to ${ctx.remarksMaxLength} characters (got ${remarks.length})`,
          crNumber,
          "remarks",
        ),
      );
      return;
    }
    updates.push({ cr_number: crNumber, fields, remarks });
  });

  return { errors, updates, scrumDate, idempotencyKey };
}

// ─────────────────────────── Main ───────────────────────────

export function validateUpdateBatch(body: unknown, ctx: ValidationContext): ValidationResult {
  const parsed = parsePayload(body, ctx);
  const errors = [...parsed.errors];
  const ops: ApplyOp[] = [];
  const changes: PlannedChange[] = [];

  const minDate = addDaysKey(ctx.today, -ctx.maxPastDays);
  const maxDate = addDaysKey(ctx.today, ctx.maxFutureDays);
  const statusCodes = ctx.statuses.map((s) => s.code);
  const allowedApps = new Set(ctx.allowedApplications);

  for (const u of parsed.updates) {
    const crErrors: ApiError[] = [];
    const push = (e: ApiError) => crErrors.push(e);

    const cr = ctx.crs.get(u.cr_number);
    if (!cr) {
      errors.push(err("CR_NOT_FOUND", "No CR with this number", u.cr_number));
      continue;
    }
    if (!cr.application || !allowedApps.has(cr.application)) {
      errors.push(
        err(
          "OUT_OF_SCOPE",
          `CR belongs to application "${cr.application ?? "(none)"}", which this client may not update`,
          u.cr_number,
          "application",
          cr.application,
        ),
      );
      continue;
    }
    // A dropped CR can only be changed by restoring it: the same update must
    // send is_dropped: false (other fields may change alongside).
    if (cr.is_dropped === true && u.fields.is_dropped !== false) {
      errors.push(
        err(
          "CR_DROPPED",
          "CR is dropped; send is_dropped: false to restore it (other fields can change in the same update)",
          u.cr_number,
        ),
      );
      continue;
    }

    // ── per-field type checks ──
    const crsPatch: Record<string, unknown> = {};
    const plannerPatch: Record<string, unknown> = {};
    let plannerRemark: string | null = null;
    const touched = new Set<string>(); // real column names touched by the AI

    for (const [name, value] of Object.entries(u.fields)) {
      const def = FIELD_DEFS[name];
      if (!def) {
        const s = name === "sit_end_date" ? "uat_date" : nearest(name, ALLOWED_FIELD_NAMES);
        push(
          err(
            "UNKNOWN_FIELD",
            `"${name}" is not an updatable field.${s ? ` Did you mean '${s}'?` : ""}`,
            u.cr_number,
            name,
            value,
          ),
        );
        continue;
      }

      if (value === null) {
        if (!def.nullable) {
          push(err("INVALID_TYPE", `${name} cannot be null`, u.cr_number, name, value));
          continue;
        }
      } else if (def.kind === "bool") {
        if (typeof value !== "boolean") {
          push(err("INVALID_TYPE", `${name} must be true or false`, u.cr_number, name, value));
          continue;
        }
      } else if (def.kind === "number") {
        if (typeof value !== "number" || !Number.isFinite(value)) {
          push(err("INVALID_TYPE", `${name} must be a number`, u.cr_number, name, value));
          continue;
        }
      } else if (typeof value !== "string") {
        push(err("INVALID_TYPE", `${name} must be a string`, u.cr_number, name, value));
        continue;
      }

      let normalized: unknown = typeof value === "string" ? value.trim() : value;

      switch (def.kind) {
        case "status": {
          const v = normalized as string;
          if (!statusCodes.includes(v)) {
            const s = nearest(v, [...statusCodes, ...ctx.statuses.map((x) => x.label)]);
            const sCode = s ? (ctx.statuses.find((x) => x.label === s)?.code ?? s) : null;
            push(
              err(
                "ENUM_MISMATCH",
                `Not a valid workflow_status code.${sCode ? ` Did you mean '${sCode}'?` : ""}`,
                u.cr_number,
                name,
                value,
              ),
            );
            continue;
          }
          if (DROP_STATUS_CODES.has(v)) {
            push(
              err(
                "DROP_NOT_ALLOWED",
                "Drop statuses (03, 05, 09) cannot be set through the API; dropping a CR is a human decision",
                u.cr_number,
                name,
                value,
              ),
            );
            continue;
          }
          break;
        }
        case "enum": {
          if (normalized === null) break;
          const v = normalized as string;
          if (name === "deployment_stage" && (AUTO_STAGES as readonly string[]).includes(v)) {
            push(
              err(
                "AUTO_STAGE_NOT_ALLOWED",
                `"${v}" is set automatically by the system. Allowed values: ${MANUAL_STAGES.join(", ")}`,
                u.cr_number,
                name,
                value,
              ),
            );
            continue;
          }
          if (!def.values!.includes(v)) {
            const s = nearest(v, def.values!);
            push(
              err(
                "ENUM_MISMATCH",
                `Not a valid ${name}.${s ? ` Did you mean '${s}'?` : ""} Allowed: ${def.values!.join(", ")}`,
                u.cr_number,
                name,
                value,
              ),
            );
            continue;
          }
          break;
        }
        case "bool": {
          if (name === "is_dropped" && value === true) {
            push(
              err(
                "DROP_NOT_ALLOWED",
                "Dropping a CR is a human decision and cannot be done through the API",
                u.cr_number,
                name,
                value,
              ),
            );
            continue;
          }
          break;
        }
        case "date": {
          if (normalized === null) break;
          const v = normalized as string;
          if (!parseIsoDateKey(v)) {
            push(
              err(
                "INVALID_DATE",
                `${name} must be a real date in YYYY-MM-DD format`,
                u.cr_number,
                name,
                value,
              ),
            );
            continue;
          }
          if (v > maxDate || v < minDate) {
            push(
              err(
                "DATE_OUT_OF_WINDOW",
                `${name} must be between ${minDate} and ${maxDate} (no more than ${ctx.maxFutureDays} days ahead or ${ctx.maxPastDays} days back)`,
                u.cr_number,
                name,
                value,
              ),
            );
            continue;
          }
          break;
        }
        case "number": {
          if (normalized === null) break;
          const v = normalized as number;
          if (def.integer && !Number.isInteger(v)) {
            push(err("INVALID_TYPE", `${name} must be a whole number`, u.cr_number, name, value));
            continue;
          }
          if ((def.min != null && v < def.min) || (def.max != null && v > def.max)) {
            push(
              err(
                "OUT_OF_RANGE",
                `${name} must be between ${def.min} and ${def.max}`,
                u.cr_number,
                name,
                value,
              ),
            );
            continue;
          }
          break;
        }
        case "text": {
          const limit = name === "planner_remarks" ? ctx.remarksMaxLength : (def.maxLength ?? 500);
          if (normalized === null) break;
          const v = normalized as string;
          if (!v && !def.nullable) {
            push(err("INVALID_TYPE", `${name} cannot be empty`, u.cr_number, name, value));
            continue;
          }
          if (v.length > limit) {
            push(
              err(
                "TEXT_TOO_LONG",
                `${name} is limited to ${limit} characters (got ${v.length})`,
                u.cr_number,
                name,
              ),
            );
            continue;
          }
          if (!v) normalized = null;
          break;
        }
      }

      if (name === "planner_remarks") {
        plannerRemark = normalized as string;
        continue;
      }

      // Two names for one column (none today; kept as a guard).
      if (touched.has(def.column)) {
        const prev = def.table === "crs" ? crsPatch[def.column] : plannerPatch[def.column];
        if (prev !== normalized) {
          push(
            err(
              "CONFLICTING_FIELDS",
              `${name} was sent twice with different values`,
              u.cr_number,
              name,
              value,
            ),
          );
        }
        continue;
      }
      touched.add(def.column);
      if (def.table === "crs") crsPatch[def.column] = normalized;
      else plannerPatch[def.column] = normalized;
    }

    if (crErrors.length > 0) {
      errors.push(...crErrors);
      continue;
    }

    const op: ApplyOp = {
      cr_number: u.cr_number,
      expect: {},
      crs: {},
      planner: {},
      planner_remark: plannerRemark,
      update_remark: u.remarks,
      audit: [],
    };
    const crChange = (field: string, oldV: unknown, newV: unknown, derived = false) =>
      changes.push({
        cr_number: u.cr_number,
        table: "crs",
        field,
        old_value: str(oldV),
        new_value: str(newV),
        ...(derived ? { derived } : {}),
      });

    // ── crs: final application, ownership ──
    const finalApplication =
      "application" in crsPatch ? (crsPatch.application as string) : cr.application;
    if ("application" in crsPatch && !allowedApps.has(finalApplication ?? "")) {
      push(
        err(
          "OUT_OF_SCOPE",
          `Cannot move the CR to application "${finalApplication}", which this client may not update`,
          u.cr_number,
          "application",
          finalApplication,
        ),
      );
    }
    const finalBa = "ba" in crsPatch ? (crsPatch.ba as string | null) : cr.ba;
    const finalItpm = "itpm" in crsPatch ? (crsPatch.itpm as string | null) : cr.itpm;
    if (!finalBa?.trim() && !finalItpm?.trim()) {
      push(
        err(
          "CR_UNOWNED",
          "CR has no BA or ITPM assigned (usually a bad import row); assign an owner in CR Allocation first",
          u.cr_number,
          "ba",
        ),
      );
    }

    // ── workflow_status ──
    if ("workflow_status" in crsPatch) {
      const newCode = crsPatch.workflow_status as string;
      const newRow = ctx.statuses.find((s) => s.code === newCode)!;
      const curRow = resolveStoredStatus(cr.workflow_status, ctx.statuses);
      op.expect.workflow_status = cr.workflow_status;
      if (curRow && curRow.code === newCode && cr.workflow_status === newCode) {
        // unchanged; nothing to write (and no timestamp bump)
      } else {
        if (curRow) {
          for (const group of NO_REGRESSION_GROUPS) {
            if (!group.codes.includes(curRow.code)) continue;
            const floor = Math.min(
              ...group.codes.map(
                (c) => ctx.statuses.find((s) => s.code === c)?.sort_order ?? Infinity,
              ),
            );
            if (newRow.sort_order < floor) {
              push(
                err(
                  "STATUS_REGRESSION",
                  `CR is at '${curRow.code}'; it cannot move backwards out of ${group.label}`,
                  u.cr_number,
                  "workflow_status",
                  newCode,
                ),
              );
            }
          }
        }
        op.crs.workflow_status = newCode;
        op.crs[newRow.db_column] = ctx.nowIso;
        op.crs.date_modified = ctx.nowIso;
        crChange("workflow_status", cr.workflow_status, newCode);
        crChange(newRow.db_column, cr[newRow.db_column], ctx.nowIso, true);
      }
    }

    // ── deployment_stage (manual values only; same editability rule as the UI) ──
    if ("deployment_stage" in crsPatch) {
      const v = crsPatch.deployment_stage as string;
      if (v !== cr.deployment_stage) {
        if (!cr.deployment_stage || cr.deployment_stage === "Deployed to Production") {
          push(
            err(
              "STAGE_NOT_EDITABLE",
              `Deployment stage cannot be changed while it is "${cr.deployment_stage ?? "not started"}"`,
              u.cr_number,
              "deployment_stage",
              v,
            ),
          );
        } else {
          op.expect.deployment_stage = cr.deployment_stage;
          op.crs.deployment_stage = v;
          op.audit.push({
            event_type: "stage_changed",
            deployment_schedule_id: null,
            old_value: { deployment_stage: cr.deployment_stage },
            new_value: { deployment_stage: v },
          });
          crChange("deployment_stage", cr.deployment_stage, v);
        }
      }
    }

    // ── deployment_date (must be a Planned schedule of the CR's application) ──
    if ("deployment_date" in crsPatch) {
      const v = crsPatch.deployment_date as string | null;
      const oldDate = dateOnly(cr.deployment_date);
      if (v !== oldDate) {
        const oldSchedule = oldDate
          ? ctx.schedules.find(
              (s) => s.application === cr.application && s.deployment_date === oldDate,
            )
          : undefined;
        if (oldSchedule && oldSchedule.status !== "Planned") {
          push(
            err(
              "SCHEDULE_LOCKED",
              `CR is on a ${oldSchedule.status} deployment (${oldDate}) and cannot be moved`,
              u.cr_number,
              "deployment_date",
              v,
            ),
          );
        }
        let newSchedule: PlannedSchedule | undefined;
        if (v) {
          newSchedule = ctx.schedules.find(
            (s) =>
              s.application === finalApplication &&
              s.deployment_date === v &&
              s.status === "Planned",
          );
          if (!newSchedule) {
            const options = ctx.schedules
              .filter((s) => s.application === finalApplication && s.status === "Planned")
              .map((s) => s.deployment_date)
              .sort();
            push(
              err(
                "NO_PLANNED_SCHEDULE",
                `No Planned deployment for ${finalApplication} on ${v}.${options.length ? ` Planned dates: ${options.join(", ")}` : " There are no Planned deployments for this application."}`,
                u.cr_number,
                "deployment_date",
                v,
              ),
            );
          }
        }
        op.expect.deployment_date = cr.deployment_date;
        op.crs.deployment_date = v;
        if (oldDate) {
          op.audit.push({
            event_type: "cr_removed",
            deployment_schedule_id: oldSchedule?.id ?? null,
            old_value: { deployment_date: oldDate },
            new_value: null,
          });
        }
        if (v) {
          op.audit.push({
            event_type: "cr_assigned",
            deployment_schedule_id: newSchedule?.id ?? null,
            old_value: null,
            new_value: { deployment_date: v },
          });
        }
        crChange("deployment_date", oldDate, v);
      }
    }

    // ── remaining crs fields (plain copy) ──
    for (const [col, v] of Object.entries(crsPatch)) {
      if (col === "workflow_status" || col === "deployment_stage" || col === "deployment_date") {
        continue;
      }
      const old = FIELD_DEFS[col]?.kind === "date" ? dateOnly(cr[col]) : cr[col];
      if (old === v || (old == null && v == null)) continue;
      op.crs[col] = v;
      if (col === "application") op.expect.application = cr.application;
      crChange(col, old, v);
    }

    // ── planner ──
    const before: PlannerRow = ctx.planners.get(u.cr_number) ?? {
      dev_resource: null,
      dev_effort: null,
      dev_start_date: null,
      dev_end_date: null,
      sit_effort: null,
      sit_start_date: null,
      uat_date: null,
      uat_sign_off_date: null,
      final_cr_observation_date: null,
      prod_date: null,
      brd_demo_date: null,
      uat_demo_date: null,
      remarks: null,
    };
    const after: PlannerRow = { ...before, ...(plannerPatch as Partial<PlannerRow>) };

    // Effort recalculation: an end date rewrites the effort; a moved start
    // date (with no end date sent) keeps the effort and moves the end date,
    // exactly like the planner screen.
    const recalc = (
      startCol: "dev_start_date" | "sit_start_date",
      endCol: "dev_end_date" | "uat_date",
      effortCol: "dev_effort" | "sit_effort",
      endName: string,
    ) => {
      const endSent = endCol in plannerPatch;
      const startSent = startCol in plannerPatch;
      const effortSent = effortCol in plannerPatch;
      if (endSent && effortSent) {
        push(
          err(
            "CONFLICTING_FIELDS",
            `Send ${endName} or ${effortCol}, not both — the other is calculated`,
            u.cr_number,
            effortCol,
            plannerPatch[effortCol],
          ),
        );
        return;
      }
      if (effortSent) {
        const effort = after[effortCol];
        const start = after[startCol];
        if (effort == null) {
          after[endCol] = null;
          return;
        }
        if (!start) {
          push(
            err(
              "START_DATE_MISSING",
              `${effortCol} was sent but ${startCol} is not set; send ${startCol} too`,
              u.cr_number,
              effortCol,
              effort,
            ),
          );
          return;
        }
        after[endCol] = toIsoDateKey(addWorkingDays(parseIsoDateKey(start)!, effort, ctx.holidays));
        return;
      }
      if (endSent) {
        const end = after[endCol];
        if (end === null) {
          after[effortCol] = null;
          return;
        }
        const start = after[startCol];
        if (!start) {
          push(
            err(
              "START_DATE_MISSING",
              `${endName} was sent but ${startCol} is not set; send ${startCol} too`,
              u.cr_number,
              endName,
              end,
            ),
          );
          return;
        }
        const endD = parseIsoDateKey(end)!;
        if (!isWorkingDay(endD, ctx.holidays)) {
          push(
            err(
              "NON_WORKING_DAY",
              `${endName} ${end} is a weekend or holiday; use the last working day`,
              u.cr_number,
              endName,
              end,
            ),
          );
          return;
        }
        if (end < start) {
          push(
            err(
              "DATE_ORDER",
              `${endName} (${end}) must be on or after ${startCol} (${start})`,
              u.cr_number,
              endName,
              end,
            ),
          );
          return;
        }
        after[effortCol] = countWorkingDays(parseIsoDateKey(start)!, endD, ctx.holidays);
      } else if (startSent) {
        const start = after[startCol];
        if (start === null) {
          after[endCol] = null;
          after[effortCol] = null;
        } else if (after[effortCol] != null && after[effortCol]! > 0) {
          after[endCol] = toIsoDateKey(
            addWorkingDays(parseIsoDateKey(start)!, after[effortCol]!, ctx.holidays),
          );
        }
      }
    };
    recalc("dev_start_date", "dev_end_date", "dev_effort", "dev_end_date");
    recalc("sit_start_date", "uat_date", "sit_effort", "uat_date");

    // Date order, checked only for pairs where at least one side changed —
    // existing out-of-order data elsewhere on the CR doesn't block an
    // unrelated update.
    const changedCols = new Set(
      (Object.keys(after) as (keyof PlannerRow)[]).filter((k) => after[k] !== before[k]),
    );
    const orderPairs: [keyof PlannerRow, keyof PlannerRow, string, string][] = [
      ["dev_end_date", "sit_start_date", "sit_start_date", "dev_end_date"],
      ["sit_start_date", "uat_date", "uat_date", "sit_start_date"],
      ["uat_date", "prod_date", "prod_date", "uat_date"],
    ];
    for (const [earlier, later, laterName, earlierName] of orderPairs) {
      const a = after[earlier] as string | null;
      const b = after[later] as string | null;
      if (!a || !b) continue;
      if (!changedCols.has(earlier) && !changedCols.has(later)) continue;
      if (b < a) {
        push(
          err(
            "DATE_ORDER",
            `${laterName} (${b}) must be on or after ${earlierName} (${a})`,
            u.cr_number,
            laterName.split(" ")[0],
            b,
          ),
        );
      }
    }

    // prod_date must be a Planned deployment date for this CR's application.
    if ("prod_date" in plannerPatch && after.prod_date && after.prod_date !== before.prod_date) {
      const ok = ctx.schedules.some(
        (s) =>
          s.application === finalApplication &&
          s.deployment_date === after.prod_date &&
          s.status === "Planned",
      );
      if (!ok) {
        const options = ctx.schedules
          .filter((s) => s.application === finalApplication && s.status === "Planned")
          .map((s) => s.deployment_date)
          .sort();
        push(
          err(
            "NO_PLANNED_SCHEDULE",
            `prod_date must be a Planned deployment date for ${finalApplication}.${options.length ? ` Planned dates: ${options.join(", ")}` : " There are no Planned deployments for this application."}`,
            u.cr_number,
            "prod_date",
            after.prod_date,
          ),
        );
      }
    }

    for (const col of changedCols) {
      if (col === "remarks") continue;
      op.planner[col] = after[col];
      changes.push({
        cr_number: u.cr_number,
        table: "cr_planner",
        field: col,
        old_value: str(before[col]),
        new_value: str(after[col]),
        ...(col in plannerPatch ? {} : { derived: true }),
      });
    }
    if (plannerRemark) {
      changes.push({
        cr_number: u.cr_number,
        table: "cr_planner_remarks",
        field: "remark_text",
        old_value: before.remarks,
        new_value: plannerRemark,
      });
    }
    changes.push({
      cr_number: u.cr_number,
      table: "cr_updates",
      field: "update_text",
      old_value: null,
      new_value: u.remarks,
    });

    if (crErrors.length > 0) {
      errors.push(...crErrors);
      continue;
    }
    ops.push(op);
  }

  return {
    errors,
    ops: errors.length > 0 ? [] : ops,
    changes: errors.length > 0 ? [] : changes,
    scrumDate: parsed.scrumDate,
    idempotencyKey: parsed.idempotencyKey,
  };
}
