import { useSyncExternalStore } from "react";
import { AppState, Platform } from "react-native";
import * as db from "@/db/db";
import type { CountableTable } from "@/db/db";
import type { SyncTable } from "@/db/syncSchema";
import { emptyForCloudRestore } from "@/db/syncSchema";
import * as meta from "@/db/meta";
import { getDeviceId } from "@/lib/device";
import {
  getSupabase,
  hasSupabaseKeys,
  SUPABASE_URL,
  SUPABASE_ANON_KEY,
} from "@/lib/supabase";
import {
  pushChanges,
  pullChanges,
  listHeld,
  retryHeld,
  dropHeld,
  relinkToCloud,
  resyncAfterRestore,
  RemoteError,
  type Remote,
  type Db,
  type RemoteRow,
} from "@/lib/syncEngine";

// Cloud sync state + actions, shared by the dashboard Sync button and the Sync
// Data screen. The phone's SQLite stays the main copy: changes are queued by
// triggers (src/db/syncSchema.ts) and pushed/pulled by src/lib/syncEngine.ts
// to the Supabase tables in supabase/schema.sql.

export { hasSupabaseKeys };

export type SyncCategoryKey =
  | "products"
  | "sales"
  | "customers"
  | "suppliers"
  | "purchaseOrders"
  | "grvs"
  | "stockAdjustments";

export type SyncCategory = {
  key: SyncCategoryKey;
  label: string;
  // The first table is the one whose rows are counted for the screen.
  tables: readonly CountableTable[];
};

export const SYNC_CATEGORIES: readonly SyncCategory[] = [
  {
    key: "products",
    label: "Products & categories",
    tables: ["products", "categories"],
  },
  { key: "sales", label: "Sales", tables: ["sales", "sale_items"] },
  { key: "customers", label: "Customers", tables: ["customers"] },
  { key: "suppliers", label: "Suppliers", tables: ["suppliers"] },
  {
    key: "purchaseOrders",
    label: "Purchase orders",
    tables: ["purchase_orders", "purchase_order_item"],
  },
  {
    key: "grvs",
    label: "Goods received (GRVs)",
    tables: ["g_r_v_s", "stocks"],
  },
  {
    key: "stockAdjustments",
    label: "Stock adjustments",
    tables: ["stock_adjustments"],
  },
];

const TABLE_LABEL: Record<SyncTable, string> = {
  categories: "Category",
  products: "Product",
  customers: "Customer",
  suppliers: "Supplier",
  purchase_orders: "Purchase order",
  purchase_order_item: "Purchase order line",
  g_r_v_s: "GRV",
  stocks: "GRV line",
  sales: "Sale",
  sale_items: "Sale line",
  stock_adjustments: "Stock adjustment",
};

const categoryOf = (t: string): SyncCategoryKey =>
  SYNC_CATEGORIES.find((c) => (c.tables as readonly string[]).includes(t))
    ?.key ?? "products";

export type CategoryStatus =
  | "not_configured"
  | "synced"
  | "pending"
  | "syncing"
  | "error";

export type CategoryState = {
  status: CategoryStatus;
  records: number; // rows on this device
  pending: number; // changes not yet uploaded
};

// A record the cloud rejected repeatedly. It stays on the device until an
// admin retries it or stops retrying.
export type ReviewItem = {
  id: string;
  category: SyncCategoryKey;
  title: string;
  attempts: number;
  error: string;
};

export type SyncState = {
  connected: boolean; // Supabase URL + key are set
  configured: boolean; // connected AND the sync engine is switched on
  signedIn: boolean; // logged in to the online account
  account: string | null; // the signed-in email
  online: boolean | null; // null while the first check runs
  syncing: boolean;
  lastSyncedAt: string | null; // ISO time of this shop's last successful sync
  lastError: string | null;
  // Why turning on online backup last failed (null = it worked, or not tried).
  linkError: string | null;
  categories: Record<SyncCategoryKey, CategoryState>;
  needsReview: ReviewItem[];
};

const SYNC_ENGINE_READY = true;

export const isSyncConfigured = (): boolean =>
  hasSupabaseKeys() && SYNC_ENGINE_READY;

const emptyCategories = () =>
  Object.fromEntries(
    SYNC_CATEGORIES.map((c) => [
      c.key,
      { status: "not_configured" as CategoryStatus, records: 0, pending: 0 },
    ]),
  ) as Record<SyncCategoryKey, CategoryState>;

