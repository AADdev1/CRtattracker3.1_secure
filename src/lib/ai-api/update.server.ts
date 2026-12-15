// POST /api/v1/crs/update — loads the validation context, enforces
// idempotency and the daily call cap, validates the batch, then either
// logs it (write_mode 'log_only') or applies it atomically through
// public.ai_apply_cr_updates (write_mode 'live').
import type { EndpointContext, EndpointResult } from "@/lib/ai-api/handler.server";
import {
  validateUpdateBatch,
  type ApiError,
  type CrRow,
  type PlannedSchedule,
  type PlannerRow,
} from "@/lib/ai-api/update-validate";
import {
  loadCrsByNumbers,
  loadPlanners,
  loadStatuses,
  crNumberCandidates,
} from "@/lib/ai-api/cr-state.server";
import { loadHolidaySet } from "@/lib/holidays.server";
import { istDateKey, istDayStartUtc } from "@/lib/ist-time";
import { loadScrumSettings } from "@/lib/scrum-settings.server";

export const UPDATE_ENDPOINT = "/api/v1/crs/update";

function rejected(status: number, errors: ApiError[], extra: Record<string, unknown> = {}) {
  return { status, body: { status: "rejected", applied: 0, errors, ...extra } };
}

/**
 * Looks for an earlier ACCEPTED call (200: applied or log_only) with the
 * same idempotency key. Rejections (422) and conflicts (409) are not
 * replayed: the AI is expected to correct the batch and resend, and that
 * retry may legitimately carry the same key (scrum date + notes hash).
 */
export async function findIdempotentReplay(
  ctx: EndpointContext,
  endpoint: string,
  key: string | null,
): Promise<EndpointResult | null> {
  if (!key) return null;
  const { data, error } = await ctx.db
    .from("ai_api_log")
    .select("response_status, response_body")
    .eq("client_id", ctx.client.client_id)
    .eq("endpoint", endpoint)
    .eq("idempotency_key", key)
    .eq("response_status", 200)
    .is("response_body->idempotent_replay", null)
    .order("called_at", { ascending: true })
    .limit(1);
  if (error) throw new Error(error.message);
  const first = (data ?? [])[0] as
    { response_status: number; response_body: Record<string, unknown> } | undefined;
  if (!first) return null;
  return {
    status: first.response_status,
    body: { ...first.response_body, idempotent_replay: true },
    idempotencyKey: key,
  };
}

/** Successful (non-replay) POST calls today, for the per-day cap. */
export async function countCallsToday(ctx: EndpointContext, endpoint: string): Promise<number> {
  const { count, error } = await ctx.db
    .from("ai_api_log")
    .select("id", { count: "exact", head: true })
    .eq("client_id", ctx.client.client_id)
    .eq("endpoint", endpoint)
    // Only writes count: GET on the same path (e.g. reading the summary)
    // must not use up the day's write allowance.
    .eq("http_method", "POST")
    .eq("response_status", 200)
    .is("response_body->idempotent_replay", null)
    .gte("called_at", istDayStartUtc(istDateKey()));
  if (error) throw new Error(error.message);
  return count ?? 0;
}

export function idempotencyKeyOf(ctx: EndpointContext): string | null {
  const b = ctx.body as Record<string, unknown> | null;
  const fromBody = b && typeof b.idempotency_key === "string" ? b.idempotency_key : null;
  return fromBody ?? ctx.request.headers.get("idempotency-key");
}

