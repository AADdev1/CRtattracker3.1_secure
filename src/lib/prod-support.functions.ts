// Production Support — server functions for the tickets page, the ticket
// popup, CSV import and linking tickets to deployments.
//
// Access: anyone with a role (except Testers) or Admin can view; PMO, ITPM
// and BA can add / edit / import / link (Admin stays read-only, as on the
// other management screens). Writes use the audited client, so every field
// change lands in cr_field_history with the user's name.
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import { requireSessionUser, assertHasRoleOrAdmin } from "@/lib/gate.functions";
import { assertFeatureEnabled } from "@/lib/release-config";
import { text, validated } from "@/lib/validation";
import {
  DATE_FIELDS,
  MAX_TEXT,
  TEXT_FIELDS,
  TICKET_PRIORITIES,
  TICKET_STATUSES,
  type TicketInput,
} from "@/lib/prod-support";

const dateKey = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD")
  .nullable()
  .optional();
const longText = z.string().max(MAX_TEXT).nullable().optional();

const ticketShape = z.object({
  ticket_number: z
    .string()
    .max(64)
    .regex(/^[A-Za-z0-9._\-/ ]*$/, "Ticket number may use letters, digits and . _ - /")
    .nullable()
    .optional(),
  priority: z.enum(TICKET_PRIORITIES).optional(),
  status: z.enum(TICKET_STATUSES).optional(),
  ...Object.fromEntries(TEXT_FIELDS.map((f) => [f, longText])),
  ...Object.fromEntries(DATE_FIELDS.map((f) => [f, dateKey])),
}) as unknown as z.ZodType<TicketInput>;

export const TICKET_COLUMNS =
  "id, ticket_number, title, description, application, priority, status, assigned_to, raised_date, target_date, issue_details, issue_date, rca, rca_date, temporary_solution, temporary_solution_date, permanent_solution, permanent_solution_date, sit_testing, sit_testing_date, deployment_notes, deployment_date, deployment_schedule_id, created_by, created_at, updated_by, updated_at";

export type TicketRow = {
  id: string;
  ticket_number: string;
  title: string;
  description: string | null;
  application: string | null;
  priority: string;
  status: string;
  assigned_to: string | null;
  raised_date: string | null;
  target_date: string | null;
  issue_details: string | null;
  issue_date: string | null;
  rca: string | null;
  rca_date: string | null;
  temporary_solution: string | null;
  temporary_solution_date: string | null;
  permanent_solution: string | null;
  permanent_solution_date: string | null;
  sit_testing: string | null;
  sit_testing_date: string | null;
  deployment_notes: string | null;
  deployment_date: string | null;
  deployment_schedule_id: string | null;
  created_by: string | null;
  created_at: string;
  updated_by: string | null;
  updated_at: string;
};

async function assertViewer() {
  assertFeatureEnabled("prodSupport");
  const session = await requireSessionUser();
  assertHasRoleOrAdmin(session);
  if (!session.isAdmin && session.role === "Tester") {
    throw new Error("Forbidden: Production Support is not available to Testers");
  }
  return session;
}

async function assertWriter() {
  assertFeatureEnabled("prodSupport");
  const session = await requireSessionUser();
  if (session.role !== "PMO" && session.role !== "ITPM" && session.role !== "BA") {
    throw new Error("Forbidden: only PMO, ITPM or BA can change tickets");
  }
  return session;
}

async function readDb(): Promise<SupabaseClient> {
  const { getDb } = await import("@/lib/ai-api/db.server");
  return getDb();
}

async function writeDb(userName: string, source: "manual" | "csv_import"): Promise<SupabaseClient> {
  const { auditedAdminClient } = await import("@/lib/audited-db.server");
  return (await auditedAdminClient(userName, source)) as unknown as SupabaseClient;
}

/** Only the keys the caller actually sent; empty strings become null. */
function cleanInput(t: TicketInput): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(t)) {
    if (v === undefined || k === "ticket_number") continue;
    out[k] = typeof v === "string" ? v.trim() || null : v;
  }
  return out;
}

/** Next PS-YYYY-NNN number for tickets entered without one. */
async function nextTicketNumber(db: SupabaseClient): Promise<string> {
  const { istDateKey } = await import("@/lib/ist-time");
  const prefix = `PS-${istDateKey().slice(0, 4)}-`;
  const { data, error } = await db
    .from("prod_support_tickets")
    .select("ticket_number")
    .like("ticket_number", `${prefix}%`);
  if (error) throw new Error(error.message);
  let max = 0;
  for (const r of (data ?? []) as { ticket_number: string }[]) {
    const n = Number(r.ticket_number.slice(prefix.length));
    if (Number.isFinite(n) && n > max) max = n;
  }
  return `${prefix}${String(max + 1).padStart(3, "0")}`;
}

