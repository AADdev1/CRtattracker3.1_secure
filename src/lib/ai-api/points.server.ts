// POST /api/v1/scrum/points — lets the AI do the 11:00 step of the scrum
// flow: close points that were resolved, open new ones, and mark the
// session processed. Same rules as the CR update API: all-or-nothing
// validation, log-only mode, idempotency key, daily cap, scope by
// application.
//
// {
//   "source": "ai", "changed_by": "<client id>", "scrum_date": "2026-12-09",
//   "idempotency_key": "...",                                  (optional)
//   "open":  [ { "cr_number": "12345", "bucket": "dev", "point_text": "Share unit test results", "owner": "R1" } ],
//   "close": [ { "id": "<point uuid>" } ],
//   "mark_processed": true                                     (optional)
// }
import type { EndpointContext, EndpointResult } from "@/lib/ai-api/handler.server";
import type { ApiError } from "@/lib/ai-api/update-validate";
import { crNumberCandidates } from "@/lib/ai-api/cr-state.server";
import {
  countCallsToday,
  findIdempotentReplay,
  idempotencyKeyOf,
} from "@/lib/ai-api/update.server";
import {
  applicationsForCrs,
  ensureScrumSession,
  getScrumSession,
  SCRUM_BUCKETS,
} from "@/lib/scrum-data.server";
import { daysBetween, istDateKey } from "@/lib/ist-time";
import { loadScrumSettings } from "@/lib/scrum-settings.server";
import { parseIsoDateKey } from "@/lib/working-days";

export const POINTS_ENDPOINT = "/api/v1/scrum/points";
const MAX_OPEN = 100;
const MAX_CLOSE = 200;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function e(
  code: ApiError["code"],
  message: string,
  field: string | null = null,
  value: unknown = null,
  cr: string | null = null,
): ApiError {
  return { cr_number: cr, field, value, code, message };
}

