import type * as SQLite from "expo-sqlite";

// Local groundwork for cloud sync (Supabase), added to every shop database.
//
// The existing integer ids stay as they are, so no screen or query changes.
// Instead every synced table gets:
//   • `sync_id` — a UUID that identifies the row on every device and in the
//     cloud. Integer ids clash between devices (both create "sale #5"); UUIDs
//     don't.
//   • triggers that record every insert / update / delete in `sync_outbox`, the
//     queue of changes still to upload. The app's save functions don't need to
//     know sync exists.
//
// `sync_control.applying_remote` switches the triggers off while the sync
// engine writes rows it downloaded, so they aren't queued to upload again.

// Synced tables, parents before children (the order changes are uploaded in).
// `users` is deliberately absent: staff passwords never leave the device.
export const SYNC_TABLES = [
  "categories",
  "products",
  "customers",
  "suppliers",
  "purchase_orders",
  "purchase_order_item",
  "g_r_v_s",
  "stocks",
  "sales",
  "sale_items",
  "stock_adjustments",
] as const;
export type SyncTable = (typeof SYNC_TABLES)[number];

// 1 = sync ids, outbox triggers. 2 = stock movement tracking (below).
// 3 = deleting a product / supplier keeps its stock adjustments / purchase
//     orders (foreign keys rebuilt from ON DELETE CASCADE to SET NULL).
const SCHEMA_VERSION = 3;

// Tables whose foreign key used to delete them with their parent. Each is
// rebuilt once to its current shape (as in db.ts initDb), keeping its rows.
const SET_NULL_REBUILDS: { table: SyncTable; column: string; create: string }[] = [
  {
    table: "stock_adjustments",
    column: "product_id",
    create: `CREATE TABLE stock_adjustments__new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER,
      type TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      note TEXT,
      created_at TEXT,
      sync_id TEXT,
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE SET NULL
    )`,
  },
  {
    table: "purchase_orders",
    column: "supplier_id",
    create: `CREATE TABLE purchase_orders__new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      supplier_id INTEGER,
      purchaseorder_date TEXT NOT NULL,
      payment_method TEXT NOT NULL DEFAULT 'Credit',
      expected_date TEXT,
      delivery_instructions TEXT,
      supplier_invoicenumber TEXT,
      total REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT,
      updated_at TEXT,
      sync_id TEXT,
      FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE SET NULL
    )`,
  },
];

async function needsSetNullRebuild(
  db: SQLite.SQLiteDatabase,
  table: string,
  column: string,
): Promise<boolean> {
  const fks = await db.getAllAsync<{ from: string; on_delete: string }>(
    `PRAGMA foreign_key_list(${table})`,
  );
  const fk = fks.find((f) => f.from === column);
  const cols = await db.getAllAsync<{ name: string; notnull: number }>(
    `PRAGMA table_info(${table})`,
  );
  const notNull = cols.some((c) => c.name === column && c.notnull === 1);
  return notNull || (!!fk && fk.on_delete.toUpperCase() !== "SET NULL");
}

// Rebuild the tables in SET_NULL_REBUILDS that still have the old foreign key:
// SQLite can't change one in place. Rows (and their sync ids) are copied as
// they are and nothing is queued for upload (the sync triggers are put back
// only after the copy). Foreign keys are off meanwhile, as SQLite requires,
// so dropping the old table doesn't cascade.
async function rebuildSetNullForeignKeys(db: SQLite.SQLiteDatabase): Promise<void> {
  const todo: typeof SET_NULL_REBUILDS = [];
  for (const r of SET_NULL_REBUILDS) {
    if (await needsSetNullRebuild(db, r.table, r.column)) todo.push(r);
  }
  await db.execAsync("PRAGMA foreign_keys = OFF");
  try {
    await db.withTransactionAsync(async () => {
      for (const r of todo) {
        const t = r.table;
        await db.execAsync(`DROP TABLE IF EXISTS ${t}__new; ${r.create};`);
        const oldCols = await db.getAllAsync<{ name: string; type: string }>(
          `PRAGMA table_info(${t})`,
        );
        const newCols = new Set(
          (await db.getAllAsync<{ name: string }>(`PRAGMA table_info(${t}__new)`)).map((c) => c.name),
        );
        // Keep any column a later version added that the definition above lacks.
        for (const c of oldCols) {
          if (!newCols.has(c.name)) {
            await db.execAsync(`ALTER TABLE ${t}__new ADD COLUMN "${c.name}" ${c.type}`);
          }
        }
        const cols = oldCols.map((c) => `"${c.name}"`).join(", ");
        await db.execAsync(`
          INSERT INTO ${t}__new (${cols}) SELECT ${cols} FROM ${t};
          DROP TABLE ${t};
          ALTER TABLE ${t}__new RENAME TO ${t};
          CREATE UNIQUE INDEX IF NOT EXISTS idx_${t}_sync_id ON ${t}(sync_id);
          ${triggerSql(t)}
        `);
      }
      await db.runAsync("UPDATE sync_control SET schema_version = 3 WHERE id = 1");
    });
  } catch (e) {
    // Rolled back: the tables are as they were and the app works as before.
    // Tried again at the next start.
    console.warn("Could not rebuild the foreign keys (will retry)", e);
  } finally {
    await db.execAsync("PRAGMA foreign_keys = ON");
  }
}

