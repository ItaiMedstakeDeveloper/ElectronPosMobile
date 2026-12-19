import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import * as db from '@/db/db';
import { localDay } from '@/lib/dates';
import { getDeviceId } from '@/lib/device';
import { readLicense, verifyLicense, type LicenseCheck } from '@/lib/license/verify';
import { notifyLicenseExpiring } from '@/lib/notifications';

// Enforces the offline monthly licence. On boot, on foreground resume, and
// periodically while open it verifies the stored key and exposes the result;
// the app chrome gates access on `status === 'active'`.

type Status = 'loading' | 'active' | 'expired' | 'wrong-device' | 'clock-behind' | 'invalid' | 'none';

type ActivateResult = { ok: true } | { ok: false; error: string };

type LicenseState = {
  status: Status;
  deviceId: string | null;
  expiresAt: Date | null;
  daysLeft: number | null;
  customer: string | null;
  activate: (token: string) => Promise<ActivateResult>;
  refresh: () => Promise<void>;
};

const LicenseContext = createContext<LicenseState | null>(null);

// Re-verify periodically so long-lived POS sessions lock promptly at expiry
// and keep `license_lastseen` advancing without requiring an app restart.
const RECHECK_INTERVAL_MS = 15 * 60 * 1000;

// Start nudging the user to renew when the active licence has this many days (or
// fewer) left. The reminder fires at most once per calendar day.
const EXPIRY_WARN_DAYS = 3;

// Development-only licence bypass, for testing without a key. Needs
// EXPO_PUBLIC_SKIP_LICENSE=1 in .env AND a development build: `__DEV__` is
// false in release builds, so a shipped app always enforces the licence.
const DEV_SKIP_LICENSE = __DEV__ && process.env.EXPO_PUBLIC_SKIP_LICENSE === '1';

function messageFor(check: LicenseCheck): string {
  switch (check.status) {
    case 'expired':
      return `This licence expired on ${check.expiresAt.toLocaleDateString()}. Please renew to continue.`;
    case 'wrong-device':
      return 'This licence was issued for a different device. Send us this device\'s ID for a new key.';
    case 'clock-behind':
      return 'Your device date and time appear to be set in the past. Please set the correct date and time and try again.';
    default:
      return 'That licence key is not valid. Check for typos and try again.';
  }
}

