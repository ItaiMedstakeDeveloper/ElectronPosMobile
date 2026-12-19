import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import * as db from '@/db/db';
import * as meta from '@/db/meta';
import type { AppUser, UserRole } from '@/data/mockData';
import { getOnlineOwnerId, linkCloudAccount } from '@/lib/sync';
import { useShop } from '@/context/ShopContext';

type BackupRole = { owner: boolean; access: boolean };
const NO_BACKUP_ROLE: BackupRole = { owner: false, access: false };

// `user`'s part in online backup: the shop's online owner (getOnlineOwnerId),
// someone that owner gave backup access (meta.setBackupAccess), or neither.
// Null if it couldn't be checked (the settings database busy, say): the
// caller keeps what it had rather than taking the controls away.
async function backupRole(user: AppUser): Promise<BackupRole | null> {
  if (user.role !== 'admin') return NO_BACKUP_ROLE; // managers and cashiers never own the shop online
  try {
    const ownerId = await getOnlineOwnerId();
    if (!ownerId) return NO_BACKUP_ROLE;
    if (user.id === ownerId) return { owner: true, access: true };
    const access = (await meta.getBackupAccessIds(ownerId)).includes(user.id);
    return { owner: false, access };
  } catch (e) {
    console.warn('Could not check the backup role', e);
    return null;
  }
}

// The online owner's login doubles as the online backup account. Linked in the
// background so logging in is never slowed down or blocked by the internet;
// if it fails (offline, say), it's tried again at the next login, and the Sync
// screen offers to do it by hand.
function linkOwnerInBackground(owner: boolean, email: string, password: string) {
  if (!owner) return;
  linkCloudAccount(email, password)
    .then((r) => {
      if (!r.ok) console.warn('Online backup not linked:', r.error);
    })
    .catch(() => {});
}

// Authentication for the multi-shop app.
//   • Admins are global "owners" (meta store) — they sign in with email +
//     password and can switch between shops.
//   • Managers sign in with email + password against the ACTIVE shop.
//   • Cashiers sign in with phone + a numeric passcode against the active shop.
// An account's role decides what it can see: admins/managers get the full app,
// cashiers are limited to the checkout flow (see app/(app)/_layout.tsx).
export type Role = UserRole;

type Ok = { ok: true; user: AppUser };
type Err = { ok: false; error: string };
type SignInResult = Ok | Err;

type AuthState = {
  user: AppUser | null;
  role: Role | null;
  // True while the app is opening and checking for a remembered login: wait
  // before deciding to show the login screen.
  restoring: boolean;
  // The signed-in user is the shop's online owner (manages online backup).
  isOnlineOwner: boolean;
  // The online owner, or someone they gave backup access: can retry / stop
  // retrying held records and turn backup back on with the owner's password.
  canManageBackup: boolean;
  // Re-check isOnlineOwner / canManageBackup (after access changes).
  refreshBackupAccess: () => void;
  signInAdmin: (email: string, password: string) => Promise<SignInResult>;
  signInCashier: (phone: string, passcode: string) => Promise<SignInResult>;
  // Register an owner (admin). Once the device has one, an existing owner
  // must approve with their email + password (`approver`).
  register: (input: {
    name: string;
    email: string;
    phone: string;
    password: string;
    approver?: { email: string; password: string };
  }) => Promise<SignInResult>;
  signOut: () => void;
};

const AuthContext = createContext<AuthState | null>(null);

// Login attempts are counted per email / phone (meta.recordLoginFailure).
const emailLogin = (email: string) => `email:${email.trim().toLowerCase()}`;
const phoneLogin = (phone: string) => `phone:${phone.trim()}`;

const waitText = (sec: number) =>
  sec >= 90 ? `${Math.ceil(sec / 60)} minutes` : `${sec} seconds`;

const lockedOut = (sec: number): Err => ({
  ok: false,
  error: `Too many wrong attempts. Try again in ${waitText(sec)}.`,
});

// Count a wrong attempt; never let a failure to save it break the login.
const countFailure = (login: string) =>
  meta.recordLoginFailure(login).catch((e) => console.warn('Could not count the login attempt', e));
