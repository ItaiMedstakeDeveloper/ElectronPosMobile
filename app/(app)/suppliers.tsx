import React, { useState } from "react";
import { View, Text, StyleSheet, Pressable } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import {
  Screen,
  Card,
  Button,
  FormModal,
} from "@/components/ui";
import {
  SupplierFields,
  emptySupplier,
  type SupplierForm,
} from "@/components/SupplierFields";
import { colors, spacing } from "@/theme";
import { useData } from "@/context/DataContext";
import { confirmAction, notify } from "@/lib/confirm";
import type { Supplier } from "@/data/mockData";

export default function Suppliers() {
  const { suppliers } = useData();
  const [modal, setModal] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [form, setForm] = useState<SupplierForm>(emptySupplier);

  const set = <K extends keyof SupplierForm>(k: K, v: SupplierForm[K]) =>
    setForm((f) => ({ ...f, [k]: v }));

  const openAdd = () => {
    setEditId(null);
    setForm(emptySupplier);
    setModal(true);
  };
  const openEdit = (sup: Supplier) => {
    setEditId(sup.id);
    const { id, ...rest } = sup;
    setForm(rest);
    setModal(true);
  };
  const save = () => {
    if (!form.name.trim()) return notify("Please enter a supplier name.");
    if (editId) suppliers.update(editId, form);
    else suppliers.add(form);
    setModal(false);
  };

  return (
    <Screen
      title="Suppliers"
      subtitle={`${suppliers.items.length} suppliers`}
      action={<Button title="Add" icon="add" onPress={openAdd} />}
    >
      {suppliers.items.map((sup) => (
        <Card key={sup.id}>
          <View style={s.head}>
            <View style={{ flex: 1 }}>
              <Text style={s.name}>{sup.name}</Text>
              <Text style={s.meta}>
                {sup.type} · TIN {sup.tin} · VAT {sup.vat}
              </Text>
            </View>
            <Pressable style={s.iconBtn} onPress={() => openEdit(sup)}>
              <Ionicons
                name="create-outline"
                size={20}
                color={colors.primary}
              />
            </Pressable>
            <Pressable
              style={s.iconBtn}
              onPress={() =>
                confirmAction(`Delete "${sup.name}"?`, () =>
                  suppliers.remove(sup.id),
                )
              }
            >
              <Ionicons name="trash-outline" size={20} color={colors.danger} />
            </Pressable>
          </View>
          <View style={s.info}>
            <Row icon="location-outline" text={sup.address} />
            <Row icon="call-outline" text={sup.phone} />
            <Row
              icon="person-outline"
              text={`${sup.contactPerson} · ${sup.contactPhone}`}
            />
          </View>
        </Card>
      ))}

      <FormModal
        visible={modal}
        title={editId ? "Edit Supplier" : "Add Supplier"}
        onClose={() => setModal(false)}
        onSubmit={save}
      >
        <SupplierFields form={form} set={set} />
      </FormModal>
    </Screen>
  );
}

function Row({
  icon,
  text,
}: {
  icon: React.ComponentProps<typeof Ionicons>["name"];
  text: string;
}) {
  return (
    <View style={s.infoRow}>
      <Ionicons name={icon} size={14} color={colors.textMuted} />
      <Text style={s.infoText}>{text}</Text>
    </View>
  );
}

const s = StyleSheet.create({
  head: { flexDirection: "row", alignItems: "flex-start", gap: spacing.sm },
  name: { fontSize: 16, fontWeight: "700", color: colors.text },
  meta: { fontSize: 12, color: colors.textMuted, marginTop: 2 },
  iconBtn: { padding: 6 },
  info: { marginTop: spacing.sm, gap: 4 },
  infoRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  infoText: { fontSize: 13, color: colors.textMuted, flex: 1 },
});
