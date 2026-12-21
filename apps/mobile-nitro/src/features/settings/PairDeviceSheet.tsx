// @effect-diagnostics globalTimers:off globalDate:off -- ticks 1-second expiration countdown for active server pairing code.
import { useEffect, useState } from "react";
import { Image, Text, View } from "nitro-ui-renderer";
import type { RootNavigationProp } from "../../navigation/routes.ts";
import { getGraceStore } from "../../state/graceStore.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3LoadingIndicator } from "../../ui/M3LoadingIndicator.tsx";
import { useQrCodeLoader } from "../../ui/RemoteImage.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { SheetHeader } from "../../ui/SheetHeader.tsx";
import { useTheme } from "../../ui/theme.ts";
import { formatClock } from "../player/playerMotion.logic.ts";

declare function setInterval(callback: () => void, ms: number): unknown;
declare function clearInterval(handle: unknown): void;

export function PairDeviceSheet(props: { readonly navigation: RootNavigationProp }) {
  const store = getGraceStore();
  const theme = useTheme();
  const [attempt, setAttempt] = useState(0);
  const [issued, setIssued] = useState<{
    readonly code: string;
    readonly pairUri: string;
    readonly expiresAtMs: number;
  } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [failure, setFailure] = useState<string | null>(null);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- fetches a fresh pairing code whenever sheet opens or user retries
  useEffect(() => {
    let cancelled = false;
    setFailure(null);
    setIssued(null);
    void store.api
      .createPairingCode()
      .then((res) => {
        if (cancelled) return;
        setNowMs(Date.now());
        setIssued({
          code: res.code,
          pairUri: res.pairUri,
          expiresAtMs: res.expiresAtMs,
        });
      })
      .catch(() => {
        if (!cancelled) setFailure("Could not create a pairing code. Check your connection.");
      });
    return () => {
      cancelled = true;
    };
  }, [attempt, store]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- ticks 1-second countdown until issued pairing code expires
  useEffect(() => {
    if (!issued) return;
    const handle = setInterval(() => {
      const t = Date.now();
      setNowMs(t);
      if (t >= issued.expiresAtMs) {
        setIssued(null);
        setFailure("Code expired.");
      }
    }, 1000);
    return () => clearInterval(handle);
  }, [issued]);

  const qrLoader = useQrCodeLoader(issued?.pairUri ?? null);

  return (
    <ScrollPage
      sheet
      gap={14}
      paddingTop={4}
      paddingBottom={18}
      header={<SheetHeader title="Pair device" onClose={() => props.navigation.goBack()} />}
    >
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
                onPress={() => setAttempt((n) => n + 1)}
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
