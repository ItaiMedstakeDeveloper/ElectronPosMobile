import React, { useCallback, useState } from "react";
import {
  View,
  Text,
  StyleSheet,
  Pressable,
  ActivityIndicator,
} from "react-native";
import { useFocusEffect } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import { Screen, Card, Button, Badge, TextField } from "@/components/ui";
import { colors, spacing, radius } from "@/theme";
import { notify, confirmAction } from "@/lib/confirm";
import { useAuth } from "@/context/AuthContext";
import * as meta from "@/db/meta";
import {
  SYNC_CATEGORIES,
  useSyncState,
  refreshSyncState,
  syncNow,
  downloadAll,
  linkCloudAccount,
  signOut,
  retryReviewItem,
  stopRetryingReviewItem,
  formatSyncTime,
  type CategoryState,
  type ReviewItem,
} from "@/lib/sync";

type IoniconName = React.ComponentProps<typeof Ionicons>["name"];

export default function SyncScreen() {
  const sync = useSyncState();
  const [busy, setBusy] = useState(false);
  // Only the shop's online owner (first to register) can turn online backup
  // on/off or drop held records. Everyone else sees the status.
  const { isOnlineOwner } = useAuth();

  // Re-check counts and connection whenever the screen is opened, then every
  // 15 seconds while it stays open.
  useFocusEffect(
    useCallback(() => {
      refreshSyncState();
      const id = setInterval(() => refreshSyncState(), 15000);
      return () => clearInterval(id);
    }, []),
  );

  const run = async (action: () => ReturnType<typeof syncNow>) => {
    setBusy(true);
    const res = await action();
    setBusy(false);
    notify(res.ok ? res.message : res.error, "Sync");
  };

  const canSync =
    sync.configured &&
    sync.signedIn &&
    sync.online === true &&
    !busy &&
    !sync.syncing;

  return (
    <Screen
      title="Sync Data"
      subtitle="Keep this shop's data backed up online"
      action={
        <Pressable
          onPress={() => run(downloadAll)}
          disabled={!canSync}
          accessibilityLabel="Download all data from the cloud"
          style={({ pressed }) => [
            s.headerBtn,
            !canSync && { opacity: 0.45 },
            pressed && { opacity: 0.8 },
          ]}
        >
          <Ionicons name="cloud-download-outline" size={22} color={colors.primary} />
        </Pressable>
      }
    >
      <ConnectionRow online={sync.online} lastSyncedAt={sync.lastSyncedAt} />

      {!sync.configured ? (
        <Card style={s.notice}>
          <Ionicons name="cloud-offline-outline" size={22} color="#8a6d00" />
          <View style={{ flex: 1 }}>
            <Text style={s.noticeTitle}>Cloud sync isn't connected yet</Text>
            <Text style={s.noticeText}>
              Your data is safe on this device. Add the Supabase keys to .env
              to switch on sync.
            </Text>
          </View>
        </Card>
      ) : isOnlineOwner ? (
        <AccountCard signedIn={sync.signedIn} account={sync.account} />
      ) : (
        <Card style={s.notice}>
          <Ionicons name="lock-closed-outline" size={22} color="#8a6d00" />
          <View style={{ flex: 1 }}>
            <Text style={s.noticeTitle}>
              {sync.signedIn && sync.account
                ? `Backed up under ${sync.account}`
                : "Online backup is off"}
            </Text>
            <Text style={s.noticeText}>
              Only the shop's online owner can manage online backup: the person
              it runs under (the first to register on this device, if it isn't
              on yet). Sales made here still upload automatically while it's
              on.
            </Text>
          </View>
        </Card>
      )}

      {sync.lastError && (
        <Card style={s.errorCard}>
          <Ionicons name="alert-circle-outline" size={20} color={colors.danger} />
          <Text style={[s.noticeText, { flex: 1, marginTop: 0 }]}>
            Last sync failed: {sync.lastError}
          </Text>
        </Card>
      )}

      <Card style={{ paddingVertical: spacing.xs }}>
        {SYNC_CATEGORIES.map((c, idx) => (
          <CategoryRow
            key={c.key}
            label={c.label}
            state={sync.categories[c.key]}
            last={idx === SYNC_CATEGORIES.length - 1}
          />
        ))}
      </Card>

      <Button
        title={busy || sync.syncing ? "Syncing…" : "Sync now"}
        icon="sync-outline"
        onPress={() => run(syncNow)}
        disabled={!canSync}
      />

      {isOnlineOwner && sync.needsReview.length > 0 && (
        <NeedsReview items={sync.needsReview} />
      )}
    </Screen>
  );
}

