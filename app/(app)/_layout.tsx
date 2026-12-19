import React, { useEffect, useState } from "react";
import {
  View,
  StyleSheet,
  useWindowDimensions,
  ActivityIndicator,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Slot, Redirect, usePathname } from "expo-router";
import { Sidebar } from "@/components/Sidebar";
import { BottomTabs } from "@/components/BottomTabs";
import { MobileDrawer } from "@/components/MobileDrawer";
import { BREAKPOINT_WIDE, colors } from "@/theme";
import { useAuth } from "@/context/AuthContext";
import { useLicense } from "@/context/LicenseContext";
import { canAccess, homeFor } from "@/navigation";
import { startAutoSync } from "@/lib/sync";

// Chrome for the authenticated POS. Wide screens get the persistent side rail;
// narrow (mobile) screens get the bottom tab bar plus a slide-out drawer.
export default function AppLayout() {
  const { role, restoring } = useAuth();
  const { status: licenseStatus } = useLicense();
  const { width } = useWindowDimensions();
  const pathname = usePathname();
  const wide = width >= BREAKPOINT_WIDE;
  const [drawerOpen, setDrawerOpen] = useState(false);

  // Any navigation (including from the drawer) dismisses it.
  useEffect(() => setDrawerOpen(false), [pathname]);

  // Collapsing to a wide layout should never leave the mobile drawer open.
  useEffect(() => {
    if (wide) setDrawerOpen(false);
  }, [wide]);

  // Cloud sync runs on its own while anyone is logged in (see startAutoSync).
  useEffect(() => startAutoSync(), []);

  // Opening the app on a screen in here: wait for the remembered login.
  if (!role && restoring) {
    return (
      <View style={[s.root, s.centered]}>
        <ActivityIndicator color={colors.primary} />
      </View>
    );
  }

  // Guard: no session -> back to the sign-in screen.
  if (!role) return <Redirect href="/" />;

  // Licence gate. Access requires an active licence. We wait for the licence
  // check to finish ('loading') before deciding, to avoid flashing the gate at
  // users who are actually licensed.
  //   • Licensed   -> allowed straight through.
  //   • Unlicensed -> activation wall (must enter a licence key).
  // Still checking: wait (a spinner), never let the POS through meanwhile.
  if (licenseStatus === "loading") {
    return (
      <View style={[s.root, s.centered]}>
        <ActivityIndicator color={colors.primary} />
      </View>
    );
  }
  if (licenseStatus !== "active") {
    return <Redirect href={"/license" as any} />;
  }

  // Role guard: keep cashiers in the checkout flow and user management admin-only.
  // Redirect any disallowed screen to the role's home.
  if (!canAccess(role, pathname))
    return <Redirect href={homeFor(role) as any} />;

  return (
    <SafeAreaView style={s.root} edges={wide ? ["top", "bottom"] : ["top"]}>
      {wide ? (
        <View style={s.rowLayout}>
          <Sidebar />
          <View style={s.content}>
            <Slot />
          </View>
        </View>
      ) : (
        <>
          <View style={s.colLayout}>
            <View style={s.content}>
              <Slot />
            </View>
            <BottomTabs
              onMore={() => setDrawerOpen(true)}
              moreActive={drawerOpen}
            />
          </View>
          <MobileDrawer
            open={drawerOpen}
            onClose={() => setDrawerOpen(false)}
          />
        </>
      )}
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  centered: { alignItems: "center", justifyContent: "center" },
  rowLayout: { flex: 1, flexDirection: "row" },
  colLayout: { flex: 1, flexDirection: "column" },
  content: { flex: 1 },
});