let state: SyncState = {
  connected: hasSupabaseKeys(),
  configured: isSyncConfigured(),
  signedIn: false,
  account: null,
  online: null,
  syncing: false,
  lastSyncedAt: null,
  lastError: null,
  linkError: null,
  categories: emptyCategories(),
  needsReview: [],
};

const listeners = new Set<() => void>();

function setState(patch: Partial<SyncState>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSyncState(): SyncState {
  return useSyncExternalStore(
    subscribe,
    () => state,
    () => state,
  );
}

// Screens holding data in memory (DataContext) reload when a sync downloads
// changes from other devices.
const remoteChangeListeners = new Set<() => void>();
export function onRemoteChanges(fn: () => void): () => void {
  remoteChangeListeners.add(fn);
  return () => {
    remoteChangeListeners.delete(fn);
  };
}

// ---------------------------------------------------------------- connection

// Is there a working internet connection? On native we make a tiny request
// (to Supabase once it's configured, otherwise a public "no content" URL),
// because being on Wi-Fi doesn't mean the internet is reachable.
export async function checkOnline(): Promise<boolean> {
  if (Platform.OS === "web") {
    return typeof navigator === "undefined" ? true : navigator.onLine;
  }
  const url = hasSupabaseKeys()
    ? `${SUPABASE_URL}/auth/v1/health`
    : "https://clients3.google.com/generate_204";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    await fetch(url, {
      method: "GET",
      signal: controller.signal,
      headers: hasSupabaseKeys() ? { apikey: SUPABASE_ANON_KEY } : undefined,
    });
    return true; // any HTTP response means we reached the internet
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function readSession(): Promise<{
  signedIn: boolean;
  account: string | null;
}> {
  if (!hasSupabaseKeys()) return { signedIn: false, account: null };
  try {
    const { data } = await getSupabase().auth.getSession();
    return {
      signedIn: !!data.session,
      account: data.session?.user.email ?? null,
    };
  } catch {
    return { signedIn: false, account: null };
  }
}

// ---------------------------------------------------------------- owner

// The shop's online owner: the one owner login that manages online backup
// (the shop's data in Supabase belongs to their online account). It is
// whoever online backup is signed in as on this device, remembered once seen.
// Until backup has been turned on, it's the first person who registered; that
// isn't remembered, so a session that couldn't be read (offline with an
// expired login, say) never fixes the wrong person for good.
export async function getOnlineOwnerId(): Promise<string | null> {
  const saved = (await meta.getMetaSettings())[meta.ONLINE_OWNER_KEY];
  if (saved && (await meta.isActiveOwnerId(saved))) return saved;
  const session = await readSession();
  const linked = session.account
    ? await meta.ownerIdByEmail(session.account)
    : null;
  if (linked) {
    await meta.setMetaSetting(meta.ONLINE_OWNER_KEY, linked);
    return linked;
  }
  return meta.primaryOwnerId();
}

// ---------------------------------------------------------------- refresh

// Re-read record counts, queued changes and review items for the active shop,
// the login, the last sync time and the connection status.
export async function refreshSyncState(): Promise<void> {
  const configured = isSyncConfigured();
  const file = db.getActiveDbFile();
  const conn = await db.getActiveDb().catch(() => null);
  // If .env now points at a different Supabase project, re-queue this shop's
  // data first so it shows as waiting to upload, not "Synced". Skipped while
  // a shop switch or restore is changing the files.
  if (
    conn &&
    hasSupabaseKeys() &&
    paused === 0 &&
    db.getActiveDbFile() === file
  ) {
    await relinkToCloud(conn, SUPABASE_URL, (fn) =>
      db.withSyncWriteTxn(fn, file),
    ).catch((e) => console.warn("Sync: could not relink to project", e));
  }
  const [counts, outbox, held, ctl, session, online] = await Promise.all([
    db
      .countRows(SYNC_CATEGORIES.map((c) => c.tables[0]))
      .catch(() => ({}) as Partial<Record<CountableTable, number>>),
    db.getSyncOutboxCounts().catch(() => null),
    conn ? listHeld(conn).catch(() => []) : Promise.resolve([]),
    conn
      ? conn
          .getFirstAsync<{
            last_synced_at: string | null;
          }>("SELECT last_synced_at FROM sync_control WHERE id = 1")
          .catch(() => null)
      : Promise.resolve(null),
    readSession(),
    checkOnline(),
  ]);

  const categories = { ...state.categories };
  for (const c of SYNC_CATEGORIES) {
    const pending = outbox
      ? c.tables.reduce((sum, t) => sum + outbox[t].pending, 0)
      : categories[c.key].pending;
    const heldHere = outbox
      ? c.tables.reduce((sum, t) => sum + outbox[t].held, 0)
      : 0;
    categories[c.key] = {
      records: counts[c.tables[0]] ?? 0,
      pending,
      status:
        !configured || !session.signedIn
          ? "not_configured"
          : state.syncing && pending > 0
            ? "syncing"
            : heldHere > 0
              ? "error"
              : pending > 0
                ? "pending"
                : "synced",
    };
  }

  setState({
    connected: hasSupabaseKeys(),
    configured,
    signedIn: session.signedIn,
    account: session.account,
    online,
    categories,
    lastSyncedAt: ctl?.last_synced_at ?? null,
    needsReview: held.map((h) => ({
      id: String(h.id),
      category: categoryOf(h.table_name),
      title: `${TABLE_LABEL[h.table_name as SyncTable] ?? h.table_name} ${h.row_sync_id.slice(0, 8)}`,
      attempts: h.attempts,
      error: h.last_error ?? "Rejected by the server",
    })),
  });
}

// ---------------------------------------------------------------- account

export type SyncResult =
  | { ok: true; message: string }
  | { ok: false; error: string };

// The online account is the shop owner's admin login: same email, same
// password. Called quietly after the owner logs in or registers (see
// AuthContext), and from the Sync screen if that didn't work (e.g. offline).
// Signs in, or creates the account the first time. Leaves a different
// account that's already signed in on this device alone. The outcome is kept
// in the sync state (linkError), so a quiet failure after login shows on the
// owner's Sync screen.
export async function linkCloudAccount(
  email: string,
  password: string,
): Promise<SyncResult> {
  const res = await linkCloudAccountNow(email, password);
  setState({ linkError: res.ok ? null : res.error });
  return res;
}

async function linkCloudAccountNow(
  email: string,
  password: string,
): Promise<SyncResult> {
  if (!hasSupabaseKeys()) {
    return {
      ok: false,
      error: "Online backup isn't available on this version.",
    };
  }
  const address = email.trim().toLowerCase();
  try {
    const auth = getSupabase().auth;
    const { data: current } = await auth.getSession();
    const signedInAs = current.session?.user.email?.toLowerCase() ?? null;
    if (signedInAs === address) {
      return { ok: true, message: "Online backup is on." };
    }
    if (signedInAs) {
      // Left behind by a login that's no longer an owner here (the old demo
      // account, or a removed owner): sign it out and link this owner. If the
      // shop's online copy belongs to that old account, the next sync says so
      // on the Sync screen.
      if (!(await meta.ownerIdByEmail(signedInAs))) {
        await pauseSync(() => auth.signOut());
      } else {
        return {
          ok: false,
          error: `This device is already backing up under ${signedInAs}.`,
        };
      }
    }

    const signedIn = await auth.signInWithPassword({
      email: address,
      password,
    });
    if (!signedIn.error) {
      await refreshSyncState();
      return { ok: true, message: "Online backup is on." };
    }
    // "Invalid login credentials" means no such account OR a wrong password.
    // Try creating it; if it already exists, the password is what's wrong.
    if (!/invalid login credentials/i.test(signedIn.error.message)) {
      return { ok: false, error: friendly(signedIn.error) };
    }
    const created = await auth.signUp({ email: address, password });
    if (created.error) {
      return {
        ok: false,
        error: /already registered/i.test(created.error.message)
          ? "An online backup account already exists for this email with a different password. Enter the password you used when you first set it up."
          : friendly(created.error),
      };
    }
    await refreshSyncState();
    if (!created.data.session) {
      // The Supabase project still has "Confirm email" switched on.
      return {
        ok: false,
        error:
          "Account created, but it must be confirmed from the email we sent before backup can start.",
      };
    }
    return { ok: true, message: "Online backup is on." };
  } catch (e) {
    return { ok: false, error: friendly(e) };
  }
}

// Waits for a running sync first, so it never finishes half under one account.
export async function signOut(): Promise<void> {
  try {
    await pauseSync(() => getSupabase().auth.signOut());
  } finally {
    await refreshSyncState();
  }
}

// ---------------------------------------------------------------- sync

function friendly(e: unknown): string {
  const msg = (e as Error)?.message ?? String(e);
  if (/network request failed|failed to fetch|aborted/i.test(msg)) {
    return "Couldn't reach the server. Check the internet connection and try again.";
  }
  if (/row-level security/i.test(msg)) {
    return "This shop is already backed up under a different owner account. Log in as the owner who first backed it up.";
  }
  if (/rate limit/i.test(msg)) {
    return "Too many attempts in a short time. Wait a while, then try again.";
  }
  if (/email not confirmed/i.test(msg)) {
    return "This online backup account was never confirmed. Ask your supplier to reset it.";
  }
  if (/relation .* does not exist|could not find the table/i.test(msg)) {
    return "The online database isn't set up yet. Run supabase/schema.sql in the Supabase SQL Editor.";
  }
  if (
    /could not find the .* (column|function)|function .* does not exist/i.test(
      msg,
    )
  ) {
    return "The online database is out of date for this version of the app. Run the latest supabase/schema.sql in the Supabase SQL Editor.";
  }
  return msg;
}

// Postgres errors in classes 22 (bad data) and 23 (constraint) mean "this
// record is bad". Anything else (network, login, permissions, server) affects
// every record, so the sync stops and is tried again later.
function toRemoteError(error: { message: string; code?: string }): RemoteError {
  const code = error.code ?? "";
  const recordProblem = code.startsWith("22") || code.startsWith("23");
  return new RemoteError(friendly(error), !recordProblem);
}

// Bookkeeping columns every cloud table has on top of the till's own columns
// (supabase/schema.sql). Kept out of a downloaded row's data.
const CLOUD_META = new Set([
  "sync_id",
  "shop_id",
  "deleted",
  "device_id",
  "change_seq",
  "change_txid",
  "server_updated_at",
]);

function toRemoteRow(
  table: SyncTable,
  row: Record<string, unknown>,
): RemoteRow {
  const values: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (!CLOUD_META.has(k)) values[k] = v;
  }
  return {
    table_name: table,
    sync_id: String(row.sync_id),
    data: values,
    deleted: row.deleted === true,
    change_txid: Number(row.change_txid ?? 0),
    change_seq: Number(row.change_seq ?? 0),
  };
}

// The cloud tables, one per synced SQLite table (see syncEngine.ts).
function supabaseRemote(shopId: string, deviceId: string): Remote {
  const sb = getSupabase();
  const stockCall = async (key: string, rows: unknown[], set: boolean) => {
    const { data, error } = await sb.rpc("sync_stock", {
      p_shop: shopId,
      p_counter: key,
      p_rows: rows,
      p_set: set,
    });
    if (error) throw toRemoteError(error);
    return ((data ?? []) as unknown[]).map(String);
  };
  return {
    async upsert(table, rows) {
      const { error } = await sb.from(table).upsert(
        rows.map((r) => ({
          ...r.data,
          sync_id: r.sync_id,
          shop_id: shopId,
          deleted: false,
          device_id: deviceId,
        })),
        { onConflict: "sync_id" },
      );
      if (error) throw toRemoteError(error);
    },
    async markDeleted(table, syncIds) {
      const { error } = await sb
        .from(table)
        .update({ deleted: true, device_id: deviceId })
        .eq("shop_id", shopId)
        .in("sync_id", syncIds);
      if (error) throw toRemoteError(error);
    },
    async fetchSince(table, after, limit, includeOwn) {
      // sync_fetch (supabase/schema.sql) only returns rows whose transaction
      // can no longer be overtaken by one still running, so none is skipped.
      const { data, error } = await sb.rpc("sync_fetch", {
        p_table: table,
        p_shop: shopId,
        p_after_txid: after.txid,
        p_after_seq: after.seq,
        // Changes by other tills (or made directly online), not our own.
        p_skip_device: includeOwn ? null : deviceId,
        p_limit: limit,
      });
      if (error) throw toRemoteError(error);
      return ((data ?? []) as Record<string, unknown>[]).map((row) =>
        toRemoteRow(table, row),
      );
    },
    async fetchRows(table, syncIds) {
      const { data, error } = await sb
        .from(table)
        .select("*")
        .eq("shop_id", shopId)
        .in("sync_id", syncIds);
      if (error) throw toRemoteError(error);
      return ((data ?? []) as Record<string, unknown>[]).map((row) =>
        toRemoteRow(table, row),
      );
    },
    addStock: (key, moves) => stockCall(key, moves, false),
    setStock: (key, rows) => stockCall(key, rows, true),
  };
}

let running: Promise<SyncResult> | null = null;
let paused = 0;

// Run `fn` with sync held off: waits for a running sync to finish and starts
// no new one until `fn` is done. Used around anything that changes which
// shop, file or account a sync would work on (switching shop, restoring a
// backup, signing out), so data can never end up in the wrong shop.
export async function pauseSync<T>(fn: () => Promise<T>): Promise<T> {
  paused++;
  try {
    if (running) await running.catch(() => {});
    return await fn();
  } finally {
    paused--;
  }
}

// Download other devices' changes, then upload this shop's queued changes.
// Calls made while a sync is running share its result.
export function syncNow(): Promise<SyncResult> {
  if (paused > 0 && !running) {
    return Promise.resolve({
      ok: false,
      error: "Sync is paused for a moment. Try again.",
    });
  }
  if (!running) {
    running = runSync().finally(() => {
      running = null;
    });
  }
  return running;
}

async function runSync(): Promise<SyncResult> {
  if (!isSyncConfigured()) {
    return {
      ok: false,
      error:
        "Cloud sync isn't connected yet. Your data is safe on this device.",
    };
  }
  const online = await checkOnline();
  setState({ online });
  if (!online) {
    return {
      ok: false,
      error:
        "You're offline. Changes are kept on this device and will sync when you're back online.",
    };
  }
  const session = await readSession();
  if (!session.signedIn) {
    return { ok: false, error: "Sign in to your online account first." };
  }

  setState({ syncing: true, lastError: null });
  await refreshSyncState(); // show "Syncing…" on categories with changes
  try {
    // Pin this sync to one shop: its file, its connection and its online id
    // must all belong to the same shop, and every write goes to that file even
    // if the user switches shop while the sync is running.
    const file = db.getActiveDbFile();
    const activeId = await meta.getActiveShopId();
    const shop = activeId ? await meta.getShop(activeId) : null;
    if (!shop?.syncId) throw new Error("No active shop to sync.");
    const conn = await db.getActiveDb();
    if ((shop.dbFile || file) !== file || db.getActiveDbFile() !== file) {
      throw new Error("The shop changed while syncing. Try again.");
    }
    const writeTxn = (fn: (txn: Db) => Promise<void>) =>
      db.withSyncWriteTxn(fn, file);

    const sb = getSupabase();
    const { error: shopError } = await sb
      .from("shops")
      .upsert({ id: shop.syncId, name: shop.name }, { onConflict: "id" });
    if (shopError) throw toRemoteError(shopError);

    // Moving to another project uploads everything again, which also covers
    // a backup restored meanwhile.
    const relinked = await relinkToCloud(conn, SUPABASE_URL, writeTxn);
    const ctl = await conn.getFirstAsync<{ restore_pending: number }>(
      "SELECT restore_pending FROM sync_control WHERE id = 1",
    );
    const remote = supabaseRemote(shop.syncId, await getDeviceId());
    // Download first: rows with local changes not yet uploaded are left alone,
    // then the upload overwrites the cloud copy, so the last device to sync
    // wins and every device ends up with the same version. (Uploading first
    // could pull another device's OLDER edit over this device's newer one.)
    // After a backup was restored, the download is the whole shop.
    const pull =
      !relinked && ctl?.restore_pending
        ? await resyncAfterRestore(conn, remote, writeTxn)
        : await pullChanges(conn, remote, writeTxn);
    const push = await pushChanges(conn, remote);

    await conn.runAsync(
      "UPDATE sync_control SET last_synced_at = ? WHERE id = 1",
      new Date().toISOString(),
    );
    if (pull.applied > 0) remoteChangeListeners.forEach((fn) => fn());

    const parts = [
      `${push.pushed} change${push.pushed === 1 ? "" : "s"} uploaded`,
      `${pull.applied} downloaded`,
    ];
    if (push.failed > 0)
      parts.push(`${push.failed} rejected (see Needs review)`);
    if (pull.waiting > 0)
      parts.push(`${pull.waiting} waiting for related records`);
    return { ok: true, message: parts.join(" · ") };
  } catch (e) {
    const error = e instanceof RemoteError ? e.message : friendly(e);
    setState({ lastError: error });
    return { ok: false, error };
  } finally {
    setState({ syncing: false });
    await refreshSyncState();
  }
}

// Same as syncNow: downloads everything other devices changed since the last
// sync (a fresh device downloads the shop's whole history).
export function downloadAll(): Promise<SyncResult> {
  return syncNow();
}

// ---------------------------------------------------------------- restore

// A shop in the signed-in owner's online account.
export type CloudShop = {
  id: string;
  name: string;
  createdAt: string;
  sales: number; // sales recorded in it, to tell shops apart
};

// Check we can reach the owner's online account; an error message if not.
async function cloudReady(): Promise<string | null> {
  if (!isSyncConfigured()) return "Online backup isn't set up in this app.";
  const online = await checkOnline();
  setState({ online });
  if (!online) return "You're offline. Connect to the internet and try again.";
  const session = await readSession();
  if (!session.signedIn) {
    return "Online backup isn't on for this phone. Sign in as the owner (with the same email and password as before), then try again.";
  }
  return null;
}

// The owner's online shops other than the one this phone uses now: the ones
// "Restore from online backup" can bring onto this phone.
export async function listCloudShops(): Promise<
  { ok: true; shops: CloudShop[] } | { ok: false; error: string }
> {
  const notReady = await cloudReady();
  if (notReady) return { ok: false, error: notReady };
  try {
    const activeId = await meta.getActiveShopId();
    const current = activeId ? (await meta.getShop(activeId))?.syncId : null;
    const sb = getSupabase();
    // Row Level Security: only the shops this account owns come back.
    const { data, error } = await sb
      .from("shops")
      .select("id, name, created_at")
      .order("created_at", { ascending: true });
    if (error) throw toRemoteError(error);
    const shops: CloudShop[] = [];
    for (const s of (data ?? []) as {
      id: string;
      name: string;
      created_at: string;
    }[]) {
      if (s.id === current) continue;
      const { count, error: countError } = await sb
        .from("sales")
        .select("sync_id", { count: "exact", head: true })
        .eq("shop_id", s.id)
        .eq("deleted", false);
      if (countError) throw toRemoteError(countError);
      shops.push({
        id: s.id,
        name: s.name,
        createdAt: s.created_at,
        sales: count ?? 0,
      });
    }
    return { ok: true, shops };
  } catch (e) {
    return {
      ok: false,
      error: e instanceof RemoteError ? e.message : friendly(e),
    };
  }
}

// Replace this phone's shop data with an online shop's copy: after clearing
// the app's data, reinstalling, or on a new phone. This phone's current shop
// data is emptied (nothing of it is uploaded), the shop is switched to the
// online shop, and a sync downloads all of it. If the download is cut short,
// the next sync carries on where it stopped.
export async function restoreFromCloud(shop: CloudShop): Promise<SyncResult> {
  const notReady = await cloudReady();
  if (notReady) return { ok: false, error: notReady };
  try {
    await pauseSync(async () => {
      // Still this account's (and still there)?
      const { data, error } = await getSupabase()
        .from("shops")
        .select("id")
        .eq("id", shop.id)
        .maybeSingle();
      if (error) throw toRemoteError(error);
      if (!data)
        throw new Error("That online shop couldn't be found in your account.");

      const file = db.getActiveDbFile();
      const activeId = await meta.getActiveShopId();
      const local = activeId ? await meta.getShop(activeId) : null;
      if (!activeId || !local)
        throw new Error("No shop is open on this phone.");
      if ((local.dbFile || file) !== file)
        throw new Error("The shop changed. Try again.");
      // Refuse before emptying anything: once emptied, unsynced changes in
      // this shop's outbox are gone.
      await meta.assertCloudIdFree(activeId, shop.id);
      // Empty first, then switch: if switching fails, the next sync just
      // fills the empty shop from its previous online copy again. (The other
      // way round could upload this phone's data into the restored shop.)
      await db.withSyncWriteTxn((txn) => emptyForCloudRestore(txn), file);
      await meta.setShopCloudId(activeId, shop.id, shop.name);
    });
  } catch (e) {
    const error = e instanceof RemoteError ? e.message : friendly(e);
    return { ok: false, error: `Couldn't restore: ${error}` };
  }
  remoteChangeListeners.forEach((fn) => fn()); // screens show the emptied shop
  const res = await syncNow();
  return res.ok
    ? {
        ok: true,
        message: `${shop.name} has been restored onto this phone. ${res.message}`,
      }
    : {
        ok: false,
        error: `The download didn't finish (${res.error}). It carries on by itself next time this phone syncs.`,
      };
}

// ---------------------------------------------------------------- automatic

// Sync on its own while the app is open, so nobody has to press "Sync now":
//   • every few seconds, if changes are waiting to upload — so offline sales
//     go up within seconds of the internet coming back;
//   • shortly after each sale (kickSync);
//   • when the app comes back to the front;
//   • every couple of minutes anyway, to download other tills' changes.
// Silent: results show on the Sync screen and dashboard, never as pop-ups.
const AUTO_CHECK_MS = 10_000;
const AUTO_PULL_MS = 2 * 60_000;
const AUTO_BACKOFF_MS = 60_000; // after a server error (not just being offline)

let autoUsers = 0;
let autoChecking = false;
let lastAutoAttempt = 0;
let lastAutoServerError = false;
let kickTimer: ReturnType<typeof setTimeout> | null = null;

async function autoSync(force: boolean): Promise<void> {
  if (autoChecking || running || paused > 0 || !isSyncConfigured()) return;
  autoChecking = true;
  try {
    const now = Date.now();
    if (
      !force &&
      lastAutoServerError &&
      now - lastAutoAttempt < AUTO_BACKOFF_MS
    )
      return;
    if (!(await readSession()).signedIn) return;
    const outbox = await db.getSyncOutboxCounts().catch(() => null);
    const waiting = outbox
      ? Object.values(outbox).reduce((n, c) => n + c.pending, 0)
      : 0;
    if (!force && waiting === 0 && now - lastAutoAttempt < AUTO_PULL_MS) return;

    lastAutoAttempt = now;
    const res = await syncNow();
    // Being offline is retried on the next check; a server-side failure waits
    // a minute so a broken connection isn't hammered every few seconds.
    lastAutoServerError = !res.ok && state.online !== false;
  } catch (e) {
    console.warn("Auto sync failed", e);
  } finally {
    autoChecking = false;
  }
}

// Start automatic sync; returns a function that stops it. Safe to call from
// more than one place — it runs once however many callers there are.
export function startAutoSync(): () => void {
  autoUsers++;
  if (autoUsers > 1) return stopOne;

  const interval = setInterval(() => void autoSync(false), AUTO_CHECK_MS);
  const appState = AppState.addEventListener("change", (s) => {
    if (s === "active") void autoSync(true);
  });
  const first = setTimeout(() => void autoSync(true), 3000);
  stopAll = () => {
    clearInterval(interval);
    clearTimeout(first);
    appState.remove();
    if (kickTimer) clearTimeout(kickTimer);
    kickTimer = null;
  };
  return stopOne;
}

let stopAll: (() => void) | null = null;
function stopOne() {
  autoUsers = Math.max(0, autoUsers - 1);
  if (autoUsers === 0 && stopAll) {
    stopAll();
    stopAll = null;
  }
}

// Ask for a sync soon (e.g. right after a sale). Several calls close together
// lead to one sync.
export function kickSync(): void {
  if (autoUsers === 0) return;
  if (kickTimer) clearTimeout(kickTimer);
  kickTimer = setTimeout(() => {
    kickTimer = null;
    void autoSync(true);
  }, 1500);
}

// ---------------------------------------------------------------- review

export async function retryReviewItem(id: string): Promise<void> {
  await retryHeld(await db.getActiveDb(), Number(id));
  await refreshSyncState();
}

export async function stopRetryingReviewItem(id: string): Promise<void> {
  await dropHeld(await db.getActiveDb(), Number(id));
  await refreshSyncState();
}

// "Just now", "5 min ago", "3 h ago", or a date.
export function formatSyncTime(iso: string | null): string {
  if (!iso) return "Never";
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return "Never";
  const mins = Math.round((Date.now() - t) / 60000);
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  return new Date(iso).toLocaleDateString();
}
