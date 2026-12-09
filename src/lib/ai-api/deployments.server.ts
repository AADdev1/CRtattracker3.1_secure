// AI deployment planning.
//
//   GET  /api/v1/deployments?status=Planned|Completed|Cancelled|all&application=SAS
//        Deployment schedules in the client's applications, each with its
//        CRs and production support tickets, plus the CRs and open tickets
//        that could still be planned (candidates).
//   POST /api/v1/deployments
//        One plan per call, all or nothing:
//          action "create"   — new Planned deployment (application + date),
//                              optionally with CRs / tickets (both optional)
//          action "assign"   — add CRs / tickets to a Planned deployment
//          action "unassign" — take CRs / tickets off a Planned deployment
//        Same rules as the Deployment Planning screen; completing or
//        re-dating a deployment stays a human action. Validated here, then
//        applied by public.ai_apply_deployment_plan in one transaction.
//        Log-only clients get the validated plan back without changes.
import type { EndpointContext, EndpointResult } from "@/lib/ai-api/handler.server";
import { bad, rejectUnknownParams } from "@/lib/ai-api/endpoints.server";
import {
  countCallsToday,
  findIdempotentReplay,
  idempotencyKeyOf,
} from "@/lib/ai-api/update.server";
import { crNumberCandidates } from "@/lib/ai-api/cr-state.server";
import { DEPLOYMENT_TERMINAL_WORKFLOW_STATUSES } from "@/lib/deployment.functions";
import { daysBetween, istDateKey } from "@/lib/ist-time";
import { loadScrumSettings } from "@/lib/scrum-settings.server";
import { parseIsoDateKey } from "@/lib/working-days";

export const DEPLOYMENTS_ENDPOINT = "/api/v1/deployments";

type PlanErrorCode =
  | "INVALID_PAYLOAD"
  | "OUT_OF_SCOPE"
  | "INVALID_DATE"
  | "DATE_OUT_OF_WINDOW"
  | "SCHEDULE_NOT_FOUND"
  | "SCHEDULE_EXISTS"
  | "SCHEDULE_LOCKED"
  | "CR_NOT_FOUND"
  | "CR_DROPPED"
  | "CR_CLOSED"
  | "CR_UNOWNED"
  | "WRONG_APPLICATION"
  | "ALREADY_ASSIGNED"
  | "NOT_ASSIGNED"
  | "TICKET_NOT_FOUND"
  | "TICKET_CLOSED"
  | "REMARKS_REQUIRED";

interface PlanError {
  field: string | null;
  value: unknown;
  code: PlanErrorCode;
  message: string;
}

const MAX_ITEMS = 50;

function rejected(status: number, errors: PlanError[], key: string | null): EndpointResult {
  return { status, body: { status: "rejected", applied: 0, errors }, idempotencyKey: key };
}

function scopeOf(ctx: EndpointContext): string[] | null {
  // An empty allow-list means every application (same as the other endpoints).
  return ctx.client.allowed_applications.length ? ctx.client.allowed_applications : null;
}

type ScheduleRow = {
  id: string;
  deployment_name: string;
  application: string;
  deployment_date: string;
  status: string;
  remarks: string | null;
};
type CrLite = {
  cr_number: string;
  title: string | null;
  application: string | null;
  workflow_status: string | null;
  deployment_stage: string | null;
  deployment_date: string | null;
  is_dropped: boolean | null;
  ba: string | null;
  itpm: string | null;
};
type TicketLite = {
  id: string;
  ticket_number: string;
  title: string;
  application: string | null;
  priority: string;
  status: string;
  assigned_to: string | null;
  target_date: string | null;
  deployment_schedule_id: string | null;
};

const CR_COLS =
  "cr_number, title, application, workflow_status, deployment_stage, deployment_date, is_dropped, ba, itpm";
const TICKET_COLS =
  "id, ticket_number, title, application, priority, status, assigned_to, target_date, deployment_schedule_id";
const TICKET_DONE = new Set(["Closed", "Deployed"]);

