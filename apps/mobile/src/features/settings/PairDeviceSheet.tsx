// @effect-diagnostics globalTimers:off globalDate:off -- ticks 1-second expiration countdown for active server pairing code.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { GraceApiClient } from "@grace/client-runtime";
import { Image, Text, View } from "nitro-ui-renderer";
import { getGraceStore } from "../../state/graceStore.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3LoadingIndicator } from "../../ui/M3LoadingIndicator.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useQrCodeLoader } from "../../ui/RemoteImage.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { copyText, triggerHaptic } from "../../ui/uikit.ts";
import { formatClock } from "../player/playerMotion.logic.ts";
import { createSnapshotStore } from "./snapshotStore.ts";

interface IssuedPairCode {
  readonly code: string;
  readonly pairUri: string;
  readonly expiresAtMs: number;
}

interface PairSheetSnapshot {
  readonly issued: IssuedPairCode | null;
  readonly nowMs: number;
  readonly failure: string | null;
}

let pairRequestSeq = 0;
let countdownHandle: ReturnType<typeof setInterval> | null = null;

function stopCountdown(): void {
  if (countdownHandle !== null) {
    clearInterval(countdownHandle);
    countdownHandle = null;
  }
}

const pairSheetStore = createSnapshotStore<PairSheetSnapshot>(
  {
    issued: null,
    nowMs: Date.now(),
    failure: null,
  },
  {
    onFirstListener: () => syncCountdown(),
    onLastListener: () => {
      pairRequestSeq += 1;
      stopCountdown();
    },
  },
);

function syncCountdown(): void {
  stopCountdown();
  const active = pairSheetStore.getSnapshot().issued;
  if (!active || !pairSheetStore.hasListeners()) return;
  countdownHandle = setInterval(() => {
    const t = Date.now();
    const snapshot = pairSheetStore.getSnapshot();
    const current = snapshot.issued;
    if (!current) {
      stopCountdown();
      return;
    }
    if (t >= current.expiresAtMs) {
      stopCountdown();
      pairSheetStore.emit({ issued: null, nowMs: t, failure: "Code expired." });
    } else {
      pairSheetStore.emit({ ...snapshot, nowMs: t });
    }
  }, 1000);
}

function resolvePairingApi(envId?: string): GraceApiClient | null {
  const store = getGraceStore();
  const snap = store.getSnapshot();
  if (!envId) {
    return store.getApiForCapability("streaming") ?? (snap.connected ? store.api : null);
  }
  if (envId === snap.primaryEnvironmentId) return store.api;
  const sampleTrack = snap.tracks.find((t) => snap.trackEnvironments.get(t.id) === envId);
  if (!sampleTrack) return null;
  return store.getApiForTrack(sampleTrack.id);
}

export function requestPairingCode(envId?: string): void {
  const api = resolvePairingApi(envId);
  const seq = ++pairRequestSeq;
  stopCountdown();
  pairSheetStore.emit({ issued: null, nowMs: Date.now(), failure: null });
  if (!api) {
    pairSheetStore.emit({
      issued: null,
      nowMs: Date.now(),
      failure: envId
        ? "Connect and sync this server before creating a pairing code."
        : "Connect a server first to create a pairing code.",
    });
    return;
  }
  void api
    .createPairingCode()
    .then((res) => {
      if (seq !== pairRequestSeq) return;
      pairSheetStore.emit({
        issued: {
          code: res.code,
          pairUri: res.pairUri,
          expiresAtMs: res.expiresAtMs,
        },
        nowMs: Date.now(),
        failure: null,
      });
      syncCountdown();
    })
    .catch(() => {
      if (seq !== pairRequestSeq) return;
      pairSheetStore.emit({
        issued: null,
        nowMs: Date.now(),
        failure: "Could not create a pairing code. Check your connection.",
      });
    });
}

export function PairDeviceSheet(props: { readonly envId?: string }) {
  const theme = useTheme();
  const { issued, nowMs, failure } = useSyncExternalStore(
    pairSheetStore.subscribe,
    pairSheetStore.getSnapshot,
  );
  const [copiedCodeValue, setCopiedCodeValue] = useState<string | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedCode = issued !== null && copiedCodeValue === issued.code;

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- clear copied pairing code reset timer on unmount.
  useEffect(
    () => () => {
      if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current);
    },
    [],
  );

  const qrLoader = useQrCodeLoader(issued?.pairUri ?? null);

  const handleCopyCode = () => {
    if (!issued) return;
    const code = issued.code;
    triggerHaptic("confirm");
    copyText(code);
    setCopiedCodeValue(code);
    if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = setTimeout(() => {
      copiedTimerRef.current = null;
      setCopiedCodeValue(null);
    }, 2_000);
  };

  return (
    <ScrollPage gap={20}>
      <GroupedSection footer="Only share with devices you trust.">
        <View layout={{ padding: 20, alignItems: "center", gap: 14 }}>
          {failure ? (
            <>
              <Text fontSize={14} color={theme.muted} textAlign="center" numberOfLines={0}>
                {failure}
              </Text>
              <M3Button
                variant="filled"
                label="Get a new code"
                icon="refresh"
                onPress={() => requestPairingCode(props.envId)}
              />
            </>
          ) : !issued ? (
            <View layout={{ alignItems: "center", gap: 12, paddingVertical: 24 }}>
              <M3LoadingIndicator size={40} contentDescription="Creating pairing code" />
              <Text fontSize={14} color={theme.muted}>
                Creating pairing code...
              </Text>
            </View>
          ) : (
            <>
              <Text fontSize={14} color={theme.muted} textAlign="center" numberOfLines={0}>
                Scan the QR code or enter the code below.
              </Text>
              <View
                layout={{ padding: 14, alignItems: "center", justifyContent: "center" }}
                style={{ background: "#FFFFFF", cornerRadius: 22 }}
              >
                {qrLoader ? (
                  <Image
                    image={qrLoader}
                    resizeMode="contain"
                    layout={{ width: 200, height: 200 }}
                  />
                ) : (
                  <M3LoadingIndicator size={36} contentDescription="Loading QR code" />
                )}
              </View>
              <Pressable
                onPress={handleCopyCode}
                layout={{
                  paddingHorizontal: 22,
                  paddingVertical: 10,
                  alignItems: "center",
                  gap: 2,
                }}
                style={{ background: theme.primaryContainer, cornerRadius: 16 }}
              >
                <Text fontSize={22} fontWeight="bold" color={theme.onPrimaryContainer}>
                  {issued.code}
                </Text>
                <Text fontSize={11} color={theme.onPrimaryContainer}>
                  {copiedCode ? "Copied" : "Tap to copy"}
                </Text>
              </Pressable>
              <Text fontSize={13} color={theme.muted}>
                {`Expires in ${formatClock(Math.max(0, issued.expiresAtMs - nowMs) + 999)}`}
              </Text>
            </>
          )}
        </View>
      </GroupedSection>
    </ScrollPage>
  );
}
