const pad = (n: number) => String(n).padStart(2, "0");

// yyyy-mm-dd of a date in the phone's own time zone (toISOString would give
// the UTC date, which is yesterday's for the first hours after midnight in
// Zimbabwe).
export const localDay = (d: Date = new Date()): string =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

// A stored date for display: "2026-12-19 14:05" in local time. Plain
// yyyy-mm-dd dates (e.g. a GRV date) are shown as they are.
export function whenText(stored: string): string {
  if (!stored) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(stored)) return stored;
  const d = new Date(stored);
  if (Number.isNaN(d.getTime())) return stored;
  return `${localDay(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
