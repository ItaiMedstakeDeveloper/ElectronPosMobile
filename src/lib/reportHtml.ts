// Small HTML builders for report PDFs (styled by reportDocument in pdf.ts).
import { escapeHtml } from '@/lib/pdf';

export type Col = { label: string; right?: boolean };

// Cell contents: plain text (escaped here) or ready-made HTML.
export type Cell = string | number | { html: string };

// A table, with an optional totals row.
export function tableHtml(cols: Col[], rows: Cell[][], empty = 'Nothing in this period.', foot?: Cell[]) {
  const th = cols.map((c) => `<th${c.right ? ' class="r"' : ''}>${escapeHtml(c.label)}</th>`).join('');
  const cell = (v: Cell, i: number) =>
    `<td${cols[i]?.right ? ' class="r"' : ''}>${typeof v === 'object' ? v.html : escapeHtml(v)}</td>`;
  const body = rows.length
    ? rows.map((r) => `<tr>${r.map(cell).join('')}</tr>`).join('')
    : `<tr><td colspan="${cols.length}">${escapeHtml(empty)}</td></tr>`;
  const tfoot = foot && rows.length ? `<tfoot><tr>${foot.map(cell).join('')}</tr></tfoot>` : '';
  return `<table><thead><tr>${th}</tr></thead><tbody>${body}</tbody>${tfoot}</table>`;
}

// Headline figures shown as boxes above a table.
export function kpisHtml(items: [string, string | number][]) {
  return `<div class="kpis">${items
    .map(([l, v]) => `<div class="kpi"><div class="label">${escapeHtml(l)}</div><div class="value">${escapeHtml(v)}</div></div>`)
    .join('')}</div>`;
}

export const headingHtml = (text: string) => `<h3>${escapeHtml(text)}</h3>`;

export const noteHtml = (text: string) => `<p class="muted" style="font-size:12px">${escapeHtml(text)}</p>`;

// A horizontal bar (0..1) drawn inside a table cell, for "busiest times".
export const barCell = (fraction: number): Cell => ({
  html: `<div style="background:#3b5bdb;height:10px;border-radius:3px;width:${Math.round(
    Math.max(0, Math.min(1, fraction)) * 100,
  )}%"></div>`,
});

export const pct = (fraction: number) => `${(fraction * 100).toFixed(1)}%`;