// A random version-4 UUID generated inside SQLite (the same text format
// Postgres' uuid type accepts).
export const UUID_SQL = `lower(
  hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' ||
  substr(hex(randomblob(2)), 2) || '-' ||
  substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' ||
  hex(randomblob(6))
)`;

export const NOW_SQL = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;
const TRIGGERS_ON = `(SELECT applying_remote FROM sync_control WHERE id = 1) = 0`;

// Re-queue a row. A later change replaces an earlier one for the same row, and
// resets the retry count so a record an admin stopped retrying is tried again.
export const ENQUEUE_CONFLICT = `ON CONFLICT(table_name, row_sync_id) DO UPDATE SET
      op = excluded.op, queued_at = excluded.queued_at,
      attempts = 0, last_error = NULL, held = 0`;

function triggerSql(t: SyncTable): string {
  return `
    CREATE TRIGGER IF NOT EXISTS sync_${t}_ins AFTER INSERT ON ${t}
    WHEN ${TRIGGERS_ON}
    BEGIN
      UPDATE ${t} SET sync_id = ${UUID_SQL} WHERE rowid = NEW.rowid AND sync_id IS NULL;
      INSERT INTO sync_outbox (table_name, row_sync_id, op, queued_at)
        SELECT '${t}', sync_id, 'upsert', ${NOW_SQL} FROM ${t} WHERE rowid = NEW.rowid
      ${ENQUEUE_CONFLICT};
    END;

    CREATE TRIGGER IF NOT EXISTS sync_${t}_upd AFTER UPDATE ON ${t}
    WHEN ${TRIGGERS_ON} AND NEW.sync_id IS NOT NULL
    BEGIN
      INSERT INTO sync_outbox (table_name, row_sync_id, op, queued_at)
        VALUES ('${t}', NEW.sync_id, 'upsert', ${NOW_SQL})
      ${ENQUEUE_CONFLICT};
    END;

    CREATE TRIGGER IF NOT EXISTS sync_${t}_del AFTER DELETE ON ${t}
    WHEN ${TRIGGERS_ON} AND OLD.sync_id IS NOT NULL
    BEGIN
      INSERT INTO sync_outbox (table_name, row_sync_id, op, queued_at)
        VALUES ('${t}', OLD.sync_id, 'delete', ${NOW_SQL})
      ${ENQUEUE_CONFLICT};
    END;
  `;
}

async function hasColumn(
  db: Pick<SQLite.SQLiteDatabase, "getAllAsync">,
  table: string,
  column: string,
): Promise<boolean> {
  const cols = await db.getAllAsync<{ name: string }>(
    `PRAGMA table_info(${table})`,
  );
  return cols.some((c) => c.name === column);
}

