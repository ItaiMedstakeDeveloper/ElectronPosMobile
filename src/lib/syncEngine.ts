import {
  SYNC_TABLES,
  NOW_SQL,
  UUID_SQL,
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
//       Then send this device's stock movements (see pushStock).
// Pull: download rows changed since our last pull, table by table, and write
//       them locally with the triggers switched off.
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
  change_txid?: number;
  change_seq?: number;
};

// Download position in one cloud table: the last (change_txid, change_seq)
// seen. Rows are read in that order and only once every transaction that
// could still add an earlier one has finished (sync_fetch), so a row that
// commits late is never skipped.
export type Cursor = { txid: number; seq: number };

// A product's stock movements on this device: `total` is cumulative since the
// device's stock key was set, so sending the same total twice is harmless.
export type StockMove = { sync_id: string; total: number };
// After moving to another project: set the stock outright, and record `total`
// as already counted.
export type StockSet = { sync_id: string; stock: number; total: number };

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
  // Insert or replace these rows in `table` for the shop. A product's stock is
  // only taken when the product is new to the cloud. Throws RemoteError.
  upsert(table: SyncTable, rows: RemoteRow[]): Promise<void>;
  // Mark these rows deleted (they are kept, with deleted = true). Rows the
  // cloud never had are ignored. Throws RemoteError.
  markDeleted(table: SyncTable, syncIds: string[]): Promise<void>;
  // Rows of `table` after `after`, in cursor order. Only rows changed by
  // OTHER devices, unless `includeOwn`.
  fetchSince(
    table: SyncTable,
    after: Cursor,
    limit: number,
    includeOwn: boolean,
  ): Promise<RemoteRow[]>;
  // The cloud's current copy of these rows (any device). Missing ones are left out.
  fetchRows(table: SyncTable, syncIds: string[]): Promise<RemoteRow[]>;
  // Apply stock movements counted under `key`. Returns the products updated
  // (ones the cloud doesn't have yet are skipped).
  addStock(key: string, moves: StockMove[]): Promise<string[]>;
  // Set stock outright and record `total` under `key`. Returns the products set.
  setStock(key: string, rows: StockSet[]): Promise<string[]>;
};

// Bumped when the cloud layout changes, so every device uploads all its data
// again into the new layout (see relinkToCloud). 2 = one table per table.
// 3 = download cursors by transaction, stock uploaded as movements.
export const CLOUD_FORMAT = 3;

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

async function columnsOf(db: Db, t: SyncTable) {
  return db.getAllAsync<{ name: string; notnull: number }>(
    `PRAGMA table_info(${t})`,
  );
}

