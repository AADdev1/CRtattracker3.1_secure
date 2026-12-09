// Pure date-math for CR Planner — no DB/auth imports, so it runs
// identically in the browser (instant reactive preview as the user types)
// and inside a server function (authoritative recompute on save). Holidays
// are a plain yyyy-MM-dd string Set specifically so a future Holiday
// Master table can be swapped in later just by building that Set from a
// query instead of the hardcoded list below — addWorkingDays/isWorkingDay
// themselves never have to change.

export const HARDCODED_HOLIDAYS_2026: readonly string[] = [
  "2026-09-14", // Ganesh Chaturthi
  "2026-10-02", // Gandhi Jayanti
  "2026-10-20", // Dussehra
  "2026-11-10", // Diwali
  "2026-12-25", // Christmas
];

export function toIsoDateKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function isWorkingDay(d: Date, holidays: Set<string>): boolean {
  const dow = d.getDay(); // 0 = Sun, 6 = Sat
  if (dow === 0 || dow === 6) return false;
  return !holidays.has(toIsoDateKey(d));
}

// The start date itself counts as day 1 when it's a working day — matches
// the spec's worked example (09-Sep start + 5 effort -> 16-Sep).
export function addWorkingDays(
  start: Date,
  workingDays: number,
  holidays: Set<string> = new Set(HARDCODED_HOLIDAYS_2026),
): Date {
  const cursor = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  let counted = 0;
  while (counted < workingDays) {
    if (isWorkingDay(cursor, holidays)) counted++;
    if (counted < workingDays) cursor.setDate(cursor.getDate() + 1);
  }
  return cursor;
}

// Inverse of addWorkingDays: how many working days the inclusive range
// [start, end] covers. The start date counts as day 1 when it is a working
// day, so countWorkingDays(start, addWorkingDays(start, n)) === n whenever
// start is a working day. Returns 0 when end is before start.
export function countWorkingDays(
  start: Date,
  end: Date,
  holidays: Set<string> = new Set(HARDCODED_HOLIDAYS_2026),
): number {
  const cursor = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  const last = new Date(end.getFullYear(), end.getMonth(), end.getDate());
  let counted = 0;
  while (cursor.getTime() <= last.getTime()) {
    if (isWorkingDay(cursor, holidays)) counted++;
    cursor.setDate(cursor.getDate() + 1);
  }
  return counted;
}

// Moves back from `date` by `workingDays` working days (exclusive of the
// date itself): subtractWorkingDays(Thu, 2) is Tue. Used for reminder lead
// times ("2 working days before dev_end_date").
export function subtractWorkingDays(
  date: Date,
  workingDays: number,
  holidays: Set<string> = new Set(HARDCODED_HOLIDAYS_2026),
): Date {
  const cursor = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  let counted = 0;
  while (counted < workingDays) {
    cursor.setDate(cursor.getDate() - 1);
    if (isWorkingDay(cursor, holidays)) counted++;
  }
  return cursor;
}

// Parses a bare "yyyy-MM-dd" as local midnight (the same convention every
// planner date in this app uses). Returns null for anything that is not a
// real calendar date in that exact format.
export function parseIsoDateKey(value: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return toIsoDateKey(d) === value ? d : null;
}