// ─────────────────────────── Reads ───────────────────────────

export const listTickets = createServerFn({ method: "GET" }).handler(async () => {
  const session = await assertViewer();
  const db = await readDb();
  const { data, error } = await db
    .from("prod_support_tickets")
    .select(TICKET_COLUMNS)
    .order("raised_date", { ascending: false, nullsFirst: false })
    .order("created_at", { ascending: false });
  if (error) throw new Error(error.message);
  const tickets = (data ?? []) as TicketRow[];
  const scheduleIds = [...new Set(tickets.map((t) => t.deployment_schedule_id).filter(Boolean))];
  const schedules = new Map<string, { name: string; date: string; status: string }>();
  if (scheduleIds.length) {
    const { data: s, error: sErr } = await db
      .from("deployment_schedule")
      .select("id, deployment_name, deployment_date, status")
      .in("id", scheduleIds);
    if (sErr) throw new Error(sErr.message);
    for (const r of (s ?? []) as {
      id: string;
      deployment_name: string;
      deployment_date: string;
      status: string;
    }[])
      schedules.set(r.id, { name: r.deployment_name, date: r.deployment_date, status: r.status });
  }
  return {
    canWrite: session.role === "PMO" || session.role === "ITPM" || session.role === "BA",
    tickets: tickets.map((t) => ({
      ...t,
      deployment: t.deployment_schedule_id
        ? (schedules.get(t.deployment_schedule_id) ?? null)
        : null,
    })),
  };
});

/** One ticket with its remarks, change history and linked deployment. */
export const getTicket = createServerFn({ method: "GET" })
  .validator(validated(z.object({ id: z.string().uuid() })))
  .handler(async ({ data }) => {
    await assertViewer();
    const db = await readDb();
    const { data: t, error } = await db
      .from("prod_support_tickets")
      .select(TICKET_COLUMNS)
      .eq("id", data.id)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!t) throw new Error("Ticket not found");
    const ticket = t as TicketRow;
    const [remarks, history, schedule] = await Promise.all([
      db
        .from("prod_support_ticket_remarks")
        .select("id, remark_text, created_by, created_at")
        .eq("ticket_id", ticket.id)
        .order("created_at", { ascending: false }),
      db
        .from("cr_field_history")
        .select("id, field_name, old_value, new_value, changed_by, change_source, changed_at")
        .eq("table_name", "prod_support_tickets")
        .eq("record_key", ticket.id)
        .order("changed_at", { ascending: false })
        .limit(100),
      ticket.deployment_schedule_id
        ? db
            .from("deployment_schedule")
            .select("id, deployment_name, deployment_date, status, application")
            .eq("id", ticket.deployment_schedule_id)
            .maybeSingle()
        : Promise.resolve({ data: null, error: null }),
    ]);
    for (const r of [remarks, history, schedule]) if (r.error) throw new Error(r.error.message);
    return {
      ticket,
      remarks: (remarks.data ?? []) as {
        id: string;
        remark_text: string;
        created_by: string | null;
        created_at: string;
      }[],
      history: (history.data ?? []) as {
        id: string;
        field_name: string;
        old_value: string | null;
        new_value: string | null;
        changed_by: string | null;
        change_source: string;
        changed_at: string;
      }[],
      deployment: (schedule.data ?? null) as {
        id: string;
        deployment_name: string;
        deployment_date: string;
        status: string;
        application: string;
      } | null,
    };
  });

/** Applications seen on CRs and tickets, for the form's dropdown. */
export const listTicketApplications = createServerFn({ method: "GET" }).handler(async () => {
  await assertViewer();
  const db = await readDb();
  const [crs, tickets] = await Promise.all([
    db.from("crs").select("application").not("application", "is", null),
    db.from("prod_support_tickets").select("application").not("application", "is", null),
  ]);
  if (crs.error) throw new Error(crs.error.message);
  if (tickets.error) throw new Error(tickets.error.message);
  const set = new Set<string>();
  for (const r of [...(crs.data ?? []), ...(tickets.data ?? [])] as { application: string }[])
    if (r.application?.trim()) set.add(r.application.trim());
  return [...set].sort();
});