export async function runCrUpdate(ctx: EndpointContext): Promise<EndpointResult> {
  const { db, client } = ctx;
  const body = ctx.body as Record<string, unknown> | null;
  const scrumDateRaw = body && typeof body.scrum_date === "string" ? body.scrum_date : null;
  const scrumDate = scrumDateRaw && /^\d{4}-\d{2}-\d{2}$/.test(scrumDateRaw) ? scrumDateRaw : null;

  // A header key is folded into the body so validation sees one value.
  const key = idempotencyKeyOf(ctx);
  if (key && body && body.idempotency_key === undefined) body.idempotency_key = key;

  const replay = await findIdempotentReplay(ctx, UPDATE_ENDPOINT, key);
  if (replay) return { ...replay, scrumDate };

  if ((await countCallsToday(ctx, UPDATE_ENDPOINT)) >= client.max_update_calls_per_day) {
    return {
      ...rejected(429, [
        {
          cr_number: null,
          field: null,
          value: null,
          code: "INVALID_PAYLOAD",
          message: `Daily limit of ${client.max_update_calls_per_day} update calls reached for this client`,
        },
      ]),
      scrumDate,
      idempotencyKey: key,
    };
  }

  // ── context ──
  const updates = Array.isArray(body?.updates) ? (body!.updates as unknown[]) : [];
  const requested = updates
    .map((u) => (u && typeof u === "object" ? (u as Record<string, unknown>).cr_number : null))
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0 && v.length <= 64)
    .map((v) => v.trim())
    .slice(0, 500);

  const [settings, holidays, statuses, crRows] = await Promise.all([
    loadScrumSettings(db),
    loadHolidaySet(db),
    loadStatuses(db),
    loadCrsByNumbers(db, requested),
  ]);
  const crs = new Map<string, CrRow>(crRows.map((r) => [r.cr_number, r as unknown as CrRow]));
  const planners = await loadPlanners(db, [...crs.keys()]);

  const apps = new Set<string>(client.allowed_applications);
  const { data: schedules, error: schedErr } = await db
    .from("deployment_schedule")
    .select("id, application, deployment_date, status")
    .in("application", [...apps]);
  if (schedErr) throw new Error(schedErr.message);

  const result = validateUpdateBatch(body, {
    clientId: client.client_id,
    today: istDateKey(),
    nowIso: new Date().toISOString(),
    holidays,
    statuses,
    crs,
    planners: new Map([...planners.entries()].map(([k, v]) => [k, v as unknown as PlannerRow])),
    schedules: (schedules ?? []) as PlannedSchedule[],
    allowedApplications: client.allowed_applications,
    maxBatchCrs: client.max_batch_crs,
    maxFutureDays: settings.maxFutureDays,
    maxPastDays: settings.maxPastDays,
    remarksMaxLength: settings.remarksMaxLength,
  });

  // "CR12345" when the tracker stores "12345": point the AI at the right number.
  for (const e of result.errors) {
    if (e.code !== "CR_NOT_FOUND" || !e.cr_number) continue;
    const alt = crNumberCandidates(e.cr_number)[1];
    if (alt) e.message += `. CR numbers are stored without a prefix; did you mean '${alt}'?`;
  }

  if (result.errors.length > 0) {
    return {
      ...rejected(422, result.errors),
      scrumDate: result.scrumDate ?? scrumDate,
      idempotencyKey: key,
    };
  }

  if (client.write_mode !== "live") {
    return {
      status: 200,
      body: {
        status: "log_only",
        applied: 0,
        would_apply: result.ops.length,
        history_rows_written: 0,
        changes: result.changes,
        errors: [],
        note: "This client is in log-only mode: the batch was validated and logged, nothing was changed.",
      },
      scrumDate: result.scrumDate,
      idempotencyKey: key,
    };
  }

  const { data, error } = await db.rpc("ai_apply_cr_updates", {
    p_changed_by: client.client_id,
    p_change_source: "ai",
    p_scrum_date: result.scrumDate,
    p_request_id: ctx.requestId,
    p_ops: result.ops,
  });
  if (error) {
    if (error.code === "40001" || /CONFLICT/.test(error.message)) {
      return {
        ...rejected(409, [
          {
            cr_number: null,
            field: null,
            value: null,
            code: "INVALID_PAYLOAD",
            message: `${error.message.replace(/^CONFLICT:\s*/, "")}. Fetch the CR state again and resend.`,
          },
        ]),
        scrumDate: result.scrumDate,
        idempotencyKey: key,
      };
    }
    throw new Error(error.message);
  }

  // Keep KPI results in step with the new statuses, like the manual
  // "Update Status" path does (recalculateForCr). Best effort: a KPI
  // failure must not turn an applied batch into an error response.
  const statusChanged = result.ops
    .filter((o) => "workflow_status" in o.crs)
    .map((o) => o.cr_number);
  if (statusChanged.length > 0) {
    try {
      const { recalculateKpisForCr } = await import("@/lib/kpi-engine");
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      for (const cr of statusChanged) await recalculateKpisForCr(supabaseAdmin, cr);
    } catch (e) {
      console.error("[ai-api] KPI recalculation failed:", e instanceof Error ? e.message : e);
    }
  }

  const applied = data as { applied: number; history_rows_written: number };
  return {
    status: 200,
    body: {
      status: "applied",
      applied: applied.applied,
      history_rows_written: applied.history_rows_written,
      changes: result.changes,
      errors: [],
    },
    scrumDate: result.scrumDate,
    idempotencyKey: key,
  };
}