const clearFailures = (login: string) => meta.clearLoginFailures(login).catch(() => {});

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<AppUser | null>(null);
  const [onlineOwner, setOnlineOwner] = useState(false);
  const [backupAccess, setBackupAccess] = useState(false);
  // Bumped on every sign-in / sign-out, so a slow owner check from an earlier
  // login can't apply to whoever is signed in now.
  const loginSeq = useRef(0);
  // Who is signed in right now, for checks started later (refreshBackupAccess
  // may be called from a screen holding an older copy of this context).
  const userRef = useRef<AppUser | null>(null);
  const [restoring, setRestoring] = useState(true);
  const { ready: shopReady, activeShopId } = useShop();
  const shopIdRef = useRef<string | null>(null);
  shopIdRef.current = activeShopId;

  // Work out the backup role of `authed`. May need the internet (reading the
  // backup session), so it runs after sign-in, never holding it up.
  const checkBackupRole = (authed: AppUser, seq: number, link?: { email: string; password: string }) => {
    void (async () => {
      const role = await backupRole(authed);
      if (seq !== loginSeq.current || !role) return;
      setOnlineOwner(role.owner);
      setBackupAccess(role.access);
      if (link) linkOwnerInBackground(role.owner, link.email, link.password);
    })();
  };

  // Sign `authed` in straight away; if they're the online owner, the backup
  // controls appear shortly after and online backup is linked.
  const enter = (authed: AppUser, email?: string, password?: string) => {
    const seq = ++loginSeq.current;
    userRef.current = authed;
    setOnlineOwner(false);
    setBackupAccess(false);
    setUser(authed);
    checkBackupRole(authed, seq, email && password ? { email, password } : undefined);
    remember(authed, seq);
  };

  // Saved-login writes run one after another, in order, so a quick sign-out
  // and new login always leave the last one saved.
  const sessionWrites = useRef<Promise<void>>(Promise.resolve());
  const writeSession = (op: () => Promise<void>) => {
    sessionWrites.current = sessionWrites.current
      .then(op)
      .catch((e) => console.warn('Could not save the login', e));
  };

  // Save who logged in, so reopening the app comes straight back in. A
  // failure only means the next reopen asks for the login again.
  const remember = (authed: AppUser, seq: number) => {
    const shopId = shopIdRef.current;
    const session: meta.SavedSession | null =
      authed.role === 'admin'
        ? { kind: 'owner', id: authed.id }
        : shopId
          ? { kind: 'staff', id: authed.id, shopId }
          : null;
    writeSession(async () => {
      if (seq !== loginSeq.current) return; // signed out (or in again) since
      if (session) await meta.saveSession(session);
      else await meta.clearSession();
    });
  };

  // Opening the app: log the remembered user back in, if their account is
  // still there and active. Waits for the shop to be open (staff are looked
  // up in its file). Runs once.
  const restoreStarted = useRef(false);
  useEffect(() => {
    if (!shopReady || restoreStarted.current) return;
    restoreStarted.current = true;
    const seq = loginSeq.current;
    void (async () => {
      try {
        const saved = await meta.loadSession();
        if (!saved) return;
        const found =
          saved.kind === 'owner'
            ? await meta.getOwnerAccount(saved.id)
            : saved.shopId === activeShopId
              ? await db.getActiveStaffUser(saved.id)
              : null;
        if (seq !== loginSeq.current) return; // someone logged in meanwhile
        if (!found) {
          writeSession(() => meta.clearSession()); // deactivated, deleted, or another shop
          return;
        }
        const restoredSeq = ++loginSeq.current;
        userRef.current = found;
        setUser(found);
        // No password here, so online backup isn't re-linked: it keeps its own
        // saved session (and the Sync screen offers to link if that's gone).
        checkBackupRole(found, restoredSeq);
      } catch (e) {
        console.warn('Could not restore the login', e);
      } finally {
        setRestoring(false);
      }
    })();
  }, [shopReady, activeShopId]);

  const value = useMemo<AuthState>(
    () => ({
      user,
      role: user?.role ?? null,
      restoring,
      isOnlineOwner: onlineOwner,
      canManageBackup: backupAccess,
      refreshBackupAccess: () => {
        const current = userRef.current;
        if (current) checkBackupRole(current, loginSeq.current);
      },
      signInAdmin: async (email, password) => {
        if (!email.trim() || !password) {
          return { ok: false, error: 'Enter your email and password.' };
        }
        const login = emailLogin(email);
        try {
          const wait = await meta.loginWaitSeconds(login).catch(() => 0);
          if (wait > 0) return lockedOut(wait);
          // Global owner (admin) first, then a manager of the active shop.
          const authed =
            (await meta.authenticateOwner(email, password)) ??
            (await db.authenticateManager(email, password));
          if (!authed) {
            await countFailure(login);
            return { ok: false, error: 'Invalid email or password.' };
          }
          await clearFailures(login);
          enter(authed, email, password);
          return { ok: true, user: authed };
        } catch (e) {
          console.error('Admin sign-in failed', e);
          return { ok: false, error: 'Could not sign in. Please try again.' };
        }
      },
      signInCashier: async (phone, passcode) => {
        if (!phone.trim() || !passcode) {
          return { ok: false, error: 'Enter your phone number and passcode.' };
        }
        const login = phoneLogin(phone);
        try {
          const wait = await meta.loginWaitSeconds(login).catch(() => 0);
          if (wait > 0) return lockedOut(wait);
          const authed = await db.authenticateCashier(phone, passcode);
          if (!authed) {
            await countFailure(login);
            return { ok: false, error: 'Invalid phone number or passcode.' };
          }
          await clearFailures(login);
          enter(authed);
          return { ok: true, user: authed };
        } catch (e) {
          console.error('Cashier sign-in failed', e);
          return { ok: false, error: 'Could not sign in. Please try again.' };
        }
      },
      register: async ({ name, email, phone, password, approver }) => {
        if (!name.trim()) return { ok: false, error: 'Enter your name.' };
        if (!email.trim()) return { ok: false, error: 'Enter your email.' };
        if (password.length < 6) {
          return { ok: false, error: 'Password must be at least 6 characters.' };
        }
        try {
          // Anyone may register the device's first owner. After that a new
          // owner (a full administrator) needs an existing owner's approval,
          // so nobody holding the till can just make themselves admin.
          await meta.retireDemoOwner(); // the old demo login can't approve anyone
          if (await meta.hasRealOwner()) {
            if (!approver?.email.trim() || !approver.password) {
              return { ok: false, error: "Enter an existing owner's email and password to approve this account." };
            }
            // Counted apart from the owner's own sign-in, so wrong guesses
            // here can't lock the owner out of the back office.
            const login = `approve:${emailLogin(approver.email)}`;
            const wait = await meta.loginWaitSeconds(login).catch(() => 0);
            if (wait > 0) return lockedOut(wait);
            if (!(await meta.authenticateOwner(approver.email, approver.password))) {
              await countFailure(login);
              return { ok: false, error: "That isn't an owner's email and password." };
            }
            await clearFailures(login);
          }
          if (await db.staffEmailExists(email)) {
            return { ok: false, error: 'That email is already used by a staff login. Use a different email.' };
          }
          const created = await meta.registerOwner({ name: name.trim(), email, phone, password });
          await meta.retireDemoOwner(); // the old demo login stops working
          // The first person to register becomes the online owner.
          enter(created, email, password);
          return { ok: true, user: created };
        } catch (e: any) {
          const msg = String(e?.message ?? e);
          if (/unique/i.test(msg)) {
            return { ok: false, error: 'That email or phone number is already registered.' };
          }
          console.error('Registration failed', e);
          return { ok: false, error: 'Could not create the account. Please try again.' };
        }
      },
      signOut: () => {
        loginSeq.current++;
        userRef.current = null;
        setUser(null);
        setOnlineOwner(false);
        setBackupAccess(false);
        writeSession(() => meta.clearSession());
      },
    }),
    [user, onlineOwner, backupAccess, restoring]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within an AuthProvider');
  return ctx;
}

// Roles allowed to see the full back-office. Cashiers are limited to checkout.
export const isBackOffice = (role: Role | null) => role === 'admin' || role === 'manager';

export const roleLabel: Record<UserRole, string> = {
  admin: 'Administrator',
  manager: 'Manager',
  cashier: 'Cashier',
};
