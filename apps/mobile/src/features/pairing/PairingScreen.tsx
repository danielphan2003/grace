// @effect-diagnostics globalTimers:off globalDate:off -- manages Quick Connect pairing countdown and polling intervals in React UI.
import { useEffect, useRef, useState } from "react";
import type { RelayConfig } from "@grace/client-runtime";
import { Text, TextInput, View } from "nitro-ui-renderer";
import { gracePlatform } from "../../platform/native.ts";
import { DEFAULT_SERVER_URL, getGraceStore, useGraceState } from "../../state/graceStore.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3LoadingIndicator } from "../../ui/M3LoadingIndicator.tsx";
import { MaterialIcon } from "../../ui/MaterialIcon.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard, triggerHaptic } from "../../ui/uikit.ts";
import { formatServerHost } from "../settings/settings.logic.ts";
import {
  canSubmitPairingCode,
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

function PairingInputRow(props: {
  readonly label: string;
  readonly placeholder: string;
  readonly defaultValue: string;
  readonly onChange: (value: string) => void;
}) {
  const theme = useTheme();
  return (
    <View
      layout={{
        minHeight: 52,
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingHorizontal: 16,
      }}
    >
      <Text fontSize={15} fontWeight="medium" color={theme.muted} layout={{ width: 72 }}>
        {props.label}
      </Text>
      <TextInput
        defaultValue={props.defaultValue}
        placeholder={props.placeholder}
        onTextChanged={(change) => props.onChange(change.text)}
        layout={{ flex: 1, height: 50 }}
      />
    </View>
  );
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

  const [serverUrl, setServerUrl] = useState(
    isAddMode ? "" : state.serverUrl || DEFAULT_SERVER_URL,
  );
  const [pairingCode, setPairingCode] = useState("");
  const [relayConfig, setRelayConfig] = useState<RelayConfig | undefined>(undefined);
  const [pairingState, setPairingState] = useState<string | undefined>(undefined);
  // Remounts uncontrolled native inputs when a pasted pairing link auto-splits across fields.
  const [fieldsKey, setFieldsKey] = useState(0);
  const [quickConnect, setQuickConnect] = useState<QuickConnectState | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pollingRef = useRef(false);

  const normalizedServer = normalizeServerUrl(serverUrl);
  const detectedUri =
    parseGracePairingUri(pairingCode, normalizedServer || undefined) ??
    parseGracePairingUri(serverUrl);
  const effectiveRelay = detectedUri?.relay ?? relayConfig;
  const canPair = canSubmitPairingCode(serverUrl, pairingCode, busy);
  const remainingMs = quickConnect ? Math.max(0, quickConnect.expiresAtMs - nowMs) : 0;
  const quickExpired = quickConnect !== null && remainingMs <= 0;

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

  const applyPastedLink = (rawValue: string): boolean => {
    const parsed = parseGracePairingUri(rawValue, normalizedServer || undefined);
    if (!parsed) return false;
    setServerUrl(parsed.serverUrl);
    setPairingCode(parsed.code);
    setRelayConfig(parsed.relay);
    setPairingState(parsed.state);
    setFieldsKey((key) => key + 1);
    setQuickConnect(null);
    setError(null);
    return true;
  };

  const handleServerChange = (value: string) => {
    const pasted = value.length - serverUrl.length > 1;
    if (pasted && applyPastedLink(value)) return;
    setServerUrl(value);
    setRelayConfig(undefined);
    setPairingState(undefined);
    if (error) setError(null);
  };

  const handleCodeChange = (value: string) => {
    const pasted = value.length - pairingCode.length > 1;
    if (pasted && applyPastedLink(value)) return;
    setPairingCode(value);
    if (error) setError(null);
  };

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

  const handleConnect = async () => {
    dismissKeyboard();
    const parsedUri =
      parseGracePairingUri(pairingCode, normalizedServer || undefined) ??
      parseGracePairingUri(serverUrl);

    const targetServer = parsedUri ? parsedUri.serverUrl : normalizedServer;
    const targetCode = parsedUri ? parsedUri.code : pairingCode.trim();
    const targetRelay = parsedUri ? parsedUri.relay : relayConfig;
    const targetState = parsedUri ? parsedUri.state : pairingState;

    if (!parsedUri && !targetRelay) {
      const urlError = validateServerUrl(serverUrl);
      if (urlError) {
        triggerHaptic("reject");
        setError(urlError);
        return;
      }
    }
    if (!targetCode) {
      triggerHaptic("reject");
      setError("Enter a pairing code or paste a pairing link.");
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const deviceName = gracePlatform().getDeviceName() || "Android";
      if (isAddMode || targetRelay) {
        await store.addEnvironmentWithPairCode(targetServer, targetCode, deviceName, targetRelay);
        triggerHaptic("confirm");
        if (isAddMode) onComplete?.();
      } else {
        await store.pairWithCode(
          targetServer,
          targetCode,
          deviceName,
          targetState ? { state: targetState } : undefined,
        );
        triggerHaptic("confirm");
      }
    } catch (err) {
      triggerHaptic("reject");
      setError(
        formatPairingError(err, "Pairing failed. Check the address and code, then try again."),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <ScrollPage paddingTop={12} paddingBottom={32} gap={20}>
      <View layout={{ gap: 8 }}>
        <Text
          fontSize={13}
          fontWeight="semibold"
          color={theme.muted}
          layout={{ paddingHorizontal: 16 }}
        >
          Enter server address and pairing code
        </Text>
        <View
          layout={{ overflow: "hidden", borderWidth: 1 }}
          style={{
            background: theme.surfaceContainer,
            borderColor: error ? theme.danger : theme.outlineVariant,
            cornerRadius: 24,
          }}
        >
          <PairingInputRow
            key={`host:${fieldsKey}`}
            label="Address"
            placeholder={DEFAULT_SERVER_URL}
            defaultValue={serverUrl}
            onChange={handleServerChange}
          />
          <View layout={{ height: 1, marginLeft: 16 }} style={{ background: theme.separator }} />
          <PairingInputRow
            key={`code:${fieldsKey}`}
            label="Code"
            placeholder="ABC-DEF or pairing link"
            defaultValue={pairingCode}
            onChange={handleCodeChange}
          />
        </View>

        {effectiveRelay && !error ? (
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingHorizontal: 16,
              paddingTop: 2,
            }}
          >
            <MaterialIcon name="lock" size={15} color={theme.primary} />
            <Text fontSize={13} fontWeight="medium" color={theme.primary} numberOfLines={0}>
              {`E2EE Relay ready (${formatServerHost(effectiveRelay.relayUrl)})`}
            </Text>
          </View>
        ) : null}

        <Text
          fontSize={13}
          lineHeight={19}
          color={error ? theme.danger : theme.muted}
          numberOfLines={0}
          layout={{ paddingHorizontal: 16 }}
        >
          {error ??
            "Run grace pair on your server, or paste a pairing link from another Grace device."}
        </Text>
      </View>

      <M3Button
        variant="filled"
        label={busy ? "Connecting..." : effectiveRelay ? "Connect via E2EE Relay" : "Connect"}
        icon={effectiveRelay ? "lock" : "check"}
        enabled={canPair}
        onPress={() => void handleConnect()}
      />

      {quickConnect ? (
        <GroupedSection title="Approve on another device">
          <View layout={{ padding: 18, alignItems: "center", gap: 12 }}>
            <Text fontSize={13} color={theme.muted} textAlign="center" numberOfLines={0}>
              Approve this code in Grace web or run grace approve on your server.
            </Text>
            <View
              layout={{ paddingHorizontal: 22, paddingVertical: 12 }}
              style={{ background: theme.primaryContainer, cornerRadius: 18 }}
            >
              <Text fontSize={28} fontWeight="bold" color={theme.onPrimaryContainer}>
                {quickConnect.code}
              </Text>
            </View>
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              {!quickExpired ? (
                <M3LoadingIndicator size={20} contentDescription="Waiting for approval" />
              ) : null}
              <Text fontSize={13} color={theme.muted}>
                {quickExpired
                  ? "Code expired"
                  : `Waiting for approval (${formatPairingCountdown(remainingMs)})`}
              </Text>
            </View>
            <View layout={{ flexDirection: "row", gap: 10 }}>
              <M3Button
                variant="outlined"
                label="New code"
                icon="refresh"
                enabled={!busy}
                onPress={() => void handleRequestQuickCode()}
              />
              <M3Button
                variant="text"
                label="Cancel"
                enabled={!busy}
                onPress={() => setQuickConnect(null)}
              />
            </View>
          </View>
        </GroupedSection>
      ) : (
        <M3Button
          variant="text"
          label="Or show a code on this device"
          icon="qr_code_2"
          enabled={!busy && normalizedServer.length > 0}
          onPress={() => void handleRequestQuickCode()}
        />
      )}
    </ScrollPage>
  );
}