// Run on every start, after the shop tables exist (end of db.initDb). Safe to
// repeat: each step only does work that hasn't been done yet.
export async function ensureSyncSchema(
  db: SQLite.SQLiteDatabase,
): Promise<void> {
  await db.execAsync(`
    CREATE TABLE IF NOT EXISTS sync_control (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      applying_remote INTEGER NOT NULL DEFAULT 0,
      schema_version INTEGER NOT NULL DEFAULT 0
    );
    INSERT OR IGNORE INTO sync_control (id) VALUES (1);

    CREATE TABLE IF NOT EXISTS sync_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      table_name TEXT NOT NULL,
      row_sync_id TEXT NOT NULL,
      op TEXT NOT NULL,                     -- 'upsert' | 'delete'
      queued_at TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,  -- failed upload attempts
      last_error TEXT,
      held INTEGER NOT NULL DEFAULT 0,      -- 1 = needs review, not retried
      UNIQUE (table_name, row_sync_id)
    );

    -- Downloaded rows waiting for a parent row that hasn't arrived yet (e.g. a
    -- sale line whose sale failed to upload on the other device). Retried on
    -- every pull.
    CREATE TABLE IF NOT EXISTS sync_waiting (
      table_name TEXT NOT NULL,
      row_sync_id TEXT NOT NULL,
      row_json TEXT NOT NULL,
      PRIMARY KEY (table_name, row_sync_id)
    );

    -- Per cloud table: how far we've downloaded. Cloud rows are read in
    -- (change_txid, change_seq) order; \`txid\` and \`cursor\` are the last pair
    -- seen (see sync_fetch in supabase/schema.sql).
    CREATE TABLE IF NOT EXISTS sync_cursors (
      table_name TEXT PRIMARY KEY,
      cursor INTEGER NOT NULL DEFAULT 0
    );

    -- Rows known to be deleted (here or in the cloud). A downloaded row that
    -- points at one of them gets NULL there instead of waiting forever for a
    -- parent that will never come.
    CREATE TABLE IF NOT EXISTS sync_tombstones (
      table_name TEXT NOT NULL,
      row_sync_id TEXT NOT NULL,
      PRIMARY KEY (table_name, row_sync_id)
    );

    -- Rows to download again on the next sync whatever the cursors say (a held
    -- change an admin stopped retrying: the cloud's copy replaces ours).
    CREATE TABLE IF NOT EXISTS sync_refetch (
      table_name TEXT NOT NULL,
      row_sync_id TEXT NOT NULL,
      PRIMARY KEY (table_name, row_sync_id)
    );

    -- Rows the cloud has, collected during the full download after a restore.
    CREATE TABLE IF NOT EXISTS sync_seen (
      table_name TEXT NOT NULL,
      row_sync_id TEXT NOT NULL,
      PRIMARY KEY (table_name, row_sync_id)
    );

    -- Stock movements made on this device, per product. Stock is uploaded as
    -- movements, not as the number on the shelf, so two tills selling the same
    -- product both count. \`total\` = every movement since \`stock_key\` was set
    -- (sync_control); \`sent\` = the part of it the cloud has confirmed;
    -- \`reset\` = 1: upload this product's stock as an absolute number once
    -- (it was here when the shop moved to another project).
    CREATE TABLE IF NOT EXISTS sync_stock_moves (
      product_sync_id TEXT PRIMARY KEY,
      total REAL NOT NULL DEFAULT 0,
      sent REAL NOT NULL DEFAULT 0,
      reset INTEGER NOT NULL DEFAULT 0
    );
  `);
  if (!(await hasColumn(db, "sync_cursors", "txid"))) {
    await db.execAsync(
      "ALTER TABLE sync_cursors ADD COLUMN txid INTEGER NOT NULL DEFAULT 0",
    );
  }

  // Per-shop sync progress lives in this shop's own file:
  //   pull_cursor    — unused since the cloud moved to one table per table
  //                    (download positions are in sync_cursors now).
  //   last_synced_at — ISO time of the last successful sync.
  //   cloud_url      — the Supabase project those two refer to. When the app
  //                    is pointed at another project, progress starts over
  //                    (see relinkToCloud in src/lib/syncEngine.ts).
  if (!(await hasColumn(db, "sync_control", "cloud_url"))) {
    await db.execAsync("ALTER TABLE sync_control ADD COLUMN cloud_url TEXT");
  }
  if (!(await hasColumn(db, "sync_control", "pull_cursor"))) {
    await db.execAsync(
      "ALTER TABLE sync_control ADD COLUMN pull_cursor INTEGER NOT NULL DEFAULT 0",
    );
  }
  if (!(await hasColumn(db, "sync_control", "last_synced_at"))) {
    await db.execAsync("ALTER TABLE sync_control ADD COLUMN last_synced_at TEXT");
  }
  //   stock_key       — names this device's stock movement counter in the
  //                     cloud. A new one starts the count from zero (after a
  //                     restore or a move to another project).
  //   restore_pending — 1 = a backup was restored; the next sync downloads
  //                     everything from the cloud (see resyncAfterRestore).
  if (!(await hasColumn(db, "sync_control", "stock_key"))) {
    await db.execAsync("ALTER TABLE sync_control ADD COLUMN stock_key TEXT");
  }
  if (!(await hasColumn(db, "sync_control", "restore_pending"))) {
    await db.execAsync(
      "ALTER TABLE sync_control ADD COLUMN restore_pending INTEGER NOT NULL DEFAULT 0",
    );
  }
  await db.runAsync(
    `UPDATE sync_control SET stock_key = ${UUID_SQL} WHERE id = 1 AND stock_key IS NULL`,
  );

  // If the app was killed while applying downloaded rows, the triggers would
  // stay off and local changes would silently stop being queued.
  await db.runAsync("UPDATE sync_control SET applying_remote = 0 WHERE id = 1");

  const ctl = await db.getFirstAsync<{ schema_version: number }>(
    "SELECT schema_version FROM sync_control WHERE id = 1",
  );
  const version = ctl?.schema_version ?? 0;
  if (version >= SCHEMA_VERSION) return;

  if (version < 1) await installSyncIds(db);
  if (version < 2) {
    // Every change to a product's stock made on this device (a sale, a GRV, a
    // write-off, an edit) adds to its movement total. Changes downloaded from
    // the cloud don't count: they are other devices' movements.
    await db.withTransactionAsync(async () => {
      await db.execAsync(`
        CREATE TRIGGER IF NOT EXISTS sync_products_stock
        AFTER UPDATE OF stock ON products
        WHEN ${TRIGGERS_ON} AND NEW.sync_id IS NOT NULL AND NEW.stock IS NOT OLD.stock
        BEGIN
          INSERT INTO sync_stock_moves (product_sync_id, total)
            VALUES (NEW.sync_id, NEW.stock - OLD.stock)
          ON CONFLICT(product_sync_id) DO UPDATE SET total = total + excluded.total;
        END;
      `);
      await db.runAsync("UPDATE sync_control SET schema_version = 2 WHERE id = 1");
    });
  }
  if (version < 3) await rebuildSetNullForeignKeys(db);
}

