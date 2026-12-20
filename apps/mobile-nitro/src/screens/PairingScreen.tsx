import { useState } from "react";
import {
  ScrollView,
  ScrollViewContent,
  Text,
  TextInput,
  useSafeAreaInsets,
  View,
} from "nitro-ui-renderer";
import { gracePlatform } from "../platform/native.ts";
import { getGraceStore, useGraceState } from "../state/graceStore.ts";
import { Pressable } from "../ui/Pressable.tsx";
import type { GracePalette } from "../ui/theme.ts";

type PairMode = "code" | "token";

export function PairingScreen(props: { readonly palette: GracePalette }) {
  const store = getGraceStore();
  const state = useGraceState();
  const insets = useSafeAreaInsets();
  const p = props.palette;

  const [mode, setMode] = useState<PairMode>("code");
  const [serverUrl, setServerUrl] = useState(state.serverUrl || "https://music.c-137.me");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canSubmit = !busy && serverUrl.trim().length > 0 && secret.trim().length > 0;
  const visibleError = error ?? state.statusMessage;

  const handleConnect = async () => {
    const val = secret.trim();
    const url = serverUrl.trim();
    if (!url || !val) {
      setError(
        mode === "code"
          ? "Enter both your Grace server URL and pairing code."
          : "Enter both your Grace server URL and API token.",
      );
      return;
    }
    setBusy(true);
    setError(null);
    store.clearStatusMessage();
    try {
      if (mode === "code") {
        await store.pairWithCode(url, val, gracePlatform().getDeviceName() || "Android");
      } else {
        await store.connectWithToken(url, val);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not connect to Grace.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <View
      layout={{ flex: 1 }}
      style={{
        background: {
          type: "linear-gradient",
          colors: [p.bgGradientTop, p.bgGradientBottom],
        },
      }}
    >
      <ScrollView layout={{ flex: 1 }}>
        <ScrollViewContent
          layout={{
            paddingTop: insets.top + 48,
            paddingBottom: insets.bottom + 32,
            paddingHorizontal: 24,
            gap: 18,
          }}
        >
          <View layout={{ gap: 6 }}>
            <Text fontSize={32} fontWeight="bold" color={p.ink}>
              Grace
            </Text>
            <Text fontSize={15} color={p.inkMuted}>
              Pair with your self-hosted Grace music server. Open Grace on web, go to Settings, and
              generate a pairing code, or connect with an API token.
            </Text>
          </View>

          <View layout={{ flexDirection: "row", gap: 8 }}>
            <Pressable
              onPress={() => {
                setMode("code");
                setError(null);
              }}
              layout={{ flex: 1, paddingVertical: 10, alignItems: "center", borderWidth: 1 }}
              style={{
                background: mode === "code" ? p.accent : undefined,
                borderColor: mode === "code" ? p.accent : p.border,
                cornerRadius: 12,
              }}
            >
              <Text
                fontSize={13}
                fontWeight="semibold"
                color={mode === "code" ? p.onAccent : p.inkMuted}
              >
                Pairing Code
              </Text>
            </Pressable>
            <Pressable
              onPress={() => {
                setMode("token");
                setError(null);
              }}
              layout={{ flex: 1, paddingVertical: 10, alignItems: "center", borderWidth: 1 }}
              style={{
                background: mode === "token" ? p.accent : undefined,
                borderColor: mode === "token" ? p.accent : p.border,
                cornerRadius: 12,
              }}
            >
              <Text
                fontSize={13}
                fontWeight="semibold"
                color={mode === "token" ? p.onAccent : p.inkMuted}
              >
                API Token
              </Text>
            </Pressable>
          </View>

          <View layout={{ gap: 8 }}>
            <Text fontSize={13} fontWeight="semibold" color={p.inkMuted}>
              Server URL
            </Text>
            <View
              layout={{ paddingHorizontal: 14, paddingVertical: 4, borderWidth: 1 }}
              style={{ background: p.surfaceElevated, cornerRadius: 12, borderColor: p.border }}
            >
              <TextInput
                defaultValue={serverUrl}
                placeholder="https://music.c-137.me"
                onTextChanged={(e) => setServerUrl(e.text)}
                layout={{ height: 40 }}
                style={{ background: "#00000000" }}
              />
            </View>
          </View>

          <View layout={{ gap: 8 }}>
            <Text fontSize={13} fontWeight="semibold" color={p.inkMuted}>
              {mode === "code" ? "Pairing Code" : "API Token"}
            </Text>
            <View
              layout={{ paddingHorizontal: 14, paddingVertical: 4, borderWidth: 1 }}
              style={{ background: p.surfaceElevated, cornerRadius: 12, borderColor: p.border }}
            >
              <TextInput
                defaultValue={secret}
                placeholder={
                  mode === "code" ? "Paste single-use pairing code" : "Paste grc_... API token"
                }
                onTextChanged={(e) => setSecret(e.text)}
                layout={{ height: 40 }}
                style={{ background: "#00000000" }}
              />
            </View>
          </View>

          {visibleError ? (
            <View
              layout={{ padding: 12, borderWidth: 1 }}
              style={{ background: p.surface, cornerRadius: 10, borderColor: p.danger }}
            >
              <Text fontSize={13} color={p.danger}>
                {visibleError}
              </Text>
            </View>
          ) : null}

          <Pressable
            disabled={!canSubmit}
            onPress={() => void handleConnect()}
            layout={{
              paddingVertical: 15,
              alignItems: "center",
              justifyContent: "center",
            }}
            style={{
              background: p.accent,
              cornerRadius: 14,
              opacity: canSubmit ? 1 : 0.5,
            }}
          >
            <Text fontSize={16} fontWeight="bold" color={p.onAccent}>
              {busy ? "Connecting..." : mode === "code" ? "Pair Device" : "Connect"}
            </Text>
          </Pressable>
        </ScrollViewContent>
      </ScrollView>
    </View>
  );
}
