// @effect-diagnostics globalTimers:off globalDate:off -- manages Quick Connect pairing countdown and polling intervals in React UI.
import { useEffect, useRef, useState } from "react";
import {
  Image,
  ScrollView,
  ScrollViewContent,
  Text,
  TextInput,
  useSafeAreaInsets,
  View,
} from "nitro-ui-renderer";
import { gracePlatform } from "../platform/native.ts";
import { DEFAULT_SERVER_URL, getGraceStore, useGraceState } from "../state/graceStore.ts";
import { Hairline } from "../ui/Glass.tsx";
import { MaterialIcon } from "../ui/MaterialIcon.tsx";
import { Pressable } from "../ui/Pressable.tsx";
import { getBrandMarkLoader } from "../ui/RemoteImage.tsx";
import { type GracePalette } from "../ui/theme.ts";

declare function setInterval(callback: () => void, ms: number): unknown;
declare function clearInterval(handle: unknown): void;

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

/**
 * Exact port of Jetpack Compose `Welcome` screen (`Pairing.kt`),
 * with Jellyfin-style Quick Connect short-code pairing seamlessly integrated.
 */
export function PairingScreen({ palette }: { readonly palette: GracePalette }) {
  const store = getGraceStore();
  const state = useGraceState();
  const insets = useSafeAreaInsets();

  const [serverUrl, setServerUrl] = useState(state.serverUrl || DEFAULT_SERVER_URL);
  const [pairingCode, setPairingCode] = useState("");
  const [quickConnect, setQuickConnect] = useState<QuickConnectState | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [showOther, setShowOther] = useState(false);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pollingRef = useRef(false);

  const normalizedServer = serverUrl.trim().replace(/\/+$/u, "");
  const canPair = normalizedServer.length > 0 && pairingCode.trim().length > 0 && !busy;
  const remainingMs = quickConnect ? Math.max(0, quickConnect.expiresAtMs - nowMs) : 0;
  const quickExpired = quickConnect !== null && remainingMs <= 0;
  const brandMark = getBrandMarkLoader();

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
      setError("Enter both the server URL and the pairing code.");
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

  const welcomeBase = palette.isDark ? "#131520" : "#F6F7FC";
  const cardBg = palette.isDark ? "#1C1F2EA6" : "#FFFFFFD6";
  const fieldBg = palette.isDark ? "#151824CC" : "#F1F3FA";
  const fieldBorder = palette.isDark ? "#FFFFFF22" : "#00000018";
  const tonalBg = palette.isDark ? "#2A2E44" : "#E4E8F8";
  const tonalFg = palette.isDark ? "#F2F4FF" : "#1C2556";

  return (
    <View layout={{ flex: 1 }} style={{ background: welcomeBase }}>
      {/* Soft indigo-sky-coral horizon glow matching Pairing.kt Welcome */}
      <View
        isUserInteractionEnabled={false}
        layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
        style={{
          background: {
            type: "linear-gradient",
            colors: palette.isDark
              ? ["#272D4A99", "#1B1E3077", "#131520"]
              : ["#DCE4FF99", "#FDECE477", "#F6F7FC"],
            locations: [0, 0.45, 0.9],
            start: { x: 0.5, y: 0 },
            end: { x: 0.5, y: 1 },
          },
        }}
      />

      <ScrollView layout={{ flex: 1 }} showsVerticalScrollIndicator={false}>
        <ScrollViewContent
          layout={{
            flexGrow: 1,
            justifyContent: "center",
            alignItems: "center",
            paddingTop: Math.max(56, insets.top + 32),
            paddingBottom: Math.max(40, insets.bottom + 24),
            paddingHorizontal: 22,
          }}
        >
          <View layout={{ width: "100%", maxWidth: 440, alignItems: "center" }}>
            {/* Exact 72dp GraceBrandMark matching Pairing.kt */}
            <View
              layout={{
                width: 72,
                height: 72,
                alignItems: "center",
                justifyContent: "center",
                overflow: "hidden",
                borderWidth: 1,
              }}
              style={{
                background: palette.brandIndigo,
                cornerRadius: 22,
                cornerCurve: "continuous",
                borderColor: "#FFFFFF22",
                boxShadow: [
                  {
                    offsetX: 0,
                    offsetY: 8,
                    blurRadius: 20,
                    spreadDistance: 0,
                    color: "#00000050",
                  },
                ],
              }}
            >
              <Image image={brandMark} resizeMode="cover" layout={{ width: 72, height: 72 }} />
            </View>

            <View layout={{ height: 22 }} />

            <Text fontSize={30} fontWeight="bold" color={palette.ink} textAlign="center">
              Sign in to Grace
            </Text>

            <View layout={{ height: 10 }} />

            <Text
              fontSize={14}
              lineHeight={20}
              color={palette.quiet}
              textAlign="center"
              layout={{ maxWidth: 310 }}
            >
              Scan a QR code from a signed-in device, or enter your pairing code below.
            </Text>

            <View layout={{ height: 28 }} />

            {/* Centered rounded-26dp welcome card matching Pairing.kt */}
            <View
              layout={{
                width: "100%",
                padding: 20,
                gap: 14,
                borderWidth: 1,
              }}
              style={{
                background: cardBg,
                cornerRadius: 26,
                cornerCurve: "continuous",
                borderColor: fieldBorder,
              }}
            >
              {/* Server URL field with leading Dns icon */}
              <View
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  paddingHorizontal: 14,
                  paddingVertical: 8,
                  gap: 12,
                  borderWidth: 1,
                  minHeight: 58,
                }}
                style={{
                  background: fieldBg,
                  cornerRadius: 16,
                  cornerCurve: "continuous",
                  borderColor: fieldBorder,
                }}
              >
                <MaterialIcon name="dns" size={20} color={palette.quiet} />
                <View layout={{ flex: 1 }}>
                  <Text fontSize={11} fontWeight="medium" color={palette.quiet}>
                    Server URL
                  </Text>
                  <TextInput
                    defaultValue={serverUrl}
                    onTextChanged={(e) => setServerUrl(e.text)}
                    placeholder={DEFAULT_SERVER_URL}
                    layout={{ width: "100%", height: 28 }}
                    style={{ background: "#00000000" }}
                  />
                </View>
              </View>

              {/* Pairing code field with leading Key icon */}
              <View
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  paddingHorizontal: 14,
                  paddingVertical: 8,
                  gap: 12,
                  borderWidth: 1,
                  minHeight: 58,
                }}
                style={{
                  background: fieldBg,
                  cornerRadius: 16,
                  cornerCurve: "continuous",
                  borderColor: fieldBorder,
                }}
              >
                <MaterialIcon name="key" size={20} color={palette.quiet} />
                <View layout={{ flex: 1 }}>
                  {pairingCode.length > 0 ? (
                    <Text fontSize={11} fontWeight="medium" color={palette.quiet}>
                      Pairing code
                    </Text>
                  ) : null}
                  <TextInput
                    defaultValue={pairingCode}
                    onTextChanged={(e) => setPairingCode(e.text.toUpperCase())}
                    placeholder="Pairing code"
                    layout={{ width: "100%", height: 34 }}
                    style={{ background: "#00000000" }}
                  />
                </View>
              </View>

              <View layout={{ height: 4 }} />

              {/* Primary CTA: Pair this device (matches 01-welcome.png) */}
              <Pressable
                disabled={!canPair}
                onPress={() => void handleExchangeCode()}
                layout={{
                  width: "100%",
                  height: 52,
                  alignItems: "center",
                  justifyContent: "center",
                }}
                style={{
                  background: canPair ? palette.brandSky : tonalBg,
                  cornerRadius: 16,
                  cornerCurve: "continuous",
                  opacity: canPair ? 1 : 0.65,
                }}
              >
                <Text
                  fontSize={15}
                  fontWeight="semibold"
                  color={canPair ? "#13172C" : palette.quiet}
                >
                  {busy ? "Pairing..." : "Pair this device"}
                </Text>
              </Pressable>

              {/* Divider with centered "or" */}
              <View
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 14,
                  paddingVertical: 2,
                }}
              >
                <View layout={{ flex: 1 }}>
                  <Hairline palette={palette} />
                </View>
                <Text fontSize={12} color={palette.quiet}>
                  or
                </Text>
                <View layout={{ flex: 1 }}>
                  <Hairline palette={palette} />
                </View>
              </View>

              {/* Sign in with browser tonal button */}
              <Pressable
                disabled={busy}
                onPress={handleBrowserLogin}
                layout={{
                  width: "100%",
                  height: 48,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 8,
                }}
                style={{
                  background: tonalBg,
                  cornerRadius: 16,
                  cornerCurve: "continuous",
                }}
              >
                <MaterialIcon name="open_in_browser" size={18} color={tonalFg} />
                <Text fontSize={14} fontWeight="semibold" color={tonalFg}>
                  Sign in with browser
                </Text>
              </Pressable>

              {/* Jellyfin-style Quick Connect short-code card/trigger */}
              {quickConnect && !quickExpired ? (
                <View
                  layout={{
                    alignItems: "center",
                    gap: 8,
                    paddingVertical: 14,
                    paddingHorizontal: 14,
                    borderWidth: 1,
                  }}
                  style={{
                    background: fieldBg,
                    cornerRadius: 16,
                    cornerCurve: "continuous",
                    borderColor: fieldBorder,
                  }}
                >
                  <Text fontSize={12} fontWeight="medium" color={palette.quiet} textAlign="center">
                    Approve this code on Grace Web or another signed-in device
                  </Text>
                  <Text fontSize={30} fontWeight="bold" color={palette.brandSky}>
                    {quickConnect.code}
                  </Text>
                  <Text fontSize={12} color={palette.quiet}>
                    Waiting for approval · {formatCountdown(remainingMs)}
                  </Text>
                  <Pressable
                    onPress={() => setQuickConnect(null)}
                    layout={{ paddingHorizontal: 14, paddingVertical: 6 }}
                    style={{ background: tonalBg, cornerRadius: 12 }}
                  >
                    <Text fontSize={13} fontWeight="semibold" color={tonalFg}>
                      Cancel
                    </Text>
                  </Pressable>
                </View>
              ) : (
                <Pressable
                  disabled={busy}
                  onPress={() => void handleRequestQuickCode()}
                  layout={{
                    width: "100%",
                    height: 46,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 8,
                    borderWidth: 1,
                  }}
                  style={{
                    background: "#00000000",
                    cornerRadius: 16,
                    cornerCurve: "continuous",
                    borderColor: fieldBorder,
                  }}
                >
                  <MaterialIcon name="qr_code_2" size={18} color={palette.quiet} />
                  <Text fontSize={14} fontWeight="medium" color={palette.ink}>
                    {quickExpired ? "Get a new Quick Connect code" : "Quick Connect code"}
                  </Text>
                </Pressable>
              )}

              {error !== null ? (
                <View
                  layout={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 10,
                    paddingHorizontal: 14,
                    paddingVertical: 12,
                    borderWidth: 1,
                  }}
                  style={{
                    background: palette.errorContainer,
                    cornerRadius: 16,
                    cornerCurve: "continuous",
                    borderColor: `${palette.danger}44`,
                  }}
                >
                  <MaterialIcon name="error_outline" size={18} color={palette.danger} />
                  <Text
                    fontSize={13}
                    lineHeight={18}
                    color={palette.onErrorContainer}
                    layout={{ flex: 1 }}
                  >
                    {error}
                  </Text>
                </View>
              ) : null}
            </View>

            <View layout={{ height: 18 }} />

            {/* Centered "Other connection options" below the card matching 01-welcome.png */}
            <Pressable
              onPress={() => setShowOther((v) => !v)}
              layout={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 6,
                paddingHorizontal: 14,
                paddingVertical: 10,
              }}
            >
              <Text fontSize={14} fontWeight="medium" color={palette.quiet}>
                Other connection options
              </Text>
              <MaterialIcon
                name={showOther ? "keyboard_arrow_up" : "keyboard_arrow_down"}
                size={18}
                color={palette.quiet}
              />
            </Pressable>

            {showOther ? (
              <View
                layout={{
                  width: "100%",
                  marginTop: 8,
                  padding: 18,
                  gap: 12,
                  borderWidth: 1,
                }}
                style={{
                  background: cardBg,
                  cornerRadius: 22,
                  cornerCurve: "continuous",
                  borderColor: fieldBorder,
                }}
              >
                <View
                  layout={{
                    flexDirection: "row",
                    alignItems: "center",
                    paddingHorizontal: 14,
                    paddingVertical: 8,
                    gap: 12,
                    borderWidth: 1,
                    minHeight: 54,
                  }}
                  style={{
                    background: fieldBg,
                    cornerRadius: 16,
                    cornerCurve: "continuous",
                    borderColor: fieldBorder,
                  }}
                >
                  <MaterialIcon name="vpn_key" size={20} color={palette.quiet} />
                  <View layout={{ flex: 1 }}>
                    <TextInput
                      defaultValue={token}
                      onTextChanged={(e) => setToken(e.text)}
                      placeholder="API token (grc_...)"
                      layout={{ width: "100%", height: 34 }}
                      style={{ background: "#00000000" }}
                    />
                  </View>
                </View>

                <Pressable
                  disabled={busy || !token.trim()}
                  onPress={() => void handleTokenConnect()}
                  layout={{
                    width: "100%",
                    height: 46,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                  style={{
                    background: tonalBg,
                    cornerRadius: 14,
                    cornerCurve: "continuous",
                    opacity: busy || !token.trim() ? 0.55 : 1,
                  }}
                >
                  <Text fontSize={14} fontWeight="semibold" color={tonalFg}>
                    Connect with token
                  </Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        </ScrollViewContent>
      </ScrollView>
    </View>
  );
}