// After a backup was restored over this shop's file. The file's sync state is
// from the day of the backup: its upload queue holds changes the cloud got
// long ago, its download positions are old, and its stock movement count no
// longer matches the cloud's. Clear all of it and have the next sync rebuild
// it from the cloud (see resyncAfterRestore in src/lib/syncEngine.ts). Runs
// when the restored file is first opened, before any sale can be made on it.
const RESTORED_SYNC_STATE_SQL = `
  DELETE FROM sync_outbox;
  DELETE FROM sync_waiting;
  DELETE FROM sync_cursors;
  DELETE FROM sync_refetch;
  DELETE FROM sync_seen;
  DELETE FROM sync_stock_moves;
  UPDATE sync_control
    SET restore_pending = 1, stock_key = ${UUID_SQL}
    WHERE id = 1;
`;

export async function markRestored(db: SQLite.SQLiteDatabase): Promise<void> {
  await db.withTransactionAsync(async () => {
    await db.execAsync(RESTORED_SYNC_STATE_SQL);
  });
}

// Sync Data → "Restore from online backup": empty this shop file so the next
// sync fills it with a shop's online copy (the shop's online id is switched
// by the caller). Every synced table is emptied with the triggers off, so no
// deletion is queued for upload; then the file is marked restored, which makes
// the next sync download the whole shop, this device's own uploads included
// (resyncAfterRestore). Runs inside the caller's transaction.
export async function emptyForCloudRestore(txn: {
  execAsync(sql: string): Promise<unknown>;
}): Promise<void> {
  await txn.execAsync(`
    UPDATE sync_control SET applying_remote = 1 WHERE id = 1;
    ${[...SYNC_TABLES].reverse().map((t) => `DELETE FROM ${t};`).join("\n    ")}
    DELETE FROM sync_tombstones;
    ${RESTORED_SYNC_STATE_SQL}
    UPDATE sync_control SET applying_remote = 0 WHERE id = 1;
  `);
}

// First run on a shop file: give every existing row a UUID, install the
// triggers, and queue everything already here for its first upload.
async function installSyncIds(db: SQLite.SQLiteDatabase): Promise<void> {
  await db.withTransactionAsync(async () => {
    for (const t of SYNC_TABLES) {
      if (!(await hasColumn(db, t, "sync_id"))) {
        await db.execAsync(`ALTER TABLE ${t} ADD COLUMN sync_id TEXT`);
      }
      await db.execAsync(`
        UPDATE ${t} SET sync_id = ${UUID_SQL} WHERE sync_id IS NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_${t}_sync_id ON ${t}(sync_id);
        ${triggerSql(t)}
        INSERT INTO sync_outbox (table_name, row_sync_id, op, queued_at)
          SELECT '${t}', sync_id, 'upsert', ${NOW_SQL} FROM ${t} WHERE true
        ON CONFLICT(table_name, row_sync_id) DO NOTHING;
      `);
    }
    await db.runAsync("UPDATE sync_control SET schema_version = 1 WHERE id = 1");
  });
}

export type OutboxCounts = Record<SyncTable, { pending: number; held: number }>;

// How many changes per table are waiting to upload, and how many are held for
// an admin's review.
export async function getOutboxCounts(
  db: SQLite.SQLiteDatabase,
): Promise<OutboxCounts> {
  const out = Object.fromEntries(
    SYNC_TABLES.map((t) => [t, { pending: 0, held: 0 }]),
  ) as OutboxCounts;
  const rows = await db.getAllAsync<{
    table_name: string;
    held: number;
    c: number;
  }>(
    "SELECT table_name, held, COUNT(*) AS c FROM sync_outbox GROUP BY table_name, held",
  );
  for (const r of rows) {
    const entry = out[r.table_name as SyncTable];
    if (!entry) continue;
    if (r.held) entry.held += r.c;
    else entry.pending += r.c;
  }
  return out;
}