// Sign in to (or create) the online account the shop's data is stored under.
function AccountCard({
  signedIn,
  account,
}: {
  signedIn: boolean;
  account: string | null;
}) {
  const { user } = useAuth();
  // Always the signed-in owner's own login (only the online owner sees this
  // card): the backup can't be moved to another person's account from here.
  const email = user?.role === "admin" ? (user.email ?? "") : "";
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (!email || !password) {
      notify("Enter your password.", "Online backup");
      return;
    }
    setBusy(true);
    const owner = await meta.authenticateOwner(email, password).catch(() => null);
    if (!owner || owner.id !== user?.id) {
      setBusy(false);
      notify(
        "That password is wrong. Use the password you log in to this app with.",
        "Online backup",
      );
      return;
    }
    const res = await linkCloudAccount(email, password);
    setBusy(false);
    notify(res.ok ? res.message : res.error, "Online backup");
    if (res.ok) setPassword("");
  };

  if (signedIn) {
    return (
      <Card style={s.accountRow}>
        <Ionicons name="person-circle-outline" size={26} color={colors.primary} />
        <View style={{ flex: 1 }}>
          <Text style={s.catLabel}>Backed up under</Text>
          <Text style={s.catSub}>{account ?? "Signed in"}</Text>
        </View>
        <Button
          title="Sign out"
          variant="outline"
          onPress={() =>
            confirmAction(
              "Turn off online backup on this device? Backup stops until the owner logs in again. Data on this device is kept.",
              () => {
                signOut();
              },
              "Sign out",
              "Sign out",
            )
          }
        />
      </Card>
    );
  }

  return (
    <Card>
      <Text style={s.noticeTitle}>Turn on online backup</Text>
      <Text style={[s.noticeText, { marginBottom: spacing.md }]}>
        Online backup uses your login. Enter the password you log in to this
        app with.
      </Text>
      <Text style={s.catLabel}>{email}</Text>
      <TextField
        label="Password"
        icon="lock-closed-outline"
        placeholder="Your login password"
        secureTextEntry
        value={password}
        onChangeText={setPassword}
        containerStyle={{ marginTop: spacing.sm }}
      />
      <Button
        title={busy ? "Please wait…" : "Turn on online backup"}
        icon="cloud-upload-outline"
        onPress={submit}
        disabled={busy}
        style={{ marginTop: spacing.md }}
      />
    </Card>
  );
}

function ConnectionRow({
  online,
  lastSyncedAt,
}: {
  online: boolean | null;
  lastSyncedAt: string | null;
}) {
  const label = online === null ? "Checking…" : online ? "Online" : "Offline";
  const dot =
    online === null ? colors.textMuted : online ? colors.success : colors.danger;
  return (
    <View style={s.connRow}>
      {online === null ? (
        <ActivityIndicator size="small" color={colors.textMuted} />
      ) : (
        <View style={[s.dot, { backgroundColor: dot }]} />
      )}
      <Text style={s.connText}>{label}</Text>
      <Text style={s.connMuted}>· Last synced {formatSyncTime(lastSyncedAt)}</Text>
    </View>
  );
}

const STATUS_LOOK: Record<
  CategoryState["status"],
  { icon: IoniconName; color: string; tone: "muted" | "success" | "danger" | "accent" }
> = {
  not_configured: { icon: "cloud-offline-outline", color: colors.textMuted, tone: "muted" },
  synced: { icon: "checkmark-circle-outline", color: colors.success, tone: "success" },
  pending: { icon: "time-outline", color: "#8a6d00", tone: "accent" },
  syncing: { icon: "sync-outline", color: colors.primary, tone: "muted" },
  error: { icon: "alert-circle-outline", color: colors.danger, tone: "danger" },
};

