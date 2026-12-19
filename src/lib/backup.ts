import * as FileSystem from "expo-file-system/legacy";
import * as Sharing from "expo-sharing";
import * as SQLite from "expo-sqlite";
import * as meta from "@/db/meta";
import * as db from "@/db/db";
import { listShops } from "@/db/meta";
import { pauseSync } from "@/lib/sync";

// When restoring, keep THIS device's own identity + licence rather than the
// backup's, so a backup file can't be used to move a licence onto another
// device (and a same-device restore keeps working). Set to false to make restore
// bring back the licence that was in the backup instead.
const PRESERVE_LICENSE_ON_RESTORE = true;
const PRESERVED_KEYS = [
  "device_id",
  "device_phone", // which phone device_id belongs to (src/lib/device.ts)
  "license_token",
  "license_lastseen",
];

// Full-device backup. Every shop keeps its data in its own SQLite file plus the
// shared meta database (see src/db/meta.ts). A backup bundles all of them into a
// single JSON envelope (each database is stored as base64 of its raw file), then
// hands that file to the OS Share sheet so the user can save it to Google Drive,
// WhatsApp, email, a USB drive, etc.

const SQLITE_DIR = FileSystem.documentDirectory + "SQLite/";
const META_DB = "pos_meta.db";

export type BackupResult =
  | { ok: true; fileName: string; shops: number }
  | { ok: false; error: string };

// Fold the write-ahead log back into the main .db file so the copy we read is
// complete and consistent. Opening a second connection is safe with WAL.
async function checkpoint(name: string): Promise<void> {
  try {
    const d = await SQLite.openDatabaseAsync(name);
    await d.execAsync("PRAGMA wal_checkpoint(TRUNCATE);");
    await d.closeAsync();
  } catch {
    /* database may not exist yet — skip it */
  }
}

async function fileToBase64(name: string): Promise<string | null> {
  const uri = SQLITE_DIR + name;
  const info = await FileSystem.getInfoAsync(uri);
  if (!info.exists) return null;
  return FileSystem.readAsStringAsync(uri, {
    encoding: FileSystem.EncodingType.Base64,
  });
}

export async function exportBackup(): Promise<BackupResult> {
  try {
    const shops = await listShops();
    // Meta first, then every shop's data file (de-duplicated).
    const names = Array.from(new Set([META_DB, ...shops.map((s) => s.dbFile)]));

    const databases: Record<string, string> = {};
    for (const name of names) {
      await checkpoint(name);
      const b64 = await fileToBase64(name);
      if (b64 != null) databases[name] = b64;
    }

    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const tag = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}`;

    const envelope = {
      format: "electronpos-backup",
      version: 1,
      createdAt: now.toISOString(),
      shops: shops.map((s) => ({ id: s.id, name: s.name, dbFile: s.dbFile })),
      databases,
    };

    const fileName = `electronpos-backup-${tag}.json`;
    const uri = FileSystem.cacheDirectory + fileName;
    await FileSystem.writeAsStringAsync(uri, JSON.stringify(envelope));

    if (!(await Sharing.isAvailableAsync())) {
      return { ok: false, error: "Sharing isn't available on this device." };
    }
    await Sharing.shareAsync(uri, {
      mimeType: "application/json",
      dialogTitle: "Export POS backup",
      UTI: "public.json",
    });

    return { ok: true, fileName, shops: shops.length };
  } catch (e) {
    console.error("Backup export failed", e);
    return { ok: false, error: "Could not create the backup. Please try again." };
  }
}

export type RestoreResult =
  | { ok: true; shops: number }
  | { ok: false; error: string };

// Restore from a backup file created by exportBackup(). Overwrites every local
// database with the contents of the backup. DESTRUCTIVE — the caller must
// confirm first, and must reload the app afterwards (see ShopContext.reloadAfterRestore).
export async function restoreBackup(uri: string): Promise<RestoreResult> {
  // Never overwrite the database files while a cloud sync is writing to them.
  return pauseSync(() => restoreBackupNow(uri));
}

async function restoreBackupNow(uri: string): Promise<RestoreResult> {
  try {
    const raw = await FileSystem.readAsStringAsync(uri);
    let env: any;
    try {
      env = JSON.parse(raw);
    } catch {
      return { ok: false, error: "That file isn't a valid backup." };
    }
    if (!env || env.format !== "electronpos-backup" || !env.databases) {
      return { ok: false, error: "That file isn't an Electron POS backup." };
    }
    // Every file name must be one the app would make (no folders, no "..")
    // and every entry real data, checked before anything is written: a
    // tampered backup could otherwise overwrite files outside the SQLite
    // folder.
    const entries = Object.entries(env.databases as Record<string, unknown>);
    if (
      entries.length === 0 ||
      !entries.some(([name]) => name === META_DB) ||
      entries.some(([name, b64]) => !meta.isSafeDbFile(name) || typeof b64 !== "string" || !b64)
    ) {
      return { ok: false, error: "That backup file is damaged or has been changed, so it wasn't restored." };
    }

    // Snapshot this device's identity/licence before we overwrite meta.
    const preserved: Record<string, string> = {};
    if (PRESERVE_LICENSE_ON_RESTORE) {
      const current = await meta.getMetaSettings();
      // One this device doesn't have is cleared, never taken from the backup.
      for (const k of PRESERVED_KEYS) preserved[k] = current[k] ?? "";
    }

    // Release open connections so the files can be replaced.
    await db.closeActiveDb();
    await meta.closeMeta();

    // Make sure the SQLite directory exists, then write each database back and
    // drop stale WAL/SHM sidecars so the restored file is authoritative.
    await FileSystem.makeDirectoryAsync(SQLITE_DIR, { intermediates: true }).catch(() => {});
    const databases = env.databases as Record<string, string>;
    for (const [name, b64] of Object.entries(databases)) {
      const target = SQLITE_DIR + name;
      await FileSystem.writeAsStringAsync(target, b64, {
        encoding: FileSystem.EncodingType.Base64,
      });
      await FileSystem.deleteAsync(target + "-wal", { idempotent: true });
      await FileSystem.deleteAsync(target + "-shm", { idempotent: true });
    }

    // Reopen meta and re-apply this device's preserved settings.
    await meta.initMeta();
    for (const [k, v] of Object.entries(preserved)) {
      await meta.setMetaSetting(k, v);
    }
    // The backup carries whoever was logged in when it was made: never log
    // that person in here without their password. Neither is this device's
    // login kept: the same account number may be someone else in the backup.
    // Everyone logs in again (the Backup screen signs out after a restore).
    await meta.clearSession();
    // Each restored shop file holds the sync state of the backup's day. Have
    // it rebuilt from the cloud when the file is next opened (db.initDb), so
    // the cloud's newer data comes back and stale changes aren't re-uploaded.
    for (const name of Object.keys(databases)) {
      if (name !== META_DB) await meta.setMetaSetting(db.restoredFlagKey(name), "1");
    }

    const shops = await meta.listShops();
    return { ok: true, shops: shops.length };
  } catch (e) {
    console.error("Backup restore failed", e);
    return { ok: false, error: "Could not restore the backup. Please try again." };
  }
}