/** Tickets, or null when the production support tables don't exist yet. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyQuery = any;
async function loadTickets(
  ctx: EndpointContext,
  build: (q: AnyQuery) => PromiseLike<{ data: unknown; error: unknown }>,
): Promise<TicketLite[] | null> {
  try {
    const { data, error } = await build(ctx.db.from("prod_support_tickets").select(TICKET_COLS));
    if (error) return null;
    return (data ?? []) as TicketLite[];
  } catch {
    return null;
  }
}

// ─────────────────────────── GET ───────────────────────────

export async function runGetDeployments(ctx: EndpointContext): Promise<EndpointResult> {
  const unknown = rejectUnknownParams(ctx.url, ["status", "application"]);
  if (unknown) return unknown;
  const status = ctx.url.searchParams.get("status") ?? "Planned";
  if (!["Planned", "Completed", "Cancelled", "all"].includes(status)) {
    return bad("status must be Planned, Completed, Cancelled or all");
  }
  const app = ctx.url.searchParams.get("application");
  const scope = scopeOf(ctx);
  if (app && scope && !scope.includes(app)) {
    return {
      status: 403,
      body: { error: `Forbidden: this client may not read application "${app}"` },
    };
  }
  const apps = app ? [app] : scope;

  let sq = ctx.db
    .from("deployment_schedule")
    .select("id, deployment_name, application, deployment_date, status, remarks")
    .order("deployment_date");
  if (status !== "all") sq = sq.eq("status", status);
  if (apps) sq = sq.in("application", apps);
  const { data: schedRaw, error: sErr } = await sq;
  if (sErr) throw new Error(sErr.message);
  const schedules = (schedRaw ?? []) as ScheduleRow[];

  let cq = ctx.db.from("crs").select(CR_COLS);
  if (apps) cq = cq.in("application", apps);
  const { data: crRaw, error: cErr } = await cq;
  if (cErr) throw new Error(cErr.message);
  const crs = (crRaw ?? []) as CrLite[];

  const tickets = await loadTickets(ctx, (q) =>
    apps ? q.or(`application.is.null,application.in.(${apps.map((a) => `"${a}"`).join(",")})`) : q,
  );

  const crView = (c: CrLite) => ({
    cr_number: c.cr_number,
    title: c.title,
    workflow_status: c.workflow_status,
    deployment_stage: c.deployment_stage,
  });
  const ticketView = (t: TicketLite) => ({
    ticket_number: t.ticket_number,
    title: t.title,
    application: t.application,
    priority: t.priority,
    status: t.status,
    assigned_to: t.assigned_to,
    target_date: t.target_date,
  });

  const out = schedules.map((s) => ({
    deployment_name: s.deployment_name,
    application: s.application,
    deployment_date: s.deployment_date,
    status: s.status,
    remarks: s.remarks,
    crs: crs
      .filter((c) => c.application === s.application && c.deployment_date === s.deployment_date)
      .map(crView),
    tickets: (tickets ?? []).filter((t) => t.deployment_schedule_id === s.id).map(ticketView),
  }));

  return {
    status: 200,
    body: {
      today: istDateKey(),
      count: out.length,
      deployments: out,
      candidates: {
        // Same eligibility as the screen: not dropped, not yet on a
        // deployment, not already deployed / closed.
        crs: crs
          .filter(
            (c) =>
              !c.is_dropped &&
              !c.deployment_date &&
              (!c.workflow_status || !DEPLOYMENT_TERMINAL_WORKFLOW_STATUSES.has(c.workflow_status)),
          )
          .map((c) => ({ ...crView(c), application: c.application })),
        tickets:
          tickets === null
            ? null
            : tickets
                .filter((t) => !t.deployment_schedule_id && !TICKET_DONE.has(t.status))
                .map(ticketView),
      },
    },
  };
}

// ─────────────────────────── POST ───────────────────────────

function strList(v: unknown): string[] | null {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !x.trim())) return null;
  return v.map((x: string) => x.trim());
}

export async function runPostDeployments(ctx: EndpointContext): Promise<EndpointResult> {
  const { db, client } = ctx;
  const key = idempotencyKeyOf(ctx);
  const replay = await findIdempotentReplay(ctx, DEPLOYMENTS_ENDPOINT, key);
  if (replay) return replay;

  const body = ctx.body;
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return rejected(
      422,
      [
        {
          field: null,
          value: null,
          code: "INVALID_PAYLOAD",
          message: "Body must be a JSON object",
        },
      ],
      key,
    );
  }
  const b = body as Record<string, unknown>;
  const errors: PlanError[] = [];
  const push = (
    code: PlanErrorCode,
    message: string,
    field: string | null = null,
    value: unknown = null,
  ) => errors.push({ code, message, field, value });

  const allowedKeys = [
    "source",
    "changed_by",
    "action",
    "application",
    "deployment_date",
    "schedule_remarks",
    "deployment_name",
    "cr_numbers",
    "ticket_numbers",
    "remarks",
    "idempotency_key",
  ];
  for (const k of Object.keys(b)) {
    if (!allowedKeys.includes(k)) push("INVALID_PAYLOAD", `Unknown property "${k}"`, k, b[k]);
  }
  if (b.changed_by !== client.client_id) {
    push("INVALID_PAYLOAD", "changed_by must equal your client id", "changed_by", b.changed_by);
  }
  const action = b.action;
  if (action !== "create" && action !== "assign" && action !== "unassign") {
    push("INVALID_PAYLOAD", 'action must be "create", "assign" or "unassign"', "action", action);
  }
  const remarks = typeof b.remarks === "string" ? b.remarks.trim() : "";
  if (!remarks) push("REMARKS_REQUIRED", "remarks (why) is required", "remarks", b.remarks);
  if (remarks.length > 2000)
    push("INVALID_PAYLOAD", "remarks is limited to 2000 characters", "remarks");
  const crNumbers = strList(b.cr_numbers);
  const ticketNumbers = strList(b.ticket_numbers);
  if (crNumbers === null)
    push("INVALID_PAYLOAD", "cr_numbers must be an array of strings", "cr_numbers", b.cr_numbers);
  if (ticketNumbers === null)
    push(
      "INVALID_PAYLOAD",
      "ticket_numbers must be an array of strings",
      "ticket_numbers",
      b.ticket_numbers,
    );
  const crs = crNumbers ?? [];
  const tks = ticketNumbers ?? [];
  if (new Set(crs).size !== crs.length)
    push("INVALID_PAYLOAD", "A CR is listed twice", "cr_numbers");
  if (new Set(tks).size !== tks.length)
    push("INVALID_PAYLOAD", "A ticket is listed twice", "ticket_numbers");
  if (crs.length + tks.length > MAX_ITEMS)
    push("INVALID_PAYLOAD", `At most ${MAX_ITEMS} CRs + tickets per call`, "cr_numbers");
  if (action !== "create" && crs.length + tks.length === 0)
    push("INVALID_PAYLOAD", "Send at least one CR or ticket to assign / unassign", "cr_numbers");
  if (errors.length) return rejected(422, errors, key);

  if ((await countCallsToday(ctx, DEPLOYMENTS_ENDPOINT)) >= client.max_update_calls_per_day) {
    return rejected(
      429,
      [
        {
          field: null,
          value: null,
          code: "INVALID_PAYLOAD",
          message: `Daily limit of ${client.max_update_calls_per_day} deployment calls reached for this client`,
        },
      ],
      key,
    );
  }

  const scope = scopeOf(ctx);
  const today = istDateKey();
  let schedule: ScheduleRow | null = null;
  let application: string;
  let deploymentDate: string;
  let scheduleRemarks: string | null = null;

  if (action === "create") {
    application = typeof b.application === "string" ? b.application.trim() : "";
    deploymentDate = typeof b.deployment_date === "string" ? b.deployment_date.trim() : "";
    scheduleRemarks =
      typeof b.schedule_remarks === "string" && b.schedule_remarks.trim()
        ? b.schedule_remarks.trim().slice(0, 500)
        : null;
    if (b.deployment_name !== undefined)
      push(
        "INVALID_PAYLOAD",
        "deployment_name is generated (DEP-YYYY-NNN); don't send it with create",
        "deployment_name",
      );
    if (!application) push("INVALID_PAYLOAD", "application is required", "application");
    else if (scope && !scope.includes(application))
      push(
        "OUT_OF_SCOPE",
        `This client may not plan deployments for "${application}"`,
        "application",
        application,
      );
    if (!parseIsoDateKey(deploymentDate)) {
      push(
        "INVALID_DATE",
        "deployment_date must be a real date in YYYY-MM-DD format",
        "deployment_date",
        b.deployment_date,
      );
    } else {
      const settings = await loadScrumSettings(db);
      const ahead = daysBetween(today, deploymentDate);
      if (ahead < 0 || ahead > settings.maxFutureDays)
        push(
          "DATE_OUT_OF_WINDOW",
          `deployment_date must be between today (${today}) and ${settings.maxFutureDays} days ahead`,
          "deployment_date",
          deploymentDate,
        );
    }
    if (!errors.length) {
      const { data: clash, error } = await db
        .from("deployment_schedule")
        .select("deployment_name")
        .eq("application", application)
        .eq("deployment_date", deploymentDate)
        .eq("status", "Planned")
        .limit(1);
      if (error) throw new Error(error.message);
      if (clash?.length)
        push(
          "SCHEDULE_EXISTS",
          `${application} already has ${clash[0].deployment_name} planned on ${deploymentDate}; use action "assign" with that deployment_name`,
          "deployment_date",
          deploymentDate,
        );
    }
  } else {
    const name = typeof b.deployment_name === "string" ? b.deployment_name.trim() : "";
    if (!name)
      push(
        "INVALID_PAYLOAD",
        "deployment_name is required for assign / unassign",
        "deployment_name",
      );
    for (const k of ["application", "deployment_date", "schedule_remarks"]) {
      if (b[k] !== undefined)
        push("INVALID_PAYLOAD", `${k} is only used with action "create"`, k, b[k]);
    }
    if (name) {
      const { data, error } = await db
        .from("deployment_schedule")
        .select("id, deployment_name, application, deployment_date, status, remarks")
        .eq("deployment_name", name)
        .maybeSingle();
      if (error) throw new Error(error.message);
      schedule = (data as ScheduleRow | null) ?? null;
      if (!schedule)
        push("SCHEDULE_NOT_FOUND", `No deployment named "${name}"`, "deployment_name", name);
      else if (scope && !scope.includes(schedule.application))
        push(
          "OUT_OF_SCOPE",
          `This client may not change ${schedule.application} deployments`,
          "deployment_name",
          name,
        );
      else if (schedule.status !== "Planned")
        push(
          "SCHEDULE_LOCKED",
          `${name} is ${schedule.status}; only Planned deployments can change`,
          "deployment_name",
          name,
        );
    }
    application = schedule?.application ?? "";
    deploymentDate = schedule?.deployment_date ?? "";
  }
  if (errors.length) return rejected(422, errors, key);

  // ── CRs ──
  if (crs.length) {
    const { data, error } = await db.from("crs").select(CR_COLS).in("cr_number", crs);
    if (error) throw new Error(error.message);
    const byNo = new Map(((data ?? []) as CrLite[]).map((c) => [c.cr_number, c]));
    for (const n of crs) {
      const c = byNo.get(n);
      if (!c) {
        const alt = crNumberCandidates(n)[1];
        push(
          "CR_NOT_FOUND",
          `CR ${n} not found${alt ? `; did you mean '${alt}'?` : ""}`,
          "cr_numbers",
          n,
        );
        continue;
      }
      if (c.application !== application) {
        push(
          "WRONG_APPLICATION",
          `CR ${n} belongs to ${c.application ?? "no application"}, not ${application}`,
          "cr_numbers",
          n,
        );
        continue;
      }
      if (action === "unassign") {
        if (c.deployment_date !== deploymentDate)
          push("NOT_ASSIGNED", `CR ${n} is not on ${schedule!.deployment_name}`, "cr_numbers", n);
        continue;
      }
      if (c.is_dropped) push("CR_DROPPED", `CR ${n} is dropped`, "cr_numbers", n);
      else if (c.workflow_status && DEPLOYMENT_TERMINAL_WORKFLOW_STATUSES.has(c.workflow_status))
        push("CR_CLOSED", `CR ${n} is already ${c.workflow_status}`, "cr_numbers", n);
      else if (!c.ba?.trim() && !c.itpm?.trim())
        push("CR_UNOWNED", `CR ${n} has no BA or ITPM; assign an owner first`, "cr_numbers", n);
      else if (c.deployment_date)
        push(
          "ALREADY_ASSIGNED",
          `CR ${n} is already on the ${c.deployment_date} deployment; unassign it first`,
          "cr_numbers",
          n,
        );
    }
  }

  // ── Tickets ──
  const ticketIds: string[] = [];
  if (tks.length) {
    const found = await loadTickets(ctx, (q) => q.in("ticket_number", tks));
    if (found === null) {
      push(
        "TICKET_NOT_FOUND",
        "Production support tickets aren't set up in the database yet",
        "ticket_numbers",
      );
    } else {
      const byNo = new Map(found.map((t) => [t.ticket_number, t]));
      for (const n of tks) {
        const t = byNo.get(n);
        if (!t) {
          push("TICKET_NOT_FOUND", `Ticket ${n} not found`, "ticket_numbers", n);
          continue;
        }
        ticketIds.push(t.id);
        if (action === "unassign") {
          if (t.deployment_schedule_id !== schedule!.id)
            push(
              "NOT_ASSIGNED",
              `Ticket ${n} is not on ${schedule!.deployment_name}`,
              "ticket_numbers",
              n,
            );
          continue;
        }
        if (t.application && t.application !== application)
          push(
            "WRONG_APPLICATION",
            `Ticket ${n} belongs to ${t.application}, not ${application}`,
            "ticket_numbers",
            n,
          );
        else if (TICKET_DONE.has(t.status))
          push("TICKET_CLOSED", `Ticket ${n} is ${t.status}`, "ticket_numbers", n);
        else if (t.deployment_schedule_id)
          push(
            "ALREADY_ASSIGNED",
            `Ticket ${n} is already on a deployment; unassign it first`,
            "ticket_numbers",
            n,
          );
      }
    }
  }
  if (errors.length) return rejected(422, errors, key);

  const plan = {
    action,
    ...(action === "create"
      ? { schedule: { application, deployment_date: deploymentDate, remarks: scheduleRemarks } }
      : { schedule_id: schedule!.id }),
    cr_numbers: crs,
    ticket_ids: ticketIds,
    remark: remarks,
  };
  const summary = {
    action,
    deployment_name: schedule?.deployment_name ?? null,
    application,
    deployment_date: deploymentDate,
    cr_numbers: crs,
    ticket_numbers: tks,
  };

  if (client.write_mode !== "live") {
    return {
      status: 200,
      body: {
        status: "log_only",
        applied: 0,
        would_apply: summary,
        errors: [],
        note: "This client is in log-only mode: the plan was validated and logged, nothing was changed.",
      },
      idempotencyKey: key,
    };
  }

  const { data, error } = await db.rpc("ai_apply_deployment_plan", {
    p_changed_by: client.client_id,
    p_request_id: ctx.requestId,
    p_plan: plan,
  });
  if (error) {
    if (error.code === "40001" || /CONFLICT/.test(error.message)) {
      return {
        status: 409,
        body: {
          status: "rejected",
          applied: 0,
          errors: [
            {
              field: null,
              value: null,
              code: "INVALID_PAYLOAD",
              message: `${error.message.replace(/^CONFLICT:\s*/, "")}. Fetch the deployments again and resend.`,
            },
          ],
        },
        idempotencyKey: key,
      };
    }
    throw new Error(error.message);
  }
  const r = data as {
    deployment_name: string;
    deployment_date: string;
    crs: number;
    tickets: number;
  };
  return {
    status: 200,
    body: {
      status: "applied",
      applied: 1,
      ...summary,
      deployment_name: r.deployment_name,
      deployment_date: r.deployment_date,
      crs_changed: r.crs,
      tickets_changed: r.tickets,
      errors: [],
    },
    idempotencyKey: key,
  };
}
