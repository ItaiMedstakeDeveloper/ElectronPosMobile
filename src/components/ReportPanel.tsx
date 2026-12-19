import React from "react";
import { StyleSheet, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { Button, Card } from "@/components/ui";
import { colors, spacing } from "@/theme";

export type PreviewRow = {
  label: string;
  value: string;
  sub?: string;
  danger?: boolean;
};

// One report on a report screen: a heading and summary, the first few rows as
// a preview, and a button for the full report as a PDF.
export function ReportPanel({
  icon,
  title,
  summary,
  rows,
  emptyText = "Nothing in this period.",
  onDownload,
  children,
}: {
  icon: React.ComponentProps<typeof Ionicons>["name"];
  title: string;
  summary: string;
  rows?: PreviewRow[] | null; // null = still loading
  emptyText?: string;
  onDownload?: () => void;
  children?: React.ReactNode; // extra controls (e.g. a filter)
}) {
  return (
    <Card>
      <View style={s.head}>
        <View style={s.iconWrap}>
          <Ionicons name={icon} size={20} color={colors.primary} />
        </View>
        <View style={{ flex: 1 }}>
          <Text style={s.title}>{title}</Text>
          <Text style={s.summary}>{summary}</Text>
        </View>
      </View>
      {children}
      {rows === null ? (
        <Text style={s.empty}>Loading…</Text>
      ) : rows ? (
        rows.length === 0 ? (
          <Text style={s.empty}>{emptyText}</Text>
        ) : (
          <View style={s.rows}>
            {rows.map((r, i) => (
              <View
                key={`${r.label}-${i}`}
                style={[s.row, i < rows.length - 1 && s.divider]}
              >
                <View style={{ flex: 1 }}>
                  <Text style={s.label} numberOfLines={1}>
                    {r.label}
                  </Text>
                  {r.sub ? (
                    <Text style={s.sub} numberOfLines={1}>
                      {r.sub}
                    </Text>
                  ) : null}
                </View>
                <Text style={[s.value, r.danger && { color: colors.danger }]}>
                  {r.value}
                </Text>
              </View>
            ))}
          </View>
        )
      ) : null}
      {onDownload ? (
        <Button
          title="Download PDF"
          icon="download-outline"
          variant="outline"
          onPress={onDownload}
        />
      ) : null}
    </Card>
  );
}

const s = StyleSheet.create({
  head: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    marginBottom: spacing.md,
  },
  iconWrap: {
    width: 40,
    height: 40,
    borderRadius: 10,
    backgroundColor: colors.bg,
    alignItems: "center",
    justifyContent: "center",
  },
  title: { fontSize: 16, fontWeight: "700", color: colors.text },
  summary: { fontSize: 13, color: colors.textMuted, marginTop: 2 },
  rows: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 10,
    marginBottom: spacing.md,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: 10,
  },
  divider: { borderBottomWidth: 1, borderBottomColor: colors.border },
  label: { fontSize: 14, fontWeight: "600", color: colors.text },
  sub: { fontSize: 12, color: colors.textMuted, marginTop: 1 },
  value: { fontSize: 14, fontWeight: "700", color: colors.text },
  empty: { color: colors.textMuted, marginBottom: spacing.md },
});