/** Planned deployments a ticket can be added to (its application's, if set). */
export const listPlannedDeploymentsForTicket = createServerFn({ method: "GET" })
  .validator(validated(z.object({ application: z.string().max(200).nullable() })))
  .handler(async ({ data }) => {
    await assertViewer();
    const db = await readDb();
    let q = db
      .from("deployment_schedule")
      .select("id, deployment_name, deployment_date, application")
      .eq("status", "Planned")
      .order("deployment_date");
    if (data.application) q = q.eq("application", data.application);
    const { data: rows, error } = await q;
    if (error) throw new Error(error.message);
    return (rows ?? []) as {
      id: string;
      deployment_name: string;
      deployment_date: string;
      application: string;
    }[];
  });

/** Tickets linked to one deployment schedule (Deployment Planning screen). */
export const listScheduleTickets = createServerFn({ method: "GET" })
  .validator(validated(z.object({ scheduleId: z.string().uuid() })))
  .handler(async ({ data }) => {
    const session = await requireSessionUser();
    assertHasRoleOrAdmin(session);
    const db = await readDb();
    const { data: schedule, error: sErr } = await db
      .from("deployment_schedule")
      .select("application")
      .eq("id", data.scheduleId)
      .maybeSingle();
    if (sErr) throw new Error(sErr.message);
    const [linked, available] = await Promise.all([
      db
        .from("prod_support_tickets")
        .select("id, ticket_number, title, application, priority, status, assigned_to")
        .eq("deployment_schedule_id", data.scheduleId)
        .order("ticket_number"),
      db
        .from("prod_support_tickets")
        .select("id, ticket_number, title, application, status")
        .is("deployment_schedule_id", null)
        .not("status", "in", '("Closed","Deployed")')
        .order("ticket_number"),
    ]);
    if (linked.error) throw new Error(linked.error.message);
    if (available.error) throw new Error(available.error.message);
    const app = (schedule as { application: string } | null)?.application ?? null;
    type Lite = {
      id: string;
      ticket_number: string;
      title: string;
      application: string | null;
      status: string;
      priority?: string;
      assigned_to?: string | null;
    };
    return {
      canWrite: session.role === "PMO" || session.role === "ITPM" || session.role === "BA",
      linked: (linked.data ?? []) as Lite[],
      // Only tickets of the same application (or with none) can be added.
      available: ((available.data ?? []) as Lite[]).filter(
        (t) => !t.application || !app || t.application === app,
      ),
    };
  });

// ─────────────────────────── Writes ───────────────────────────

export const createTicket = createServerFn({ method: "POST" })
  .validator(validated(ticketShape))
  .handler(async ({ data }) => {
    const { userName } = await assertWriter();
    const db = await writeDb(userName, "manual");
    if (!data.title?.trim()) throw new Error("Title is required");
    const ticketNumber = data.ticket_number?.trim() || (await nextTicketNumber(db));
    const { data: existing } = await db
      .from("prod_support_tickets")
      .select("id")
      .eq("ticket_number", ticketNumber)
      .maybeSingle();
    if (existing) throw new Error(`Ticket ${ticketNumber} already exists`);
    const { data: row, error } = await db
      .from("prod_support_tickets")
      .insert({
        ...cleanInput(data),
        ticket_number: ticketNumber,
        created_by: userName,
        updated_by: userName,
      })
      .select("id, ticket_number")
      .single();
    if (error) throw new Error(error.message);
    return row as { id: string; ticket_number: string };
  });

export const updateTicket = createServerFn({ method: "POST" })
  .validator(validated(z.object({ id: z.string().uuid(), changes: ticketShape })))
  .handler(async ({ data }) => {
    const { userName } = await assertWriter();
    const db = await writeDb(userName, "manual");
    const patch = cleanInput(data.changes);
    if ("title" in patch && !patch.title) throw new Error("Title is required");
    if (data.changes.ticket_number?.trim()) {
      const num = data.changes.ticket_number.trim();
      const { data: clash } = await db
        .from("prod_support_tickets")
        .select("id")
        .eq("ticket_number", num)
        .neq("id", data.id)
        .maybeSingle();
      if (clash) throw new Error(`Ticket ${num} already exists`);
      patch.ticket_number = num;
    }
    const { data: rows, error } = await db
      .from("prod_support_tickets")
      .update({ ...patch, updated_by: userName, updated_at: new Date().toISOString() })
      .eq("id", data.id)
      .select("id");
    if (error) throw new Error(error.message);
    if (!rows?.length) throw new Error("Ticket not found");
    return { ok: true as const };
  });

