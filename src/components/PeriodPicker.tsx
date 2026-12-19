import React, { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { Button, TextField } from "@/components/ui";
import { notify } from "@/lib/confirm";
import { colors, spacing } from "@/theme";
import {
  PERIODS,
  PeriodKey,
  Range,
  dayRange,
  isDay,
  localDay,
  periodRange,
} from "@/lib/dates";

// "This week (2026-12-14 to 2026-12-19)"; a custom range is just its dates.
export function describe(r: Range): string {
  const dates = r.from === r.to ? r.from : `${r.from} to ${r.to}`;
  return r.label === dates ? dates : `${r.label} (${dates})`;
}

// Period chips for report screens (Today, Yesterday, This week, This month,
// Last month, Custom). Custom shows two date fields and an Apply button.
export function PeriodPicker({
  value,
  onChange,
  initial = "today",
}: {
  value: Range;
  onChange: (r: Range) => void;
  initial?: PeriodKey; // the chip highlighted at first: match the starting `value`
}) {
  const [key, setKey] = useState<PeriodKey>(initial);
  const [from, setFrom] = useState(value.from);
  const [to, setTo] = useState(value.to);

  const pick = (k: PeriodKey) => {
    setKey(k);
    if (k !== "custom") onChange(periodRange(k));
  };

  const apply = () => {
    const f = from.trim();
    const t = to.trim();
    if (!isDay(f) || !isDay(t))
      return notify("Enter both dates as YYYY-MM-DD, e.g. 2026-12-01.");
    if (f > t)
      return notify("The start date must be on or before the end date.");
    if (t > localDay()) return notify("The end date can't be in the future.");
    onChange(dayRange(f, t));
  };

  return (
    <View style={{ gap: spacing.sm }}>
      <View style={s.row}>
        {PERIODS.map((p) => (
          <Pressable
            key={p.value}
            style={[s.chip, key === p.value && s.chipOn]}
            onPress={() => pick(p.value)}
          >
            <Text style={[s.chipText, key === p.value && s.chipTextOn]}>
              {p.label}
            </Text>
          </Pressable>
        ))}
      </View>
      {key === "custom" ? (
        <View style={s.custom}>
          <TextField
            containerStyle={s.field}
            label="From"
            placeholder="YYYY-MM-DD"
            value={from}
            onChangeText={setFrom}
            keyboardType="numbers-and-punctuation"
          />
          <TextField
            containerStyle={s.field}
            label="To"
            placeholder="YYYY-MM-DD"
            value={to}
            onChangeText={setTo}
            keyboardType="numbers-and-punctuation"
          />
          <Button title="Apply" onPress={apply} style={s.apply} />
        </View>
      ) : null}
      <Text style={s.showing}>Showing: {describe(value)}</Text>
    </View>
  );
}

const s = StyleSheet.create({
  row: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
  chip: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 999,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  chipOn: { backgroundColor: colors.primary, borderColor: colors.primary },
  chipText: { color: colors.textMuted, fontWeight: "600", fontSize: 13 },
  chipTextOn: { color: "#fff" },
  custom: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "flex-end",
    gap: spacing.sm,
  },
  field: { flexGrow: 1, flexBasis: 140 },
  apply: { flexGrow: 1, flexBasis: 100 },
  showing: { fontSize: 13, color: colors.textMuted },
});