export function LicenseProvider({ children }: { children: React.ReactNode }) {
  const [status, setStatus] = useState<Status>('loading');
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [expiresAt, setExpiresAt] = useState<Date | null>(null);
  const [daysLeft, setDaysLeft] = useState<number | null>(null);
  const [customer, setCustomer] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const inFlightRef = useRef<Promise<void> | null>(null);

  // Read the clock, and never let it move backwards past the recorded
  // high-water mark (Date.now() is UTC epoch time, so timezone/DST changes
  // never move it backwards; only manual clock tampering does).
  //
  // The mark is capped at `capSec`: one second past the expiry of the key the
  // device has (see capFor). Past that the key is expired whatever the clock
  // says, so winding the clock back can't revive it, yet a clock set years
  // ahead by mistake can't push the mark there: once the clock is put right,
  // a new key (expiring later) activates normally.
  const monotonicNowSec = async (capSec: number, floorSec = 0): Promise<number> => {
    const nowSec = Math.floor(Date.now() / 1000);
    let lastSeen = 0;
    try {
      const settings = await db.getAppSettings();
      lastSeen = Number(settings['license_lastseen']) || 0;
    } catch {
      /* ignore */
    }
    // No genuine key on the device: nothing to cap against. Leave the mark
    // as it is (writing min(…, 0) would wipe it) and use the clock.
    if (capSec <= 0) return Math.max(nowSec, floorSec);
    const effective = Math.max(nowSec, Math.min(lastSeen, capSec), floorSec);
    // Advance the high-water mark (or bring one recorded before the cap back
    // down to it).
    const mark = Math.min(effective, capSec);
    if (mark !== lastSeen && (mark > lastSeen || lastSeen > capSec)) {
      try {
        await db.setAppSetting('license_lastseen', String(mark));
      } catch {
        /* ignore */
      }
    }
    return effective;
  };

  // The cap for the mark: just past the expiry of a genuine key; 0 (no mark)
  // when the device has none.
  const capFor = (token: string): number => {
    const payload = token ? readLicense(token) : null;
    return payload ? payload.exp + 1 : 0;
  };

  const storedToken = async (): Promise<string> => {
    try {
      return (await db.getAppSettings())['license_token'] || '';
    } catch {
      return '';
    }
  };

  const applyCheck = (check: LicenseCheck) => {
    if (check.status === 'active') {
      setStatus('active');
      setExpiresAt(check.expiresAt);
      setDaysLeft(check.daysLeft);
      setCustomer(check.payload.cid ?? null);
    } else if (check.status === 'expired') {
      setStatus('expired');
      setExpiresAt(check.expiresAt);
      setDaysLeft(0);
      setCustomer(check.payload.cid ?? null);
    } else if (check.status === 'wrong-device') {
      setStatus('wrong-device');
      setExpiresAt(null);
      setDaysLeft(null);
      setCustomer(check.payload.cid ?? null);
    } else if (check.status === 'clock-behind') {
      setStatus('clock-behind');
      setExpiresAt(null);
      setDaysLeft(null);
      setCustomer(check.payload.cid ?? null);
    } else {
      setStatus('invalid');
      setExpiresAt(null);
      setDaysLeft(null);
      setCustomer(null);
    }
  };

  // When an active licence is within EXPIRY_WARN_DAYS of expiry, post one local
  // reminder per calendar day. The day guard stops the frequent re-checks (boot,
  // foreground resume, 15-min interval) from firing it repeatedly.
  const maybeNotifyExpiring = async (daysLeft: number | null) => {
    if (daysLeft == null || daysLeft < 0 || daysLeft > EXPIRY_WARN_DAYS) return;
    const todayKey = localDay();
    try {
      const settings = await db.getAppSettings();
      if (settings['license_expiry_notified_on'] === todayKey) return;
      await db.setAppSetting('license_expiry_notified_on', todayKey);
    } catch {
      return;
    }
    await notifyLicenseExpiring(daysLeft);
  };

  const runRefresh = async () => {
    const id = await getDeviceId();
    if (!mountedRef.current) return;
    setDeviceId(id);
    if (DEV_SKIP_LICENSE) {
      setStatus('active');
      setExpiresAt(null);
      setDaysLeft(null);
      setCustomer('Development (licence skipped)');
      return;
    }
    let token = '';
    try {
      const settings = await db.getAppSettings();
      token = settings['license_token'] || '';
    } catch {
      /* ignore */
    }
    if (!mountedRef.current) return;
    if (!token) {
      setStatus('none');
      setExpiresAt(null);
      setDaysLeft(null);
      setCustomer(null);
      return;
    }
    const nowSec = await monotonicNowSec(capFor(token));
    if (!mountedRef.current) return;
    const check = verifyLicense(token, id, nowSec);
    applyCheck(check);
    if (check.status === 'active') void maybeNotifyExpiring(check.daysLeft);
  };

  const refresh = () => {
    if (inFlightRef.current) return inFlightRef.current;
    const p = runRefresh().finally(() => {
      if (inFlightRef.current === p) inFlightRef.current = null;
    });
    inFlightRef.current = p;
    return p;
  };

  useEffect(() => {
    mountedRef.current = true;
    refresh().catch(() => {
      if (mountedRef.current) setStatus('none');
    });

    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        refresh().catch(() => {});
      }
    });

    const interval = setInterval(() => {
      if (AppState.currentState !== 'background') {
        refresh().catch(() => {});
      }
    }, RECHECK_INTERVAL_MS);

    return () => {
      mountedRef.current = false;
      sub.remove();
      clearInterval(interval);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const activate = async (token: string): Promise<ActivateResult> => {
    const id = deviceId || (await getDeviceId());
    setDeviceId(id);
    // Judged by the mark the current key allows: a later-expiring key is never
    // refused because of a clock that was once set too far ahead.
    const nowSec = await monotonicNowSec(capFor(await storedToken()));
    const check = verifyLicense(token, id, nowSec);
    if (check.status !== 'active') {
      // Reflect why it failed in the UI, but do not persist a bad/expired key.
      applyCheck(check);
      return { ok: false, error: messageFor(check) };
    }
    try {
      await db.setAppSetting('license_token', token.trim());
    } catch {
      return { ok: false, error: 'Could not save the licence on this device. Please try again.' };
    }
    // The mark for the new key: now, or its issue time if later, and never
    // earlier than the mark already here (so re-entering a key with the clock
    // wound back can't move the mark back and stretch the key). Capped at the
    // new key's expiry, as every mark is (see monotonicNowSec).
    let lastSeen = 0;
    try {
      lastSeen = Number((await db.getAppSettings())['license_lastseen']) || 0;
    } catch {
      /* none recorded */
    }
    const fresh = Math.max(
      Math.floor(Date.now() / 1000),
      check.payload.iat || 0,
      Math.min(lastSeen, check.payload.exp + 1),
    );
    try {
      await db.setAppSetting('license_lastseen', String(fresh));
    } catch {
      /* the next check records it */
    }
    applyCheck(verifyLicense(token, id, fresh));
    return { ok: true };
  };

  const value = useMemo<LicenseState>(
    () => ({
      status,
      deviceId,
      expiresAt,
      daysLeft,
      customer,
      activate,
      refresh,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [status, deviceId, expiresAt, daysLeft, customer],
  );

  return <LicenseContext.Provider value={value}>{children}</LicenseContext.Provider>;
}

export function useLicense(): LicenseState {
  const ctx = useContext(LicenseContext);
  if (!ctx) throw new Error('useLicense must be used within a LicenseProvider');
  return ctx;
}