export async function runScrumPoints(ctx: EndpointContext): Promise<EndpointResult> {
  const { db, client } = ctx;
  const errors: ApiError[] = [];
  const body = ctx.body as Record<string, unknown> | null;
  const key = idempotencyKeyOf(ctx);
  const today = istDateKey();
  const settings = await loadScrumSettings(db);

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {
      status: 422,
      body: { status: "rejected", errors: [e("INVALID_PAYLOAD", "Body must be a JSON object")] },
    };
  }
  const scrumDate =
    typeof body.scrum_date === "string" && parseIsoDateKey(body.scrum_date)
      ? body.scrum_date
      : null;

  const replay = await findIdempotentReplay(ctx, POINTS_ENDPOINT, key);
  if (replay) return { ...replay, scrumDate };

  for (const k of Object.keys(body)) {
    if (
      ![
        "source",
        "changed_by",
        "scrum_date",
        "idempotency_key",
        "open",
        "close",
        "mark_processed",
      ].includes(k)
    ) {
      errors.push(e("INVALID_PAYLOAD", `Unknown top-level property "${k}"`, k));
    }
  }
  if (body.source !== "ai")
    errors.push(e("INVALID_PAYLOAD", 'source must be "ai"', "source", body.source));
  if (body.changed_by !== client.client_id) {
    errors.push(
      e(
        "INVALID_PAYLOAD",
        `changed_by must be the authenticated client id "${client.client_id}"`,
        "changed_by",
        body.changed_by,
      ),
    );
  }
  if (!scrumDate)
    errors.push(e("INVALID_DATE", "scrum_date must be YYYY-MM-DD", "scrum_date", body.scrum_date));
  else if (scrumDate > today || daysBetween(scrumDate, today) > settings.maxPastDays) {
    errors.push(
      e(
        "DATE_OUT_OF_WINDOW",
        `scrum_date must be today or within the last ${settings.maxPastDays} days`,
        "scrum_date",
        scrumDate,
      ),
    );
  }
  if (body.mark_processed !== undefined && typeof body.mark_processed !== "boolean") {
    errors.push(
      e(
        "INVALID_TYPE",
        "mark_processed must be true or false",
        "mark_processed",
        body.mark_processed,
      ),
    );
  }

  const open = body.open === undefined ? [] : body.open;
  const close = body.close === undefined ? [] : body.close;
  if (!Array.isArray(open) || open.length > MAX_OPEN)
    errors.push(
      e("INVALID_PAYLOAD", `open must be an array of at most ${MAX_OPEN} points`, "open"),
    );
  if (!Array.isArray(close) || close.length > MAX_CLOSE)
    errors.push(
      e("INVALID_PAYLOAD", `close must be an array of at most ${MAX_CLOSE} items`, "close"),
    );
  if (errors.length)
    return { status: 422, body: { status: "rejected", errors }, scrumDate, idempotencyKey: key };

  if ((await countCallsToday(ctx, POINTS_ENDPOINT)) >= client.max_update_calls_per_day) {
    return {
      status: 429,
      body: {
        status: "rejected",
        errors: [
          e(
            "INVALID_PAYLOAD",
            `Daily limit of ${client.max_update_calls_per_day} calls reached for this client`,
          ),
        ],
      },
      scrumDate,
      idempotencyKey: key,
    };
  }

  const session = await getScrumSession(db, scrumDate!);
  if (session?.status === "locked") {
    return {
      status: 422,
      body: {
        status: "rejected",
        errors: [e("INVALID_PAYLOAD", `The ${scrumDate} scrum is locked`)],
      },
      scrumDate,
      idempotencyKey: key,
    };
  }

  // ── open ──
  const allowed = new Set(client.allowed_applications);
  const rawCrs = (open as unknown[])
    .map((p) => (p && typeof p === "object" ? (p as Record<string, unknown>).cr_number : null))
    .filter((v): v is string => typeof v === "string")
    .flatMap(crNumberCandidates);
  const crApps = await applicationsForCrs(db, rawCrs);

  const toOpen: Record<string, unknown>[] = [];
  (open as unknown[]).forEach((p, i) => {
    if (!p || typeof p !== "object" || Array.isArray(p)) {
      errors.push(e("INVALID_PAYLOAD", `open[${i}] must be an object`, "open"));
      return;
    }
    const pt = p as Record<string, unknown>;
    for (const k of Object.keys(pt)) {
      if (!["cr_number", "bucket", "point_text", "owner"].includes(k))
        errors.push(e("INVALID_PAYLOAD", `Unknown property "${k}" in open[${i}]`, k));
    }
    let crNumber: string | null = null;
    if (pt.cr_number !== undefined && pt.cr_number !== null) {
      const candidates = typeof pt.cr_number === "string" ? crNumberCandidates(pt.cr_number) : [];
      crNumber = candidates.find((c) => crApps.has(c)) ?? null;
      if (!crNumber || !allowed.has(crApps.get(crNumber) ?? "")) {
        errors.push(
          e(
            "CR_NOT_FOUND",
            "No CR with this number in this client's applications",
            "cr_number",
            pt.cr_number,
            String(pt.cr_number),
          ),
        );
      }
    }
    if (typeof pt.bucket !== "string" || !SCRUM_BUCKETS.includes(pt.bucket as never)) {
      errors.push(
        e(
          "ENUM_MISMATCH",
          `bucket must be one of ${SCRUM_BUCKETS.join(", ")}`,
          "bucket",
          pt.bucket,
          crNumber,
        ),
      );
    }
    const text = typeof pt.point_text === "string" ? pt.point_text.trim() : "";
    if (!text)
      errors.push(e("INVALID_PAYLOAD", "point_text is required", "point_text", null, crNumber));
    else if (text.length > 500)
      errors.push(
        e("TEXT_TOO_LONG", "point_text is limited to 500 characters", "point_text", null, crNumber),
      );
    const owner = typeof pt.owner === "string" ? pt.owner.trim() : null;
    if (pt.owner !== undefined && pt.owner !== null && typeof pt.owner !== "string")
      errors.push(e("INVALID_TYPE", "owner must be a string", "owner"));
    if (owner && owner.length > 200)
      errors.push(e("TEXT_TOO_LONG", "owner is limited to 200 characters", "owner"));
    toOpen.push({ cr_number: crNumber, bucket: pt.bucket, point_text: text, owner: owner || null });
  });

  // ── close ──
  const closeIds: string[] = [];
  (close as unknown[]).forEach((c, i) => {
    const id = c && typeof c === "object" ? (c as Record<string, unknown>).id : null;
    if (typeof id !== "string" || !UUID_RE.test(id))
      errors.push(e("INVALID_PAYLOAD", `close[${i}].id must be a point id`, "id", id));
    else closeIds.push(id);
  });
  if (closeIds.length) {
    const { data, error } = await db
      .from("scrum_points")
      .select("id, cr_number, state")
      .in("id", closeIds);
    if (error) throw new Error(error.message);
    const found = new Map(
      (data ?? []).map((r: { id: string; cr_number: string | null; state: string }) => [r.id, r]),
    );
    const pointApps = await applicationsForCrs(
      db,
      [...found.values()].map((r) => r.cr_number).filter((v): v is string => !!v),
    );
    for (const id of closeIds) {
      const row = found.get(id);
      const inScope = row && (!row.cr_number || allowed.has(pointApps.get(row.cr_number) ?? ""));
      if (!row || !inScope) errors.push(e("CR_NOT_FOUND", "No such point", "id", id));
      else if (row.state !== "open")
        errors.push(e("INVALID_PAYLOAD", `Point is already ${row.state}`, "id", id, row.cr_number));
    }
  }

  if (errors.length)
    return { status: 422, body: { status: "rejected", errors }, scrumDate, idempotencyKey: key };

  const summary = {
    opened: toOpen.length,
    closed: closeIds.length,
    marked_processed: body.mark_processed === true,
  };
  if (client.write_mode !== "live") {
    return {
      status: 200,
      body: {
        status: "log_only",
        ...summary,
        would_open: toOpen,
        would_close: closeIds,
        errors: [],
        note: "This client is in log-only mode: nothing was changed.",
      },
      scrumDate,
      idempotencyKey: key,
    };
  }

  const s = await ensureScrumSession(db, scrumDate!);
  let openedIds: string[] = [];
  if (toOpen.length) {
    const { data, error } = await db
      .from("scrum_points")
      .insert(
        toOpen.map((p) => ({
          ...p,
          scrum_id: s.id,
          opened_on: scrumDate,
          source: "ai",
          created_by: client.client_id,
        })),
      )
      .select("id");
    if (error) throw new Error(error.message);
    openedIds = (data ?? []).map((r: { id: string }) => r.id);
  }
  if (closeIds.length) {
    const { error } = await db
      .from("scrum_points")
      .update({ state: "closed", closed_on: scrumDate, closed_by: client.client_id })
      .in("id", closeIds)
      .eq("state", "open");
    if (error) throw new Error(error.message);
  }
  if (body.mark_processed === true) {
    const { error } = await db
      .from("scrum_sessions")
      .update({ status: "processed", processed_at: new Date().toISOString() })
      .eq("id", s.id)
      .neq("status", "locked");
    if (error) throw new Error(error.message);
  }

  return {
    status: 200,
    body: { status: "applied", ...summary, opened_ids: openedIds, errors: [] },
    scrumDate,
    idempotencyKey: key,
  };
}
