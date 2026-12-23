// @effect-diagnostics globalTimers:off globalDate:off -- ticks 1-second expiration countdown for active server pairing code.
import { useSyncExternalStore } from "react";
import type { GraceApiClient } from "@grace/client-runtime";
import { Image, Text, View } from "nitro-ui-renderer";
import { getGraceStore } from "../../state/graceStore.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3LoadingIndicator } from "../../ui/M3LoadingIndicator.tsx";
import { useQrCodeLoader } from "../../ui/RemoteImage.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { formatClock } from "../player/playerMotion.logic.ts";

declare function setInterval(callback: () => void, ms: number): unknown;
declare function clearInterval(handle: unknown): void;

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

let pairSheetSnapshot: PairSheetSnapshot = {
  issued: null,
  nowMs: Date.now(),
  failure: null,
};
let pairRequestSeq = 0;
let countdownHandle: unknown = null;
const pairSheetListeners = new Set<() => void>();

function emitPairSheet(next: PairSheetSnapshot): void {
  pairSheetSnapshot = next;
  for (const listener of pairSheetListeners) {
    listener();
  }
}

function stopCountdown(): void {
  if (countdownHandle !== null) {
    clearInterval(countdownHandle);
    countdownHandle = null;
  }
}

function syncCountdown(): void {
  stopCountdown();
  const active = pairSheetSnapshot.issued;
  if (!active || pairSheetListeners.size === 0) return;
  countdownHandle = setInterval(() => {
    const t = Date.now();
    const current = pairSheetSnapshot.issued;
    if (!current) {
      stopCountdown();
      return;
    }
    if (t >= current.expiresAtMs) {
      stopCountdown();
      emitPairSheet({ issued: null, nowMs: t, failure: "Code expired." });
    } else {
      emitPairSheet({ ...pairSheetSnapshot, nowMs: t });
    }
  }, 1000);
}

function resolvePairingApi(envId?: string): GraceApiClient | null {
  const store = getGraceStore();
  const snap = store.getSnapshot();
  if (envId) {
    if (envId === snap.primaryEnvironmentId) return store.api;
    const sampleTrack = snap.tracks.find((t) => snap.trackEnvironments.get(t.id) === envId);
    if (sampleTrack) {
      const trackApi = store.getApiForTrack(sampleTrack.id);
      if (trackApi) return trackApi;
    }
  }
  return store.getApiForCapability("streaming") ?? (snap.connected ? store.api : null);
}

export function requestPairingCode(envId?: string): void {
  const api = resolvePairingApi(envId);
  const seq = ++pairRequestSeq;
  stopCountdown();
  emitPairSheet({ issued: null, nowMs: Date.now(), failure: null });
  if (!api) {
    emitPairSheet({
      issued: null,
      nowMs: Date.now(),
      failure: "Connect a server first to create a pairing code.",
    });
    return;
  }
  void api
    .createPairingCode()
    .then((res) => {
      if (seq !== pairRequestSeq) return;
      emitPairSheet({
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
      emitPairSheet({
        issued: null,
        nowMs: Date.now(),
        failure: "Could not create a pairing code. Check your connection.",
      });
    });
}

function subscribePairSheet(listener: () => void): () => void {
  pairSheetListeners.add(listener);
  if (pairSheetListeners.size === 1) {
    syncCountdown();
  }
  return () => {
    pairSheetListeners.delete(listener);
    if (pairSheetListeners.size === 0) {
      pairRequestSeq += 1;
      stopCountdown();
    }
  };
}

function getPairSheetSnapshot(): PairSheetSnapshot {
  return pairSheetSnapshot;
}

export function PairDeviceSheet(props: { readonly envId?: string }) {
  const theme = useTheme();
  const { issued, nowMs, failure } = useSyncExternalStore(subscribePairSheet, getPairSheetSnapshot);

  const qrLoader = useQrCodeLoader(issued?.pairUri ?? null);

  return (
    <ScrollPage gap={20}>
      <GroupedSection>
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
                Scan this QR code with your new device or enter the code below. Only share it with
                devices you trust.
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
              <View
                layout={{ paddingHorizontal: 22, paddingVertical: 10 }}
                style={{ background: theme.primaryContainer, cornerRadius: 16 }}
              >
                <Text fontSize={22} fontWeight="bold" color={theme.onPrimaryContainer}>
                  {issued.code}
                </Text>
              </View>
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
