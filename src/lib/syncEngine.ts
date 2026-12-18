import {
  SYNC_TABLES,
  NOW_SQL,
  ENQUEUE_CONFLICT,
  type SyncTable,
} from "@/db/syncSchema";

// Push / pull between a shop's SQLite file and the cloud. Kept free of
// React Native and Supabase imports so it can be tested against plain SQLite
// and a fake cloud (see `Remote`).
//
// The cloud (supabase/schema.sql) has one real table per synced SQLite table,
// with the same columns: camelCase names become snake_case (categoryId →
// category_id), see cloudName().
//
// Push: read the outbox (filled by the triggers in syncSchema.ts), send each
//       row's current contents to its table, and clear the entries that were
//       accepted. Tables go parents first (a product needs its category).
// Pull: download rows other devices changed since our last pull, table by
//       table, and write them locally with the triggers switched off.
//
// Local rows refer to each other by integer id (products.categoryId = 3). In
// the cloud those references hold the parent's sync_id instead, and are
// translated back to this device's integer ids on download.

// Minimal slice of expo-sqlite's database / transaction API used here.
export type Db = {
  execAsync(sql: string): Promise<void>;
  runAsync(sql: string, ...params: any[]): Promise<{ changes: number }>;
  getAllAsync<T>(sql: string, ...params: any[]): Promise<T[]>;
  getFirstAsync<T>(sql: string, ...params: any[]): Promise<T | null>;
};

export type RemoteRow = {
  table_name: SyncTable;
  sync_id: string;
  data: Record<string, unknown>; // cloud column names
  deleted: boolean;
  change_seq?: number;
};

export class RemoteError extends Error {
  // false = this record is bad (counts toward "needs review");
  // true  = network / server trouble (stop and try the whole sync later).
  retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.retryable = retryable;
  }
}

export type Remote = {
  // Insert or replace these rows in `table` for the shop. Throws RemoteError.
  upsert(table: SyncTable, rows: RemoteRow[]): Promise<void>;
  // Mark these rows deleted (they are kept, with deleted = true). Rows the
  // cloud never had are ignored. Throws RemoteError.
  markDeleted(table: SyncTable, syncIds: string[]): Promise<void>;
  // Rows of `table` changed by OTHER devices after `cursor`, oldest first.
  fetchSince(table: SyncTable, cursor: number, limit: number): Promise<RemoteRow[]>;
};

// Bumped when the cloud layout changes, so every device uploads all its data
// again into the new layout (see relinkToCloud). 2 = one table per table.
export const CLOUD_FORMAT = 2;

// SQLite column name → cloud column name.
export const cloudName = (column: string): string =>
  column.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase());

// Integer foreign keys (local names), translated to/from the parent's sync_id.
const FOREIGN_KEYS: Partial<Record<SyncTable, Record<string, SyncTable>>> = {
  products: { categoryId: "categories" },
  purchase_orders: { supplier_id: "suppliers" },
  purchase_order_item: {
    purchase_order_id: "purchase_orders",
    product_id: "products",
  },
  g_r_v_s: { supplier_id: "suppliers", purchase_order_id: "purchase_orders" },
  stocks: { grv_id: "g_r_v_s", product_id: "products" },
  sales: { customer_id: "customers" },
  sale_items: {
    sale_id: "sales",
    product_id: "products",
    category_id: "categories",
  },
  stock_adjustments: { product_id: "products" },
};

// Columns that only mean something on this device (they point at the local
// staff table, which never syncs). Not uploaded, and left alone on download.
const LOCAL_ONLY: Partial<Record<SyncTable, string[]>> = {
  customers: ["user_id"],
  suppliers: ["user_id"],
  sales: ["user_id"],
};

const NEVER_SENT = new Set(["id", "sync_id"]);
export const MAX_ATTEMPTS = 5;

const isSyncTable = (t: string): t is SyncTable =>
  (SYNC_TABLES as readonly string[]).includes(t);

const tableOrder = (t: SyncTable) => SYNC_TABLES.indexOf(t);

// SQL expression ordering outbox entries parents-first, by SYNC_TABLES.
const OUTBOX_ORDER = `instr('${"," + SYNC_TABLES.join(",") + ","}', ',' || table_name || ',')`;

// ---------------------------------------------------------------- push

type OutboxEntry = {
  id: number;
  table_name: string;
  row_sync_id: string;
  op: "upsert" | "delete";
  queued_at: string;
  attempts: number;
};