const chunks = <T>(items: T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

// ---------------------------------------------------------------- push

type OutboxEntry = {
  id: number;
  table_name: string;
  row_sync_id: string;
  op: "upsert" | "delete";
  queued_at: string;
  attempts: number;
};

// Alias for a product's movement total, read in the same statement as the
// product so the two always match.
const MOVED = "__sync_moved";

type Outgoing =
  | { kind: "row"; row: RemoteRow }
  | { kind: "gone" } // table no longer synced
  | { kind: "bad"; message: string }; // can't be uploaded as it is

async function toRemote(db: Db, e: OutboxEntry): Promise<Outgoing> {
  if (!isSyncTable(e.table_name)) return { kind: "gone" };
  const t = e.table_name;
  const row =
    e.op === "delete"
      ? null
      : t === "products"
        ? await db.getFirstAsync<Record<string, unknown>>(
            `SELECT p.*, COALESCE(m.total, 0) AS ${MOVED}
             FROM products p
             LEFT JOIN sync_stock_moves m ON m.product_sync_id = p.sync_id
             WHERE p.sync_id = ?`,
            e.row_sync_id,
          )
        : await db.getFirstAsync<Record<string, unknown>>(
            `SELECT * FROM ${t} WHERE sync_id = ?`,
            e.row_sync_id,
          );
  // Deleted since it was queued (or a delete).
  if (!row) {
    return {
      kind: "row",
      row: { table_name: t, sync_id: e.row_sync_id, data: {}, deleted: true },
    };
  }

  if (t === "products") {
    // The cloud applies this device's movements separately (pushStock), so a
    // new product goes up with its stock before them.
    row.stock = Number(row.stock ?? 0) - Number(row[MOVED] ?? 0);
    delete row[MOVED];
  }

  const fks = FOREIGN_KEYS[t] ?? {};
  const skip = new Set(LOCAL_ONLY[t] ?? []);
  const required = new Set(
    (await columnsOf(db, t)).filter((c) => c.notnull).map((c) => c.name),
  );
  const data: Record<string, unknown> = {};
  for (const [col, value] of Object.entries(row)) {
    if (NEVER_SENT.has(col) || skip.has(col)) continue;
    const parent = fks[col];
    if (parent && value != null) {
      const p = await db.getFirstAsync<{ sync_id: string | null }>(
        `SELECT sync_id FROM ${parent} WHERE id = ?`,
        value,
      );
      if (!p?.sync_id && required.has(col)) {
        return {
          kind: "bad",
          message: `The ${parent.replace(/_/g, " ")} it belongs to is no longer on this device.`,
        };
      }
      data[cloudName(col)] = p?.sync_id ?? null;
    } else {
      data[cloudName(col)] = value;
    }
  }
  return {
    kind: "row",
    row: { table_name: t, sync_id: e.row_sync_id, data, deleted: false },
  };
}

// Remove an outbox entry only if nothing changed it while it was uploading.
async function clearEntry(db: Db, e: OutboxEntry) {
  await db.runAsync(
    "DELETE FROM sync_outbox WHERE id = ? AND queued_at = ?",
    e.id,
    e.queued_at,
  );
}

async function recordFailure(db: Db, e: OutboxEntry, message: string, holdNow = false) {
  const attempts = holdNow ? MAX_ATTEMPTS : e.attempts + 1;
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

// A delete the cloud accepted: rows elsewhere that still point at this one
// get NULL there when they arrive (see applyRow).
async function rememberDeleted(db: Db, t: SyncTable, syncId: string) {
  await db.runAsync(
    "INSERT OR IGNORE INTO sync_tombstones (table_name, row_sync_id) VALUES (?, ?)",
    t,
    syncId,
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
  const done = async (p: Pending) => {
    if (p.row.deleted) await rememberDeleted(db, p.row.table_name, p.row.sync_id);
    await clearEntry(db, p.e);
  };
  try {
    await send(group.map((p) => p.row));
    for (const p of group) await done(p);
    return { pushed: group.length, failed: 0 };
  } catch (err) {
    if (err instanceof RemoteError && err.retryable) throw err;
  }
  let pushed = 0;
  let failed = 0;
  for (const p of group) {
    try {
      await send([p.row]);
      await done(p);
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

  for (const chunk of chunks(ids, batchSize)) {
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
      const out = await toRemote(db, e);
      if (out.kind === "gone") {
        await clearEntry(db, e);
        continue;
      }
      if (out.kind === "bad") {
        // Retrying can't fix it: straight to Needs review.
        await recordFailure(db, e, out.message, true);
        failed++;
        continue;
      }
      const into = out.row.deleted ? deletes : upserts;
      const list = into.get(out.row.table_name) ?? [];
      list.push({ e, row: out.row });
      into.set(out.row.table_name, list);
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

  await pushStock(db, remote, batchSize);
  return { pushed, failed };
}

// Stock goes up as movements, not as the number on the shelf: if till A sells
// 2 and till B sells 3, the cloud takes off 5, whichever syncs last. Each
// product's movement total on this device (sync_stock_moves, counted by a
// trigger) is sent; the cloud remembers the last total it got under this
// device's key and applies only the difference, so a resend after a lost
// reply doesn't count twice.
async function pushStock(db: Db, remote: Remote, batchSize: number) {
  const ctl = await db.getFirstAsync<{ stock_key: string | null }>(
    "SELECT stock_key FROM sync_control WHERE id = 1",
  );
  const key = ctl?.stock_key;
  if (!key) return;

  const markSent = async (done: string[], sent: Map<string, number>) => {
    for (const id of done) {
      await db.runAsync(
        "UPDATE sync_stock_moves SET sent = ?, reset = 0 WHERE product_sync_id = ?",
        sent.get(id) ?? 0,
        id,
      );
    }
  };

  try {
    // Just moved to another project: the shelf numbers here are the truth.
    const resets = await db.getAllAsync<StockSet>(
      `SELECT p.sync_id AS sync_id, p.stock AS stock, m.total AS total
       FROM sync_stock_moves m
       JOIN products p ON p.sync_id = m.product_sync_id
       WHERE m.reset = 1`,
    );
    for (const part of chunks(resets, batchSize)) {
      const done = await remote.setStock(key, part);
      await markSent(done, new Map(part.map((r) => [r.sync_id, r.total])));
    }

    const moves = await db.getAllAsync<{ product_sync_id: string; total: number }>(
      "SELECT product_sync_id, total FROM sync_stock_moves WHERE total <> sent",
    );
    for (const part of chunks(moves, batchSize)) {
      const done = await remote.addStock(
        key,
        part.map((m) => ({ sync_id: m.product_sync_id, total: m.total })),
      );
      await markSent(done, new Map(part.map((m) => [m.product_sync_id, m.total])));
    }
  } catch (e) {
    if (e instanceof RemoteError && e.retryable) throw e;
    // A bad value shouldn't stop the rest of the sync; it's retried next time.
    console.warn("Sync: stock movements not accepted", e);
  }
}

// ---------------------------------------------------------------- pull

type Applied = "applied" | "skipped" | "wait";

// The stock to keep here for a product downloaded with `cloudStock`: the
// cloud's figure plus this device's movements it hasn't confirmed yet. Null
// = keep the figure here (it's about to go up as the absolute number).
async function stockFromCloud(
  db: Db,
  productSyncId: string,
  cloudStock: unknown,
): Promise<number | null> {
  if (cloudStock == null) return null;
  const m = await db.getFirstAsync<{ d: number; reset: number }>(
    "SELECT total - sent AS d, reset FROM sync_stock_moves WHERE product_sync_id = ?",
    productSyncId,
  );
  if (m?.reset) return null;
  return Number(cloudStock) + (m?.d ?? 0);
}

// Apply one downloaded row.
//   applied — written (or deleted) here
//   skipped — left alone on purpose
//   wait    — try again later (a parent row hasn't arrived yet, or SQLite
//             refused the delete)
async function applyRow(db: Db, r: RemoteRow): Promise<Applied> {
  const t = r.table_name;

  // A local change not yet uploaded wins; it will overwrite the cloud copy on
  // the next push. Held changes don't count: the cloud's copy replaces them
  // here (they're uploaded again only if an admin retries them).
  const pending = await db.getFirstAsync<{ c: number }>(
    `SELECT COUNT(*) AS c FROM sync_outbox
     WHERE table_name = ? AND row_sync_id = ? AND held = 0`,
    t,
    r.sync_id,
  );
  if ((pending?.c ?? 0) > 0) {
    // Stock is the exception: other tills' movements still count.
    const stock =
      t === "products" && !r.deleted
        ? await stockFromCloud(db, r.sync_id, r.data.stock)
        : null;
    if (stock != null) {
      await db.runAsync("UPDATE products SET stock = ? WHERE sync_id = ?", stock, r.sync_id);
    }
    return "skipped";
  }

  if (r.deleted) {
    try {
      await db.runAsync(`DELETE FROM ${t} WHERE sync_id = ?`, r.sync_id);
    } catch (e) {
      // e.g. a category that still has products here. Kept, and tried again
      // on later syncs rather than forgotten.
      console.warn("Sync: could not delete", t, r.sync_id, e);
      return "wait";
    }
    return "applied";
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
      if (p) {
        v = p.id;
      } else {
        const gone = await db.getFirstAsync<{ x: number }>(
          "SELECT 1 AS x FROM sync_tombstones WHERE table_name = ? AND row_sync_id = ?",
          parent,
          v,
        );
        // Not here yet: wait for it rather than lose the link.
        if (!gone) return "wait";
        // The parent was deleted. Same outcome as deleting it here: the link
        // becomes NULL, or a row that can't exist without it goes with it.
        if (c.notnull) return "skipped";
        v = null;
      }
    }
    if (t === "products" && c.name === "stock") {
      const stock = await stockFromCloud(db, r.sync_id, v);
      if (stock == null) continue; // keep the figure here
      v = stock;
    }
    names.push(c.name);
    values.push(v);
  }

  const existing = await db.getFirstAsync<{ id: number }>(
    `SELECT id FROM ${t} WHERE sync_id = ?`,
    r.sync_id,
  );
  if (existing) {
    if (names.length === 0) return "applied";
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
  return "applied";
}

export type PullResult = {
  applied: number; // rows written locally
  waiting: number; // rows to try again on the next sync
  failed: number; // rows SQLite refused this time (kept and tried again)
};

export type PullOptions = {
  // Also download this device's own changes (after a restore).
  includeOwn?: boolean;
  // Note every row the cloud has in sync_seen (after a restore).
  recordSeen?: boolean;
};

// Upserts parents-first (a product needs its category); deletes children-first
// (a category can't go while it still has products).
function applyOrder(a: RemoteRow, b: RemoteRow): number {
  if (a.deleted !== b.deleted) return a.deleted ? 1 : -1;
  const d = tableOrder(a.table_name) - tableOrder(b.table_name);
  return a.deleted ? -d : d;
}

async function readCursors(db: Db): Promise<Map<string, Cursor>> {
  const rows = await db.getAllAsync<{ table_name: string; txid: number; cursor: number }>(
    "SELECT table_name, txid, cursor FROM sync_cursors",
  );
  return new Map(rows.map((r) => [r.table_name, { txid: r.txid, seq: r.cursor }]));
}

// Rows to download again whatever the cursors say (see dropHeld).
async function fetchRefetch(db: Db, remote: Remote): Promise<{ rows: RemoteRow[]; asked: { t: string; id: string }[] }> {
  const asked = (
    await db.getAllAsync<{ table_name: string; row_sync_id: string }>(
      "SELECT table_name, row_sync_id FROM sync_refetch",
    )
  ).map((r) => ({ t: r.table_name, id: r.row_sync_id }));
  const rows: RemoteRow[] = [];
  for (const t of SYNC_TABLES) {
    const ids = asked.filter((a) => a.t === t).map((a) => a.id);
    for (const part of chunks(ids, 100)) rows.push(...(await remote.fetchRows(t, part)));
  }
  return { rows, asked };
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
  options: PullOptions = {},
): Promise<PullResult> {
  let applied = 0;
  let failed = 0;
  const key = (r: RemoteRow) => `${r.table_name}:${r.sync_id}`;

  const saved = await db.getAllAsync<{ row_json: string }>(
    "SELECT row_json FROM sync_waiting",
  );
  let waiting: RemoteRow[] = saved.map((s) => JSON.parse(s.row_json));
  const refetch = await fetchRefetch(db, remote);
  let first = true;

  for (;;) {
    // One round: up to `batchSize` new rows from every table.
    const cursors = await readCursors(db);
    const fetched: RemoteRow[] = first ? [...refetch.rows] : [];
    const advanced = new Map<SyncTable, Cursor>();
    let more = false;
    for (const t of SYNC_TABLES) {
      const cursor = cursors.get(t) ?? { txid: 0, seq: 0 };
      const rows = await remote.fetchSince(t, cursor, batchSize, !!options.includeOwn);
      if (rows.length === 0) continue;
      if (rows.length >= batchSize) more = true;
      const last = rows[rows.length - 1];
      advanced.set(t, { txid: last.change_txid ?? 0, seq: last.change_seq ?? 0 });
      fetched.push(...rows);
    }
    // Nothing new — but still retry saved waiting rows / refetches once.
    const extra = first && (waiting.length > 0 || refetch.asked.length > 0);
    if (fetched.length === 0 && !extra) break;
    const isFirst = first;
    first = false;

    // Newer versions of a waiting row replace the saved one.
    const byKey = new Map<string, RemoteRow>();
    for (const r of [...waiting, ...fetched]) {
      if (isSyncTable(r.table_name)) byKey.set(key(r), r);
    }
    const batch = [...byKey.values()].sort(applyOrder);

    await writeTxn(async (txn) => {
      await txn.runAsync("UPDATE sync_control SET applying_remote = 1 WHERE id = 1");
      // Deletions first, so rows in this batch that point at them know.
      for (const r of batch) {
        if (r.deleted) await rememberDeleted(txn, r.table_name, r.sync_id);
      }
      if (options.recordSeen) {
        for (const r of fetched) {
          await txn.runAsync(
            "INSERT OR IGNORE INTO sync_seen (table_name, row_sync_id) VALUES (?, ?)",
            r.table_name,
            r.sync_id,
          );
        }
      }
      const stillWaiting: RemoteRow[] = [];
      for (const r of batch) {
        try {
          const res = await applyRow(txn, r);
          if (res === "applied") applied++;
          else if (res === "wait") stillWaiting.push(r);
        } catch (e) {
          // Kept and tried again on the next sync, not dropped.
          console.warn("Sync: could not apply", key(r), e);
          failed++;
          stillWaiting.push(r);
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
      for (const [t, c] of advanced) {
        await txn.runAsync(
          `INSERT INTO sync_cursors (table_name, txid, cursor) VALUES (?, ?, ?)
           ON CONFLICT(table_name) DO UPDATE SET txid = excluded.txid, cursor = excluded.cursor`,
          t,
          c.txid,
          c.seq,
        );
      }
      if (isFirst) {
        for (const a of refetch.asked) {
          await txn.runAsync(
            "DELETE FROM sync_refetch WHERE table_name = ? AND row_sync_id = ?",
            a.t,
            a.id,
          );
        }
      }
      await txn.runAsync("UPDATE sync_control SET applying_remote = 0 WHERE id = 1");
      waiting = stillWaiting;
    });
    if (!more) break;
  }

  return { applied, waiting: waiting.length, failed };
}

// ---------------------------------------------------------------- restore

// The first sync after a backup was restored on this device (markRestored in
// syncSchema.ts has already cleared the file's old sync state). The cloud is
// the main copy, so download all of the shop's rows, this device's own
// included: whatever changed or was added since the backup comes back. Then
// queue for upload only the rows the cloud doesn't have. Changes made here
// since the restore are still in the outbox and win as usual.
export async function resyncAfterRestore(
  db: Db,
  remote: Remote,
  writeTxn: (fn: (txn: Db) => Promise<void>) => Promise<void>,
  batchSize = 200,
): Promise<PullResult> {
  await writeTxn(async (txn) => {
    await txn.execAsync("DELETE FROM sync_seen; DELETE FROM sync_cursors;");
  });
  const res = await pullChanges(db, remote, writeTxn, batchSize, {
    includeOwn: true,
    recordSeen: true,
  });
  await writeTxn(async (txn) => {
    for (const t of SYNC_TABLES) {
      await txn.runAsync(
        `INSERT INTO sync_outbox (table_name, row_sync_id, op, queued_at)
           SELECT '${t}', sync_id, 'upsert', ${NOW_SQL} FROM ${t}
           WHERE sync_id IS NOT NULL
             AND sync_id NOT IN (SELECT row_sync_id FROM sync_seen WHERE table_name = '${t}')
         ON CONFLICT(table_name, row_sync_id) DO NOTHING`,
      );
    }
    await txn.execAsync(
      "DELETE FROM sync_seen; UPDATE sync_control SET restore_pending = 0 WHERE id = 1;",
    );
  });
  return res;
}

// ---------------------------------------------------------------- project

// Make sure this shop's sync progress belongs to the Supabase project at
// `cloudUrl` and the current cloud layout (CLOUD_FORMAT). The download
// positions and the upload queue only make sense for the project and layout
// they were built against: after switching projects (new keys in .env) or
// layouts, the cloud has none of this shop's data in the right place, so
// everything is queued for upload again, downloads start from the beginning
// and stock is uploaded as it stands here. Returns true if it had to start
// over.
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
    // The stock of every product here now goes up once as it stands (not
    // products downloaded later, whose figure comes from the cloud).
    await txn.execAsync(`
      DELETE FROM sync_waiting;
      DELETE FROM sync_cursors;
      DELETE FROM sync_refetch;
      DELETE FROM sync_seen;
      DELETE FROM sync_stock_moves;
      INSERT INTO sync_stock_moves (product_sync_id, reset)
        SELECT sync_id, 1 FROM products WHERE sync_id IS NOT NULL;
    `);
    await txn.runAsync(
      `UPDATE sync_control
       SET pull_cursor = 0, last_synced_at = NULL, cloud_url = ?,
           stock_key = ${UUID_SQL}, restore_pending = 0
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

// Give up uploading a held record. The next sync downloads the cloud's copy
// over it, so this device ends up matching the others (if the cloud never had
// the record, it stays here as it is).
export async function dropHeld(db: Db, id: number) {
  const e = await db.getFirstAsync<{ table_name: string; row_sync_id: string }>(
    "SELECT table_name, row_sync_id FROM sync_outbox WHERE id = ? AND held = 1",
    id,
  );
  if (!e) return;
  await db.runAsync(
    "INSERT OR IGNORE INTO sync_refetch (table_name, row_sync_id) VALUES (?, ?)",
    e.table_name,
    e.row_sync_id,
  );
  await db.runAsync("DELETE FROM sync_outbox WHERE id = ? AND held = 1", id);
}
