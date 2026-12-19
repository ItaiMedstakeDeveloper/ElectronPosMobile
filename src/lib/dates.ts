const pad = (n: number) => String(n).padStart(2, '0');

// yyyy-mm-dd of a date in the phone's own time zone. (toISOString gives the
// UTC date, which in Zimbabwe is still yesterday until 2am.)
export const localDay = (d: Date = new Date()): string =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

// A stored date for display: "2026-12-19 14:05" in local time. Plain
// yyyy-mm-dd dates (e.g. a GRV date) are shown as they are.
export function whenText(stored: string | null | undefined): string {
  if (!stored) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(stored)) return stored;
  const d = new Date(stored);
  if (Number.isNaN(d.getTime())) return stored;
  return `${localDay(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const parseDay = (s: string) => {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
};

// A real yyyy-mm-dd date (not 2026-02-31).
export const isDay = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && localDay(parseDay(s)) === s;

// A report period: inclusive local days, plus the same span as UTC timestamps
// [startIso, endIso) for comparing with stored times (sales are saved in UTC).
export type Range = {
  from: string;
  to: string;
  label: string;
  startIso: string;
  endIso: string;
};

export function dayRange(from: string, to: string, label?: string): Range {
  const start = parseDay(from);
  const end = parseDay(to);
  end.setDate(end.getDate() + 1); // midnight after the last day
  return {
    from,
    to,
    label: label ?? (from === to ? from : `${from} to ${to}`),
    startIso: start.toISOString(),
    endIso: end.toISOString(),
  };
}

export type PeriodKey = 'today' | 'yesterday' | 'week' | 'month' | 'lastMonth' | 'custom';

export const PERIODS: { value: PeriodKey; label: string }[] = [
  { value: 'today', label: 'Today' },
  { value: 'yesterday', label: 'Yesterday' },
  { value: 'week', label: 'This week' },
  { value: 'month', label: 'This month' },
  { value: 'lastMonth', label: 'Last month' },
  { value: 'custom', label: 'Custom' },
];

export function periodRange(key: Exclude<PeriodKey, 'custom'>, now = new Date()): Range {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const shift = (d: Date, days: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + days);
  switch (key) {
    case 'today':
      return dayRange(localDay(today), localDay(today), 'Today');
    case 'yesterday': {
      const y = shift(today, -1);
      return dayRange(localDay(y), localDay(y), 'Yesterday');
    }
    case 'week': {
      // Weeks start on Monday.
      const monday = shift(today, -((today.getDay() + 6) % 7));
      return dayRange(localDay(monday), localDay(today), 'This week');
    }
    case 'month':
      return dayRange(localDay(new Date(today.getFullYear(), today.getMonth(), 1)), localDay(today), 'This month');
    case 'lastMonth': {
      const first = new Date(today.getFullYear(), today.getMonth() - 1, 1);
      const last = new Date(today.getFullYear(), today.getMonth(), 0);
      return dayRange(localDay(first), localDay(last), 'Last month');
    }
  }
}
