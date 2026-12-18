import "react-native-url-polyfill/auto";
import "expo-sqlite/localStorage/install";
import { AppState, Platform } from "react-native";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

// Supabase client for cloud sync. The URL and publishable key come from .env
// (EXPO_PUBLIC_SUPABASE_URL / EXPO_PUBLIC_SUPABASE_ANON_KEY). The login session
// is kept in SQLite-backed localStorage so it survives app restarts.

export const SUPABASE_URL = process.env.EXPO_PUBLIC_SUPABASE_URL ?? "";
export const SUPABASE_ANON_KEY = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY ?? "";

export const hasSupabaseKeys = (): boolean =>
  Boolean(SUPABASE_URL && SUPABASE_ANON_KEY);

let client: SupabaseClient | null = null;

// Created on first use, so the app runs normally without the keys.
export function getSupabase(): SupabaseClient {
  if (!hasSupabaseKeys()) {
    throw new Error("Supabase isn't configured (missing .env keys).");
  }
  if (!client) {
    client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: {
        storage: localStorage,
        autoRefreshToken: true,
        persistSession: true,
        detectSessionInUrl: false,
      },
    });
    // Only refresh the login token while the app is in the foreground.
    if (Platform.OS !== "web") {
      AppState.addEventListener("change", (s) => {
        if (s === "active") client?.auth.startAutoRefresh();
        else client?.auth.stopAutoRefresh();
      });
    }
  }
  return client;
}
