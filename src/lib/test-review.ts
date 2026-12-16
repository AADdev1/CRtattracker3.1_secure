// Navigation model for the full-size screenshot preview on the Test Results
// page (src/components/test-review/screenshot-preview.tsx): every
// screenshot becomes one "slide", in test case order, so the reviewer can
// step through the evidence with the arrow keys.
//
// Pure functions, no server imports: callers pass test case numbers already
// normalized with normalizeDigits().

export interface ReviewShot {
  id: string;
  url: string | null;
  sequence: number;
  uploaded_by: string;
  uploaded_date: string;
}

export interface ReviewTestCase {
  id: string;
  test_case_number: string;
  /** normalizeDigits(test_case_number) */
  norm: string;
  test_case_name: string;
}

export interface Slide<T extends ReviewTestCase = ReviewTestCase> {
  /** Stable key: the screenshot id, or "tc:<test case id>" when there is none. */
  key: string;
  tc: T;
  shot: ReviewShot | null;
  /** 0-based position among this test case's slides. */
  indexInTc: number;
  countInTc: number;
  /** 0-based position of the test case among test cases. */
  tcIndex: number;
}

export function buildSlides<T extends ReviewTestCase>(
  testCases: T[],
  shotsByNorm: Map<string, ReviewShot[]>,
): Slide<T>[] {
  const slides: Slide<T>[] = [];
  testCases.forEach((tc, tcIndex) => {
    const shots = (shotsByNorm.get(tc.norm) ?? []).slice().sort((a, b) => a.sequence - b.sequence);
    if (shots.length === 0) {
      slides.push({ key: `tc:${tc.id}`, tc, shot: null, indexInTc: 0, countInTc: 1, tcIndex });
      return;
    }
    shots.forEach((shot, i) =>
      slides.push({ key: shot.id, tc, shot, indexInTc: i, countInTc: shots.length, tcIndex }),
    );
  });
  return slides;
}

/** The slide the URL points at: a screenshot first, then a test case, else the first slide. */
export function findSlideIndex(
  slides: Slide[],
  target: { shot?: string | null; tc?: string | null },
): number {
  if (target.shot) {
    const i = slides.findIndex((s) => s.shot?.id === target.shot);
    if (i !== -1) return i;
  }
  if (target.tc) {
    const i = slides.findIndex((s) => s.tc.id === target.tc);
    if (i !== -1) return i;
  }
  return 0;
}

/** Index of the first slide of the next (dir 1) or previous (dir -1) test case. */
export function stepTestCase(slides: Slide[], index: number, dir: 1 | -1): number {
  const cur = slides[index];
  if (!cur) return index;
  const target = cur.tcIndex + dir;
  const i = slides.findIndex((s) => s.tcIndex === target);
  return i === -1 ? index : i;
}

export function clampIndex(slides: Slide[], i: number): number {
  return Math.max(0, Math.min(slides.length - 1, i));
}

export function shotLabel(sequence: number | null | undefined): string {
  return sequence == null ? "Test case" : `Screenshot (${sequence})`;
}

// ─────────────── Observations around a slide ───────────────

export type ObservationScope = "shot" | "tc" | "all";

export interface ScopedObservation {
  test_case_number_normalized: string;
  screenshot_id: string | null;
  created_at: string;
}

/**
 * Observations to list for a slide:
 *  - "shot": raised on this screenshot (on a slide with no screenshot,
 *    the ones raised on the test case itself);
 *  - "tc":   every observation of this test case;
 *  - "all":  every observation of the CR.
 * Ordered with this screenshot's first, then by test case and screenshot
 * order, then oldest first.
 */
