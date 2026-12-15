// After-scrum analysis ("Actionables") — the shape the AI posts to
// POST /api/v1/scrum/summary and the Scrum page shows behind the
// "Actionables" button. Shared by the API (validation) and the page
// (reading stored rows), so it has no server-only imports.

export type SummaryBucket = "dev" | "itpm" | "tester";

export interface SummaryDiscussed {
  cr_number: string | null;
  ticket_number: string | null;
  text: string;
}
export interface SummaryActionable {
  action: string;
  owner: string | null;
  due_date: string | null;
  cr_number: string | null;
  ticket_number: string | null;
  bucket: SummaryBucket | null;
  /** Which table it goes in, decided by the AI from the scrum text. */
  team: SummaryTeam | null;
}
export interface SummaryCrChange {
  cr_number: string;
  field: string;
  old_value: string | null;
  new_value: string | null;
}
export interface SummaryClosedPoint {
  cr_number: string | null;
  text: string;
}
export interface ScrumSummaryContent {
  headline: string;
  discussed: SummaryDiscussed[];
  actionables: SummaryActionable[];
  cr_changes: SummaryCrChange[];
  closed_points: SummaryClosedPoint[];
  still_open: string[];
  risks: string[];
  needs_human: string[];
  failed_calls: string[];
}

export const SUMMARY_LIST_KEYS = ["still_open", "risks", "needs_human", "failed_calls"] as const;
export const SUMMARY_TOP_KEYS = [
  "source",
  "changed_by",
  "scrum_date",
  "idempotency_key",
  "headline",
  "discussed",
  "actionables",
  "cr_changes",
  "closed_points",
  ...SUMMARY_LIST_KEYS,
] as const;

export const SUMMARY_LIMITS = {
  discussed: 100,
  actionables: 100,
  cr_changes: 200,
  closed_points: 200,
  list: 50,
} as const;
export const SUMMARY_TEXT = {
  headline: 300,
  text: 1000,
  action: 500,
  owner: 200,
  ref: 64,
  field: 100,
  value: 500,
  item: 500,
} as const;

