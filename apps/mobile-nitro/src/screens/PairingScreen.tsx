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

export function PairingScreen(props: { readonly palette: GracePalette }) {
  const store = getGraceStore();
  const state = useGraceState();
  const insets = useSafeAreaInsets();
  const p = props.palette;

  const [serverUrl, setServerUrl] = useState(state.serverUrl || "https://grace.c-137.me");
  const [pairingCode, setPairingCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handlePair = async () => {
    const code = pairingCode.trim();
    const url = serverUrl.trim();
    if (!url || !code) {
      setError("Enter both your Grace server URL and pairing code.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await store.pairWithCode(url, code, gracePlatform().getDeviceName() || "Android");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not pair with Grace.");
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
              generate a pairing code or tap a pairing link.
            </Text>
          </View>

          <View layout={{ gap: 8 }}>
            <Text fontSize={13} fontWeight="semibold" color={p.inkMuted}>
              Server URL
            </Text>
            <View
              layout={{ paddingHorizontal: 14, paddingVertical: 12 }}
              style={{ background: p.surfaceElevated, cornerRadius: 12, borderColor: p.border }}
            >
              <TextInput
                defaultValue={serverUrl}
                placeholder="https://grace.c-137.me"
                onTextChanged={(e) => setServerUrl(e.text)}
                layout={{ height: 24 }}
              />
            </View>
          </View>

          <View layout={{ gap: 8 }}>
            <Text fontSize={13} fontWeight="semibold" color={p.inkMuted}>
              Pairing Code
            </Text>
            <View
              layout={{ paddingHorizontal: 14, paddingVertical: 12 }}
              style={{ background: p.surfaceElevated, cornerRadius: 12, borderColor: p.border }}
            >
              <TextInput
                defaultValue={pairingCode}
                placeholder="Paste single-use pairing code"
                onTextChanged={(e) => setPairingCode(e.text)}
                layout={{ height: 24 }}
              />
            </View>
          </View>

          {error ? (
            <View
              layout={{ padding: 12 }}
              style={{ background: p.surface, cornerRadius: 10, borderColor: p.danger }}
            >
              <Text fontSize={13} color={p.danger}>
                {error}
              </Text>
            </View>
          ) : null}

          <Pressable
            disabled={busy}
            onPress={() => void handlePair()}
            layout={{
              paddingVertical: 15,
              alignItems: "center",
              justifyContent: "center",
              marginTop: 6,
            }}
            style={{
              background: p.accent,
              cornerRadius: 14,
              opacity: busy ? 0.6 : 1,
            }}
          >
            <Text fontSize={16} fontWeight="semibold" color={p.onAccent}>
              {busy ? "Pairing..." : "Pair Device"}
            </Text>
          </Pressable>
        </ScrollViewContent>
      </ScrollView>
    </View>
  );
}
