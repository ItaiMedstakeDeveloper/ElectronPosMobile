import React, { useEffect, useState } from "react";
import { View, Text, StyleSheet, Pressable } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import {
  Screen,
  Card,
  Button,
  Badge,
  FormModal,
  TextField,
  Select,
} from "@/components/ui";
import {
  SupplierFields,
  emptySupplier,
  type SupplierForm,
} from "@/components/SupplierFields";
import { colors, spacing, radius, currency } from "@/theme";
import { useData } from "@/context/DataContext";
import { localDay } from "@/lib/dates";
import { notify } from "@/lib/confirm";
import { LineItemsEditor, lineItemsTotal } from "@/components/LineItemsEditor";
import type { LineItem, GRV as GRVType } from "@/data/mockData";

// The phone's own date (the UTC date is yesterday until 2am in Zimbabwe).
const today = () => localDay();
const pad = (n: number) => String(n).padStart(4, "0");

export default function GRV() {
  const { grvs, suppliers, products } = useData();
  const [modal, setModal] = useState(false);
  const [supplierId, setSupplierId] = useState<string | undefined>();
  const [date, setDate] = useState(today());
  const [paymentMethod, setPaymentMethod] =
    useState<GRVType["paymentMethod"]>("Credit");
  const [items, setItems] = useState<LineItem[]>([]);

  // Inline "add supplier" inside the Create GRV form.
  const [addingSupplier, setAddingSupplier] = useState(false);
  const [supplierForm, setSupplierForm] = useState<SupplierForm>(emptySupplier);
  const [pendingSupplier, setPendingSupplier] = useState<string | null>(null);

  const setSupplierField = <K extends keyof SupplierForm>(
    k: K,
    v: SupplierForm[K],
  ) => setSupplierForm((f) => ({ ...f, [k]: v }));

  const supplierName = (id: string) =>
    suppliers.items.find((sp) => sp.id === id)?.name ?? "Unknown";

  const resetSupplierUi = () => {
    setAddingSupplier(false);
    setSupplierForm(emptySupplier);
    setPendingSupplier(null);
  };

  // Auto-select the newly created supplier once DataContext finishes reloading.
  useEffect(() => {
    if (!pendingSupplier) return;
    const match = suppliers.items.find(
      (sp) => sp.name.trim().toLowerCase() === pendingSupplier.toLowerCase(),
    );
    if (match) {
      setSupplierId(match.id);
      setPendingSupplier(null);
    }
  }, [suppliers.items, pendingSupplier]);

  const submitNewSupplier = () => {
    const name = supplierForm.name.trim();
    console.log("submitNewSupplier", name);
    if (!name) return notify("Please enter a supplier name.");
    const existing = suppliers.items.find(
      (sp) => sp.name.trim().toLowerCase() === name.toLowerCase(),
    );
    if (existing) {
      setSupplierId(existing.id);
      setAddingSupplier(false);
      setSupplierForm(emptySupplier);
      return;
    }
    suppliers.add({ ...supplierForm, name });
    setPendingSupplier(name);
    setSupplierForm(emptySupplier);
    setAddingSupplier(false);
  };

  const openAdd = () => {
    setSupplierId(suppliers.items[0]?.id);
    setDate(today());
    setPaymentMethod("Credit");
    setItems([]);
    resetSupplierUi();
    setModal(true);
  };
  const save = () => {
    if (!supplierId) {
      notify("Please choose a supplier.");
      return;
    }
    if (items.length === 0) {
      notify("Please add at least one product to the GRV.");
      return;
    }
    if (items.some((it) => it.qty <= 0)) {
      notify("Each line item needs a quantity greater than zero.");
      return;
    }
    grvs.add({
      number: `GRN-${pad(grvs.items.length + 1)}`,
      supplierId,
      date,
      paymentMethod,
      items,
      total: lineItemsTotal(items),
    });
    setModal(false);
  };

  return (
    <Screen
      title="Goods Received Vouchers"
      subtitle={`${grvs.items.length} vouchers`}
      action={<Button title="New" icon="add" onPress={openAdd} />}
    >
      {grvs.items.map((g) => (
        <Card key={g.id}>
          <View style={s.head}>
            <View style={{ flex: 1 }}>
              <Text style={s.number}>{g.number}</Text>
              <Text style={s.meta}>
                {supplierName(g.supplierId)} · {g.date}
              </Text>
            </View>
            <Badge text={g.paymentMethod} tone="muted" />
          </View>
          <View style={s.itemsBox}>
            {g.items.map((it) => (
              <View key={it.productId} style={s.itemRow}>
                <Text style={s.itemName}>
                  {it.qty} × {it.name}
                </Text>
                <Text style={s.itemPrice}>
                  {currency(it.qty * it.unitCost)}
                </Text>
              </View>
            ))}
          </View>
          <View style={s.totalRow}>
            <Text style={s.totalLabel}>Total</Text>
            <Text style={s.totalValue}>{currency(g.total)}</Text>
          </View>
        </Card>
      ))}

      <FormModal
        visible={modal}
        title="Create GRV"
        submitLabel="Create GRV"
        onClose={() => setModal(false)}
        onSubmit={save}
      >
        <View>
          <Select
            label="Supplier"
            value={supplierId}
            onChange={setSupplierId}
            placeholder="Choose supplier…"
            options={suppliers.items.map((sp) => ({
              label: sp.name,
              value: sp.id,
            }))}
          />
          {addingSupplier ? (
            <View style={s.newSupplierBox}>
              <Text style={s.newSupplierTitle}>New Supplier</Text>
              <SupplierFields
                form={supplierForm}
                set={setSupplierField}
                compact
              />
              <View style={s.newSupplierActions}>
                <Button
                  title="Cancel"
                  variant="outline"
                  onPress={() => {
                    setAddingSupplier(false);
                    setSupplierForm(emptySupplier);
                  }}
                  style={{ flex: 1 }}
                />
                <Button
                  title="Add Supplier"
                  onPress={submitNewSupplier}
                  style={{ flex: 1 }}
                />
              </View>
            </View>
          ) : (
            <Pressable
              style={s.addSupplierLink}
              onPress={() => setAddingSupplier(true)}
            >
              <Ionicons
                name="add-circle-outline"
                size={16}
                color={colors.primary}
              />
              <Text style={s.addSupplierText}>Add new supplier</Text>
            </Pressable>
          )}
        </View>
        <TextField
          label="GRV Date"
          value={date}
          onChangeText={setDate}
          placeholder="YYYY-MM-DD"
        />
        <Select
          label="Payment Method"
          value={paymentMethod}
          onChange={(v) => setPaymentMethod(v as GRVType["paymentMethod"])}
          options={[
            { label: "Cash", value: "Cash" },
            { label: "Card", value: "Card" },
            { label: "Credit", value: "Credit" },
          ]}
        />
        <LineItemsEditor
          items={items}
          onChange={setItems}
          products={products.items}
          priceField="cost"
        />
        <View style={s.grandRow}>
          <Text style={s.grandLabel}>Total</Text>
          <Text style={s.grandValue}>{currency(lineItemsTotal(items))}</Text>
        </View>
      </FormModal>
    </Screen>
  );
}

