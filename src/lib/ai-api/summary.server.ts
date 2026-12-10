// After-scrum analysis API.
//
// POST /api/v1/scrum/summary — save the after-scrum analysis for a day:
//   headline, discussed, actionables, cr_changes, closed_points,
//   still_open, risks, needs_human, failed_calls (see src/lib/scrum-summary.ts).
//   One row per (scrum_date, client): posting again replaces it. Shown on
//   the Scrum page behind the "Actionables" button.
// GET  /api/v1/scrum/summary?date=YYYY-MM-DD — this client's saved analysis
//   for that day (date defaults to today, IST), or summary: null.
//
// Same rules as the other AI writes: log-only mode, idempotency key,
// daily cap, CR scope by the client's applications.
import type { EndpointContext, EndpointResult } from "@/lib/ai-api/handler.server";
import { bad, rejectUnknownParams } from "@/lib/ai-api/endpoints.server";
import {
  countCallsToday,
  findIdempotentReplay,
  idempotencyKeyOf,
} from "@/lib/ai-api/update.server";
import { crNumberCandidates } from "@/lib/ai-api/cr-state.server";
import { applicationsForCrs } from "@/lib/scrum-data.server";
import { daysBetween, istDateKey, toIstIso } from "@/lib/ist-time";
import { parseIsoDateKey } from "@/lib/working-days";
import {
  normalizeSummaryContent,
  parseSummaryContent,
  SUMMARY_TOP_KEYS,
  type ScrumSummaryContent,
} from "@/lib/scrum-summary";

export const SUMMARY_ENDPOINT = "/api/v1/scrum/summary";
const MAX_DAYS_BACK = 30;
const NOT_SET_UP = "Scrum summaries aren't set up in the database yet (run the 12-Dec SQL script).";

type Code =
  | "INVALID_PAYLOAD"
  | "INVALID_DATE"
  | "DATE_OUT_OF_WINDOW"
  | "TEXT_TOO_LONG"
  | "ENUM_MISMATCH"
  | "CR_NOT_FOUND";
interface Err {
  cr_number: string | null;
  field: string | null;
  value: unknown;
  code: Code;
  message: string;
}

function isMissingTable(message: string) {
  return /scrum_summaries/.test(message);
}

function counts(c: ScrumSummaryContent) {
  return {
    discussed: c.discussed.length,
    actionables: c.actionables.length,
    cr_changes: c.cr_changes.length,
    closed_points: c.closed_points.length,
  };
}

