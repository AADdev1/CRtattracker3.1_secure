// Read-only AI API endpoints (spec "Fetch APIs"). Each returns an
// EndpointResult for handleAiRequest, which does auth and logging.
import type { EndpointContext, EndpointResult } from "@/lib/ai-api/handler.server";
import {
  buildCrState,
  crNumberCandidates,
  isClosedStatus,
  loadCrsByApplications,
  loadCrsByNumbers,
  loadPlanners,
  loadRemarks,
  loadStatuses,
} from "@/lib/ai-api/cr-state.server";
import { loadReminders, type ReminderState } from "@/lib/ai-api/reminders.server";
import { loadHolidaySet } from "@/lib/holidays.server";
import { istDateKey, toIstIso } from "@/lib/ist-time";
import { loadScrumSettings } from "@/lib/scrum-settings.server";
import {
  applicationsForCrs,
  loadScrumDiscussions,
  bucketize,
  getScrumSession,
  loadOpenPoints,
  notesResponse,
  pointDto,
  SCRUM_BUCKETS,
  type ScrumBucket,
} from "@/lib/scrum-data.server";
import { parseIsoDateKey } from "@/lib/working-days";

const MAX_CR_NUMBERS = 200;

export function bad(message: string): EndpointResult {
  return { status: 400, body: { error: `Bad Request: ${message}` } };
}

export function rejectUnknownParams(url: URL, allowed: string[]): EndpointResult | null {
  for (const k of url.searchParams.keys()) {
    if (!allowed.includes(k))
      return bad(`unknown query parameter "${k}" (allowed: ${allowed.join(", ")})`);
  }
  return null;
}

