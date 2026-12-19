import React, { useCallback, useEffect, useState } from "react";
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
import type { AppUser } from "@/data/mockData";
import {
  SYNC_CATEGORIES,
  getOnlineOwnerId,
  useSyncState,
  refreshSyncState,
  syncNow,
  downloadAll,
  linkCloudAccount,
  signOut,
  retryReviewItem,
  stopRetryingReviewItem,
  formatSyncTime,
  listCloudShops,
  restoreFromCloud,
  type CloudShop,
  type CategoryState,
  type ReviewItem,
} from "@/lib/sync";

type IoniconName = React.ComponentProps<typeof Ionicons>["name"];

export default function SyncScreen() {
  const sync = useSyncState();
  const [busy, setBusy] = useState(false);
  // The shop's online owner (first to register) manages online backup and
  // can give others backup access. Those people can retry / stop retrying
  // held records and turn backup back on with the owner's password, but not
  // turn it off. Everyone else sees the status.
  const { isOnlineOwner, canManageBackup, refreshBackupAccess } = useAuth();

  // Re-check counts and connection whenever the screen is opened, then every
  // 15 seconds while it stays open. Backup access is re-checked on opening too,
  // so access given while someone is logged in shows without logging out.
  useFocusEffect(
    useCallback(() => {
      refreshBackupAccess();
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
          <Ionicons
            name="cloud-download-outline"
            size={22}
            color={colors.primary}
          />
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
              Your data is safe on this device. Add the Supabase keys to .env to
              switch on sync.
            </Text>
          </View>
        </Card>
      ) : canManageBackup ? (
        <AccountCard
          signedIn={sync.signedIn}
          account={sync.account}
          linkError={sync.linkError}
          isOwner={isOnlineOwner}
        />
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
              Only the shop's online owner, or people they give backup access,
              can manage online backup. The online owner is the person it runs
              under (the first to register on this device, if it isn't on yet).
              Sales made here still upload automatically while it's on.
            </Text>
          </View>
        </Card>
      )}

      {sync.configured && isOnlineOwner && <BackupAccessCard />}

      {sync.lastError && (
        <Card style={s.errorCard}>
          <Ionicons
            name="alert-circle-outline"
            size={20}
            color={colors.danger}
          />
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

      {sync.needsReview.length > 0 && (
        <NeedsReview items={sync.needsReview} canAct={canManageBackup} />
      )}

      {sync.configured && sync.signedIn && isOnlineOwner && (
        <RestoreCard
          pending={Object.values(sync.categories).reduce((n, c) => n + c.pending, 0)}
          disabled={busy || sync.syncing}
        />
      )}
    </Screen>
  );
}

// Wrong owner-password attempts on this form are saved (meta.getPasswordTries).
// After a few, each further try has to wait longer, so the owner's password
// can't simply be guessed by someone with backup access.
const FREE_TRIES = 3;
const lockSeconds = (failed: number) =>
  failed < FREE_TRIES ? 0 : Math.min(30 * 2 ** (failed - FREE_TRIES), 3600);

// Sign in to (or create) the online account the shop's data is stored under.
// Shown to the online owner and to people with backup access. It always uses
// the ONLINE OWNER's login, so backup can't be moved to anyone else's account
// from here; only the owner can turn it off.
function AccountCard({
  signedIn,
  account,
  linkError,
  isOwner,
}: {
  signedIn: boolean;
  account: string | null;
  linkError: string | null; // why the last attempt (e.g. right after login) failed
  isOwner: boolean;
}) {
  const { user } = useAuth();
  const [owner, setOwner] = useState<AppUser | null>(isOwner ? user : null);
  // "missing" = the online owner's login couldn't be found on this device.
  const [ownerState, setOwnerState] = useState<"loading" | "found" | "missing">(
    isOwner ? "found" : "loading",
  );
  useEffect(() => {
    if (isOwner) {
      setOwner(user);
      setOwnerState("found");
      return;
    }
    let live = true;
    getOnlineOwnerId()
      .then((id) => (id ? meta.getOwnerAccount(id) : null))
      .then((o) => {
        if (!live) return;
        setOwner(o);
        setOwnerState(o?.email ? "found" : "missing");
      })
      .catch((e) => {
        console.warn("Could not look up the online owner", e);
        if (live) setOwnerState("missing");
      });
    return () => {
      live = false;
    };
  }, [isOwner, user]);
  const email = owner?.email ?? "";
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (!email) {
      notify(
        "The shop owner's login couldn't be found on this device, so backup can't be turned on from here.",
        "Online backup",
      );
      return;
    }
    if (!password) {
      notify(
        isOwner ? "Enter your password." : "Enter the owner's password.",
        "Online backup",
      );
      return;
    }
    if (busy) return;
    setBusy(true);
    const tries = await meta.getPasswordTries().catch(() => ({ failed: 0, lockedUntil: 0 }));
    const wait = Math.ceil((tries.lockedUntil - Date.now()) / 1000);
    if (wait > 0) {
      setBusy(false);
      notify(
        `Too many wrong passwords. Try again in ${wait} seconds.`,
        "Online backup",
      );
      return;
    }
    const ok = await meta.authenticateOwner(email, password).catch(() => null);
    if (!ok || ok.id !== owner?.id) {
      const failed = tries.failed + 1;
      await meta
        .setPasswordTries({ failed, lockedUntil: Date.now() + lockSeconds(failed) * 1000 })
        .catch((e) => console.warn("Could not save the password attempt", e));
      setBusy(false);
      notify("That password is wrong.", "Online backup");
      return;
    }
    await meta.setPasswordTries({ failed: 0, lockedUntil: 0 }).catch(() => {});
    const res = await linkCloudAccount(email, password);
    setBusy(false);
    notify(res.ok ? res.message : res.error, "Online backup");
    if (res.ok) setPassword("");
  };

  if (signedIn) {
    return (
      <Card style={s.accountRow}>
        <Ionicons
          name="person-circle-outline"
          size={26}
          color={colors.primary}
        />
        <View style={{ flex: 1 }}>
          <Text style={s.catLabel}>Backed up under</Text>
          <Text style={s.catSub}>{account ?? "Signed in"}</Text>
        </View>
        {isOwner && (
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
        )}
      </Card>
    );
  }

  return (
    <Card>
      <Text style={s.noticeTitle}>Turn on online backup</Text>
      <Text style={[s.noticeText, { marginBottom: spacing.md }]}>
        {isOwner
          ? "Online backup uses your login. Enter the password you log in to this app with."
          : "Online backup uses the shop owner's login. Enter their password to turn it back on."}
      </Text>
      {linkError ? (
        <Text
          style={[
            s.noticeText,
            { color: colors.danger, marginBottom: spacing.md },
          ]}
        >
          Last attempt: {linkError}
        </Text>
      ) : null}
      {ownerState === "missing" ? (
        <Text style={[s.noticeText, { color: colors.danger }]}>
          The shop owner's login couldn't be found on this device. Ask the owner
          to log in once to turn backup back on.
        </Text>
      ) : (
        <Text style={s.catLabel}>{email}</Text>
      )}
      <TextField
        label={isOwner ? "Password" : "Owner's password"}
        icon="lock-closed-outline"
        placeholder={
          isOwner ? "Your login password" : "The owner's login password"
        }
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

// Online owner only: give other people who registered on this device backup
// access, or take it away.
// Bring a shop's online copy onto this phone: after clearing the app's data,
// reinstalling, or on a new phone. Owner only. Lists the owner's other online
// shops; picking one replaces this phone's shop data with it.
function RestoreCard({ pending, disabled }: { pending: number; disabled: boolean }) {
  const [shops, setShops] = useState<CloudShop[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [restoring, setRestoring] = useState<string | null>(null);

  const find = async () => {
    setLoading(true);
    const res = await listCloudShops();
    setLoading(false);
    if (!res.ok) {
      notify(res.error, "Restore from online backup");
      return;
    }
    setShops(res.shops);
  };

  const restore = (shop: CloudShop) => {
    const lost =
      pending > 0
        ? `\n\n${pending} change${pending === 1 ? "" : "s"} made on this phone ${pending === 1 ? "hasn't" : "haven't"} been backed up yet and will be lost.`
        : "";
    confirmAction(
      `Replace everything in this shop on this phone (products, stock, sales, customers, suppliers, orders) with the online copy of "${shop.name}"?${lost}\n\nThis can't be undone.`,
      async () => {
        setRestoring(shop.id);
        const res = await restoreFromCloud(shop);
        setRestoring(null);
        setShops(null);
        notify(
          res.ok
            ? `${res.message}\n\nStaff logins, company details and printer settings aren't kept online: set them up again under Users and Accounts Settings.`
            : res.error,
          "Restore from online backup",
        );
      },
      "Restore from online backup",
      "Replace",
    );
  };

  return (
    <Card>
      <View style={s.accountRow}>
        <Ionicons name="cloud-download-outline" size={24} color={colors.primary} />
        <View style={{ flex: 1 }}>
          <Text style={s.catLabel}>Restore from online backup</Text>
          <Text style={s.catSub}>
            After clearing the app's data or reinstalling, or on a new phone:
            bring your shop's data back from your online account.
          </Text>
        </View>
      </View>
      {shops === null ? (
        <Button
          title={loading ? "Looking…" : "Find my online shops"}
          icon="search-outline"
          variant="outline"
          onPress={find}
          disabled={loading || disabled || restoring !== null}
        />
      ) : shops.length === 0 ? (
        <Text style={s.noticeText}>
          No other online shops in this account. This phone already uses the
          only one.
        </Text>
      ) : (
        <View style={{ gap: spacing.sm, marginTop: spacing.sm }}>
          {shops.map((shop) => (
            <View key={shop.id} style={s.restoreRow}>
              <View style={{ flex: 1 }}>
                <Text style={s.catLabel}>{shop.name}</Text>
                <Text style={s.catSub}>
                  {shop.sales} sale{shop.sales === 1 ? "" : "s"} · online since{" "}
                  {shop.createdAt.slice(0, 10)}
                </Text>
              </View>
              <Button
                title={restoring === shop.id ? "Restoring…" : "Restore"}
                variant="outline"
                onPress={() => restore(shop)}
                disabled={disabled || restoring !== null}
              />
            </View>
          ))}
        </View>
      )}
    </Card>
  );
}

function BackupAccessCard() {
  const { user } = useAuth();
  const [people, setPeople] = useState<AppUser[]>([]);
  const [allowed, setAllowed] = useState<string[]>([]);

  const load = useCallback(async () => {
    const [all, ids] = await Promise.all([
      meta.listOwnerAccounts(),
      user ? meta.getBackupAccessIds(user.id) : Promise.resolve([] as string[]),
    ]);
    setPeople(all.filter((p) => p.id !== user?.id));
    setAllowed(ids);
  }, [user]);

  useEffect(() => {
    load().catch(console.error);
  }, [load]);

  if (people.length === 0) return null;

  const toggle = async (p: AppUser, allow: boolean) => {
    if (!user) return;
    // Saved against this owner: if the online owner ever changes, the list
    // doesn't carry over.
    await meta.setBackupAccess(user.id, p.id, allow);
    await load();
  };

  return (
    <Card>
      <Text style={s.noticeTitle}>Backup access</Text>
      <Text style={[s.noticeText, { marginBottom: spacing.sm }]}>
        People with access can retry or stop retrying records that failed to
        upload, and turn backup back on with your password. Only you can turn it
        off or change who has access.
      </Text>
      {people.map((p, idx) => {
        const has = allowed.includes(p.id);
        return (
          <View
            key={p.id}
            style={[s.catRow, idx < people.length - 1 && s.divider]}
          >
            <Ionicons
              name={has ? "shield-checkmark-outline" : "person-outline"}
              size={22}
              color={has ? colors.success : colors.textMuted}
            />
            <View style={{ flex: 1 }}>
              <Text style={s.catLabel}>{p.name}</Text>
              <Text style={s.catSub}>{p.email ?? ""}</Text>
            </View>
            <Button
              title={has ? "Remove" : "Give access"}
              variant={has ? "outline" : "primary"}
              onPress={() =>
                has
                  ? confirmAction(
                      `Take backup access away from ${p.name}?`,
                      () => {
                        void toggle(p, false);
                      },
                      "Remove access",
                      "Remove",
                    )
                  : void toggle(p, true)
              }
            />
          </View>
        );
      })}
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
    online === null
      ? colors.textMuted
      : online
        ? colors.success
        : colors.danger;
  return (
    <View style={s.connRow}>
      {online === null ? (
        <ActivityIndicator size="small" color={colors.textMuted} />
      ) : (
        <View style={[s.dot, { backgroundColor: dot }]} />
      )}
      <Text style={s.connText}>{label}</Text>
      <Text style={s.connMuted}>
        · Last synced {formatSyncTime(lastSyncedAt)}
      </Text>
    </View>
  );
}

const STATUS_LOOK: Record<
  CategoryState["status"],
  {
    icon: IoniconName;
    color: string;
    tone: "muted" | "success" | "danger" | "accent";
  }
> = {
  not_configured: {
    icon: "cloud-offline-outline",
    color: colors.textMuted,
    tone: "muted",
  },
  synced: {
    icon: "checkmark-circle-outline",
    color: colors.success,
    tone: "success",
  },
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
          {state.pending > 0
            ? ` · ${state.pending} change${state.pending === 1 ? "" : "s"} to upload`
            : ""}
        </Text>
      </View>
      <Badge text={badgeText(state)} tone={look.tone} />
    </View>
  );
}

// Everyone sees what failed and why; only the online owner can act on it.
function NeedsReview({
  items,
  canAct,
}: {
  items: ReviewItem[];
  canAct: boolean;
}) {
  return (
    <Card style={s.review}>
      <View style={s.reviewHead}>
        <Text style={s.reviewTitle}>Needs review</Text>
        <Badge text={String(items.length)} tone="danger" />
      </View>
      <Text style={s.reviewText}>
        {canAct
          ? "These records were kept safely on this device and need your decision."
          : "These records were kept safely on this device. The shop's online owner can retry them."}
      </Text>
      {items.map((r) => (
        <View key={r.id} style={s.reviewItem}>
          <Text style={s.catLabel}>{r.title}</Text>
          <Text style={s.catSub}>
            Tried {r.attempts === 1 ? "once" : `${r.attempts} times`} ·{" "}
            {r.error}
          </Text>
          {canAct && (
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
                    "Stop trying to upload this change? At the next sync this device takes the online copy of the record instead (if it was never uploaded, it stays here as it is).",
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
          )}
        </View>
      ))}
    </Card>
  );
}

const s = StyleSheet.create({
  restoreRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    padding: spacing.sm,
  },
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
  review: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.lg,
  },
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
  reviewActions: {
    flexDirection: "row",
    gap: spacing.sm,
    marginTop: spacing.sm,
  },
});