export async function runPostSummary(ctx: EndpointContext): Promise<EndpointResult> {
  const { db, client } = ctx;
  const body = ctx.body as Record<string, unknown> | null;
  const key = idempotencyKeyOf(ctx);
  const errors: Err[] = [];
  const e = (code: Code, field: string | null, message: string, value: unknown = null) =>
    errors.push({ cr_number: null, field, value, code, message });

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {
      status: 422,
      body: {
        status: "rejected",
        errors: [
          {
            cr_number: null,
            field: null,
            value: null,
            code: "INVALID_PAYLOAD",
            message: "Body must be a JSON object",
          },
        ],
      },
    };
  }
  const scrumDateRaw = typeof body.scrum_date === "string" ? body.scrum_date : null;
  const scrumDate = scrumDateRaw && parseIsoDateKey(scrumDateRaw) ? scrumDateRaw : null;

  const replay = await findIdempotentReplay(ctx, SUMMARY_ENDPOINT, key);
  if (replay) return { ...replay, scrumDate };

  // ── envelope ──
  for (const k of Object.keys(body)) {
    if (!(SUMMARY_TOP_KEYS as readonly string[]).includes(k))
      e("INVALID_PAYLOAD", k, `Unknown top-level property "${k}"`);
  }
  if (body.source !== "ai") e("INVALID_PAYLOAD", "source", 'source must be "ai"', body.source);
  if (body.changed_by !== client.client_id)
    e("INVALID_PAYLOAD", "changed_by", "changed_by must equal the client id", body.changed_by);
  const today = istDateKey();
  if (!scrumDate) {
    e("INVALID_DATE", "scrum_date", "scrum_date must be YYYY-MM-DD", body.scrum_date ?? null);
  } else {
    const back = daysBetween(scrumDate, today);
    if (back < 0 || back > MAX_DAYS_BACK)
      e(
        "DATE_OUT_OF_WINDOW",
        "scrum_date",
        `scrum_date must be today or up to ${MAX_DAYS_BACK} days back`,
        scrumDate,
      );
  }

  // ── content ──
  const { content, errors: contentErrors } = parseSummaryContent(body);
  errors.push(...contentErrors);

  // ── CR scope: every CR mentioned must be one of the client's ──
  const refs: { path: string; value: string; set: (v: string) => void }[] = [];
  content.discussed.forEach((d, i) => {
    if (d.cr_number)
      refs.push({
        path: `discussed[${i}].cr_number`,
        value: d.cr_number,
        set: (v) => (d.cr_number = v),
      });
  });
  content.actionables.forEach((a, i) => {
    if (a.cr_number)
      refs.push({
        path: `actionables[${i}].cr_number`,
        value: a.cr_number,
        set: (v) => (a.cr_number = v),
      });
  });
  content.cr_changes.forEach((c, i) => {
    if (c.cr_number)
      refs.push({
        path: `cr_changes[${i}].cr_number`,
        value: c.cr_number,
        set: (v) => (c.cr_number = v),
      });
  });
  content.closed_points.forEach((p, i) => {
    if (p.cr_number)
      refs.push({
        path: `closed_points[${i}].cr_number`,
        value: p.cr_number,
        set: (v) => (p.cr_number = v),
      });
  });
  if (refs.length) {
    const apps = await applicationsForCrs(
      db,
      refs.flatMap((r) => crNumberCandidates(r.value)),
    );
    const allowed = new Set(client.allowed_applications);
    for (const r of refs) {
      const hit = crNumberCandidates(r.value).find((c) => allowed.has(apps.get(c) ?? ""));
      if (hit) r.set(hit);
      else
        errors.push({
          cr_number: r.value,
          field: r.path,
          value: r.value,
          code: "CR_NOT_FOUND",
          message: `CR ${r.value} not found`,
        });
    }
  }

  if (errors.length)
    return { status: 422, body: { status: "rejected", errors }, scrumDate, idempotencyKey: key };

  if ((await countCallsToday(ctx, SUMMARY_ENDPOINT)) >= client.max_update_calls_per_day) {
    return {
      status: 429,
      body: {
        status: "rejected",
        errors: [
          {
            cr_number: null,
            field: null,
            value: null,
            code: "INVALID_PAYLOAD",
            message: `Daily limit of ${client.max_update_calls_per_day} calls reached for this client`,
          },
        ],
      },
      scrumDate,
      idempotencyKey: key,
    };
  }

  if (client.write_mode !== "live") {
    return {
      status: 200,
      body: {
        status: "log_only",
        scrum_date: scrumDate,
        would_save: counts(content),
        note: "This client is in log-only mode: nothing was saved.",
      },
      scrumDate,
      idempotencyKey: key,
    };
  }

  const { data: existing, error: existingErr } = await db
    .from("scrum_summaries")
    .select("scrum_date")
    .eq("scrum_date", scrumDate)
    .eq("client_id", client.client_id)
    .maybeSingle();
  if (existingErr) {
    if (isMissingTable(existingErr.message)) return { status: 503, body: { error: NOT_SET_UP } };
    throw new Error(existingErr.message);
  }
  const now = new Date().toISOString();
  const { data, error } = await db
    .from("scrum_summaries")
    .upsert(
      {
        scrum_date: scrumDate,
        client_id: client.client_id,
        headline: content.headline,
        content,
        request_id: ctx.requestId,
        updated_at: now,
      },
      { onConflict: "scrum_date,client_id" },
    )
    .select("updated_at")
    .single();
  if (error) {
    if (isMissingTable(error.message)) return { status: 503, body: { error: NOT_SET_UP } };
    throw new Error(error.message);
  }
  const row = data as { updated_at: string };
  return {
    status: 200,
    body: {
      status: "applied",
      scrum_date: scrumDate,
      saved_at: toIstIso(row.updated_at),
      replaced: !!existing,
      saved: counts(content),
    },
    scrumDate,
    idempotencyKey: key,
  };
}

export async function runGetSummary(ctx: EndpointContext): Promise<EndpointResult> {
  const unknown = rejectUnknownParams(ctx.url, ["date"]);
  if (unknown) return unknown;
  const date = ctx.url.searchParams.get("date") ?? istDateKey();
  if (!parseIsoDateKey(date)) return bad("date must be YYYY-MM-DD");
  const { data, error } = await ctx.db
    .from("scrum_summaries")
    .select("content, updated_at")
    .eq("scrum_date", date)
    .eq("client_id", ctx.client.client_id)
    .maybeSingle();
  if (error) {
    if (isMissingTable(error.message)) return { status: 503, body: { error: NOT_SET_UP } };
    throw new Error(error.message);
  }
  const row = data as { content: unknown; updated_at: string } | null;
  return {
    status: 200,
    body: {
      scrum_date: date,
      saved_at: row ? toIstIso(row.updated_at) : null,
      summary: row ? normalizeSummaryContent(row.content) : null,
    },
    scrumDate: date,
  };
}
