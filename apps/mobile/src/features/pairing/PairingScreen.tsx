// @effect-diagnostics globalTimers:off globalDate:off -- manages Quick Connect pairing countdown and polling intervals in React UI.
import { useEffect, useRef, useState } from "react";
import { Image, Text, TextInput, View } from "nitro-ui-renderer";
import { type NativeViewHandle, useEntranceSpring } from "../../ui/Motion.ts";
import { gracePlatform } from "../../platform/native.ts";
import {
  DEFAULT_SERVER_URL,
  getGraceStore,
  pickAndScanLocalAudioFolder,
  setLocalModeDismissed,
  useGraceState,
} from "../../state/graceStore.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3LoadingIndicator } from "../../ui/M3LoadingIndicator.tsx";
import { getBrandMarkLoader } from "../../ui/RemoteImage.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard, triggerHaptic } from "../../ui/uikit.ts";
import { formatServerHost } from "../settings/settings.logic.ts";
import {
  canSubmitPairingCode,
  canSubmitToken,
  formatPairingCountdown,
  formatPairingError,
  normalizeServerUrl,
  parseGracePairingUri,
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

export function PairingScreen(props?: {
  readonly mode?: "onboarding" | "add";
  readonly onComplete?: () => void;
}) {
  const mode = props?.mode ?? "onboarding";
  const isAddMode = mode === "add";
  const onComplete = props?.onComplete;
  const store = getGraceStore();
  const state = useGraceState();
  const theme = useTheme();
  const heroRef = useRef<NativeViewHandle | null>(null);
  useEntranceSpring(heroRef, { fromY: 18, fromScale: 0.96 });

  const [serverUrl, setServerUrl] = useState(
    isAddMode ? "" : state.serverUrl || DEFAULT_SERVER_URL,
  );
  const [pairingCode, setPairingCode] = useState("");
  const [quickConnect, setQuickConnect] = useState<QuickConnectState | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [showOther, setShowOther] = useState(false);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pollingRef = useRef(false);

  const normalizedServer = normalizeServerUrl(serverUrl);
  const detectedUri =
    parseGracePairingUri(pairingCode, normalizedServer || undefined) ??
    parseGracePairingUri(serverUrl);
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
            setQuickConnect(null);
            if (isAddMode) {
              setBusy(true);
              void store
                .addEnvironment(quickConnect.serverUrl, res.token)
                .then(() => {
                  if (cancelled) return;
                  triggerHaptic("confirm");
                  onComplete?.();
                })
                .catch((err: unknown) => {
                  if (cancelled) return;
                  triggerHaptic("reject");
                  setError(formatPairingError(err, "Could not add environment."));
                })
                .finally(() => {
                  if (!cancelled) setBusy(false);
                });
            } else {
              triggerHaptic("confirm");
              store.setConnection({ serverUrl: quickConnect.serverUrl, token: res.token });
            }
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
  }, [quickConnect, store, isAddMode, onComplete]);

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
    const parsedUri =
      parseGracePairingUri(pairingCode, normalizedServer || undefined) ??
      parseGracePairingUri(serverUrl);
    if (parsedUri) {
      setBusy(true);
      setError(null);
      try {
        const deviceName = gracePlatform().getDeviceName() || "Android";
        if (parsedUri.token && !parsedUri.code) {
          if (isAddMode || parsedUri.relay) {
            await store.addEnvironment(
              parsedUri.serverUrl,
              parsedUri.token,
              parsedUri.relay ? { relay: parsedUri.relay } : undefined,
            );
            triggerHaptic("confirm");
            if (isAddMode) onComplete?.();
          } else {
            await store.connectWithToken(parsedUri.serverUrl, parsedUri.token);
            triggerHaptic("confirm");
          }
          return;
        }
        const pairCode = parsedUri.code ?? "";
        if (isAddMode || parsedUri.relay) {
          await store.addEnvironmentWithPairCode(
            parsedUri.serverUrl,
            pairCode,
            deviceName,
            parsedUri.relay,
          );
          triggerHaptic("confirm");
          if (isAddMode) onComplete?.();
        } else {
          await store.pairWithCode(
            parsedUri.serverUrl,
            pairCode,
            deviceName,
            parsedUri.state ? { state: parsedUri.state } : undefined,
          );
          triggerHaptic("confirm");
        }
      } catch (err) {
        triggerHaptic("reject");
        setError(formatPairingError(err, "Pairing failed. Check the pairing link and try again."));
      } finally {
        setBusy(false);
      }
      return;
    }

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
      if (isAddMode) {
        await store.addEnvironmentWithPairCode(normalizedServer, cleanCode, deviceName);
        triggerHaptic("confirm");
        onComplete?.();
      } else {
        await store.pairWithCode(normalizedServer, cleanCode, deviceName);
        triggerHaptic("confirm");
      }
    } catch (err) {
      triggerHaptic("reject");
      setError(formatPairingError(err, "Pairing failed. Check the code and try again."));
    } finally {
      setBusy(false);
    }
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
      if (isAddMode) {
        await store.addEnvironment(normalizedServer, token.trim());
        triggerHaptic("confirm");
        onComplete?.();
      } else {
        await store.connectWithToken(normalizedServer, token.trim());
        triggerHaptic("confirm");
      }
    } catch (err) {
      triggerHaptic("reject");
      setError(formatPairingError(err, "Could not connect with that API token."));
    } finally {
      setBusy(false);
    }
  };

  const handlePickLocalFolder = async () => {
    dismissKeyboard();
    setBusy(true);
    setError(null);
    try {
      const picked = await pickAndScanLocalAudioFolder();
      if (picked) {
        triggerHaptic("confirm");
        setLocalModeDismissed(true);
      }
    } catch (err) {
      triggerHaptic("reject");
      setError(formatPairingError(err, "Could not scan the selected music folder."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ScrollPage
      includeTopSafeArea={!isAddMode}
      paddingTop={isAddMode ? 12 : 20}
      paddingBottom={40}
      gap={20}
    >
      {!isAddMode ? (
        <View ref={heroRef} layout={{ alignItems: "center", gap: 12, paddingVertical: 8 }}>
          <Image image={brandMark} resizeMode="contain" layout={{ width: 72, height: 72 }} />
          <Text fontSize={30} fontWeight="bold" color={theme.foreground}>
            Grace
          </Text>
          <Text fontSize={15} color={theme.muted} textAlign="center" numberOfLines={0}>
            Connect to a Grace server or import on-device music.
          </Text>
        </View>
      ) : null}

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
                Approve this code on Grace web or via grace-server approve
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
                Show a short code on this phone and approve it from another Grace device or via
                grace-server approve.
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
            placeholder="ABCD-1234 or pairing link"
            layout={{ height: 48, paddingHorizontal: 14 }}
            style={{
              background: theme.surfaceContainerLowest,
              cornerRadius: 16,
            }}
          />
          {detectedUri ? (
            <Text fontSize={13} color={theme.primary} numberOfLines={0}>
              {detectedUri.relay
                ? `E2EE Relay pairing link detected (${formatServerHost(detectedUri.relay.relayUrl)})`
                : `Pairing link detected (${formatServerHost(detectedUri.serverUrl)})`}
            </Text>
          ) : null}
          <M3Button
            variant="tonal"
            label={detectedUri?.relay ? "Pair via E2EE Relay" : "Pair with code"}
            icon={detectedUri?.relay ? "public" : "key"}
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
          label={showOther ? "Hide API token sign-in" : "Connect with API token"}
          icon={showOther ? "keyboard_arrow_up" : "keyboard_arrow_down"}
          onPress={() => setShowOther((prev) => !prev)}
        />
        {showOther ? (
          <GroupedSection>
            <View layout={{ padding: 16, gap: 12 }}>
              <TextInput
                defaultValue={token}
                onTextChanged={(change) => {
                  setToken(change.text);
                  if (error) setError(null);
                }}
                placeholder="Paste API token (grc_...)"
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

      {!isAddMode ? (
        <GroupedSection title="On-Device Library">
          <View layout={{ padding: 16, gap: 10 }}>
            <Text fontSize={14} color={theme.muted} numberOfLines={0}>
              Play MP3, FLAC, M4A, Opus, and WAV files directly from a folder on this device without
              a server.
            </Text>
            <M3Button
              variant="tonal"
              label="Import on-device music"
              icon="folder_open"
              enabled={!busy}
              onPress={() => void handlePickLocalFolder()}
            />
            <M3Button
              variant="text"
              label="Use local library"
              icon="smartphone"
              enabled={!busy}
              onPress={() => {
                triggerHaptic("selection");
                setLocalModeDismissed(true);
              }}
            />
          </View>
        </GroupedSection>
      ) : null}

      {busy ? (
        <View layout={{ alignItems: "center", paddingVertical: 8 }}>
          <M3LoadingIndicator size={36} contentDescription="Connecting to server" />
        </View>
      ) : null}
    </ScrollPage>
  );
}
