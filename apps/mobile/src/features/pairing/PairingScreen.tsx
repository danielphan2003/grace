// @effect-diagnostics globalTimers:off globalDate:off -- manages Quick Connect pairing countdown and polling intervals in React UI.
import { useEffect, useRef, useState } from "react";
import { Image, Text, TextInput, View } from "nitro-ui-renderer";
import { type NativeViewHandle, useEntranceSpring } from "../../ui/Motion.ts";
import { gracePlatform } from "../../platform/native.ts";
import { DEFAULT_SERVER_URL, getGraceStore, useGraceState } from "../../state/graceStore.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3LoadingIndicator } from "../../ui/M3LoadingIndicator.tsx";
import { getBrandMarkLoader } from "../../ui/RemoteImage.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard, triggerHaptic } from "../../ui/uikit.ts";
import {
  buildMobileLoginUrl,
  canSubmitPairingCode,
  canSubmitToken,
  formatPairingCountdown,
  formatPairingError,
  normalizeServerUrl,
  validateServerUrl,
} from "./pairing.logic.ts";

declare function setInterval(callback: () => void, ms: number): unknown;
declare function clearInterval(handle: unknown): void;

interface QuickConnectState {
  readonly code: string;
  readonly secret: string;
  readonly expiresAtMs: number;
  readonly serverUrl: string;
}

