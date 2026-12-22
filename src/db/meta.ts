import * as SQLite from "expo-sqlite";
import { hashPassword, verifyPassword } from "@/lib/hash";
import { localDay } from "@/lib/dates";
import type { AppUser } from "@/data/mockData";
import { UUID_SQL } from "@/db/syncSchema";

// Global "meta" store, shared by every shop on the device. Multi-shop support
// keeps all domain data (products, sales, staff, …) in a SEPARATE SQLite file
// per shop (see src/db/db.ts). This meta database is the one thing that spans
// all shops:
//   • `shops`         — the registry of shops and which file backs each one.
//   • `owners`        — the global admin account(s). One owner signs in once and
//                       can switch between shops, even though each shop has its
//                       own (per-shop) managers and cashiers.
//   • `meta_settings` — device-level key/value settings: the active shop id, the
//                       licence token, and the display currency. These must NOT
//                       live in a per-shop file or switching shops would lose
//                       them.

const LEGACY_DB = "electronpos.db"; // the single-shop file used before multi-shop

let metaPromise: Promise<SQLite.SQLiteDatabase> | null = null;
function openMeta() {
  if (!metaPromise) metaPromise = SQLite.openDatabaseAsync("pos_meta.db");
  return metaPromise;
}

// Close the meta connection so its file can be overwritten (used by restore).
// The next call to openMeta() reopens it.
export async function closeMeta(): Promise<void> {
  if (!metaPromise) return;
  try {
    const db = await metaPromise;
    await db.closeAsync();
  } catch {
    /* already closed */
  }
  metaPromise = null;
}

const today = () => localDay(); // the phone's own date, not UTC's

const normEmail = (email?: string | null): string | null => {
  const v = (email ?? "").trim().toLowerCase();
  return v ? v : null;
};
const normPhone = (phone?: string | null): string | null => {
  const v = (phone ?? "").trim();
  return v ? v : null;
};

export type Shop = {
  id: string;
  name: string;
  address: string;
  phone: string;
  dbFile: string;
  isDefault: boolean;
  createdAt: string;
  syncId: string | null; // the shop's id in the cloud
};

const mapShop = (r: any): Shop => ({
  id: String(r.id),
  name: r.name,
  address: r.address ?? "",
  phone: r.phone ?? "",
  dbFile: r.db_file,
  isDefault: !!r.is_default,
  createdAt: r.created_at,
  syncId: r.sync_id ?? null,
});

// ---- Initialisation + migration ----

