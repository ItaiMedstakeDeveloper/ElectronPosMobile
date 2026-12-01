import React, { useState } from "react";
import {
  View,
  Text,
  Pressable,
  StyleSheet,
  Modal,
  ScrollView,
  KeyboardAvoidingView,
  Platform,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { Button, FormScrollView } from "@/components/ui";
import { ShopFields, emptyShop, type ShopForm } from "@/components/ShopFields";
import { colors, spacing, radius } from "@/theme";
import { useShop } from "@/context/ShopContext";
import { useAuth } from "@/context/AuthContext";
import { notify } from "@/lib/confirm";

// Compact "active shop" chip shown at the top of the sidebar / mobile drawer.
// Admins can tap it to switch between shops or create a new shop; other
// roles just see which shop they're working in.
export function ShopSwitcher() {
  const { role } = useAuth();
  const { shops, activeShop, activeShopId, switching, switchShop, createShop } = useShop();
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState<ShopForm>(emptyShop);
  const [busy, setBusy] = useState(false);

  const isAdmin = role === "admin";
  // Nothing useful to show until the shop layer is ready.
  if (!activeShop) return null;

  const set = <K extends keyof ShopForm>(k: K, v: ShopForm[K]) =>
    setForm((f) => ({ ...f, [k]: v }));

  const openModal = () => {
    setCreating(false);
    setForm(emptyShop);
    setOpen(true);
  };

  const closeModal = () => {
    if (busy) return;
    setOpen(false);
    setCreating(false);
  };

  const pick = (id: string) => {
    setOpen(false);
    if (id !== activeShopId) switchShop(id);
  };

  const saveNewShop = async () => {
    if (busy) return;
    if (!form.name.trim()) return notify("Please enter a shop name.");
    setBusy(true);
    try {
      await createShop({
        name: form.name,
        address: form.address,
        phone: form.phone,
      });
      setOpen(false);
      setCreating(false);
      setForm(emptyShop);
    } catch (e) {
      console.error("Create shop failed", e);
      notify("Could not create the shop. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Pressable
        style={s.chip}
        onPress={() => isAdmin && openModal()}
        disabled={!isAdmin || switching}
      >
        <View style={s.chipIcon}>
          <Ionicons name="storefront" size={16} color={colors.accent} />
        </View>
        <View style={{ flex: 1 }}>
          <Text style={s.chipLabel}>SHOP</Text>
          <Text style={s.chipName} numberOfLines={1}>
            {activeShop.name}
          </Text>
        </View>
        {isAdmin ? (
          <Ionicons name="chevron-down" size={16} color="#9a9da1" />
        ) : null}
      </Pressable>

      <Modal visible={open} transparent animationType="fade" onRequestClose={closeModal}>
        <KeyboardAvoidingView
          style={s.modalFlex}
          behavior="padding"
          enabled={Platform.OS !== "web"}
        >
          <Pressable style={s.backdrop} onPress={closeModal}>
            <Pressable style={s.sheet} onPress={(e) => e.stopPropagation()}>
              {creating ? (
                <>
                  <View style={s.createHead}>
                    <Text style={s.sheetTitle}>Create New Shop</Text>
                    <Pressable onPress={closeModal} hitSlop={8}>
                      <Ionicons name="close" size={20} color={colors.textMuted} />
                    </Pressable>
                  </View>
                  <FormScrollView
                    style={s.createScroll}
                    contentContainerStyle={s.createBody}
                    showsVerticalScrollIndicator={false}
                  >
                    <ShopFields form={form} set={set} />
                  </FormScrollView>
                  <View style={s.createActions}>
                    <Button
                      title="Back"
                      variant="outline"
                      onPress={() => setCreating(false)}
                      disabled={busy}
                      style={{ flex: 1 }}
                    />
                    <Button
                      title={busy ? "Creating…" : "Create Shop"}
                      onPress={saveNewShop}
                      disabled={busy}
                      style={{ flex: 1 }}
                    />
                  </View>
                </>
              ) : (
                <>
                  <Text style={s.sheetTitle}>Switch Shop</Text>
                  <ScrollView style={{ maxHeight: 320 }} showsVerticalScrollIndicator={false}>
                    {shops.map((shop) => {
                      const active = shop.id === activeShopId;
                      return (
                        <Pressable key={shop.id} style={s.item} onPress={() => pick(shop.id)}>
                          <Ionicons
                            name="storefront-outline"
                            size={18}
                            color={active ? colors.primary : colors.textMuted}
                          />
                          <View style={{ flex: 1 }}>
                            <Text style={[s.itemName, active && { color: colors.primary }]} numberOfLines={1}>
                              {shop.name}
                            </Text>
                            {shop.isDefault ? <Text style={s.itemMeta}>Default</Text> : null}
                          </View>
                          {active ? (
                            <Ionicons name="checkmark-circle" size={20} color={colors.primary} />
                          ) : null}
                        </Pressable>
                      );
                    })}
                  </ScrollView>
                  <Pressable
                    style={s.manage}
                    onPress={() => {
                      setForm(emptyShop);
                      setCreating(true);
                    }}
                  >
                    <Ionicons name="add-circle-outline" size={18} color={colors.primary} />
                    <Text style={s.manageText}>Create New Shop</Text>
                  </Pressable>
                </>
              )}
            </Pressable>
          </Pressable>
        </KeyboardAvoidingView>
      </Modal>
    </>
  );
}

const s = StyleSheet.create({
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    padding: spacing.sm,
    marginBottom: spacing.md,
    borderRadius: radius.md,
    backgroundColor: "rgba(255,255,255,0.06)",
  },
  chipIcon: {
    width: 30,
    height: 30,
    borderRadius: radius.sm,
    backgroundColor: "rgba(247,181,0,0.14)",
    alignItems: "center",
    justifyContent: "center",
  },
  chipLabel: { color: "#9a9da1", fontSize: 10, fontWeight: "700", letterSpacing: 0.6 },
  chipName: { color: colors.textOnDark, fontSize: 14, fontWeight: "700" },

  modalFlex: { flex: 1 },
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.5)",
    alignItems: "center",
    justifyContent: "center",
    padding: spacing.lg,
  },
  sheet: {
    width: "100%",
    maxWidth: 380,
    maxHeight: "90%",
    flexShrink: 1,
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    padding: spacing.md,
    gap: 4,
  },
  createHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  createScroll: {
    flexShrink: 1,
  },
  createBody: {
    gap: spacing.md,
    paddingHorizontal: spacing.xs,
    paddingBottom: spacing.sm,
  },
  createActions: {
    flexDirection: "row",
    gap: spacing.sm,
    marginTop: spacing.sm,
  },
  sheetTitle: {
    fontSize: 16,
    fontWeight: "800",
    color: colors.text,
    marginBottom: spacing.sm,
    paddingHorizontal: spacing.sm,
  },
  item: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    paddingVertical: 12,
    paddingHorizontal: spacing.sm,
    borderRadius: radius.md,
  },
  itemName: { fontSize: 15, fontWeight: "600", color: colors.text },
  itemMeta: { fontSize: 12, color: colors.textMuted, marginTop: 1 },
  manage: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    marginTop: spacing.sm,
    paddingVertical: 12,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  manageText: { fontSize: 15, fontWeight: "700", color: colors.primary },
});
