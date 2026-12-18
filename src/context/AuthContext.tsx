import React, { createContext, useContext, useMemo, useRef, useState } from 'react';
import * as db from '@/db/db';
import * as meta from '@/db/meta';
import type { AppUser, UserRole } from '@/data/mockData';
import { getOnlineOwnerId, linkCloudAccount } from '@/lib/sync';

// Is this the shop's online owner (getOnlineOwnerId)? Only they manage online
// backup.
async function isOnlineOwner(user: AppUser): Promise<boolean> {
  if (user.role !== 'admin') return false; // managers and cashiers never own the shop online
  try {
    return user.id === (await getOnlineOwnerId());
  } catch (e) {
    // Rare (the settings database busy, say). Logged so it isn't a mystery
    // why backup controls are missing; logging in again checks again.
    console.warn('Could not check the online owner', e);
    return false;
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
  // The signed-in user is the shop's online owner (manages online backup).
  isOnlineOwner: boolean;
  signInAdmin: (email: string, password: string) => Promise<SignInResult>;
  signInCashier: (phone: string, passcode: string) => Promise<SignInResult>;
  register: (input: {
    name: string;
    email: string;
    phone: string;
    password: string;
  }) => Promise<SignInResult>;
  signOut: () => void;
};

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<AppUser | null>(null);
  const [onlineOwner, setOnlineOwner] = useState(false);
  // Bumped on every sign-in / sign-out, so a slow owner check from an earlier
  // login can't apply to whoever is signed in now.
  const loginSeq = useRef(0);

  // Sign `authed` in straight away. Whether they're the online owner may need
  // the internet (reading the backup session), so it's worked out afterwards;
  // if they are, the backup controls appear and online backup is linked.
  const enter = (authed: AppUser, email?: string, password?: string) => {
    const seq = ++loginSeq.current;
    setOnlineOwner(false);
    setUser(authed);
    void isOnlineOwner(authed).then((owner) => {
      if (seq !== loginSeq.current) return;
      setOnlineOwner(owner);
      if (email && password) linkOwnerInBackground(owner, email, password);
    });
  };

  const value = useMemo<AuthState>(
    () => ({
      user,
      role: user?.role ?? null,
      isOnlineOwner: onlineOwner,
      signInAdmin: async (email, password) => {
        if (!email.trim() || !password) {
          return { ok: false, error: 'Enter your email and password.' };
        }
        try {
          // Global owner (admin) first, then a manager of the active shop.
          const authed =
            (await meta.authenticateOwner(email, password)) ??
            (await db.authenticateManager(email, password));
          if (!authed) return { ok: false, error: 'Invalid email or password.' };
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
        try {
          const authed = await db.authenticateCashier(phone, passcode);
          if (!authed) return { ok: false, error: 'Invalid phone number or passcode.' };
          enter(authed);
          return { ok: true, user: authed };
        } catch (e) {
          console.error('Cashier sign-in failed', e);
          return { ok: false, error: 'Could not sign in. Please try again.' };
        }
      },
      register: async ({ name, email, phone, password }) => {
        if (!name.trim()) return { ok: false, error: 'Enter your name.' };
        if (!email.trim()) return { ok: false, error: 'Enter your email.' };
        if (password.length < 6) {
          return { ok: false, error: 'Password must be at least 6 characters.' };
        }
        try {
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
        setUser(null);
        setOnlineOwner(false);
      },
    }),
    [user, onlineOwner]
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