// GET /api/v1/crs?cr_numbers=12345,12890
// GET /api/v1/crs?application=RAS&open_only=true
export async function runGetCrs(ctx: EndpointContext): Promise<EndpointResult> {
  const { db, client, url } = ctx;
  const unknown = rejectUnknownParams(url, ["cr_numbers", "application", "open_only"]);
  if (unknown) return unknown;

  const crParam = url.searchParams.get("cr_numbers");
  const appParam = url.searchParams.get("application");
  const openOnlyParam = url.searchParams.get("open_only");
  if (openOnlyParam !== null && openOnlyParam !== "true" && openOnlyParam !== "false") {
    return bad("open_only must be true or false");
  }
  const openOnly = openOnlyParam === "true";
  if (!crParam && !appParam) return bad("send cr_numbers or application");

  const allowed = new Set(client.allowed_applications);
  let rows;
  let notFound: string[] = [];

  if (crParam) {
    const requested = [
      ...new Set(
        crParam
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ];
    if (requested.length === 0) return bad("cr_numbers is empty");
    if (requested.length > MAX_CR_NUMBERS)
      return bad(`at most ${MAX_CR_NUMBERS} cr_numbers per call`);
    if (requested.some((r) => r.length > 64)) return bad("cr_numbers entries are too long");
    const loaded = await loadCrsByNumbers(db, requested.flatMap(crNumberCandidates));
    const byNumber = new Map(loaded.map((r) => [r.cr_number, r]));
    rows = [];
    for (const r of requested) {
      const hit = crNumberCandidates(r)
        .map((c) => byNumber.get(c))
        .find(Boolean);
      // Out-of-scope CRs are reported exactly like missing ones.
      if (!hit || !allowed.has(hit.application ?? "")) notFound.push(r);
      else rows.push(hit);
    }
    if (appParam) rows = rows.filter((r) => r.application === appParam);
    if (openOnly)
      rows = rows.filter((r) => r.is_dropped !== true && !isClosedStatus(r.workflow_status));
  } else {
    if (!allowed.has(appParam!)) {
      return {
        status: 403,
        body: { error: `Forbidden: this client may not read application "${appParam}"` },
      };
    }
    rows = await loadCrsByApplications(db, [appParam!], openOnly);
    notFound = [];
  }

  const numbers = rows.map((r) => r.cr_number);
  const [statuses, settings, planners, remarks] = await Promise.all([
    loadStatuses(db),
    loadScrumSettings(db),
    loadPlanners(db, numbers),
    loadRemarks(db, numbers),
  ]);
  const today = istDateKey();
  return {
    status: 200,
    body: {
      as_of: toIstIso(new Date()),
      count: rows.length,
      crs: rows.map((r) =>
        buildCrState(
          r,
          planners.get(r.cr_number),
          remarks.get(r.cr_number) ?? [],
          statuses,
          settings,
          today,
        ),
      ),
      not_found: notFound,
    },
  };
}

// GET /api/v1/scrum/notes?date=2026-12-09  (date defaults to today, IST)
export async function runGetNotes(ctx: EndpointContext): Promise<EndpointResult> {
  const unknown = rejectUnknownParams(ctx.url, ["date"]);
  if (unknown) return unknown;
  const date = ctx.url.searchParams.get("date") ?? istDateKey();
  if (!parseIsoDateKey(date)) return bad("date must be YYYY-MM-DD");
  const session = await getScrumSession(ctx.db, date);
  // Per-CR discussion notes typed on the Scrum board that day (remarks
  // tagged "[Scrum date]"), limited to the client's applications.
  const list = await loadScrumDiscussions(ctx.db, date);
  const apps = await applicationsForCrs(ctx.db, [...new Set(list.map((r) => r.cr_number))]);
  const allowed = new Set(ctx.client.allowed_applications);
  const crDiscussions = list
    .filter((r) => allowed.has(apps.get(r.cr_number) ?? ""))
    .map((r) => ({
      cr_number: r.cr_number,
      text: r.text,
      by: r.by,
      at: toIstIso(r.at),
    }));
  return {
    status: 200,
    body: { ...notesResponse(date, session), cr_discussions: crDiscussions },
    scrumDate: date,
  };
}

// GET /api/v1/scrum/agenda?bucket=all|dev|itpm|tester   (also /api/v1/scrum/pending)
export async function runGetAgenda(ctx: EndpointContext): Promise<EndpointResult> {
  const unknown = rejectUnknownParams(ctx.url, ["bucket"]);
  if (unknown) return unknown;
  const bucket = ctx.url.searchParams.get("bucket") ?? "all";
  if (bucket !== "all" && !SCRUM_BUCKETS.includes(bucket as ScrumBucket)) {
    return bad(`bucket must be all, ${SCRUM_BUCKETS.join(", ")}`);
  }
  const points = await loadOpenPoints(ctx.db);
  const apps = await applicationsForCrs(
    ctx.db,
    points.map((p) => p.cr_number).filter((v): v is string => !!v),
  );
  const allowed = new Set(ctx.client.allowed_applications);
  const visible = points.filter((p) => !p.cr_number || allowed.has(apps.get(p.cr_number) ?? ""));
  const grouped = bucketize(visible.map((p) => ({ ...pointDto(p), bucket: p.bucket })));
  const buckets =
    bucket === "all"
      ? grouped
      : ({ [bucket]: grouped[bucket as ScrumBucket] } as Partial<typeof grouped>);
  return { status: 200, body: { as_of: toIstIso(new Date()), buckets } };
}

// GET /api/v1/reminders?state=all|overdue|due_today|upcoming&application=RAS
export async function runGetReminders(ctx: EndpointContext): Promise<EndpointResult> {
  const unknown = rejectUnknownParams(ctx.url, ["state", "application"]);
  if (unknown) return unknown;
  const state = ctx.url.searchParams.get("state") ?? "all";
  if (!["all", "overdue", "due_today", "upcoming"].includes(state)) {
    return bad("state must be all, overdue, due_today or upcoming");
  }
  const app = ctx.url.searchParams.get("application");
  if (app && !ctx.client.allowed_applications.includes(app)) {
    return {
      status: 403,
      body: { error: `Forbidden: this client may not read application "${app}"` },
    };
  }
  const [settings, holidays] = await Promise.all([
    loadScrumSettings(ctx.db),
    loadHolidaySet(ctx.db),
  ]);
  const result = await loadReminders(
    ctx.db,
    app ? [app] : ctx.client.allowed_applications,
    settings,
    holidays,
  );
  const reminders =
    state === "all"
      ? result.reminders
      : result.reminders.filter((r) => r.state === (state as ReminderState));
  return {
    status: 200,
    body: { as_of: result.as_of, today: result.today, count: reminders.length, reminders },
  };
}