export function PairingScreen() {
  const store = getGraceStore();
  const state = useGraceState();
  const theme = useTheme();
  const heroRef = useRef<NativeViewHandle | null>(null);
  useEntranceSpring(heroRef, { fromY: 18, fromScale: 0.96 });

  const [serverUrl, setServerUrl] = useState(state.serverUrl || DEFAULT_SERVER_URL);
  const [pairingCode, setPairingCode] = useState("");
  const [quickConnect, setQuickConnect] = useState<QuickConnectState | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [showOther, setShowOther] = useState(false);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pollingRef = useRef(false);

  const normalizedServer = normalizeServerUrl(serverUrl);
  const canPair = canSubmitPairingCode(serverUrl, pairingCode, busy);
  const canConnectToken = canSubmitToken(serverUrl, token, busy);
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
      if (currentNow >= quickConnect.expiresAtMs || pollingRef.current) return;
      pollingRef.current = true;
      void store.api
        .pollDeviceCode(quickConnect.serverUrl, quickConnect.secret)
        .then((res) => {
          if (cancelled) return;
          if (res.status === "approved") {
            triggerHaptic("confirm");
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
    dismissKeyboard();
    const urlError = validateServerUrl(serverUrl);
    if (urlError) {
      triggerHaptic("reject");
      setError(urlError);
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
      triggerHaptic("reject");
      setError(formatPairingError(err, "Could not generate a pairing code."));
    } finally {
      setBusy(false);
    }
  };

  const handleExchangeCode = async () => {
    dismissKeyboard();
    const urlError = validateServerUrl(serverUrl);
    const cleanCode = pairingCode.trim();
    if (urlError) {
      triggerHaptic("reject");
      setError(urlError);
      return;
    }
    if (!cleanCode) {
      triggerHaptic("reject");
      setError("Enter the pairing code shown on your other device.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const deviceName = gracePlatform().getDeviceName() || "Android";
      await store.pairWithCode(normalizedServer, cleanCode, deviceName);
      triggerHaptic("confirm");
    } catch (err) {
      triggerHaptic("reject");
      setError(formatPairingError(err, "Pairing failed. Check the code and try again."));
    } finally {
      setBusy(false);
    }
  };

  const handleBrowserLogin = () => {
    dismissKeyboard();
    const urlError = validateServerUrl(serverUrl);
    if (urlError) {
      triggerHaptic("reject");
      setError(urlError);
      return;
    }
    const url = buildMobileLoginUrl(serverUrl);
    if (!url) {
      setError("Enter your Grace server URL first.");
      return;
    }
    setError(null);
    gracePlatform().openBrowser(url);
  };

  const handleTokenConnect = async () => {
    dismissKeyboard();
    const urlError = validateServerUrl(serverUrl);
    if (urlError) {
      triggerHaptic("reject");
      setError(urlError);
      return;
    }
    if (!token.trim()) {
      triggerHaptic("reject");
      setError("Paste an API token to connect.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await store.connectWithToken(normalizedServer, token.trim());
      triggerHaptic("confirm");
    } catch (err) {
      triggerHaptic("reject");
      setError(formatPairingError(err, "Could not connect with that API token."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ScrollPage includeTopSafeArea paddingTop={20} paddingBottom={40} gap={20}>
      <View ref={heroRef} layout={{ alignItems: "center", gap: 12, paddingVertical: 8 }}>
        <Image image={brandMark} resizeMode="contain" layout={{ width: 72, height: 72 }} />
        <Text fontSize={30} fontWeight="bold" color={theme.foreground}>
          Grace
        </Text>
        <Text fontSize={15} color={theme.muted} textAlign="center" numberOfLines={0}>
          Connect to your personal Grace music server.
        </Text>
      </View>

      <GroupedSection title="Server">
        <View layout={{ padding: 16, gap: 8 }}>
          <Text fontSize={13} fontWeight="medium" color={theme.muted}>
            Server URL
          </Text>
          <TextInput
            defaultValue={serverUrl}
            onTextChanged={(change) => {
              setServerUrl(change.text);
              if (error) setError(null);
            }}
            placeholder={DEFAULT_SERVER_URL}
            layout={{ height: 48, paddingHorizontal: 14 }}
            style={{
              background: theme.surfaceContainerLowest,
              cornerRadius: 16,
            }}
          />
        </View>
      </GroupedSection>

      <GroupedSection title="Quick Connect">
        <View layout={{ padding: 16, gap: 14 }}>
          {quickConnect ? (
            <View layout={{ alignItems: "center", gap: 10, paddingVertical: 6 }}>
              <Text fontSize={13} color={theme.muted} textAlign="center">
                Approve this code on your Grace web app
              </Text>
              <View
                layout={{ paddingHorizontal: 22, paddingVertical: 12 }}
                style={{ background: theme.primaryContainer, cornerRadius: 20 }}
              >
                <Text fontSize={28} fontWeight="bold" color={theme.onPrimaryContainer}>
                  {quickConnect.code}
                </Text>
              </View>
              <View layout={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                {!quickExpired ? (
                  <M3LoadingIndicator size={24} contentDescription="Waiting for approval" />
                ) : null}
                <Text fontSize={13} color={theme.muted}>
                  {quickExpired
                    ? "Code expired"
                    : `Waiting for approval (${formatPairingCountdown(remainingMs)})`}
                </Text>
              </View>
              <M3Button
                variant="outlined"
                label="Get a new code"
                icon="refresh"
                enabled={!busy}
                onPress={() => void handleRequestQuickCode()}
              />
            </View>
          ) : (
            <>
              <Text fontSize={14} color={theme.muted} numberOfLines={0}>
                Show a short code on this phone and approve it from Grace on the web.
              </Text>
              <M3Button
                variant="filled"
                label={busy ? "Requesting code..." : "Show Quick Connect code"}
                icon="qr_code_2"
                enabled={!busy && normalizedServer.length > 0}
                onPress={() => void handleRequestQuickCode()}
              />
            </>
          )}
        </View>
      </GroupedSection>

      <GroupedSection title="Enter Pairing Code">
        <View layout={{ padding: 16, gap: 12 }}>
          <TextInput
            defaultValue={pairingCode}
            onTextChanged={(change) => {
              setPairingCode(change.text);
              if (error) setError(null);
            }}
            placeholder="ABCD-1234"
            layout={{ height: 48, paddingHorizontal: 14 }}
            style={{
              background: theme.surfaceContainerLowest,
              cornerRadius: 16,
            }}
          />
          <M3Button
            variant="tonal"
            label="Pair with code"
            icon="key"
            enabled={canPair}
            onPress={() => void handleExchangeCode()}
          />
        </View>
      </GroupedSection>

      {error ? (
        <View
          layout={{ padding: 14 }}
          style={{ background: theme.errorContainer, cornerRadius: 20 }}
        >
          <Text fontSize={14} color={theme.onErrorContainer} numberOfLines={0}>
            {error}
          </Text>
        </View>
      ) : null}

      <View layout={{ gap: 10 }}>
        <M3Button
          variant="text"
          label={showOther ? "Hide other sign-in options" : "Browser sign-in or API token"}
          icon={showOther ? "keyboard_arrow_up" : "keyboard_arrow_down"}
          onPress={() => setShowOther((prev) => !prev)}
        />
        {showOther ? (
          <GroupedSection>
            <View layout={{ padding: 16, gap: 12 }}>
              <M3Button
                variant="outlined"
                label="Sign in with browser"
                icon="open_in_browser"
                onPress={handleBrowserLogin}
              />
              <TextInput
                defaultValue={token}
                onTextChanged={(change) => {
                  setToken(change.text);
                  if (error) setError(null);
                }}
                placeholder="Paste API token"
                layout={{ height: 48, paddingHorizontal: 14 }}
                style={{
                  background: theme.surfaceContainerLowest,
                  cornerRadius: 16,
                }}
              />
              <M3Button
                variant="tonal"
                label="Connect with token"
                icon="vpn_key"
                enabled={canConnectToken}
                onPress={() => void handleTokenConnect()}
              />
            </View>
          </GroupedSection>
        ) : null}
      </View>

      {busy ? (
        <View layout={{ alignItems: "center", paddingVertical: 8 }}>
          <M3LoadingIndicator size={36} contentDescription="Connecting to server" />
        </View>
      ) : null}
    </ScrollPage>
  );
}