export async function initMeta(): Promise<void> {
  const db = await openMeta();
  await db.execAsync(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS shops (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      address TEXT NOT NULL DEFAULT '',
      phone TEXT NOT NULL DEFAULT '',
      db_file TEXT NOT NULL,
      is_default INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS owners (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT,
      phone TEXT,
      password TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT,
      updated_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_owners_email ON owners(email) WHERE email IS NOT NULL;
    CREATE TABLE IF NOT EXISTS meta_settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );
  `);
  await migrateFromLegacy(db);
  await retireDemoOwner(db);
  await ensureShopSyncIds(db);
}

// Every shop gets a UUID that identifies it in the cloud (its integer id is
// only unique on this device). Rows uploaded from a shop's file are tagged with
// it.
async function ensureShopSyncIds(db: SQLite.SQLiteDatabase): Promise<void> {
  const cols = await db.getAllAsync<{ name: string }>(
    "PRAGMA table_info(shops)",
  );
  if (!cols.some((c) => c.name === "sync_id")) {
    await db.execAsync("ALTER TABLE shops ADD COLUMN sync_id TEXT");
  }
  await db.execAsync(`
    UPDATE shops SET sync_id = ${UUID_SQL} WHERE sync_id IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_shops_sync_id ON shops(sync_id);
  `);
}

// First run of the multi-shop build: register the existing single-shop database
// as "Main Shop", lift its admin accounts up to global owners, and move the
// device-level settings (licence, currency) into the meta store. Runs once —
// guarded by the shops table being empty.
async function migrateFromLegacy(db: SQLite.SQLiteDatabase): Promise<void> {
  const row = await db.getFirstAsync<{ c: number }>(
    "SELECT COUNT(*) AS c FROM shops",
  );
  if ((row?.c ?? 0) > 0) return;

  const res = await db.runAsync(
    "INSERT INTO shops (name, address, phone, db_file, is_default, created_at) VALUES (?, ?, ?, ?, 1, ?)",
    "Main Shop",
    "",
    "",
    LEGACY_DB,
    today(),
  );
  const shopId = res.lastInsertRowId;
  await setMetaSetting("active_shop_id", String(shopId));

  // Pull owners + settings out of the legacy file if it already has data.
  try {
    const legacy = await SQLite.openDatabaseAsync(LEGACY_DB);
    try {
      const admins = await legacy.getAllAsync<any>(
        "SELECT name, email, phone, password FROM users WHERE role = 'admin'",
      );
      for (const a of admins) {
        try {
          await db.runAsync(
            `INSERT INTO owners (name, email, phone, password, active, created_at, updated_at)
                         VALUES (?, ?, ?, ?, 1, ?, ?)`,
            a.name,
            normEmail(a.email),
            normPhone(a.phone),
            a.password,
            today(),
            today(),
          );
        } catch {
          /* duplicate email — ignore */
        }
      }
      // Owners are global now; drop the admin logins from the shop file so
      // they aren't shown as (unusable) shop staff.
      await legacy.execAsync("DELETE FROM users WHERE role = 'admin'");
    } catch {
      /* no users table yet (fresh install) */
    }
    try {
      const settings = await legacy.getAllAsync<{ key: string; value: string }>(
        "SELECT key, value FROM app_settings",
      );
      for (const st of settings) await setMetaSetting(st.key, st.value);
    } catch {
      /* no app_settings yet */
    }
  } catch {
    /* legacy file unavailable — nothing to migrate */
  }
}

// Older versions created a demo owner on every device, with a password anyone
// could look up. New devices start with no owner: people register themselves
// (app/signup.tsx). On a device that still has the demo account, it keeps
// working until a real owner exists, then it's switched off. One the owner has
// given a new password counts as a real owner.
const DEMO_OWNER_EMAIL = "admin@electronpos.co.zw";
const DEMO_OWNER_PASSWORD = "admin123";

async function isDemoOwner(row: { email: string | null; password: string }) {
  return (
    row.email === DEMO_OWNER_EMAIL &&
    (await verifyPassword(DEMO_OWNER_PASSWORD, row.password))
  );
}

// The first real owner registered on this device (lowest id), or null.
async function firstRealOwnerId(
  db: SQLite.SQLiteDatabase,
): Promise<string | null> {
  const rows = await db.getAllAsync<{
    id: number;
    email: string | null;
    password: string;
  }>("SELECT id, email, password FROM owners WHERE active = 1 ORDER BY id");
  for (const r of rows) if (!(await isDemoOwner(r))) return String(r.id);
  return null;
}

async function realOwnerExists(db: SQLite.SQLiteDatabase): Promise<boolean> {
  return (await firstRealOwnerId(db)) != null;
}

// The first person who registered on this device (lowest id), ignoring the
// old demo account. Used to pick the online owner when none is chosen yet
// (see getOnlineOwnerId in src/lib/sync.ts).
export async function primaryOwnerId(): Promise<string | null> {
  return firstRealOwnerId(await openMeta());
}

// Meta setting holding the online owner's id once chosen.
export const ONLINE_OWNER_KEY = "online_owner_id";

export async function isActiveOwnerId(id: string): Promise<boolean> {
  const db = await openMeta();
  const row = await db.getFirstAsync<{ c: number }>(
    "SELECT COUNT(*) AS c FROM owners WHERE id = ? AND active = 1",
    Number(id),
  );
  return (row?.c ?? 0) > 0;
}

// Everyone who registered on this device and can log in (not the old demo
// account), oldest first.
export async function listOwnerAccounts(): Promise<AppUser[]> {
  const db = await openMeta();
  const rows = await db.getAllAsync<any>(
    "SELECT * FROM owners WHERE active = 1 ORDER BY id",
  );
  const out: AppUser[] = [];
  for (const r of rows) if (!(await isDemoOwner(r))) out.push(mapOwner(r));
  return out;
}

export async function getOwnerAccount(id: string): Promise<AppUser | null> {
  const db = await openMeta();
  const row = await db.getFirstAsync<any>(
    "SELECT * FROM owners WHERE id = ? AND active = 1",
    Number(id),
  );
  return row ? mapOwner(row) : null;
}

// People the online owner has given backup access: they can retry or stop
// retrying held records, and turn backup back on with the owner's password.
// Only the online owner turns backup off or changes this list. Stored with
// the id of the owner who gave it: if the online owner changes, their
// predecessor's list no longer counts.
const BACKUP_ACCESS_KEY = "backup_access";

export async function getBackupAccessIds(ownerId: string): Promise<string[]> {
  const raw = (await getMetaSettings())[BACKUP_ACCESS_KEY];
  try {
    const saved = JSON.parse(raw || "{}");
    if (String(saved?.owner) !== ownerId || !Array.isArray(saved?.ids))
      return [];
    return saved.ids.map(String);
  } catch {
    return [];
  }
}

export async function setBackupAccess(
  ownerId: string,
  id: string,
  allowed: boolean,
): Promise<void> {
  const ids = new Set(await getBackupAccessIds(ownerId));
  if (allowed) ids.add(id);
  else ids.delete(id);
  await setMetaSetting(
    BACKUP_ACCESS_KEY,
    JSON.stringify({ owner: ownerId, ids: [...ids] }),
  );
}

export async function ownerIdByEmail(email: string): Promise<string | null> {
  const db = await openMeta();
  const row = await db.getFirstAsync<{ id: number }>(
    "SELECT id FROM owners WHERE email = ? AND active = 1",
    normEmail(email),
  );
  return row ? String(row.id) : null;
}

// Switch the demo owner off once a real owner exists (at start-up, and right
// after the first owner registers).
export async function retireDemoOwner(
  db?: SQLite.SQLiteDatabase,
): Promise<void> {
  const conn = db ?? (await openMeta());
  if (!(await realOwnerExists(conn))) return;
  const demo = await conn.getFirstAsync<{
    id: number;
    email: string | null;
    password: string;
  }>(
    "SELECT id, email, password FROM owners WHERE active = 1 AND email = ?",
    DEMO_OWNER_EMAIL,
  );
  if (demo && (await isDemoOwner(demo))) {
    await conn.runAsync(
      "UPDATE owners SET active = 0, updated_at = ? WHERE id = ?",
      today(),
      demo.id,
    );
  }
}

// ---- Meta settings (device-level key/value) ----

export async function getMetaSettings(): Promise<Record<string, string>> {
  const db = await openMeta();
  const rows = await db.getAllAsync<{ key: string; value: string }>(
    "SELECT key, value FROM meta_settings",
  );
  const map: Record<string, string> = {};
  for (const r of rows) map[r.key] = r.value;
  return map;
}

export async function setMetaSetting(
  key: string,
  value: string,
): Promise<void> {
  const db = await openMeta();
  await db.runAsync(
    `INSERT INTO meta_settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    key,
    value,
  );
}

// ---- Remembered login ----
// Who is logged in, so reopening the app (after Android closed it, or the
// phone restarted) goes straight back in until they sign out. Never the
// password: on reopening, the account is looked up again and must still be
// active. Owners live in this database; managers and cashiers in a shop's
// file, so their login also records which shop.
export type SavedSession =
  | { kind: "owner"; id: string }
  | { kind: "staff"; id: string; shopId: string };

const SESSION_KEY = "session";

export async function saveSession(session: SavedSession): Promise<void> {
  await setMetaSetting(SESSION_KEY, JSON.stringify(session));
}

export async function loadSession(): Promise<SavedSession | null> {
  const raw = (await getMetaSettings())[SESSION_KEY];
  if (!raw) return null;
  try {
    const s = JSON.parse(raw);
    if (s?.kind === "owner" && s.id) return { kind: "owner", id: String(s.id) };
    if (s?.kind === "staff" && s.id && s.shopId) {
      return { kind: "staff", id: String(s.id), shopId: String(s.shopId) };
    }
  } catch {
    /* unreadable: treated as logged out */
  }
  return null;
}

export async function clearSession(): Promise<void> {
  const db = await openMeta();
  await db.runAsync("DELETE FROM meta_settings WHERE key = ?", SESSION_KEY);
}

// ---- Owner-password attempts ----
// Wrong owner passwords typed on the Sync screen (by someone with backup
// access). Saved, so closing and reopening the app doesn't reset the wait.
export type PasswordTries = { failed: number; lockedUntil: number };
const PASSWORD_TRIES_KEY = "owner_password_tries";

export async function getPasswordTries(): Promise<PasswordTries> {
  try {
    const t = JSON.parse((await getMetaSettings())[PASSWORD_TRIES_KEY] || "{}");
    return {
      failed: Number(t.failed) || 0,
      lockedUntil: Number(t.lockedUntil) || 0,
    };
  } catch {
    return { failed: 0, lockedUntil: 0 };
  }
}

export async function setPasswordTries(t: PasswordTries): Promise<void> {
  await setMetaSetting(PASSWORD_TRIES_KEY, JSON.stringify(t));
}

// ---- Login attempts ----
// Wrong passwords / passcodes per login (an email or phone number), saved so
// closing the app doesn't reset them. After FREE_LOGIN_TRIES, each further try
// must wait: 30s, then double each time, up to an hour. A cashier passcode is a
// short number, so without this it could simply be guessed.
//
// A count starts again after a quiet hour: no wrong try for an hour after the
// last one, and after its wait ended. So a burst of wrong guesses can't keep
// someone locked out for good, and sitting out a wait doesn't earn free tries.
// Only counts that have started again are ever cleared away: trying lots of
// made-up logins can't push a real one out of the list and reset it.
const LOGIN_TRIES_KEY = "login_tries";
const FREE_LOGIN_TRIES = 5;
const LOGIN_RESET_MS = 3600 * 1000;
type LoginTry = { failed: number; lockedUntil: number; last?: number };
type LoginTries = Record<string, LoginTry>;

// Still counting: less than a quiet hour since the last wrong try / its wait.
const isLive = (t: LoginTry, now: number) =>
  now - Math.max(t.lockedUntil, t.last ?? 0) < LOGIN_RESET_MS;

// Counts written while the clock was ahead (it has since been put back) would
// wait until the clock catches up: maybe days. No wait is ever over an hour,
// so bring them back to at most an hour from now. The count itself is kept:
// moving the clock back must not earn free tries. True if any changed.
function bringBackFromFuture(all: LoginTries, now: number): boolean {
  let changed = false;
  for (const t of Object.values(all)) {
    if (t.lockedUntil - now > LOGIN_RESET_MS || (t.last ?? 0) > now) {
      t.lockedUntil = Math.min(t.lockedUntil, now + LOGIN_RESET_MS);
      t.last = Math.min(t.last ?? now, now);
      changed = true;
    }
  }
  return changed;
}

async function readLoginTries(): Promise<LoginTries> {
  try {
    const t = JSON.parse((await getMetaSettings())[LOGIN_TRIES_KEY] || "{}");
    return t && typeof t === "object" ? t : {};
  } catch {
    return {};
  }
}

// Seconds `login` must still wait before another try (0 = may try now).
export async function loginWaitSeconds(login: string): Promise<number> {
  const all = await readLoginTries();
  const now = Date.now();
  if (bringBackFromFuture(all, now)) {
    await setMetaSetting(LOGIN_TRIES_KEY, JSON.stringify(all));
  }
  const entry = all[login];
  return entry ? Math.max(0, Math.ceil((entry.lockedUntil - now) / 1000)) : 0;
}

export async function recordLoginFailure(login: string): Promise<void> {
  const all = await readLoginTries();
  const now = Date.now();
  bringBackFromFuture(all, now);
  // Keep the list small: clear every count that has started again.
  for (const k of Object.keys(all)) if (!isLive(all[k], now)) delete all[k];
  const failed = (all[login]?.failed ?? 0) + 1;
  const wait =
    failed < FREE_LOGIN_TRIES
      ? 0
      : Math.min(30 * 2 ** (failed - FREE_LOGIN_TRIES), 3600);
  all[login] = { failed, lockedUntil: now + wait * 1000, last: now };
  await setMetaSetting(LOGIN_TRIES_KEY, JSON.stringify(all));
}

export async function clearLoginFailures(login: string): Promise<void> {
  const all = await readLoginTries();
  if (!(login in all)) return;
  delete all[login];
  await setMetaSetting(LOGIN_TRIES_KEY, JSON.stringify(all));
}

// Has someone (other than the old demo login) registered as an owner here?
export async function hasRealOwner(): Promise<boolean> {
  return realOwnerExists(await openMeta());
}

// A database file name the app itself would make (pos_meta.db,
// electronpos.db, shop_<id>.db): letters, digits, _ and -, then ".db". No
// folders, so a name can never point outside the app's SQLite folder: a
// tampered backup can't make the app open, overwrite or delete other files.
export const isSafeDbFile = (name: unknown): name is string =>
  typeof name === "string" && /^[A-Za-z0-9_-]{1,64}\.db$/.test(name);

// ---- Shops registry ----
// Shops whose file name isn't safe (only possible from a tampered backup) are
// left out.
export async function listShops(): Promise<Shop[]> {
  const db = await openMeta();
  const rows = await db.getAllAsync<any>("SELECT * FROM shops ORDER BY id ASC");
  return rows.filter((r) => isSafeDbFile(r.db_file)).map(mapShop);
}

export async function getShop(id: string): Promise<Shop | null> {
  const db = await openMeta();
  const row = await db.getFirstAsync<any>(
    "SELECT * FROM shops WHERE id = ?",
    Number(id),
  );
  return row && isSafeDbFile(row.db_file) ? mapShop(row) : null;
}

// Throws if another shop on this phone is already linked to that online shop.
// Restoring calls it before emptying anything, so a refused link loses no data.
export async function assertCloudIdFree(id: string, syncId: string): Promise<void> {
  const db = await openMeta();
  const other = await db.getFirstAsync<{ id: number }>(
    "SELECT id FROM shops WHERE sync_id = ? AND id <> ?",
    syncId,
    Number(id),
  );
  if (other) throw new Error("Another shop on this phone is already linked to that online shop.");
}

// Point a shop at another online shop (Sync Data → Restore from online backup),
// taking that shop's name. Refused if another shop here already uses it.
export async function setShopCloudId(id: string, syncId: string, name: string): Promise<void> {
  await assertCloudIdFree(id, syncId);
  const db = await openMeta();
  await db.runAsync(
    "UPDATE shops SET sync_id = ?, name = ? WHERE id = ?",
    syncId,
    name.trim() || "My Shop",
    Number(id),
  );
}

// The active shop id, falling back to the default shop (then the first shop) if
// nothing is set yet.
export async function getActiveShopId(): Promise<string | null> {
  const settings = await getMetaSettings();
  const shops = await listShops();
  if (shops.length === 0) return null;
  const saved = settings["active_shop_id"];
  if (saved && shops.some((s) => s.id === saved)) return saved;
  const def = shops.find((s) => s.isDefault) ?? shops[0];
  return def.id;
}

export async function setActiveShop(id: string): Promise<void> {
  await setMetaSetting("active_shop_id", id);
}

export async function setDefaultShop(id: string): Promise<void> {
  const db = await openMeta();
  await db.execAsync("UPDATE shops SET is_default = 0");
  await db.runAsync("UPDATE shops SET is_default = 1 WHERE id = ?", Number(id));
}

// Create a new shop. Its data file is `shop_<id>.db`; the file itself is created
// and seeded the first time the app opens it (see db.initDb).
export async function createShop(input: {
  name: string;
  address?: string;
  phone?: string;
}): Promise<Shop> {
  const db = await openMeta();
  const res = await db.runAsync(
    "INSERT INTO shops (name, address, phone, db_file, is_default, created_at) VALUES (?, ?, ?, ?, 0, ?)",
    input.name.trim(),
    input.address?.trim() ?? "",
    input.phone?.trim() ?? "",
    "",
    today(),
  );
  const id = res.lastInsertRowId;
  const file = `shop_${id}.db`;
  await db.runAsync(
    `UPDATE shops SET db_file = ?, sync_id = COALESCE(sync_id, ${UUID_SQL}) WHERE id = ?`,
    file,
    id,
  );
  return (await getShop(String(id)))!;
}

export async function deleteShop(id: string): Promise<void> {
  const shop = await getShop(id);
  const db = await openMeta();
  await db.runAsync("DELETE FROM shops WHERE id = ?", Number(id));
  // Best-effort removal of the shop's data file (never the shared legacy file).
  if (shop && shop.dbFile && shop.dbFile !== LEGACY_DB) {
    try {
      await SQLite.deleteDatabaseAsync(shop.dbFile);
    } catch {
      /* file may be open elsewhere — leave it */
    }
  }
}

// ---- Owner authentication (global admins) ----

const mapOwner = (r: any): AppUser => ({
  id: String(r.id),
  name: r.name,
  email: r.email ?? null,
  phone: r.phone ?? null,
  role: "admin",
  active: !!r.active,
});

export async function authenticateOwner(
  email: string,
  password: string,
): Promise<AppUser | null> {
  const db = await openMeta();
  const row = await db.getFirstAsync<any>(
    "SELECT * FROM owners WHERE email = ?",
    normEmail(email),
  );
  if (!row || !row.active) return null;
  const ok = await verifyPassword(password, row.password);
  return ok ? mapOwner(row) : null;
}

export async function countOwners(excludeId?: string): Promise<number> {
  const db = await openMeta();
  const row = excludeId
    ? await db.getFirstAsync<{ c: number }>(
        "SELECT COUNT(*) AS c FROM owners WHERE active = 1 AND id != ?",
        Number(excludeId),
      )
    : await db.getFirstAsync<{ c: number }>(
        "SELECT COUNT(*) AS c FROM owners WHERE active = 1",
      );
  return row?.c ?? 0;
}

// Owner self-registration (the "Register" link on the sign-in screen). Creates
// an active global owner and returns it.
export async function registerOwner(input: {
  name: string;
  email: string;
  phone?: string | null;
  password: string;
}): Promise<AppUser> {
  const db = await openMeta();
  const hashed = await hashPassword(input.password);
  await db.runAsync(
    `INSERT INTO owners (name, email, phone, password, active, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?)`,
    input.name.trim(),
    normEmail(input.email),
    normPhone(input.phone),
    hashed,
    today(),
    today(),
  );
  const row = await db.getFirstAsync<any>(
    "SELECT * FROM owners WHERE email = ?",
    normEmail(input.email),
  );
  return mapOwner(row);
}