function badgeText(st: CategoryState): string {
  switch (st.status) {
    case "not_configured":
      return "Not synced yet";
    case "synced":
      return "Synced";
    case "pending":
      return `${st.pending} pending`;
    case "syncing":
      return "Syncing…";
    case "error":
      return "Failed";
  }
}

function CategoryRow({
  label,
  state,
  last,
}: {
  label: string;
  state: CategoryState;
  last: boolean;
}) {
  const look = STATUS_LOOK[state.status];
  return (
    <View style={[s.catRow, !last && s.divider]}>
      <Ionicons name={look.icon} size={26} color={look.color} />
      <View style={{ flex: 1 }}>
        <Text style={s.catLabel}>{label}</Text>
        <Text style={s.catSub}>
          {state.records} record{state.records === 1 ? "" : "s"} on this device
          {state.pending > 0 ? ` · ${state.pending} change${state.pending === 1 ? "" : "s"} to upload` : ""}
        </Text>
      </View>
      <Badge text={badgeText(state)} tone={look.tone} />
    </View>
  );
}

function NeedsReview({ items }: { items: ReviewItem[] }) {
  return (
    <Card style={s.review}>
      <View style={s.reviewHead}>
        <Text style={s.reviewTitle}>Needs review</Text>
        <Badge text={String(items.length)} tone="danger" />
      </View>
      <Text style={s.reviewText}>
        These records were kept safely on this device and need an
        administrator's decision.
      </Text>
      {items.map((r) => (
        <View key={r.id} style={s.reviewItem}>
          <Text style={s.catLabel}>{r.title}</Text>
          <Text style={s.catSub}>
            Tried {r.attempts === 1 ? "once" : `${r.attempts} times`} · {r.error}
          </Text>
          <View style={s.reviewActions}>
            <Button
              title="Retry"
              icon="refresh-outline"
              onPress={() => retryReviewItem(r.id)}
              style={{ flex: 1 }}
            />
            <Button
              title="Stop retrying"
              icon="ban-outline"
              variant="outline"
              onPress={() =>
                confirmAction(
                  "Stop trying to upload this record? It stays on this device but won't be sent to the cloud unless it's edited again.",
                  () => {
                    stopRetryingReviewItem(r.id);
                  },
                  "Stop retrying",
                  "Stop retrying",
                )
              }
              style={{ flex: 1 }}
            />
          </View>
        </View>
      ))}
    </Card>
  );
}

const s = StyleSheet.create({
  headerBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.primarySoft,
  },
  connRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    flexWrap: "wrap",
  },
  dot: { width: 10, height: 10, borderRadius: 5 },
  connText: { fontSize: 15, fontWeight: "700", color: colors.text },
  connMuted: { fontSize: 14, color: colors.textMuted },
  accountRow: { flexDirection: "row", alignItems: "center", gap: spacing.md },
  errorCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    backgroundColor: "#ffe3e3",
  },
  notice: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: spacing.md,
    backgroundColor: colors.warningBg,
  },
  noticeTitle: { fontSize: 15, fontWeight: "700", color: colors.text },
  noticeText: { fontSize: 13, color: colors.textMuted, marginTop: 2 },
  catRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    paddingVertical: 14,
  },
  divider: { borderBottomWidth: 1, borderBottomColor: colors.border },
  catLabel: { fontSize: 16, fontWeight: "600", color: colors.text },
  catSub: { fontSize: 12, color: colors.textMuted, marginTop: 2 },
  review: { borderWidth: 1, borderColor: colors.border, borderRadius: radius.lg },
  reviewHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  reviewTitle: { fontSize: 17, fontWeight: "700", color: colors.text },
  reviewText: { fontSize: 13, color: colors.textMuted, marginTop: 4 },
  reviewItem: {
    borderTopWidth: 1,
    borderTopColor: colors.border,
    marginTop: spacing.md,
    paddingTop: spacing.md,
    gap: 2,
  },
  reviewActions: { flexDirection: "row", gap: spacing.sm, marginTop: spacing.sm },
});