const BUCKETS: SummaryBucket[] = ["dev", "itpm", "tester"];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface SummaryError {
  cr_number: string | null;
  field: string | null;
  value: unknown;
  code: "INVALID_PAYLOAD" | "INVALID_DATE" | "TEXT_TOO_LONG" | "ENUM_MISMATCH";
  message: string;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function validDate(v: string): boolean {
  if (!DATE_RE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/**
 * Validate the content part of a POST body (everything except source /
 * changed_by / scrum_date / idempotency_key, which the endpoint checks).
 * Returns the cleaned content and every error found; never throws.
 */
export function parseSummaryContent(body: Record<string, unknown>): {
  content: ScrumSummaryContent;
  errors: SummaryError[];
} {
  const errors: SummaryError[] = [];
  const err = (
    code: SummaryError["code"],
    field: string,
    message: string,
    value: unknown = null,
    cr: string | null = null,
  ) => errors.push({ cr_number: cr, field, value, code, message });

  // Required text, trimmed, within max.
  const reqText = (v: unknown, path: string, max: number): string => {
    if (typeof v !== "string" || !v.trim()) {
      err("INVALID_PAYLOAD", path, `${path} is required text`, v ?? null);
      return "";
    }
    const t = v.trim();
    if (t.length > max) err("TEXT_TOO_LONG", path, `${path} is over ${max} characters`, null);
    return t;
  };
  // Optional text: null / missing / "" -> null.
  const optText = (v: unknown, path: string, max: number): string | null => {
    if (v === null || v === undefined) return null;
    if (typeof v === "number" && Number.isFinite(v)) v = String(v);
    if (typeof v !== "string") {
      err("INVALID_PAYLOAD", path, `${path} must be text or null`, v);
      return null;
    }
    const t = v.trim();
    if (!t) return null;
    if (t.length > max) err("TEXT_TOO_LONG", path, `${path} is over ${max} characters`, null);
    return t;
  };
  const list = (key: string, max: number): unknown[] => {
    const v = body[key];
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) {
      err("INVALID_PAYLOAD", key, `${key} must be an array`, null);
      return [];
    }
    if (v.length > max) {
      err("INVALID_PAYLOAD", key, `${key} can have at most ${max} items`, v.length);
      return v.slice(0, max);
    }
    return v;
  };
  const items = (
    key: string,
    max: number,
    allowed: string[],
  ): { item: Record<string, unknown>; path: string }[] =>
    list(key, max).flatMap((raw, i) => {
      const path = `${key}[${i}]`;
      if (!isObj(raw)) {
        err("INVALID_PAYLOAD", path, `${path} must be an object`, null);
        return [];
      }
      for (const k of Object.keys(raw)) {
        if (!allowed.includes(k))
          err(
            "INVALID_PAYLOAD",
            `${path}.${k}`,
            `Unknown property "${k}" in ${path} (allowed: ${allowed.join(", ")})`,
          );
      }
      return [{ item: raw, path }];
    });

  const headline = reqText(body.headline, "headline", SUMMARY_TEXT.headline);

  const discussed = items("discussed", SUMMARY_LIMITS.discussed, [
    "cr_number",
    "ticket_number",
    "text",
  ]).map(({ item, path }) => ({
    cr_number: optText(item.cr_number, `${path}.cr_number`, SUMMARY_TEXT.ref),
    ticket_number: optText(item.ticket_number, `${path}.ticket_number`, SUMMARY_TEXT.ref),
    text: reqText(item.text, `${path}.text`, SUMMARY_TEXT.text),
  }));

  const actionables = items("actionables", SUMMARY_LIMITS.actionables, [
    "action",
    "owner",
    "due_date",
    "cr_number",
    "ticket_number",
    "bucket",
    "team",
  ]).map(({ item, path }) => {
    const due = optText(item.due_date, `${path}.due_date`, 10);
    if (due && !validDate(due))
      err("INVALID_DATE", `${path}.due_date`, `${path}.due_date must be YYYY-MM-DD`, due);
    const bucket = optText(item.bucket, `${path}.bucket`, 10);
    if (bucket && !BUCKETS.includes(bucket as SummaryBucket))
      err("ENUM_MISMATCH", `${path}.bucket`, `bucket must be ${BUCKETS.join(", ")}`, bucket);
    const team = optText(item.team, `${path}.team`, 10);
    if (team && !isTeam(team))
      err("ENUM_MISMATCH", `${path}.team`, `team must be ${TEAM_KEYS.join(", ")}`, team);
    return {
      action: reqText(item.action, `${path}.action`, SUMMARY_TEXT.action),
      owner: optText(item.owner, `${path}.owner`, SUMMARY_TEXT.owner),
      due_date: due && validDate(due) ? due : null,
      cr_number: optText(item.cr_number, `${path}.cr_number`, SUMMARY_TEXT.ref),
      ticket_number: optText(item.ticket_number, `${path}.ticket_number`, SUMMARY_TEXT.ref),
      bucket:
        bucket && BUCKETS.includes(bucket as SummaryBucket) ? (bucket as SummaryBucket) : null,
      team: team && isTeam(team) ? team : null,
    };
  });

  const crChanges = items("cr_changes", SUMMARY_LIMITS.cr_changes, [
    "cr_number",
    "field",
    "old_value",
    "new_value",
  ]).map(({ item, path }) => ({
    cr_number: reqText(item.cr_number, `${path}.cr_number`, SUMMARY_TEXT.ref),
    field: reqText(item.field, `${path}.field`, SUMMARY_TEXT.field),
    old_value: optText(item.old_value, `${path}.old_value`, SUMMARY_TEXT.value),
    new_value: optText(item.new_value, `${path}.new_value`, SUMMARY_TEXT.value),
  }));

  const closedPoints = items("closed_points", SUMMARY_LIMITS.closed_points, [
    "cr_number",
    "text",
  ]).map(({ item, path }) => ({
    cr_number: optText(item.cr_number, `${path}.cr_number`, SUMMARY_TEXT.ref),
    text: reqText(item.text, `${path}.text`, SUMMARY_TEXT.text),
  }));

  const strings = (key: (typeof SUMMARY_LIST_KEYS)[number]) =>
    list(key, SUMMARY_LIMITS.list).map((v, i) => reqText(v, `${key}[${i}]`, SUMMARY_TEXT.item));

  return {
    content: {
      headline,
      discussed,
      actionables,
      cr_changes: crChanges,
      closed_points: closedPoints,
      still_open: strings("still_open"),
      risks: strings("risks"),
      needs_human: strings("needs_human"),
      failed_calls: strings("failed_calls"),
    },
    errors,
  };
}

// ─────────────── Teams (Dev / QA / ITPM tables in the pop-up) ───────────────

export type SummaryTeam = "dev" | "qa" | "itpm";
export const SUMMARY_TEAMS: { key: SummaryTeam; label: string }[] = [
  { key: "dev", label: "Dev" },
  { key: "qa", label: "QA" },
  { key: "itpm", label: "ITPM" },
];
const TEAM_KEYS: SummaryTeam[] = ["dev", "qa", "itpm"];
function isTeam(v: unknown): v is SummaryTeam {
  return TEAM_KEYS.includes(v as SummaryTeam);
}

/** Who is in which team. Stored in scrum_settings.team_roster; this is the default. */
export interface TeamRoster {
  dev: string[];
  qa: string[];
  itpm: string[];
}
export const DEFAULT_TEAM_ROSTER: TeamRoster = {
  dev: ["Rahul", "Prashant", "Gaurav", "Anita"],
  qa: ["Rachana"],
  itpm: ["Darshit"],
};

// Words that name a team rather than a person ("Testing team", "Dev", "QA").
const TEAM_WORDS: Record<SummaryTeam, string[]> = {
  dev: ["dev", "devs", "developer", "developers", "development"],
  qa: ["qa", "test", "tester", "testers", "testing"],
  itpm: ["itpm", "pm", "pmo"],
};

/** Read scrum_settings.team_roster; anything missing or malformed falls back to the default. */
export function parseTeamRoster(v: unknown): TeamRoster {
  if (!isObj(v)) return DEFAULT_TEAM_ROSTER;
  const names = (x: unknown, fallback: string[]) =>
    Array.isArray(x)
      ? x.filter((n): n is string => typeof n === "string" && !!n.trim()).map((n) => n.trim())
      : fallback;
  return {
    dev: names(v.dev, DEFAULT_TEAM_ROSTER.dev),
    qa: names(v.qa, DEFAULT_TEAM_ROSTER.qa),
    itpm: names(v.itpm, DEFAULT_TEAM_ROSTER.itpm),
  };
}

function words(v: string): string[] {
  return v
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * Which table an actionable goes in.
 * 1. The team the AI chose after reading the scrum text (`team`).
 * 2. Not given (older summaries): the owner — the team of the first roster
 *    name (or team word, e.g. "Testing team") in it. "Rahul Sharma" matches "Rahul".
 * 3. No match: the bucket the AI gave it (dev -> Dev, tester -> QA).
 * 4. Anything else -> ITPM.
 */
export function teamOf(
  a: Pick<SummaryActionable, "owner" | "bucket"> & { team?: SummaryTeam | null },
  roster: TeamRoster = DEFAULT_TEAM_ROSTER,
): SummaryTeam {
  if (a.team && isTeam(a.team)) return a.team;
  if (a.owner) {
    const ow = words(a.owner);
    let best: { team: SummaryTeam; at: number } | null = null;
    for (const { key } of SUMMARY_TEAMS) {
      const candidates = [...roster[key].map(words), ...TEAM_WORDS[key].map((w) => [w])];
      for (const cw of candidates) {
        if (!cw.length) continue;
        // every word of the roster name, in order, somewhere in the owner
        for (let i = 0; i + cw.length <= ow.length; i++) {
          if (cw.every((w, j) => ow[i + j] === w)) {
            if (!best || i < best.at) best = { team: key, at: i };
            break;
          }
        }
      }
    }
    if (best) return best.team;
  }
  if (a.bucket === "dev") return "dev";
  if (a.bucket === "tester") return "qa";
  return "itpm";
}

/** Actionables split into the three tables, keeping their order. */
export function groupActionables(
  list: SummaryActionable[],
  roster: TeamRoster = DEFAULT_TEAM_ROSTER,
): Record<SummaryTeam, SummaryActionable[]> {
  const out: Record<SummaryTeam, SummaryActionable[]> = { dev: [], qa: [], itpm: [] };
  for (const a of list) out[teamOf(a, roster)].push(a);
  return out;
}

/** Read a stored content blob defensively (for the page). */
export function normalizeSummaryContent(raw: unknown): ScrumSummaryContent {
  const o = isObj(raw) ? raw : {};
  const arr = (v: unknown) => (Array.isArray(v) ? v.filter(isObj) : []);
  const str = (v: unknown) => (typeof v === "string" ? v : null);
  const strs = (v: unknown) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  return {
    headline: str(o.headline) ?? "",
    discussed: arr(o.discussed).map((d) => ({
      cr_number: str(d.cr_number),
      ticket_number: str(d.ticket_number),
      text: str(d.text) ?? "",
    })),
    actionables: arr(o.actionables).map((a) => ({
      action: str(a.action) ?? "",
      owner: str(a.owner),
      due_date: str(a.due_date),
      cr_number: str(a.cr_number),
      ticket_number: str(a.ticket_number),
      bucket: BUCKETS.includes(a.bucket as SummaryBucket) ? (a.bucket as SummaryBucket) : null,
      team: isTeam(a.team) ? a.team : null,
    })),
    cr_changes: arr(o.cr_changes).map((c) => ({
      cr_number: str(c.cr_number) ?? "",
      field: str(c.field) ?? "",
      old_value: str(c.old_value),
      new_value: str(c.new_value),
    })),
    closed_points: arr(o.closed_points).map((p) => ({
      cr_number: str(p.cr_number),
      text: str(p.text) ?? "",
    })),
    still_open: strs(o.still_open),
    risks: strs(o.risks),
    needs_human: strs(o.needs_human),
    failed_calls: strs(o.failed_calls),
  };
}

/** Plain-text version for copying into chat or email. */
export function summaryToText(
  date: string,
  s: ScrumSummaryContent,
  roster: TeamRoster = DEFAULT_TEAM_ROSTER,
): string {
  const lines: string[] = [s.headline || `Scrum summary ${date}`, ""];
  const ref = (cr: string | null, t: string | null) =>
    [cr ? `CR ${cr}` : null, t].filter(Boolean).join(" / ");
  if (s.actionables.length) {
    const groups = groupActionables(s.actionables, roster);
    for (const { key, label } of SUMMARY_TEAMS) {
      if (!groups[key].length) continue;
      lines.push(`${label} actionables`);
      for (const a of groups[key]) {
        const bits = [
          a.owner,
          a.due_date ? `by ${a.due_date}` : null,
          ref(a.cr_number, a.ticket_number),
        ]
          .filter(Boolean)
          .join(" · ");
        lines.push(`- ${a.action}${bits ? ` (${bits})` : ""}`);
      }
      lines.push("");
    }
  }
  const section = (title: string, rows: string[]) => {
    if (!rows.length) return;
    lines.push(title, ...rows.map((r) => `- ${r}`), "");
  };
  section(
    "Discussed",
    s.discussed.map((d) => {
      const r = ref(d.cr_number, d.ticket_number);
      return r ? `${r}: ${d.text}` : d.text;
    }),
  );
  section(
    "CR changes",
    s.cr_changes.map(
      (c) => `CR ${c.cr_number} ${c.field}: ${c.old_value ?? "—"} → ${c.new_value ?? "—"}`,
    ),
  );
  section(
    "Closed points",
    s.closed_points.map((p) => (p.cr_number ? `CR ${p.cr_number}: ${p.text}` : p.text)),
  );
  section("Still open", s.still_open);
  section("Risks / blockers", s.risks);
  section("Needs a human", s.needs_human);
  return lines.join("\n").trim();
}
