// India Standard Time helpers. The scrum runs on IST, so "today", scrum
// dates and reminder states are all IST calendar days regardless of where
// the server runs (Vercel/Cloudflare servers run in UTC).
const IST_OFFSET_MINUTES = 330;

/** yyyy-MM-dd of the IST calendar day containing `d`. */
export function istDateKey(d: Date = new Date()): string {
  const shifted = new Date(d.getTime() + IST_OFFSET_MINUTES * 60_000);
  return shifted.toISOString().slice(0, 10);
}

/** ISO-8601 timestamp rendered with a +05:30 offset, e.g. 2026-12-09T10:45:00+05:30. */
export function toIstIso(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  const shifted = new Date(d.getTime() + IST_OFFSET_MINUTES * 60_000);
  return `${shifted.toISOString().slice(0, 19)}+05:30`;
}

/** UTC instant at which the given IST calendar day starts. */
export function istDayStartUtc(dateKey: string): string {
  return new Date(Date.parse(`${dateKey}T00:00:00+05:30`)).toISOString();
}

/** Whole calendar days from `fromKey` to `toKey` (both yyyy-MM-dd). */
export function daysBetween(fromKey: string, toKey: string): number {
  return Math.round(
    (Date.parse(`${toKey}T00:00:00Z`) - Date.parse(`${fromKey}T00:00:00Z`)) / 86_400_000,
  );
}
