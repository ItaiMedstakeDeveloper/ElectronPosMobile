import React, { useCallback, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { useFocusEffect } from "expo-router";
import { Card, Screen } from "@/components/ui";
import { ReportPanel } from "@/components/ReportPanel";
import { colors, currency, spacing } from "@/theme";
import { useData } from "@/context/DataContext";
import * as rep from "@/db/reports";
import { localDay } from "@/lib/dates";
import { exportPdf, reportDocument } from "@/lib/pdf";
import {
  barCell,
  headingHtml,
  kpisHtml,
  noteHtml,
  pct,
  tableHtml,
} from "@/lib/reportHtml";

const COULDNT =
  "Couldn't load this report. Leave the screen and come back to try again.";

// Potential profit as a share of the selling value.
const margin = (cost: number, retail: number) =>
  retail > 0 ? (retail - cost) / retail : 0;

// What the stock on hand is worth today: at cost and at selling price.
// this is the inventory  valuation report for the stock on the hand. It shows the total value of the stock at cost and at selling price, as well as the potential profit and margin. It also shows the breakdown by category and by product, and highlights any products that need attention (negative stock or no cost price).
export default function InventoryValuation() {
  const { company } = useData();
  const [data, setData] = useState<rep.Valuation | null>(null);
  const [failed, setFailed] = useState(false);
  const loadSeq = useRef(0);

  // On opening and on coming back (stock may have changed meanwhile).
  useFocusEffect(
    useCallback(() => {
      const seq = ++loadSeq.current;
      rep
        .getInventoryValuation()
        .then((v) => {
          if (seq !== loadSeq.current) return;
          setData(v);
          setFailed(false);
        })
        .catch((e) => {
          console.error("Inventory valuation failed to load", e);
          if (seq === loadSeq.current) setFailed(true);
        });
    }, []),
  );

  const d = data;
  const waiting = failed && !d ? COULDNT : "Loading…";
  const pending = failed && !d ? undefined : null; // ReportPanel: null = "Loading…"
  const profit = d ? d.totalRetail - d.totalCost : 0;

  const download = () => {
    if (!d) return;
    const warnings =
      (d.negative.length
        ? headingHtml("Negative stock (left out of the totals)") +
          tableHtml(
            [
              { label: "Product" },
              { label: "SKU" },
              { label: "On hand", right: true },
            ],
            d.negative.map((p) => [p.name, p.sku, p.qty]),
          ) +
          noteHtml(
            "More was sold than was recorded as received. Receive the missing stock with a GRV or Add Stock to correct it.",
          )
        : "") +
      (d.noCost.length
        ? headingHtml("No cost price (valued at 0)") +
          tableHtml(
            [
              { label: "Product" },
              { label: "SKU" },
              { label: "On hand", right: true },
            ],
            d.noCost.map((p) => [p.name, p.sku, p.qty]),
          ) +
          noteHtml("Set a cost price on these products for a true value.")
        : "");
    exportPdf(
      reportDocument({
        companyName: company.name,
        companyPhone: company.phone,
        title: "Inventory Valuation",
        subtitle: `As at ${localDay()}`,
        body:
          kpisHtml([
            ["Value at cost", currency(d.totalCost)],
            ["Value at selling price", currency(d.totalRetail)],
            ["Potential profit", currency(profit)],
            ["Margin", pct(margin(d.totalCost, d.totalRetail))],
          ]) +
          headingHtml("By category") +
          tableHtml(
            [
              { label: "Category" },
              { label: "Products", right: true },
              { label: "Cost value", right: true },
              { label: "Selling value", right: true },
              { label: "Share of cost", right: true },
              { label: "" },
            ],
            d.categories.map((c) => [
              c.name,
              c.products,
              currency(c.costValue),
              currency(c.retailValue),
              pct(d.totalCost > 0 ? c.costValue / d.totalCost : 0),
              barCell(d.totalCost > 0 ? c.costValue / d.totalCost : 0),
            ]),
            "No products are in stock.",
            [
              "Total",
              d.products.length,
              currency(d.totalCost),
              currency(d.totalRetail),
              "",
              "",
            ],
          ) +
          headingHtml("By product") +
          tableHtml(
            [
              { label: "Product" },
              { label: "SKU" },
              { label: "Category" },
              { label: "On hand", right: true },
              { label: "Cost", right: true },
              { label: "Cost value", right: true },
              { label: "Price", right: true },
              { label: "Selling value", right: true },
            ],
            d.products.map((p) => [
              p.name,
              p.sku,
              p.category,
              p.qty,
              currency(p.cost),
              currency(p.costValue),
              currency(p.price),
              currency(p.retailValue),
            ]),
            "No products are in stock.",
            [
              "Total",
              "",
              "",
              d.units,
              "",
              currency(d.totalCost),
              "",
              currency(d.totalRetail),
            ],
          ) +
          warnings +
          noteHtml(
            "On hand = opening stock + goods received − sold, as on Available Inventory. Valued at each product's cost and selling price today.",
          ),
      }),
    );
  };

  // noCost only lists products in stock, so the two lists never overlap.
  const attention = d ? [...d.negative, ...d.noCost] : [];

  return (
    <Screen
      title="Inventory Valuation"
      subtitle="What the stock on hand is worth today"
    >
      <View style={s.kpis}>
        <Kpi label="Value at cost" value={d ? currency(d.totalCost) : "—"} />
        <Kpi
          label="Value at selling price"
          value={d ? currency(d.totalRetail) : "—"}
        />
        <Kpi
          label="Potential profit"
          value={d ? currency(profit) : "—"}
          sub={
            d ? `${pct(margin(d.totalCost, d.totalRetail))} margin` : undefined
          }
        />
        <Kpi
          label="Products in stock"
          value={d ? String(d.products.length) : "—"}
          sub={d ? `${d.units} units` : undefined}
        />
      </View>

      <ReportPanel
        icon="layers-outline"
        title="By Category"
        summary={
          d
            ? `${d.categories.length} categories · the PDF has every product`
            : waiting
        }
        rows={
          d
            ? d.categories.map((c) => ({
                label: c.name,
                sub: `${c.products} products · ${pct(d.totalCost > 0 ? c.costValue / d.totalCost : 0)} of stock value · sells for ${currency(c.retailValue)}`,
                value: currency(c.costValue),
              }))
            : pending
        }
        emptyText="No products are in stock."
        onDownload={download}
      />

      <ReportPanel
        icon="cube-outline"
        title="Highest Value Products"
        summary={
          d ? `Top 10 of ${d.products.length} by value at cost` : waiting
        }
        rows={
          d
            ? d.products.slice(0, 10).map((p) => ({
                label: p.name,
                sub: `${p.qty} × ${currency(p.cost)} · sells for ${currency(p.retailValue)}`,
                value: currency(p.costValue),
              }))
            : pending
        }
        emptyText="No products are in stock."
      />

      {d && attention.length > 0 ? (
        <ReportPanel
          icon="warning-outline"
          title="Needs Attention"
          summary={[
            d.negative.length
              ? `${d.negative.length} with negative stock (not counted)`
              : "",
            d.noCost.length
              ? `${d.noCost.length} with no cost price (valued at 0)`
              : "",
          ]
            .filter(Boolean)
            .join(" · ")}
          rows={attention.slice(0, 10).map((p) => ({
            label: p.name,
            sub:
              p.qty < 0
                ? "Sold more than received: receive the missing stock"
                : "No cost price set",
            value: p.qty < 0 ? String(p.qty) : `${p.qty} on hand`,
            danger: p.qty < 0,
          }))}
        />
      ) : null}
    </Screen>
  );
}

function Kpi({
  label,
  value,
  sub,
}: {
  label: string;
  value: string;
  sub?: string;
}) {
  return (
    <Card style={s.kpi}>
      <Text style={s.kpiLabel}>{label}</Text>
      <Text style={s.kpiValue} numberOfLines={1} adjustsFontSizeToFit>
        {value}
      </Text>
      {sub ? <Text style={s.kpiSub}>{sub}</Text> : null}
    </Card>
  );
}

const s = StyleSheet.create({
  kpis: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: spacing.md,
    marginBottom: spacing.md,
  },
  kpi: { flexGrow: 1, flexBasis: "45%", marginBottom: 0 },
  kpiLabel: { fontSize: 12, color: colors.textMuted, fontWeight: "600" },
  kpiValue: {
    fontSize: 20,
    fontWeight: "800",
    color: colors.text,
    marginTop: 4,
  },
  kpiSub: { fontSize: 12, color: colors.textMuted, marginTop: 2 },
});
