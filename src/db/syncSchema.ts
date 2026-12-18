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

const SCHEMA_VERSION = 1;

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

    -- Per cloud table: the change number we've downloaded up to.
    CREATE TABLE IF NOT EXISTS sync_cursors (
      table_name TEXT PRIMARY KEY,
      cursor INTEGER NOT NULL DEFAULT 0
    );
  `);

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

  // If the app was killed while applying downloaded rows, the triggers would
  // stay off and local changes would silently stop being queued.
  await db.runAsync("UPDATE sync_control SET applying_remote = 0 WHERE id = 1");

  const ctl = await db.getFirstAsync<{ schema_version: number }>(
    "SELECT schema_version FROM sync_control WHERE id = 1",
  );
  if ((ctl?.schema_version ?? 0) >= SCHEMA_VERSION) return;

  // First run on this shop file: give every existing row a UUID, install the
  // triggers, and queue everything already here for its first upload.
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
    await db.runAsync(
      "UPDATE sync_control SET schema_version = ? WHERE id = 1",
      SCHEMA_VERSION,
    );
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