async function toRemote(db: Db, e: OutboxEntry): Promise<RemoteRow | null> {
  if (!isSyncTable(e.table_name)) return null;
  const t = e.table_name;
  const row =
    e.op === "delete"
      ? null
      : await db.getFirstAsync<Record<string, unknown>>(
          `SELECT * FROM ${t} WHERE sync_id = ?`,
          e.row_sync_id,
        );
  // Deleted since it was queued (or a delete).
  if (!row) return { table_name: t, sync_id: e.row_sync_id, data: {}, deleted: true };

  const fks = FOREIGN_KEYS[t] ?? {};
  const skip = new Set(LOCAL_ONLY[t] ?? []);
  const data: Record<string, unknown> = {};
  for (const [col, value] of Object.entries(row)) {
    if (NEVER_SENT.has(col) || skip.has(col)) continue;
    const parent = fks[col];
    if (parent && value != null) {
      const p = await db.getFirstAsync<{ sync_id: string | null }>(
        `SELECT sync_id FROM ${parent} WHERE id = ?`,
        value,
      );
      data[cloudName(col)] = p?.sync_id ?? null;
    } else {
      data[cloudName(col)] = value;
    }
  }
  return { table_name: t, sync_id: e.row_sync_id, data, deleted: false };
}

// Remove an outbox entry only if nothing changed it while it was uploading.
async function clearEntry(db: Db, e: OutboxEntry) {
  await db.runAsync(
    "DELETE FROM sync_outbox WHERE id = ? AND queued_at = ?",
    e.id,
    e.queued_at,
  );
}

async function recordFailure(db: Db, e: OutboxEntry, message: string) {
  const attempts = e.attempts + 1;
  await db.runAsync(
    `UPDATE sync_outbox SET attempts = ?, last_error = ?, held = ?
     WHERE id = ? AND queued_at = ?`,
    attempts,
    message.slice(0, 300),
    attempts >= MAX_ATTEMPTS ? 1 : 0,
    e.id,
    e.queued_at,
  );
}

export type PushResult = { pushed: number; failed: number };

type Pending = { e: OutboxEntry; row: RemoteRow };

// Send a group of rows in one request. If the cloud rejects the group, send
// them one at a time so only the bad records are held back.
async function sendGroup(
  db: Db,
  group: Pending[],
  send: (rows: RemoteRow[]) => Promise<void>,
): Promise<PushResult> {
  if (group.length === 0) return { pushed: 0, failed: 0 };
  try {
    await send(group.map((p) => p.row));
    for (const p of group) await clearEntry(db, p.e);
    return { pushed: group.length, failed: 0 };
  } catch (err) {
    if (err instanceof RemoteError && err.retryable) throw err;
  }
  let pushed = 0;
  let failed = 0;
  for (const p of group) {
    try {
      await send([p.row]);
      await clearEntry(db, p.e);
      pushed++;
    } catch (one) {
      if (one instanceof RemoteError && one.retryable) throw one;
      await recordFailure(db, p.e, (one as Error)?.message ?? String(one));
      failed++;
    }
  }
  return { pushed, failed };
}

export async function pushChanges(
  db: Db,
  remote: Remote,
  batchSize = 200,
): Promise<PushResult> {
  let pushed = 0;
  let failed = 0;

  // Everything queued when the sync starts, parents' tables first; each entry
  // is tried at most once per sync. Changes made meanwhile go next time.
  const ids = (
    await db.getAllAsync<{ id: number }>(
      `SELECT id FROM sync_outbox WHERE held = 0 ORDER BY ${OUTBOX_ORDER}, id`,
    )
  ).map((r) => r.id);

  for (let i = 0; i < ids.length; i += batchSize) {
    const chunk = ids.slice(i, i + batchSize);
    const entries = await db.getAllAsync<OutboxEntry>(
      `SELECT id, table_name, row_sync_id, op, queued_at, attempts
       FROM sync_outbox
       WHERE held = 0 AND id IN (${chunk.map(() => "?").join(", ")})
       ORDER BY ${OUTBOX_ORDER}, id`,
      ...chunk,
    );

    const upserts = new Map<SyncTable, Pending[]>();
    const deletes = new Map<SyncTable, Pending[]>();
    for (const e of entries) {
      const row = await toRemote(db, e);
      if (!row) {
        await clearEntry(db, e); // table no longer synced
        continue;
      }
      const into = row.deleted ? deletes : upserts;
      const list = into.get(row.table_name) ?? [];
      list.push({ e, row });
      into.set(row.table_name, list);
    }

    for (const t of SYNC_TABLES) {
      for (const r of [
        await sendGroup(db, upserts.get(t) ?? [], (rows) => remote.upsert(t, rows)),
        await sendGroup(db, deletes.get(t) ?? [], (rows) =>
          remote.markDeleted(t, rows.map((r) => r.sync_id)),
        ),
      ]) {
        pushed += r.pushed;
        failed += r.failed;
      }
    }
  }
  return { pushed, failed };
}

