import React, { useCallback, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useFocusEffect } from "expo-router";
import { Screen } from "@/components/ui";
import { PeriodPicker, describe } from "@/components/PeriodPicker";
import { ReportPanel } from "@/components/ReportPanel";
import { colors, currency, spacing } from "@/theme";
import { useData } from "@/context/DataContext";
import * as rep from "@/db/reports";
import { Range, periodRange, whenText } from "@/lib/dates";
import { exportPdf, reportDocument } from "@/lib/pdf";
import { headingHtml, kpisHtml, noteHtml, tableHtml } from "@/lib/reportHtml";

type Data = {
  range: Range; // the period these figures are for
  movements: rep.MovementReport;
  writeOffs: rep.WriteOff[];
  purchases: rep.SupplierPurchases[];
};

const DEAD_DAYS = [30, 60, 90] as const;

const signed = (n: number) => (n > 0 ? `+${n}` : String(n));

export default function StockReports() {
  const { company } = useData();
  const [range, setRange] = useState<Range>(() => periodRange("month"));
  const [data, setData] = useState<Data | null>(null);
  const [failed, setFailed] = useState<Range | null>(null); // period whose load failed
  const [deadDays, setDeadDays] = useState<number>(30);
  // Dead stock with the number of days it was worked out for.
  const [deadData, setDeadData] = useState<{ days: number; rows: rep.DeadStock[] } | null>(null);
  const [deadFailed, setDeadFailed] = useState<number | null>(null);
  const loadSeq = useRef(0);
  const deadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const [movements, writeOffs, purchases] = await Promise.all([
        rep.getStockMovements(range),
        rep.getWriteOffs(range),
        rep.getPurchasesBySupplier(range),
      ]);
      if (seq !== loadSeq.current) return;
      setData({ range, movements, writeOffs, purchases });
      setFailed(null);
    } catch (e) {
      console.error("Stock reports failed to load", e);
      if (seq === loadSeq.current) setFailed(range);
    }
  }, [range]);

  const loadDead = useCallback(async () => {
    const seq = ++deadSeq.current;
    try {
      const rows = await rep.getDeadStock(deadDays);
      if (seq !== deadSeq.current) return;
      setDeadData({ days: deadDays, rows });
      setDeadFailed(null);
    } catch (e) {
      console.error("Dead stock report failed to load", e);
      if (seq === deadSeq.current) setDeadFailed(deadDays);
    }
  }, [deadDays]);

  // On opening, on coming back, and when the period / days change.
  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );
  useFocusEffect(
    useCallback(() => {
      loadDead();
    }, [loadDead]),
  );

  // Only figures for the period (and days) now picked: while older ones are
  // still on hand (loading, or the load failed) nothing is shown or printed.
  const d = data && data.range === range ? data : null;
  const dead = deadData && deadData.days === deadDays ? deadData.rows : null;
  const COULDNT = "Couldn't load this report. Leave the screen and come back to try again.";
  const didFail = failed === range && !d;
  const waiting = didFail ? COULDNT : "Loading…";
  const pending = didFail ? undefined : null; // ReportPanel: null = "Loading…"
  const deadDidFail = deadFailed === deadDays && !dead;

  const period = d ? describe(d.range) : "";
  const pdf = (title: string, subtitle: string, body: string) =>
    exportPdf(
      reportDocument({
        companyName: company.name,
        companyPhone: company.phone,
        title,
        subtitle,
        body,
      }),
    );

  // ---- Stock movement ----
  const downloadMovements = () => {
    if (!d) return;
    const { products, lines } = d.movements;
    const sum = (k: keyof rep.ProductMovement) =>
      products.reduce((n, p) => n + (p[k] as number), 0);
    pdf(
      "Stock Movement",
      period,
      kpisHtml([
        ["Received (GRV)", sum("received")],
        ["Added", sum("added")],
        ["Written off", sum("writtenOff")],
        ["Sold", sum("sold")],
      ]) +
        headingHtml("By product") +
        tableHtml(
          [
            { label: "Product" },
            { label: "SKU" },
            { label: "Received", right: true },
            { label: "Added", right: true },
            { label: "Written off", right: true },
            { label: "Sold", right: true },
            { label: "Net", right: true },
          ],
          products.map((p) => [
            p.name,
            p.sku,
            p.received,
            p.added,
            p.writtenOff,
            p.sold,
            signed(p.net),
          ]),
          "No stock moved in this period.",
        ) +
        headingHtml("Every movement") +
        tableHtml(
          [
            { label: "Date" },
            { label: "Product" },
            { label: "Movement" },
            { label: "Qty", right: true },
            { label: "Reference" },
          ],
          lines.map((l) => [
            whenText(l.date),
            l.product,
            l.kind,
            signed(l.quantity),
            l.reference,
          ]),
          "No stock moved in this period.",
        ) +
        (lines.length >= 1000
          ? noteHtml(
              "Only the latest 1,000 movements are listed. Choose a shorter period to see them all.",
            )
          : ""),
    );
  };

  // ---- Write-offs ----
  const downloadWriteOffs = () => {
    if (!d) return;
    const units = d.writeOffs.reduce((n, w) => n + w.quantity, 0);
    const value = d.writeOffs.reduce((n, w) => n + w.value, 0);
    pdf(
      "Write-offs",
      period,
      kpisHtml([
        ["Write-offs", d.writeOffs.length],
        ["Units", units],
        ["Value at cost", currency(value)],
      ]) +
        tableHtml(
          [
            { label: "Date" },
            { label: "Product" },
            { label: "Qty", right: true },
            { label: "Unit cost", right: true },
            { label: "Value", right: true },
            { label: "Reason" },
          ],
          d.writeOffs.map((w) => [
            whenText(w.date),
            w.product,
            w.quantity,
            currency(w.unitCost),
            currency(w.value),
            w.reason,
          ]),
          "Nothing was written off in this period.",
          ["Total", "", units, "", currency(value), ""],
        ) +
        noteHtml("Valued at each product's cost price today."),
    );
  };

  // ---- Dead stock ----
  const downloadDead = () => {
    if (!dead) return;
    const value = dead.reduce((n, x) => n + x.value, 0);
    pdf(
      "Dead & Slow Stock",
      `In stock, no sale in ${deadDays} days or more`,
      kpisHtml([
        ["Products", dead.length],
        ["Value at cost", currency(value)],
      ]) +
        tableHtml(
          [
            { label: "Product" },
            { label: "SKU" },
            { label: "In stock", right: true },
            { label: "Value", right: true },
            { label: "Last sold" },
          ],
          dead.map((x) => [
            x.name,
            x.sku,
            x.qty,
            currency(x.value),
            x.lastSold
              ? `${whenText(x.lastSold)} (${x.days} days ago)`
              : "Never sold",
          ]),
          `Every product in stock has sold in the last ${deadDays} days.`,
          ["Total", "", "", currency(value), ""],
        ),
    );
  };

  // ---- Purchases by supplier ----
  const downloadPurchases = () => {
    if (!d) return;
    const total = (k: "grvs" | "cash" | "credit" | "total") =>
      d.purchases.reduce((n, p) => n + p[k], 0);
    pdf(
      "Purchases by Supplier",
      period,
      tableHtml(
        [
          { label: "Supplier" },
          { label: "GRVs", right: true },
          { label: "Cash", right: true },
          { label: "Credit", right: true },
          { label: "Total", right: true },
        ],
        d.purchases.map((p) => [
          p.name,
          p.grvs,
          currency(p.cash),
          currency(p.credit),
          currency(p.total),
        ]),
        "No goods were received in this period.",
        [
          "Total",
          total("grvs"),
          currency(total("cash")),
          currency(total("credit")),
          currency(total("total")),
        ],
      ) +
        noteHtml(
          "Goods received (GRVs) dated in this period, valued from their lines.",
        ),
    );
  };

  const products = d?.movements.products ?? [];
  const sold = products.reduce((n, p) => n + p.sold, 0);
  const received = products.reduce((n, p) => n + p.received, 0);
  const writtenOff = products.reduce((n, p) => n + p.writtenOff, 0);
  const woValue = d ? d.writeOffs.reduce((n, w) => n + w.value, 0) : 0;
  const deadValue = dead ? dead.reduce((n, x) => n + x.value, 0) : 0;
  const bought = d ? d.purchases.reduce((n, p) => n + p.total, 0) : 0;
  const grvCount = d ? d.purchases.reduce((n, p) => n + p.grvs, 0) : 0;

  return (
    <Screen
      title="Stock Reports"
      subtitle="Stock movement, write-offs, slow stock and purchases"
    >
      <PeriodPicker value={range} onChange={setRange} initial="month" />
      <ReportPanel
        icon="swap-vertical-outline"
        title="Stock Movement"
        summary={
          d
            ? `${products.length} products · received ${received} · sold ${sold} · written off ${writtenOff}`
            : waiting
        }
        rows={
          d
            ? [...products]
                .sort(
                  (a, b) =>
                    b.received +
                    b.added +
                    b.writtenOff +
                    b.sold -
                    (a.received + a.added + a.writtenOff + a.sold),
                )
                .slice(0, 5)
                .map((p) => ({
                  label: p.name,
                  sub: `In ${p.received + p.added} · out ${p.sold + p.writtenOff}`,
                  value: signed(p.net),
                  danger: p.net < 0,
                }))
            : pending
        }
        emptyText="No stock moved in this period."
        onDownload={downloadMovements}
      />

      <ReportPanel
        icon="trash-outline"
        title="Write-offs"
        summary={
          d
            ? `${d.writeOffs.length} write-offs · ${currency(woValue)} at cost`
            : waiting
        }
        rows={
          d
            ? d.writeOffs.slice(0, 5).map((w) => ({
                label: w.product,
                sub: [whenText(w.date), w.reason].filter(Boolean).join(" · "),
                value: `−${w.quantity}`,
                danger: true,
              }))
            : pending
        }
        emptyText="Nothing was written off in this period."
        onDownload={downloadWriteOffs}
      />

      <ReportPanel
        icon="hourglass-outline"
        title="Dead & Slow Stock"
        summary={
          dead
            ? `${dead.length} products · ${currency(deadValue)} tied up · looks back from today`
            : deadDidFail
              ? COULDNT
              : "Loading…"
        }
        rows={
          dead
            ? dead.slice(0, 5).map((x) => ({
                label: x.name,
                sub: `${x.qty} in stock · ${x.lastSold ? `last sold ${x.days} days ago` : "never sold"}`,
                value: currency(x.value),
              }))
            : deadDidFail
              ? undefined
              : null
        }
        emptyText={`Every product in stock has sold in the last ${deadDays} days.`}
        onDownload={downloadDead}
      >
        <View style={s.daysRow}>
          <Text style={s.daysLabel}>No sale in</Text>
          {DEAD_DAYS.map((n) => (
            <Pressable
              key={n}
              style={[s.chip, deadDays === n && s.chipOn]}
              onPress={() => setDeadDays(n)}
            >
              <Text style={[s.chipText, deadDays === n && s.chipTextOn]}>
                {n} days
              </Text>
            </Pressable>
          ))}
        </View>
      </ReportPanel>

      <ReportPanel
        icon="business-outline"
        title="Purchases by Supplier"
        summary={d ? `${grvCount} GRVs · ${currency(bought)}` : waiting}
        rows={
          d
            ? d.purchases.slice(0, 5).map((p) => ({
                label: p.name,
                sub: `${p.grvs} GRVs · credit ${currency(p.credit)}`,
                value: currency(p.total),
              }))
            : pending
        }
        emptyText="No goods were received in this period."
        onDownload={downloadPurchases}
      />
    </Screen>
  );
}

const s = StyleSheet.create({
  daysRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: spacing.sm,
    marginBottom: spacing.md,
  },
  daysLabel: { fontSize: 13, color: colors.textMuted, fontWeight: "600" },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  chipOn: { backgroundColor: colors.primary, borderColor: colors.primary },
  chipText: { color: colors.textMuted, fontWeight: "600", fontSize: 12 },
  chipTextOn: { color: "#fff" },
});