const s = StyleSheet.create({
  head: { flexDirection: "row", alignItems: "flex-start", gap: spacing.sm },
  number: { fontSize: 16, fontWeight: "700", color: colors.text },
  meta: { fontSize: 13, color: colors.textMuted, marginTop: 2 },
  itemsBox: { marginTop: spacing.md, gap: 6 },
  itemRow: { flexDirection: "row", justifyContent: "space-between" },
  itemName: { fontSize: 14, color: colors.text },
  itemPrice: { fontSize: 14, color: colors.textMuted },
  totalRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    marginTop: spacing.md,
    paddingTop: spacing.sm,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  totalLabel: { fontSize: 13, color: colors.textMuted },
  totalValue: { fontSize: 17, fontWeight: "800", color: colors.text },
  grandRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    paddingTop: spacing.sm,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  grandLabel: { fontSize: 16, fontWeight: "700", color: colors.text },
  grandValue: { fontSize: 18, fontWeight: "800", color: colors.text },
  addSupplierLink: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    marginTop: spacing.sm,
    alignSelf: "flex-start",
  },
  addSupplierText: { color: colors.primary, fontWeight: "700", fontSize: 13 },
  newSupplierBox: {
    marginTop: spacing.sm,
    padding: spacing.md,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.bg,
    gap: spacing.sm,
  },
  newSupplierTitle: {
    fontSize: 14,
    fontWeight: "700",
    color: colors.text,
  },
  newSupplierActions: {
    flexDirection: "row",
    gap: spacing.sm,
    marginTop: spacing.xs,
  },
});
