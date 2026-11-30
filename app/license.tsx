import React, { useState } from "react";
import {
    View,
    Text,
    StyleSheet,
    Pressable,
    ScrollView,
    KeyboardAvoidingView,
    Platform,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { SafeAreaView } from "react-native-safe-area-context";
import { useRouter, Redirect } from "expo-router";
import { Button, TextField } from "@/components/ui";
import { colors, spacing, radius } from "@/theme";
import { useAuth } from "@/context/AuthContext";
import { useLicense } from "@/context/LicenseContext";
import { homeFor } from "@/navigation";

// Activation wall. Shown once the free trial has ended (or a licence has expired)
// and no active licence is present — the app's gate (app/(app)/_layout.tsx) sends
// unlicensed, trial-exhausted users here. The user reads off their Device ID,
// sends it to us to obtain a key, then pastes the key to unlock the app.
export default function LicenseScreen() {
    const router = useRouter();
    const { role, signOut } = useAuth();
    const { status, deviceId, expiresAt, trialStarted, activate } =
        useLicense();
    const [token, setToken] = useState("");
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    // Must be signed in to activate.
    if (!role) return <Redirect href="/" />;
    // Already licensed — nothing to do here.
    if (status === "active") return <Redirect href={homeFor(role) as any} />;

    // Explain *why* they're being asked to activate.
    const reason =
        status === "expired"
            ? `Your licence expired${
                  expiresAt ? ` on ${expiresAt.toLocaleDateString()}` : ""
              }. Enter a new key to continue.`
            : status === "wrong-device"
              ? "This licence was issued for a different device. Send us this device's ID below for a new key."
              : trialStarted
                ? "Your free familiarisation period has ended. Enter a licence key to keep using the app."
                : "Enter your licence key to unlock the app.";

    const submit = async () => {
        setError(null);
        if (!token.trim()) return setError("Please enter your licence key.");
        setBusy(true);
        const res = await activate(token);
        setBusy(false);
        if (!res.ok) return setError(res.error);
        router.replace(homeFor(role) as any);
    };

    return (
        <SafeAreaView style={s.safe} edges={["top", "bottom"]}>
            <KeyboardAvoidingView
                style={s.flex}
                behavior={Platform.OS === "ios" ? "padding" : "height"}
            >
                <ScrollView
                    contentContainerStyle={s.scroll}
                    keyboardShouldPersistTaps="handled"
                    showsVerticalScrollIndicator={false}
                >
                    <View style={s.card}>
                        <View style={s.brand}>
                            <View style={s.logo}>
                                <Ionicons
                                    name="key-outline"
                                    size={26}
                                    color={colors.accent}
                                />
                            </View>
                            <Text style={s.brandText}>Activate Licence</Text>
                            <Text style={s.brandSub}>{reason}</Text>
                        </View>

                        {/* Device ID — the user sends this to obtain a key. Selectable
                            so it can be long-pressed and copied. */}
                        <View style={s.deviceBox}>
                            <Text style={s.deviceLabel}>Your Device ID</Text>
                            <Text style={s.deviceValue} selectable>
                                {deviceId ?? "…"}
                            </Text>
                            <Text style={s.deviceHint}>
                                Send this ID to your supplier to get a licence
                                key.
                            </Text>
                        </View>

                        <View style={s.form}>
                            <TextField
                                label="Licence Key"
                                icon="key-outline"
                                placeholder="Paste your licence key"
                                autoCapitalize="none"
                                autoCorrect={false}
                                multiline
                                value={token}
                                onChangeText={(v) => {
                                    setToken(v);
                                    setError(null);
                                }}
                            />

                            {error ? (
                                <View style={s.errorBox}>
                                    <Ionicons
                                        name="alert-circle"
                                        size={16}
                                        color={colors.danger}
                                    />
                                    <Text style={s.errorText}>{error}</Text>
                                </View>
                            ) : null}

                            <Button
                                title={busy ? "Activating…" : "Activate"}
                                icon="checkmark-circle-outline"
                                onPress={submit}
                                disabled={busy}
                            />
                            <View style={s.footerRow}>
                                <Text style={s.footerText}>
                                    Need to switch account?
                                </Text>
                                <Pressable
                                    onPress={() => {
                                        signOut();
                                        router.replace("/");
                                    }}
                                >
                                    <Text style={s.link}>Sign out</Text>
                                </Pressable>
                            </View>
                        </View>
                    </View>
                </ScrollView>
            </KeyboardAvoidingView>
        </SafeAreaView>
    );
}

const s = StyleSheet.create({
    safe: { flex: 1, backgroundColor: colors.sidebar },
    flex: { flex: 1 },
    scroll: { flexGrow: 1, justifyContent: "center", padding: spacing.lg },
    card: {
        width: "100%",
        maxWidth: 420,
        alignSelf: "center",
        backgroundColor: colors.surface,
        borderRadius: radius.lg,
        padding: spacing.lg,
        gap: spacing.lg,
    },
    brand: { alignItems: "center", gap: 6 },
    logo: {
        width: 56,
        height: 56,
        borderRadius: 16,
        backgroundColor: colors.sidebar,
        alignItems: "center",
        justifyContent: "center",
        marginBottom: 4,
    },
    brandText: { fontSize: 22, fontWeight: "800", color: colors.text },
    brandSub: {
        fontSize: 14,
        color: colors.textMuted,
        textAlign: "center",
        lineHeight: 20,
    },
    deviceBox: {
        backgroundColor: colors.sidebar,
        borderRadius: radius.md,
        padding: spacing.md,
        gap: 4,
        alignItems: "center",
    },
    deviceLabel: {
        fontSize: 12,
        fontWeight: "700",
        color: colors.textMuted,
        textTransform: "uppercase",
        letterSpacing: 0.5,
    },
    deviceValue: {
        fontSize: 15,
        fontWeight: "700",
        color: colors.accent,
        textAlign: "center",
    },
    deviceHint: {
        fontSize: 12,
        color: colors.textMuted,
        textAlign: "center",
    },
    form: { gap: spacing.md },
    footerRow: {
        flexDirection: "row",
        justifyContent: "center",
        gap: 6,
        marginTop: 2,
    },
    footerText: { color: colors.textMuted, fontSize: 14 },
    link: { color: colors.primary, fontSize: 14, fontWeight: "700" },
    errorBox: {
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        backgroundColor: "#fdecec",
        borderRadius: radius.sm,
        padding: spacing.sm,
    },
    errorText: { color: colors.danger, fontSize: 13, flex: 1 },
});
