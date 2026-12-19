import React, { useCallback, useRef, useState } from 'react';
import { useFocusEffect } from 'expo-router';
import { Screen } from '@/components/ui';
import { PeriodPicker, describe } from '@/components/PeriodPicker';
import { ReportPanel } from '@/components/ReportPanel';
import { currency } from '@/theme';
import { useData } from '@/context/DataContext';
import * as rep from '@/db/reports';
import { Range, periodRange, whenText } from '@/lib/dates';
import { exportPdf, reportDocument } from '@/lib/pdf';
import { barCell, headingHtml, kpisHtml, noteHtml, pct, tableHtml } from '@/lib/reportHtml';

type Data = {
  range: Range; // the period these figures are for
  summary: rep.DaySummary;
  categories: rep.CategorySales[];
  times: rep.SalesTimes;
  voids: rep.VoidRecord[];
  customers: rep.CustomerReport;
};

const busiest = (buckets: rep.TimeBucket[]) =>
  buckets.reduce<rep.TimeBucket | null>((best, b) => (b.total > (best?.total ?? 0) ? b : best), null);

export default function SalesReports() {
  const { company } = useData();
  const [range, setRange] = useState<Range>(() => periodRange('today'));
  const [data, setData] = useState<Data | null>(null);
  const [failed, setFailed] = useState<Range | null>(null); // period whose load failed
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const [summary, categories, times, voids, customers] = await Promise.all([
        rep.getSalesSummary(range),
        rep.getSalesByCategory(range),
        rep.getSalesTimes(range),
        rep.getVoids(range),
        rep.getTopCustomers(range),
      ]);
      if (seq !== loadSeq.current) return;
      setData({ range, summary, categories, times, voids, customers });
      setFailed(null);
    } catch (e) {
      console.error('Sales reports failed to load', e);
      if (seq === loadSeq.current) setFailed(range);
    }
  }, [range]);

  // Runs on opening the screen, on coming back to it (picking up sales made
  // or synced meanwhile) and whenever the period changes.
  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  // Only figures for the period now picked: while another period's are still
  // on hand (loading, or the load failed) nothing is shown or printed.
  const d = data && data.range === range ? data : null;
  const didFail = failed === range && !d;
  const waiting = didFail ? "Couldn't load this report. Leave the screen and come back to try again." : 'Loading…';
  const pending = didFail ? undefined : null; // ReportPanel: null = "Loading…"

  const pdf = (title: string, body: string) => {
    if (!d) return;
    exportPdf(
      reportDocument({
        companyName: company.name,
        companyPhone: company.phone,
        title,
        subtitle: describe(d.range),
        body,
      }),
    );
  };

  // ---- Sales summary (X-report) ----
  const downloadSummary = () => {
    if (!d) return;
    const s = d.summary;
    const printed = whenText(new Date().toISOString());
    pdf(
      'Sales Summary (X-Report)',
      kpisHtml([
        ['Sales', s.sales],
        ['Gross', currency(s.gross)],
        ['VAT', currency(s.tax)],
        ['Net', currency(s.net)],
        ['Average sale', currency(s.average)],
        ['Voided', `${s.voids} · ${currency(s.voidTotal)}`],
      ]) +
        headingHtml('By payment method') +
        tableHtml(
          [{ label: 'Method' }, { label: 'Sales', right: true }, { label: 'Total', right: true }],
          s.byPayment.map((p) => [p.name, p.count, currency(p.total)]),
        ) +
        headingHtml('By cashier') +
        tableHtml(
          [{ label: 'Cashier' }, { label: 'Sales', right: true }, { label: 'Total', right: true }],
          s.byCashier.map((c) => [c.name, c.count, currency(c.total)]),
        ) +
        noteHtml(`Printed ${printed}. An X-report can be printed any time; it doesn't close the day.`),
    );
  };

  // ---- By category ----
  const downloadCategories = () => {
    if (!d) return;
    const qty = d.categories.reduce((n, c) => n + c.qty, 0);
    const total = d.categories.reduce((n, c) => n + c.revenue, 0);
    pdf(
      'Sales by Category',
      tableHtml(
        [{ label: 'Category' }, { label: 'Qty', right: true }, { label: 'Revenue', right: true }, { label: 'Share', right: true }],
        d.categories.map((c) => [c.name, c.qty, currency(c.revenue), pct(c.share)]),
        undefined,
        ['Total', qty, currency(total), d.categories.length ? '100%' : ''],
      ),
    );
  };

  // ---- Busiest times ----
  const downloadTimes = () => {
    if (!d) return;
    const hours = d.times.byHour.filter((h) => h.count > 0);
    const topHour = Math.max(0, ...hours.map((h) => h.total));
    const topDay = Math.max(0, ...d.times.byWeekday.map((w) => w.total));
    const cols = [{ label: '' }, { label: 'Sales', right: true }, { label: 'Total', right: true }, { label: '' }];
    pdf(
      'Busiest Times',
      headingHtml('By hour of day') +
        tableHtml(
          [{ label: 'Hour' }, ...cols.slice(1)],
          hours.map((h) => [h.label, h.count, currency(h.total), barCell(topHour ? h.total / topHour : 0)]),
        ) +
        headingHtml('By day of week') +
        tableHtml(
          [{ label: 'Day' }, ...cols.slice(1)],
          d.times.byWeekday.map((w) => [w.label, w.count, currency(w.total), barCell(topDay ? w.total / topDay : 0)]),
        ),
    );
  };

  // ---- Voids ----
  const downloadVoids = () => {
    if (!d) return;
    const total = d.voids.reduce((n, v) => n + v.total, 0);
    pdf(
      'Voided Sales',
      tableHtml(
        [
          { label: 'Sale' },
          { label: 'Sold' },
          { label: 'Voided' },
          { label: 'Sold by' },
          { label: 'Payment' },
          { label: 'Total', right: true },
        ],
        d.voids.map((v) => [`#${v.id}`, whenText(v.soldAt), whenText(v.voidedAt), v.soldBy, v.payment, currency(v.total)]),
        'No sales were voided in this period.',
        ['Total', '', '', '', `${d.voids.length} voided`, currency(total)],
      ) + noteHtml('Listed by when the sale was voided. "Sold by" is the person who made the sale.'),
    );
  };

  // ---- Customers ----
  const downloadCustomers = () => {
    if (!d) return;
    const c = d.customers;
    pdf(
      'Top Customers',
      kpisHtml([
        ['Named customers', c.customers.length],
        ['Their sales', currency(c.customers.reduce((n, x) => n + x.total, 0))],
        ['Walk-in sales', `${c.walkIn.sales} · ${currency(c.walkIn.total)}`],
      ]) +
        tableHtml(
          [{ label: 'Customer' }, { label: 'Sales', right: true }, { label: 'Total', right: true }, { label: 'Last purchase' }],
          c.customers.map((x) => [x.name, x.sales, currency(x.total), whenText(x.lastPurchase)]),
          'No sales to named customers in this period.',
        ),
    );
  };

  const hour = d ? busiest(d.times.byHour) : null;
  const day = d ? busiest(d.times.byWeekday) : null;
  const voidTotal = d ? d.voids.reduce((n, v) => n + v.total, 0) : 0;
  const custTotal = d ? d.customers.customers.reduce((n, x) => n + x.total, 0) : 0;

  return (
    <Screen title="Sales Reports" subtitle="Sales, voids and customers for any period">
      <PeriodPicker value={range} onChange={setRange} />

      <ReportPanel
        icon="cash-outline"
        title="Sales Summary (X-Report)"
        summary={
          d
            ? `${d.summary.sales} sales · ${currency(d.summary.gross)} · average ${currency(d.summary.average)}`
            : waiting
        }
        rows={
          d
            ? [
                ...d.summary.byPayment.map((p) => ({ label: p.name, sub: `${p.count} sales`, value: currency(p.total) })),
                ...(d.summary.voids
                  ? [{ label: 'Voided', sub: `${d.summary.voids} sales`, value: currency(d.summary.voidTotal), danger: true }]
                  : []),
              ]
            : pending
        }
        emptyText="No sales in this period."
        onDownload={downloadSummary}
      />

      <ReportPanel
        icon="grid-outline"
        title="Sales by Category"
        summary={d ? `${d.categories.length} categories` : waiting}
        rows={
          d
            ? d.categories.slice(0, 5).map((c) => ({
                label: c.name,
                sub: `${c.qty} sold · ${pct(c.share)}`,
                value: currency(c.revenue),
              }))
            : pending
        }
        onDownload={downloadCategories}
      />

      <ReportPanel
        icon="time-outline"
        title="Busiest Times"
        summary={
          d && hour && day
            ? `Busiest hour ${hour.label} · busiest day ${day.label}`
            : d
              ? 'No sales in this period.'
              : waiting
        }
        rows={
          d
            ? [...d.times.byHour]
                .filter((h) => h.count > 0)
                .sort((a, b) => b.total - a.total)
                .slice(0, 3)
                .map((h) => ({ label: h.label, sub: `${h.count} sales`, value: currency(h.total) }))
            : pending
        }
        onDownload={downloadTimes}
      />

      <ReportPanel
        icon="close-circle-outline"
        title="Voided Sales"
        summary={d ? `${d.voids.length} voided · ${currency(voidTotal)}` : waiting}
        rows={
          d
            ? d.voids.slice(0, 5).map((v) => ({
                label: `Sale #${v.id}`,
                sub: `Sold by ${v.soldBy} · voided ${whenText(v.voidedAt)}`,
                value: currency(v.total),
                danger: true,
              }))
            : pending
        }
        emptyText="No sales were voided in this period."
        onDownload={downloadVoids}
      />

      <ReportPanel
        icon="people-outline"
        title="Top Customers"
        summary={
          d
            ? `${d.customers.customers.length} customers · ${currency(custTotal)} · walk-in ${currency(d.customers.walkIn.total)}`
            : waiting
        }
        rows={
          d
            ? d.customers.customers.slice(0, 5).map((c) => ({
                label: c.name,
                sub: `${c.sales} sales · last ${whenText(c.lastPurchase)}`,
                value: currency(c.total),
              }))
            : pending
        }
        emptyText="No sales to named customers in this period."
        onDownload={downloadCustomers}
      />
    </Screen>
  );
}
