// @effect-diagnostics globalTimers:off globalDate:off -- manages Quick Connect pairing countdown and polling intervals in React UI.
import { useEffect, useRef, useState } from "react";
import {
  ScrollView,
  ScrollViewContent,
  Text,
  TextInput,
  useSafeAreaInsets,
  View,
} from "nitro-ui-renderer";
import { gracePlatform } from "../platform/native.ts";
import { DEFAULT_SERVER_URL, getGraceStore, useGraceState } from "../state/graceStore.ts";
import { Glass, Hairline } from "../ui/Glass.tsx";
import { M3EButton, M3EConnectedButtonGroup } from "../ui/M3E.tsx";
import { Pressable } from "../ui/Pressable.tsx";
import { CONTENT_GUTTER, type GracePalette } from "../ui/theme.ts";

declare function setInterval(callback: () => void, ms: number): unknown;
declare function clearInterval(handle: unknown): void;

type PairTab = "quick" | "enter";

interface QuickConnectState {
  readonly code: string;
  readonly secret: string;
  readonly expiresAtMs: number;
  readonly serverUrl: string;
}

function formatCountdown(remainingMs: number): string {
  if (remainingMs <= 0) return "Expired";
  const totalSec = Math.ceil(remainingMs / 1_000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function PairingScreen({ palette }: { readonly palette: GracePalette }) {
  const store = getGraceStore();
  const state = useGraceState();
  const insets = useSafeAreaInsets();

  const [serverUrl, setServerUrl] = useState(state.serverUrl || DEFAULT_SERVER_URL);
  const [pairTab, setPairTab] = useState<PairTab>("quick");
  const [quickConnect, setQuickConnect] = useState<QuickConnectState | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [pairingCode, setPairingCode] = useState("");
  const [showOther, setShowOther] = useState(false);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pollingRef = useRef(false);

  const normalizedServer = serverUrl.trim().replace(/\/+$/u, "");
  const remainingMs = quickConnect ? Math.max(0, quickConnect.expiresAtMs - nowMs) : 0;
  const quickExpired = quickConnect !== null && remainingMs <= 0;

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- ticks Quick Connect countdown and polls server approval every 2 seconds
  useEffect(() => {
    if (!quickConnect) return;
    let cancelled = false;
    const tick = setInterval(() => {
      const currentNow = Date.now();
      setNowMs(currentNow);
      if (currentNow >= quickConnect.expiresAtMs) return;
      if (pollingRef.current) return;
      pollingRef.current = true;
      void store.api
        .pollDeviceCode(quickConnect.serverUrl, quickConnect.secret)
        .then((res) => {
          if (cancelled) return;
          if (res.status === "approved") {
            setQuickConnect(null);
            store.setConnection({ serverUrl: quickConnect.serverUrl, token: res.token });
          } else if (res.status === "expired") {
            setQuickConnect(null);
            setError("Pairing code expired. Request a new code.");
          }
        })
        .catch(() => {
          // Transient poll errors retry on the next interval.
        })
        .finally(() => {
          pollingRef.current = false;
        });
    }, 2_000);
    return () => {
      cancelled = true;
      clearInterval(tick);
    };
  }, [quickConnect, store]);

  const handleRequestQuickCode = async () => {
    if (!normalizedServer) {
      setError("Enter your Grace server URL first.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const deviceName = gracePlatform().getDeviceName() || "Android";
      const issued = await store.api.startDeviceCode(normalizedServer, deviceName);
      setNowMs(Date.now());
      setQuickConnect({
        code: issued.code,
        secret: issued.secret,
        expiresAtMs: issued.expiresAtMs,
        serverUrl: normalizedServer,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not generate a pairing code.");
    } finally {
      setBusy(false);
    }
  };

  const handleExchangeCode = async () => {
    const cleanCode = pairingCode.trim();
    if (!normalizedServer || !cleanCode) {
      setError("Enter both the server URL and the 6-character pairing code.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const deviceName = gracePlatform().getDeviceName() || "Android";
      await store.pairWithCode(normalizedServer, cleanCode, deviceName);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Pairing failed.");
    } finally {
      setBusy(false);
    }
  };

  const handleBrowserLogin = () => {
    if (!normalizedServer) {
      setError("Enter your Grace server URL first.");
      return;
    }
    setError(null);
    gracePlatform().openBrowser(`${normalizedServer}/api/auth/mobile-login`);
  };

  const handleTokenConnect = async () => {
    if (!normalizedServer || !token.trim()) {
      setError("Enter both the server URL and an API token.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await store.connectWithToken(normalizedServer, token.trim());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not connect with token.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: palette.base }}>
      <View
        layout={{ position: "absolute", top: 0, left: 0, right: 0, height: 280 }}
        style={{
          background: { type: "linear-gradient", colors: [palette.hazeTop, palette.base] },
        }}
      />

      <ScrollView layout={{ flex: 1 }} showsVerticalScrollIndicator={false}>
        <ScrollViewContent
          layout={{
            paddingTop: Math.max(48, insets.top + 28),
            paddingBottom: Math.max(36, insets.bottom + 24),
            paddingHorizontal: CONTENT_GUTTER,
            gap: 20,
          }}
        >
          {/* Brand emblem and Welcome heading matching Pairing.kt */}
          <View layout={{ alignItems: "center", gap: 12 }}>
            <View
              layout={{
                width: 72,
                height: 72,
                alignItems: "center",
                justifyContent: "center",
                borderWidth: 1,
              }}
              style={{
                background: palette.brandIndigo,
                cornerRadius: 22,
                cornerCurve: "continuous",
                borderColor: palette.glassBorder,
              }}
            >
              <Text fontSize={34} fontWeight="bold" color={palette.brandCoral}>
                ♪
              </Text>
            </View>
            <View layout={{ alignItems: "center", gap: 6 }}>
              <Text fontSize={30} fontWeight="bold" color={palette.ink} textAlign="center">
                Sign in to Grace
              </Text>
              <Text fontSize={15} color={palette.quiet} textAlign="center">
                Stream your music library anywhere.
              </Text>
            </View>
          </View>

          {/* Primary rounded-26dp welcome card matching Pairing.kt */}
          <Glass palette={palette} radius={26} strong layout={{ padding: 20, gap: 16 }}>
            <View layout={{ gap: 6 }}>
              <Text fontSize={12} fontWeight="semibold" color={palette.quiet}>
                Server URL
              </Text>
              <View
                layout={{ paddingHorizontal: 14, paddingVertical: 4, borderWidth: 1 }}
                style={{
                  background: palette.base,
                  cornerRadius: 16,
                  cornerCurve: "continuous",
                  borderColor: palette.outline,
                }}
              >
                <TextInput
                  defaultValue={serverUrl}
                  onTextChanged={(e) => setServerUrl(e.text)}
                  placeholder={DEFAULT_SERVER_URL}
                  layout={{ width: "100%", height: 40 }}
                  style={{ background: "#00000000" }}
                />
              </View>
            </View>

            {/* Primary M3E Expressive CTA: Sign in with browser */}
            <M3EButton
              palette={palette}
              label="Sign in with browser"
              variant="filled"
              size="large"
              disabled={busy}
              onPress={handleBrowserLogin}
            />

            <Hairline palette={palette} />

            {/* Jellyfin-style short-code pairing with M3E Connected Button Group */}
            <View layout={{ gap: 12 }}>
              <M3EConnectedButtonGroup<PairTab>
                palette={palette}
                selected={pairTab}
                size="small"
                options={[
                  { id: "quick", label: "Quick Connect" },
                  { id: "enter", label: "Enter code" },
                ]}
                onSelect={(tab) => {
                  setPairTab(tab);
                  setError(null);
                }}
              />

              {pairTab === "quick" ? (
                quickConnect && !quickExpired ? (
                  <View
                    layout={{
                      alignItems: "center",
                      gap: 8,
                      paddingVertical: 14,
                      paddingHorizontal: 12,
                      borderWidth: 1,
                    }}
                    style={{
                      background: palette.base,
                      cornerRadius: 18,
                      cornerCurve: "continuous",
                      borderColor: palette.outline,
                    }}
                  >
                    <Text fontSize={12} fontWeight="semibold" color={palette.quiet}>
                      Enter this code in Grace on another device
                    </Text>
                    <Text fontSize={32} fontWeight="bold" color={palette.accent}>
                      {quickConnect.code}
                    </Text>
                    <Text fontSize={13} color={palette.quiet}>
                      Waiting for approval · Expires in {formatCountdown(remainingMs)}
                    </Text>
                    <Pressable
                      onPress={() => setQuickConnect(null)}
                      layout={{ paddingHorizontal: 14, paddingVertical: 8 }}
                      style={{ background: palette.panel, cornerRadius: 14 }}
                    >
                      <Text fontSize={13} fontWeight="semibold" color={palette.ink}>
                        Cancel
                      </Text>
                    </Pressable>
                  </View>
                ) : (
                  <View layout={{ gap: 10 }}>
                    <Text fontSize={13} color={palette.quiet}>
                      Show a 6-character code here and approve it from Grace Web or another
                      signed-in device.
                    </Text>
                    <M3EButton
                      palette={palette}
                      label={
                        busy
                          ? "Requesting code..."
                          : quickExpired
                            ? "Get a new code"
                            : "Show pairing code"
                      }
                      variant="tonal"
                      disabled={busy}
                      onPress={() => void handleRequestQuickCode()}
                    />
                  </View>
                )
              ) : (
                <View layout={{ gap: 10 }}>
                  <Text fontSize={13} color={palette.quiet}>
                    Enter the 6-character code from Settings → Pair a device.
                  </Text>
                  <View
                    layout={{ paddingHorizontal: 14, paddingVertical: 4, borderWidth: 1 }}
                    style={{
                      background: palette.base,
                      cornerRadius: 16,
                      cornerCurve: "continuous",
                      borderColor: palette.outline,
                    }}
                  >
                    <TextInput
                      defaultValue={pairingCode}
                      onTextChanged={(e) => setPairingCode(e.text.toUpperCase())}
                      placeholder="A7K-92M"
                      layout={{ width: "100%", height: 42 }}
                      style={{ background: "#00000000" }}
                    />
                  </View>
                  <M3EButton
                    palette={palette}
                    label={busy ? "Pairing..." : "Pair device"}
                    variant="tonal"
                    disabled={busy}
                    onPress={() => void handleExchangeCode()}
                  />
                </View>
              )}
            </View>

            {error !== null ? (
              <View
                layout={{ padding: 12, borderWidth: 1 }}
                style={{
                  background: palette.base,
                  cornerRadius: 14,
                  borderColor: palette.danger,
                }}
              >
                <Text fontSize={13} color={palette.danger}>
                  {error}
                </Text>
              </View>
            ) : null}

            <Hairline palette={palette} />

            {/* Collapsible Other connection options matching Pairing.kt */}
            <Pressable
              onPress={() => setShowOther((v) => !v)}
              layout={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingVertical: 6,
              }}
            >
              <Text fontSize={14} fontWeight="semibold" color={palette.quiet}>
                Other connection options
              </Text>
              <Text fontSize={14} color={palette.quiet}>
                {showOther ? "▴" : "▾"}
              </Text>
            </Pressable>

            {showOther ? (
              <View layout={{ gap: 10 }}>
                <Text fontSize={12} color={palette.quiet}>
                  API Bearer token (Settings → Pair a device → Manual setup)
                </Text>
                <View
                  layout={{ paddingHorizontal: 14, paddingVertical: 4, borderWidth: 1 }}
                  style={{
                    background: palette.base,
                    cornerRadius: 16,
                    cornerCurve: "continuous",
                    borderColor: palette.outline,
                  }}
                >
                  <TextInput
                    defaultValue={token}
                    onTextChanged={(e) => setToken(e.text)}
                    placeholder="grc_..."
                    layout={{ width: "100%", height: 40 }}
                    style={{ background: "#00000000" }}
                  />
                </View>
                <Pressable
                  disabled={busy}
                  onPress={() => void handleTokenConnect()}
                  layout={{
                    height: 46,
                    alignItems: "center",
                    justifyContent: "center",
                    borderWidth: 1,
                  }}
                  style={{
                    background: palette.panel,
                    cornerRadius: 14,
                    cornerCurve: "continuous",
                    borderColor: palette.outline,
                  }}
                >
                  <Text fontSize={14} fontWeight="semibold" color={palette.ink}>
                    Connect with token
                  </Text>
                </Pressable>
              </View>
            ) : null}
          </Glass>
        </ScrollViewContent>
      </ScrollView>
    </View>
  );
}