export const addTicketRemark = createServerFn({ method: "POST" })
  .validator(validated(z.object({ id: z.string().uuid(), remark: text })))
  .handler(async ({ data }) => {
    const { userName } = await assertWriter();
    const remark = data.remark.trim();
    if (!remark) throw new Error("Remark is required");
    const db = await readDb();
    const { error } = await db
      .from("prod_support_ticket_remarks")
      .insert({ ticket_id: data.id, remark_text: remark, created_by: userName });
    if (error) throw new Error(error.message);
    return { ok: true as const };
  });

/**
 * Links a ticket to a Planned deployment (or unlinks it with null). The
 * ticket's deployment date follows the schedule's date. Tickets with an
 * application can only go on that application's deployments.
 */
export const setTicketDeployment = createServerFn({ method: "POST" })
  .validator(
    validated(z.object({ id: z.string().uuid(), scheduleId: z.string().uuid().nullable() })),
  )
  .handler(async ({ data }) => {
    const { userName } = await assertWriter();
    const db = await writeDb(userName, "manual");
    const { data: t, error: tErr } = await db
      .from("prod_support_tickets")
      .select("id, application")
      .eq("id", data.id)
      .maybeSingle();
    if (tErr) throw new Error(tErr.message);
    if (!t) throw new Error("Ticket not found");
    const patch: Record<string, unknown> = {
      deployment_schedule_id: data.scheduleId,
      updated_by: userName,
      updated_at: new Date().toISOString(),
    };
    if (data.scheduleId) {
      const { data: s, error: sErr } = await db
        .from("deployment_schedule")
        .select("id, application, deployment_date, status")
        .eq("id", data.scheduleId)
        .maybeSingle();
      if (sErr) throw new Error(sErr.message);
      const sched = s as {
        application: string;
        deployment_date: string;
        status: string;
      } | null;
      if (!sched) throw new Error("Deployment not found");
      if (sched.status !== "Planned") throw new Error("Only Planned deployments can take tickets");
      const app = (t as { application: string | null }).application;
      if (app && app !== sched.application)
        throw new Error(`This ticket is for ${app}; the deployment is for ${sched.application}`);
      patch.deployment_date = sched.deployment_date;
    }
    const { error } = await db.from("prod_support_tickets").update(patch).eq("id", data.id);
    if (error) throw new Error(error.message);
    return { ok: true as const };
  });

/**
 * CSV import: rows already parsed on the client (parseTicketRows). Each row
 * is matched on ticket_number — existing tickets are updated with the
 * columns present, new ones are created. Recorded as csv_import in history.
 */
export const importTickets = createServerFn({ method: "POST" })
  .validator(validated(z.object({ rows: z.array(ticketShape).max(2000) })))
  .handler(async ({ data }) => {
    const { userName } = await assertWriter();
    const db = await writeDb(userName, "csv_import");
    const numbers = data.rows.map((r) => r.ticket_number?.trim()).filter(Boolean) as string[];
    if (numbers.length !== data.rows.length) throw new Error("Every row needs a ticket number");
    if (new Set(numbers).size !== numbers.length) {
      const dup = numbers.find((n, i) => numbers.indexOf(n) !== i);
      throw new Error(`Ticket ${dup} appears more than once in the file`);
    }
    const existing = new Map<string, string>();
    for (let i = 0; i < numbers.length; i += 200) {
      const { data: rows, error } = await db
        .from("prod_support_tickets")
        .select("id, ticket_number")
        .in("ticket_number", numbers.slice(i, i + 200));
      if (error) throw new Error(error.message);
      for (const r of (rows ?? []) as { id: string; ticket_number: string }[])
        existing.set(r.ticket_number, r.id);
    }
    let created = 0;
    let updated = 0;
    const skipped: string[] = [];
    const now = new Date().toISOString();
    const inserts: Record<string, unknown>[] = [];
    for (const r of data.rows) {
      const num = r.ticket_number!.trim();
      const patch = cleanInput(r);
      const id = existing.get(num);
      if (id) {
        const { error } = await db
          .from("prod_support_tickets")
          .update({ ...patch, updated_by: userName, updated_at: now })
          .eq("id", id);
        if (error) throw new Error(`Ticket ${num}: ${error.message}`);
        updated++;
      } else {
        if (!patch.title) {
          skipped.push(num);
          continue;
        }
        inserts.push({ ...patch, ticket_number: num, created_by: userName, updated_by: userName });
      }
    }
    for (let i = 0; i < inserts.length; i += 200) {
      const { error } = await db.from("prod_support_tickets").insert(inserts.slice(i, i + 200));
      if (error) throw new Error(error.message);
      created += Math.min(200, inserts.length - i);
    }
    return { created, updated, skipped };
  });