// ---------------------------------------------------------------- pull

async function columnsOf(db: Db, t: SyncTable) {
  return db.getAllAsync<{ name: string; notnull: number }>(
    `PRAGMA table_info(${t})`,
  );
}

// Apply one downloaded row. Returns false if it must wait for a parent row
// that hasn't arrived yet.
async function applyRow(db: Db, r: RemoteRow): Promise<boolean> {
  const t = r.table_name;

  // A local change not yet uploaded wins; it will overwrite the cloud copy on
  // the next push.
  const pending = await db.getFirstAsync<{ c: number }>(
    "SELECT COUNT(*) AS c FROM sync_outbox WHERE table_name = ? AND row_sync_id = ?",
    t,
    r.sync_id,
  );
  if ((pending?.c ?? 0) > 0) return true;

  if (r.deleted) {
    try {
      await db.runAsync(`DELETE FROM ${t} WHERE sync_id = ?`, r.sync_id);
    } catch {
      // e.g. a category that still has products here — keep it.
    }
    return true;
  }

  const cols = await columnsOf(db, t);
  const fks = FOREIGN_KEYS[t] ?? {};
  const skip = new Set(LOCAL_ONLY[t] ?? []);
  const names: string[] = [];
  const values: unknown[] = [];
  for (const c of cols) {
    if (NEVER_SENT.has(c.name) || skip.has(c.name)) continue;
    const key = cloudName(c.name);
    if (!(key in r.data)) continue; // column the cloud doesn't have
    let v = r.data[key] as unknown;
    const parent = fks[c.name];
    if (parent && v != null) {
      const p = await db.getFirstAsync<{ id: number }>(
        `SELECT id FROM ${parent} WHERE sync_id = ?`,
        v,
      );
      v = p?.id ?? null;
      if (v == null && c.notnull) return false; // parent not here yet
    }
    names.push(c.name);
    values.push(v);
  }

  const existing = await db.getFirstAsync<{ id: number }>(
    `SELECT id FROM ${t} WHERE sync_id = ?`,
    r.sync_id,
  );
  if (existing) {
    if (names.length === 0) return true;
    await db.runAsync(
      `UPDATE ${t} SET ${names.map((n) => `"${n}" = ?`).join(", ")} WHERE id = ?`,
      ...values,
      existing.id,
    );
  } else {
    const all = [...names, "sync_id"];
    await db.runAsync(
      `INSERT INTO ${t} (${all.map((n) => `"${n}"`).join(", ")})
       VALUES (${all.map(() => "?").join(", ")})`,
      ...values,
      r.sync_id,
    );
  }
  return true;
}

export type PullResult = {
  applied: number; // rows written locally
  waiting: number; // rows still waiting for a parent row
  failed: number; // rows SQLite refused
};

// Upserts parents-first (a product needs its category); deletes children-first
// (a category can't go while it still has products).
function applyOrder(a: RemoteRow, b: RemoteRow): number {
  if (a.deleted !== b.deleted) return a.deleted ? 1 : -1;
  const d = tableOrder(a.table_name) - tableOrder(b.table_name);
  return a.deleted ? -d : d;
}

async function readCursors(db: Db): Promise<Map<string, number>> {
  const rows = await db.getAllAsync<{ table_name: string; cursor: number }>(
    "SELECT table_name, cursor FROM sync_cursors",
  );
  return new Map(rows.map((r) => [r.table_name, r.cursor]));
}