export function observationsForSlide<O extends ScopedObservation>(
  observations: O[],
  slide: Slide | null,
  scope: ObservationScope,
  order: { tcIndexByNorm: Map<string, number>; sequenceByShotId: Map<string, number> },
): O[] {
  if (!slide) return scope === "all" ? observations.slice() : [];
  const here = (o: O) =>
    o.test_case_number_normalized === slide.tc.norm &&
    (slide.shot ? o.screenshot_id === slide.shot.id : o.screenshot_id === null);
  const list = observations.filter((o) =>
    scope === "all"
      ? true
      : scope === "tc"
        ? o.test_case_number_normalized === slide.tc.norm
        : here(o),
  );
  const rank = (o: O) => [
    here(o) ? 0 : 1,
    order.tcIndexByNorm.get(o.test_case_number_normalized) ?? Number.MAX_SAFE_INTEGER,
    o.screenshot_id ? (order.sequenceByShotId.get(o.screenshot_id) ?? 0) : 0,
  ];
  return list.sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i];
    return a.created_at.localeCompare(b.created_at);
  });
}

/** Where clicking an observation should take the reviewer. */
export function slideIndexForObservation(
  slides: Slide[],
  o: { test_case_number_normalized: string; screenshot_id: string | null },
): number {
  if (o.screenshot_id) {
    const i = slides.findIndex((s) => s.shot?.id === o.screenshot_id);
    if (i !== -1) return i;
  }
  return slides.findIndex((s) => s.tc.norm === o.test_case_number_normalized);
}

/** True when typing in a field, so the arrow keys must not change slides. */
export function isTypingTarget(el: EventTarget | null): boolean {
  if (!el || typeof (el as HTMLElement).tagName !== "string") return false;
  const node = el as HTMLElement;
  const tag = node.tagName.toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select" || node.isContentEditable;
}

// ─────────────── Status filter (All / Open / Closed / Mine) ───────────────

export const STATUS_FILTERS = ["all", "open", "closed", "mine"] as const;
export type StatusFilter = (typeof STATUS_FILTERS)[number];

export const STATUS_FILTER_LABEL: Record<StatusFilter, string> = {
  all: "All",
  open: "Open",
  closed: "Closed",
  mine: "Mine",
};

export function matchesStatusFilter(
  o: { status: string; raised_by: string; remarks: { created_by: string }[] },
  filter: StatusFilter,
  userName: string | null | undefined,
): boolean {
  if (filter === "open") return o.status === "Open";
  if (filter === "closed") return o.status === "Closed";
  if (filter === "mine")
    return (
      !!userName && (o.raised_by === userName || o.remarks.some((r) => r.created_by === userName))
    );
  return true;
}

// ─────────────── Screenshot references in text ───────────────
//
// People point at a screenshot in an observation or remark by writing its
// test case and screenshot number: "TC1FR20" (TC1, screenshot 20), also
// "TC1 FR 20", "TC1(20)" or "TC1 (20)" — the last two match the upload
// file names. These are shown as links to that screenshot.

const SHOT_REF_RE = /\bTC\s*0*(\d+)\s*[-_]?\s*(?:FR\s*0*(\d+)|\(\s*0*(\d+)\s*\))/gi;

export type TextPart =
  { type: "text"; text: string } | { type: "ref"; text: string; tc: number; seq: number };

export function splitShotRefs(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let last = 0;
  for (const m of text.matchAll(SHOT_REF_RE)) {
    const start = m.index ?? 0;
    if (start > last) parts.push({ type: "text", text: text.slice(last, start) });
    parts.push({ type: "ref", text: m[0], tc: Number(m[1]), seq: Number(m[2] ?? m[3]) });
    last = start + m[0].length;
  }
  if (last < text.length) parts.push({ type: "text", text: text.slice(last) });
  return parts;
}

/** Lookup key for a screenshot by test case number and sequence ("1:20"). */
export function shotRefKey(tcNumber: string | number, sequence: number): string {
  return `${Number(normalizeTc(tcNumber))}:${sequence}`;
}

function normalizeTc(tc: string | number): string {
  return typeof tc === "number" ? String(tc) : tc.replace(/\D+/g, "") || "NaN";
}

/** How a screenshot is written in text, e.g. "TC1FR20". */
export function shotRefText(tcNumber: string, sequence: number): string {
  return `TC${normalizeTc(tcNumber).replace(/^0+(?=\d)/, "")}FR${sequence}`;
}
