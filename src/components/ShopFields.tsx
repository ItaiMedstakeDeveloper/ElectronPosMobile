import React from "react";
import { Text, StyleSheet } from "react-native";
import { TextField } from "@/components/ui";
import { colors } from "@/theme";

export type ShopForm = { name: string; address: string; phone: string };

export const emptyShop: ShopForm = { name: "", address: "", phone: "" };

// Shared shop creation fields used by the Shops screen and Switch Shop modal.
export function ShopFields({
  form,
  set,
}: {
  form: ShopForm;
  set: <K extends keyof ShopForm>(key: K, value: ShopForm[K]) => void;
}) {
  return (
    <>
      <Text style={s.note}>
        A new shop starts with its own staff, products and sales. It becomes your active shop right away.
      </Text>
      <TextField
        label="Shop Name"
        placeholder="e.g. Avondale Branch"
        value={form.name}
        onChangeText={(v) => set("name", v)}
      />
      <TextField
        label="Address (optional)"
        placeholder="e.g. 12 Main St, Harare"
        value={form.address}
        onChangeText={(v) => set("address", v)}
      />
      <TextField
        label="Phone (optional)"
        placeholder="+263 77 123 4567"
        keyboardType="phone-pad"
        value={form.phone}
        onChangeText={(v) => set("phone", v)}
      />
    </>
  );
}

const s = StyleSheet.create({
  note: { fontSize: 13, color: colors.textMuted, marginBottom: 4 },
});