// `writeTxn` runs a function inside a write transaction. On the phone this is
// an exclusive transaction on its own connection, so the "applying remote"
// flag below is invisible to the app's own writes — a sale made during a pull
// is still queued for upload.
export async function pullChanges(
  db: Db,
  remote: Remote,
  writeTxn: (fn: (txn: Db) => Promise<void>) => Promise<void>,
  batchSize = 200,
): Promise<PullResult> {
  let applied = 0;
  let failed = 0;
  const key = (r: RemoteRow) => `${r.table_name}:${r.sync_id}`;

  const saved = await db.getAllAsync<{ row_json: string }>(
    "SELECT row_json FROM sync_waiting",
  );
  let waiting: RemoteRow[] = saved.map((s) => JSON.parse(s.row_json));
  let first = true;

  for (;;) {
    // One round: up to `batchSize` new rows from every table.
    const cursors = await readCursors(db);
    const fetched: RemoteRow[] = [];
    const advanced = new Map<SyncTable, number>();
    let more = false;
    for (const t of SYNC_TABLES) {
      const cursor = cursors.get(t) ?? 0;
      const rows = await remote.fetchSince(t, cursor, batchSize);
      if (rows.length === 0) continue;
      if (rows.length >= batchSize) more = true;
      advanced.set(t, Math.max(cursor, ...rows.map((r) => r.change_seq ?? 0)));
      fetched.push(...rows);
    }
    // Nothing new — but still retry saved waiting rows once.
    if (fetched.length === 0 && !(first && waiting.length > 0)) break;
    first = false;

    // Newer versions of a waiting row replace the saved one.
    const byKey = new Map<string, RemoteRow>();
    for (const r of [...waiting, ...fetched]) {
      if (isSyncTable(r.table_name)) byKey.set(key(r), r);
    }
    const batch = [...byKey.values()].sort(applyOrder);

    await writeTxn(async (txn) => {
      await txn.runAsync("UPDATE sync_control SET applying_remote = 1 WHERE id = 1");
      const stillWaiting: RemoteRow[] = [];
      for (const r of batch) {
        try {
          if (await applyRow(txn, r)) applied++;
          else stillWaiting.push(r);
        } catch (e) {
          console.warn("Sync: could not apply", key(r), e);
          failed++;
        }
      }
      await txn.runAsync("DELETE FROM sync_waiting");
      for (const r of stillWaiting) {
        await txn.runAsync(
          "INSERT INTO sync_waiting (table_name, row_sync_id, row_json) VALUES (?, ?, ?)",
          r.table_name,
          r.sync_id,
          JSON.stringify(r),
        );
      }
      for (const [t, cursor] of advanced) {
        await txn.runAsync(
          `INSERT INTO sync_cursors (table_name, cursor) VALUES (?, ?)
           ON CONFLICT(table_name) DO UPDATE SET cursor = excluded.cursor`,
          t,
          cursor,
        );
      }
      await txn.runAsync("UPDATE sync_control SET applying_remote = 0 WHERE id = 1");
      waiting = stillWaiting;
    });
    if (!more) break;
  }

  return { applied, waiting: waiting.length, failed };
}

// ---------------------------------------------------------------- project

// Make sure this shop's sync progress belongs to the Supabase project at
// `cloudUrl` and the current cloud layout (CLOUD_FORMAT). The download
// positions and the upload queue only make sense for the project and layout
// they were built against: after switching projects (new keys in .env) or
// layouts, the cloud has none of this shop's data in the right place, so
// everything is queued for upload again and downloads start from the
// beginning. Returns true if it had to start over.
//
// A shop that has no project recorded (it may have synced before this was
// tracked) also starts over; uploading rows the cloud already has is harmless.
export async function relinkToCloud(
  db: Db,
  cloudUrl: string,
  writeTxn: (fn: (txn: Db) => Promise<void>) => Promise<void>,
): Promise<boolean> {
  const target = `${cloudUrl.replace(/\/+$/, "")}#v${CLOUD_FORMAT}`;
  const ctl = await db.getFirstAsync<{ cloud_url: string | null }>(
    "SELECT cloud_url FROM sync_control WHERE id = 1",
  );
  if (ctl?.cloud_url === target) return false;

  await writeTxn(async (txn) => {
    for (const t of SYNC_TABLES) {
      await txn.runAsync(
        `INSERT INTO sync_outbox (table_name, row_sync_id, op, queued_at)
           SELECT '${t}', sync_id, 'upsert', ${NOW_SQL} FROM ${t}
           WHERE sync_id IS NOT NULL
         ${ENQUEUE_CONFLICT}`,
      );
    }
    await txn.runAsync("DELETE FROM sync_waiting");
    await txn.runAsync("DELETE FROM sync_cursors");
    await txn.runAsync(
      `UPDATE sync_control
       SET pull_cursor = 0, last_synced_at = NULL, cloud_url = ?
       WHERE id = 1`,
      target,
    );
  });
  return true;
}

// ---------------------------------------------------------------- review

export type HeldEntry = {
  id: number;
  table_name: string;
  row_sync_id: string;
  attempts: number;
  last_error: string | null;
};

export function listHeld(db: Db): Promise<HeldEntry[]> {
  return db.getAllAsync<HeldEntry>(
    `SELECT id, table_name, row_sync_id, attempts, last_error
     FROM sync_outbox WHERE held = 1 ORDER BY id`,
  );
}

// Try a held record again on the next sync.
export async function retryHeld(db: Db, id: number) {
  await db.runAsync(
    "UPDATE sync_outbox SET held = 0, attempts = 0, last_error = NULL WHERE id = ?",
    id,
  );
}

// Give up uploading a held record. The record itself stays on this device.
export async function dropHeld(db: Db, id: number) {
  await db.runAsync("DELETE FROM sync_outbox WHERE id = ? AND held = 1", id);
}
