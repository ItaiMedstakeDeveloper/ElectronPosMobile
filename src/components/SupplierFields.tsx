import React from "react";
import { TextField, Select } from "@/components/ui";
import type { Supplier } from "@/data/mockData";

export type SupplierForm = Omit<Supplier, "id">;

export const emptySupplier: SupplierForm = {
  name: "",
  tin: "",
  vat: "",
  address: "",
  type: "NA",
  phone: "",
  contactPerson: "",
  contactPhone: "",
};

// Shared supplier field set used by the Suppliers screen and inline GRV creation.
export function SupplierFields({
  form,
  set,
  compact = false,
}: {
  form: SupplierForm;
  set: <K extends keyof SupplierForm>(key: K, value: SupplierForm[K]) => void;
  compact?: boolean;
}) {
  return (
    <>
      <TextField
        label="Supplier Name"
        value={form.name}
        onChangeText={(v) => set("name", v)}
        placeholder="e.g. Acme Distributors"
      />
      {!compact ? (
        <>
          <TextField
            label="TIN Number"
            value={form.tin}
            onChangeText={(v) => set("tin", v)}
            keyboardType="number-pad"
          />
          <TextField
            label="VAT Number"
            value={form.vat}
            onChangeText={(v) => set("vat", v)}
            keyboardType="number-pad"
          />
        </>
      ) : null}
      <TextField
        label="Address"
        value={form.address}
        onChangeText={(v) => set("address", v)}
        placeholder={compact ? "Optional" : undefined}
      />
      <Select
        label="Supplier Type"
        value={form.type}
        onChange={(v) => set("type", v)}
        options={[
          { label: "NA", value: "NA" },
          { label: "Cash", value: "Cash" },
          { label: "Credit", value: "Credit" },
        ]}
      />
      <TextField
        label="Phone Number"
        value={form.phone}
        onChangeText={(v) => set("phone", v)}
        keyboardType="phone-pad"
        placeholder={compact ? "Optional" : undefined}
      />
      {!compact ? (
        <>
          <TextField
            label="Contact Person"
            value={form.contactPerson}
            onChangeText={(v) => set("contactPerson", v)}
          />
          <TextField
            label="Contact Person Number"
            value={form.contactPhone}
            onChangeText={(v) => set("contactPhone", v)}
            keyboardType="phone-pad"
          />
        </>
      ) : null}
    </>
  );
}
