import { Platform } from 'react-native';
import * as Application from 'expo-application';
import * as Crypto from 'expo-crypto';
import * as db from '@/db/db';

// The identifier a licence is bound to, so one key can't unlock unlimited
// tills. Also tells the cloud which till made a change (src/lib/sync.ts).
//
// On Android it comes from the phone itself (ANDROID_ID): clearing the app's
// data or reinstalling gives the same id, so the customer's key keeps working,
// while copying the app's data to another phone doesn't carry the licence
// across (that phone's id differs). It only changes on a factory reset.
//
// The id is saved with the phone it belongs to (device_phone). Saved data
// that came from another phone (a Google or adb backup, a copied folder) is
// ignored, so its key doesn't fit here. An id saved before this version (a
// random one) is kept and tied to this phone from now on, so a key issued, or
// being issued, for it still fits.

let cached: string | null = null;

// An id that the same build has seen from many phones (an old Android bug):
// never treat it as one phone's.
const BROKEN_ANDROID_IDS = new Set(['9774d56d682e549c']);

// The phone's own id, shaped like the random ids used before (a UUID), so the
// Licence screen and the key generator need no change. Hashed: the raw
// ANDROID_ID is never shown or put in a key.
async function phoneId(): Promise<string | null> {
  if (Platform.OS !== 'android') return null;
  let raw = '';
  try {
    raw = (Application.getAndroidId() || '').trim().toLowerCase();
  } catch {
    return null;
  }
  if (!raw || BROKEN_ANDROID_IDS.has(raw) || /^0+$/.test(raw)) return null;
  const h = await Crypto.digestStringAsync(
    Crypto.CryptoDigestAlgorithm.SHA256,
    `electronpos-device:${raw}`,
  );
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export async function getDeviceId(): Promise<string> {
  if (cached) return cached;
  try {
    const settings = await db.getAppSettings();
    const stored = settings['device_id'] || '';
    const owner = settings['device_phone'] || ''; // the phone `stored` belongs to
    const phone = await phoneId();
    let id: string;
    if (!phone) id = stored || Crypto.randomUUID(); // no usable phone id: as before
    else if (stored && (owner === phone || !owner)) id = stored; // this phone's (or from before)
    else id = phone; // new install, cleared data, or data from another phone
    if (id !== stored) await db.setAppSetting('device_id', id);
    if (phone && owner !== phone) await db.setAppSetting('device_phone', phone);
    cached = id;
    return id;
  } catch {
    // If SQLite is unavailable, use the phone's id, or one just for this session.
    if (!cached) cached = (await phoneId().catch(() => null)) ?? Crypto.randomUUID();
    return cached;
  }
}
