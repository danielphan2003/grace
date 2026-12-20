// @effect-diagnostics globalTimers:off globalDate:off -- manages PairDevice countdown timer inside FabMenu.
import { useEffect, useState, type ReactNode } from "react";
import type { Track } from "@grace/contracts";
import {
  Image,
  ScrollView,
  ScrollViewContent,
  Text,
  TextInput,
  useSafeAreaInsets,
  View,
} from "nitro-ui-renderer";
import type { MenuPanel } from "../screens/CollectionScreen.tsx";
import {
  getGraceStore,
  OFFLINE_POLICIES,
  setSleepTimer,
  useGraceState,
  useSleepTimer,
  type LibrarySort,
  type OfflinePolicyId,
} from "../state/graceStore.ts";
import { Glass, Hairline } from "./Glass.tsx";
import { MaterialIcon, type MaterialIconName } from "./MaterialIcon.tsx";
import { Pressable } from "./Pressable.tsx";
import { RemoteImage, useQrCodeLoader } from "./RemoteImage.tsx";
import {
  CONTROL_SIZE,
  useScreenSize,
  type GraceAppearancePref,
  type GracePalette,
} from "./theme.ts";
import { formatClock } from "./WaveformSeekBar.tsx";

declare function setInterval(callback: () => void, ms: number): unknown;
declare function clearInterval(handle: unknown): void;

const SPEED_STEPS = [0.75, 0.85, 1, 1.15, 1.25, 1.5, 1.75, 2] as const;
const SLEEP_OPTIONS: ReadonlyArray<{ readonly minutes: number; readonly label: string }> = [
  { minutes: 0, label: "Off" },
  { minutes: 15, label: "15m" },
  { minutes: 30, label: "30m" },
  { minutes: 45, label: "45m" },
  { minutes: 60, label: "60m" },
  { minutes: -1, label: "End" },
];

function MenuEntry({
  label,
  icon,
  detail,
  selected = false,
  trailingChevron = false,
  danger = false,
  palette,
  onPress,
}: {
  readonly label: string;
  readonly icon?: MaterialIconName;
  readonly detail?: string;
  readonly selected?: boolean;
  readonly trailingChevron?: boolean;
  readonly danger?: boolean;
  readonly palette: GracePalette;
  readonly onPress: () => void;
}) {
  const tint = danger ? palette.danger : selected ? palette.accent : palette.ink;
  return (
    <Pressable
      onPress={onPress}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        minHeight: 46,
        paddingHorizontal: 10,
        paddingVertical: 8,
        gap: 13,
      }}
      style={{
        background: selected ? palette.primarySoft : undefined,
        cornerRadius: 14,
        cornerCurve: "continuous",
      }}
    >
      {icon ? (
        <View layout={{ width: 24, alignItems: "center", justifyContent: "center" }}>
          <MaterialIcon name={icon} size={20} color={tint} />
        </View>
      ) : (
        <View layout={{ width: 24, alignItems: "center", justifyContent: "center" }}>
          {selected ? <MaterialIcon name="check" size={18} color={palette.accent} /> : null}
        </View>
      )}
      <Text fontSize={15} fontWeight="semibold" color={tint} numberOfLines={1} layout={{ flex: 1 }}>
        {label}
      </Text>
      {detail ? (
        <Text fontSize={13} color={palette.quiet} numberOfLines={1}>
          {detail}
        </Text>
      ) : null}
      {trailingChevron ? (
        <MaterialIcon name="keyboard_arrow_down" size={18} color={palette.quiet} />
      ) : null}
    </Pressable>
  );
}

function PairDeviceContent({ palette }: { readonly palette: GracePalette }) {
  const store = getGraceStore();
  const [attempt, setAttempt] = useState(0);
  const [issued, setIssued] = useState<{
    readonly code: string;
    readonly pairUri: string;
    readonly expiresAtMs: number;
  } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [failure, setFailure] = useState<string | null>(null);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- requests a fresh server pairing code and ticks countdown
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
        if (!cancelled) setFailure("Could not create a code. Check your connection.");
      });
    return () => {
      cancelled = true;
    };
  }, [attempt, store]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- ticks 1-second expiration countdown for active pairing code
  useEffect(() => {
    if (!issued) return;
    const handle = setInterval(() => {
      const t = Date.now();
      setNowMs(t);
      if (t >= issued.expiresAtMs) {
        setIssued(null);
        setFailure("Code expired");
      }
    }, 1000);
    return () => clearInterval(handle);
  }, [issued]);

  const qrLoader = useQrCodeLoader(issued?.pairUri ?? null);

  if (failure) {
    return (
      <View layout={{ alignItems: "center", gap: 12, paddingVertical: 14 }}>
        <Text fontSize={14} color={palette.quiet} textAlign="center">
          {failure}
        </Text>
        <Pressable
          onPress={() => setAttempt((n) => n + 1)}
          layout={{ paddingHorizontal: 18, paddingVertical: 10 }}
          style={{ background: palette.tint, cornerRadius: 14 }}
        >
          <Text fontSize={14} fontWeight="bold" color={palette.onPrimary}>
            Get a new code
          </Text>
        </Pressable>
      </View>
    );
  }

  if (!issued) {
    return (
      <View layout={{ alignItems: "center", paddingVertical: 20 }}>
        <Text fontSize={14} color={palette.quiet}>
          Creating pairing code...
        </Text>
      </View>
    );
  }

  const remainingMs = Math.max(0, issued.expiresAtMs - nowMs);

  return (
    <View layout={{ alignItems: "center", gap: 12, paddingHorizontal: 8, paddingVertical: 6 }}>
      <Text fontSize={13} lineHeight={19} color={palette.quiet} textAlign="center">
        Scan with your new device or enter this code in Grace. Only share it with a device you
        trust.
      </Text>
      <View
        layout={{ padding: 12, alignItems: "center", justifyContent: "center" }}
        style={{ background: "#FFFFFF", cornerRadius: 18, cornerCurve: "continuous" }}
      >
        {qrLoader ? (
          <Image image={qrLoader} resizeMode="contain" layout={{ width: 188, height: 188 }} />
        ) : null}
      </View>
      <View
        layout={{ paddingHorizontal: 18, paddingVertical: 8 }}
        style={{ background: palette.panelSoft, cornerRadius: 12 }}
      >
        <Text fontSize={18} fontWeight="bold" color={palette.ink} textAlign="center">
          {issued.code}
        </Text>
      </View>
      <Text fontSize={12} color={palette.quiet}>
        Expires in {formatClock(remainingMs + 999)}
      </Text>
    </View>
  );
}

function ListeningStatsContent({ palette }: { readonly palette: GracePalette }) {
  const state = useGraceState();
  const totalSongs = state.stats?.trackCount ?? state.tracks.length;
  const totalAlbums = state.stats?.albumCount ?? new Set(state.tracks.map((t) => t.album)).size;
  const totalArtists = state.stats?.artistCount ?? new Set(state.tracks.map((t) => t.artist)).size;
  const totalHours = Math.round(
    state.tracks.reduce((sum, t) => sum + Math.max(0, t.durationMs), 0) / 3_600_000,
  );

  const cards = [
    { label: "Songs", value: String(totalSongs) },
    { label: "Albums", value: String(totalAlbums) },
    { label: "Artists", value: String(totalArtists) },
    { label: "Favorites", value: String(state.favoriteIds.size) },
  ];

  return (
    <View layout={{ gap: 12, paddingTop: 4 }}>
      <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {cards.map((c) => (
          <View
            key={c.label}
            layout={{ width: "47%", padding: 12, gap: 3 }}
            style={{ background: palette.panelSoft, cornerRadius: 14, cornerCurve: "continuous" }}
          >
            <Text fontSize={20} fontWeight="bold" color={palette.ink}>
              {c.value}
            </Text>
            <Text fontSize={12} color={palette.quiet}>
              {c.label}
            </Text>
          </View>
        ))}
      </View>
      <Text fontSize={12} color={palette.quiet} textAlign="center">
        {totalHours > 0
          ? `${totalHours} hours in library`
          : `${state.pinnedTrackIds.size} saved offline`}
      </Text>
    </View>
  );
}

function MenuBodyContainer({
  scrollable,
  maxHeight,
  children,
}: {
  readonly scrollable: boolean;
  readonly maxHeight: number;
  readonly children: ReactNode;
}) {
  if (scrollable) {
    return (
      <ScrollView
        layout={{ flex: 0, flexGrow: 0, width: "100%", height: maxHeight, overflow: "scroll" }}
        showsVerticalScrollIndicator={false}
      >
        <ScrollViewContent layout={{ width: "100%", gap: 2, paddingBottom: 4 }}>
          {children}
        </ScrollViewContent>
      </ScrollView>
    );
  }
  return <View layout={{ width: "100%", gap: 2, paddingBottom: 4 }}>{children}</View>;
}

/**
 * Exact floating Glass popover menu matching Jetpack Compose `FabMenu` (`Menus.kt`):
 * 05-menu-sort.png (210dp TopEnd), 10-menu-playback.png (308dp TopEnd),
 * 13-menu-track.png (308dp CenterEnd), plus OfflinePolicy, Stats, Pair, Memory.
 */
export function FabMenu({
  panel,
  palette,
  sort,
  appearance,
  offlinePolicy,
  speed,
  cellularLossless,
  onSelectSort,
  onSelectAppearance,
  onSelectOfflinePolicy,
  onChangeSpeed,
  onToggleCellularLossless,
  onShowPanel,
  onOpenAlbum,
  onOpenArtist,
  onDismiss,
}: {
  readonly panel: MenuPanel;
  readonly palette: GracePalette;
  readonly sort: LibrarySort;
  readonly appearance: GraceAppearancePref;
  readonly offlinePolicy: OfflinePolicyId;
  readonly speed: number;
  readonly cellularLossless: boolean;
  readonly onSelectSort: (next: LibrarySort) => void;
  readonly onSelectAppearance: (next: GraceAppearancePref) => void;
  readonly onSelectOfflinePolicy: (next: OfflinePolicyId) => void;
  readonly onChangeSpeed: (next: number) => void;
  readonly onToggleCellularLossless: () => void;
  readonly onShowPanel: (next: MenuPanel) => void;
  readonly onOpenAlbum: (album: string, artist: string, seed: Track) => void;
  readonly onOpenArtist: (artist: string) => void;
  readonly onDismiss: () => void;
}) {
  const store = getGraceStore();
  const state = useGraceState();
  const sleepMinutes = useSleepTimer();
  const insets = useSafeAreaInsets();
  const screen = useScreenSize();
  const [showMore, setShowMore] = useState(false);
  const [showReplayGain, setShowReplayGain] = useState(false);
  const [showSleep, setShowSleep] = useState(false);
  const [showAppearance, setShowAppearance] = useState(false);
  const [memoryPlace, setMemoryPlace] = useState("");
  const [memoryNote, setMemoryNote] = useState("");
  const [savingMemory, setSavingMemory] = useState(false);

  const authHeader = store.api.getAuthHeader();
  const topPad = Math.max(insets.top + 10, 32);
  const bottomPad = Math.max(insets.bottom + 14, 24);

  const title =
    panel.kind === "sort"
      ? "Sort library"
      : panel.kind === "playback"
        ? "Playback"
        : panel.kind === "offlinePolicy"
          ? "Offline downloads"
          : panel.kind === "stats"
            ? "Listening stats"
            : panel.kind === "pair"
              ? "Pair a device"
              : panel.kind === "track"
                ? "Track actions"
                : "Save memory";

  const width =
    panel.kind === "sort" ? 216 : panel.kind === "pair" || panel.kind === "stats" ? 344 : 308;

  const isCentered = panel.kind === "pair" || panel.kind === "stats";
  const isVerticalCenter = panel.kind === "track" || panel.kind === "memory";
  const maxBodyHeight = Math.max(280, screen.height - topPad - bottomPad - 120);
  const needsScroll =
    (panel.kind === "playback" &&
      (showMore || showReplayGain || showSleep || showAppearance || maxBodyHeight < 520)) ||
    (panel.kind === "track" && maxBodyHeight < 480);

  let speedIdx = 2;
  for (let i = 0; i < SPEED_STEPS.length; i++) {
    if (Math.abs(SPEED_STEPS[i]! - speed) < Math.abs(SPEED_STEPS[speedIdx]! - speed)) {
      speedIdx = i;
    }
  }
  const speedLabel = `${Number(speed.toFixed(2))}×`;
  const policyLabel = OFFLINE_POLICIES.find((p) => p.id === offlinePolicy)?.label ?? "Custom";
  const sleepLabel = SLEEP_OPTIONS.find((s) => s.minutes === sleepMinutes)?.label ?? "Off";
  const appearanceLabel =
    appearance === "dark" ? "Dark" : appearance === "light" ? "Light" : "System";

  const activeTrack = state.currentTrack;
  const rgDetail =
    state.replayGainMode === "off"
      ? "Off"
      : state.replayGainMode === "album"
        ? activeTrack?.replayGainAlbumDb !== undefined
          ? `Album ${activeTrack.replayGainAlbumDb.toFixed(1)} dB`
          : "Album"
        : activeTrack?.replayGainTrackDb !== undefined
          ? `Track ${activeTrack.replayGainTrackDb.toFixed(1)} dB`
          : "Track";

  const audioMeta = activeTrack
    ? [
        activeTrack.codec.toUpperCase(),
        activeTrack.bitDepth ? `${activeTrack.bitDepth} bit` : null,
        activeTrack.sampleRateHz ? `${(activeTrack.sampleRateHz / 1000).toFixed(1)} kHz` : null,
      ]
        .filter((x): x is string => x !== null)
        .join(" · ")
    : "FLAC lossless";

  return (
    <View
      layout={{
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        justifyContent: isVerticalCenter ? "center" : "flex-start",
        alignItems: isCentered ? "center" : "flex-end",
        paddingTop: topPad,
        paddingBottom: bottomPad,
        paddingHorizontal: 14,
      }}
    >
      {/* Dimmed scrim tapping outside dismisses */}
      <Pressable
        onPress={onDismiss}
        layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
        style={{ background: palette.scrim }}
      />

      <Glass
        palette={palette}
        radius={28}
        strong
        layout={{
          width,
          padding: 16,
        }}
      >
        {/* Popover header with exact 48dp circular primary Glass Close button */}
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingLeft: 8,
            paddingBottom: 10,
          }}
        >
          <Text fontSize={21} fontWeight="bold" color={palette.ink} numberOfLines={1}>
            {title}
          </Text>
          <Glass
            palette={palette}
            radius={24}
            primary
            elevated={false}
            layout={{ width: CONTROL_SIZE, height: CONTROL_SIZE }}
          >
            <Pressable
              onPress={onDismiss}
              layout={{ flex: 1, alignItems: "center", justifyContent: "center" }}
            >
              <MaterialIcon name="close" size={22} color={palette.onPrimary} />
            </Pressable>
          </Glass>
        </View>

        <MenuBodyContainer scrollable={needsScroll} maxHeight={maxBodyHeight}>
          {panel.kind === "sort" ? (
            <View layout={{ gap: 2 }}>
              <Text
                fontSize={12}
                fontWeight="semibold"
                color={palette.quiet}
                layout={{ paddingHorizontal: 10, paddingTop: 4, paddingBottom: 4 }}
              >
                Date added
              </Text>
              {(["Newest", "Oldest"] as ReadonlyArray<LibrarySort>).map((option) => (
                <MenuEntry
                  key={option}
                  label={option}
                  selected={sort === option}
                  palette={palette}
                  onPress={() => {
                    onSelectSort(option);
                    onDismiss();
                  }}
                />
              ))}
              <Hairline palette={palette} marginHorizontal={10} marginVertical={6} />
              <Text
                fontSize={12}
                fontWeight="semibold"
                color={palette.quiet}
                layout={{ paddingHorizontal: 10, paddingTop: 2, paddingBottom: 4 }}
              >
                A to Z
              </Text>
              {(["Title", "Artist"] as ReadonlyArray<LibrarySort>).map((option) => (
                <MenuEntry
                  key={option}
                  label={option}
                  selected={sort === option}
                  palette={palette}
                  onPress={() => {
                    onSelectSort(option);
                    onDismiss();
                  }}
                />
              ))}
            </View>
          ) : panel.kind === "playback" ? (
            <View layout={{ gap: 2 }}>
              {/* System audio header row */}
              <View
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 13,
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                }}
              >
                <MaterialIcon name="headphones" size={20} color={palette.ink} />
                <View layout={{ flex: 1, gap: 2 }}>
                  <Text fontSize={15} fontWeight="semibold" color={palette.ink}>
                    System audio
                  </Text>
                  <Text fontSize={12} color={palette.quiet} numberOfLines={1}>
                    {audioMeta}
                  </Text>
                </View>
              </View>

              <Hairline palette={palette} marginHorizontal={10} marginVertical={4} />

              {/* Speed row (- 1x +) */}
              <View
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  minHeight: 46,
                  paddingHorizontal: 10,
                  gap: 13,
                }}
              >
                <MaterialIcon name="speed" size={20} color={palette.ink} />
                <Text fontSize={15} fontWeight="semibold" color={palette.ink} layout={{ flex: 1 }}>
                  Speed
                </Text>
                <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <Pressable
                    disabled={speedIdx <= 0}
                    onPress={() => onChangeSpeed(SPEED_STEPS[Math.max(0, speedIdx - 1)]!)}
                    layout={{
                      width: 32,
                      height: 32,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                    style={{ opacity: speedIdx <= 0 ? 0.35 : 1 }}
                  >
                    <MaterialIcon name="remove" size={18} color={palette.ink} />
                  </Pressable>
                  <Text fontSize={14} fontWeight="semibold" color={palette.ink}>
                    {speedLabel}
                  </Text>
                  <Pressable
                    disabled={speedIdx >= SPEED_STEPS.length - 1}
                    onPress={() =>
                      onChangeSpeed(SPEED_STEPS[Math.min(SPEED_STEPS.length - 1, speedIdx + 1)]!)
                    }
                    layout={{
                      width: 32,
                      height: 32,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                    style={{ opacity: speedIdx >= SPEED_STEPS.length - 1 ? 0.35 : 1 }}
                  >
                    <MaterialIcon name="add" size={18} color={palette.ink} />
                  </Pressable>
                </View>
              </View>

              {/* ReplayGain */}
              <MenuEntry
                label="ReplayGain"
                icon="graphic_eq"
                detail={rgDetail}
                trailingChevron
                palette={palette}
                onPress={() => setShowReplayGain((v) => !v)}
              />
              {showReplayGain ? (
                <View
                  layout={{
                    flexDirection: "row",
                    gap: 6,
                    paddingHorizontal: 10,
                    paddingBottom: 6,
                  }}
                >
                  {(["off", "track", "album"] as const).map((mode) => (
                    <Pressable
                      key={mode}
                      onPress={() => {
                        store.setReplayGainMode(mode);
                        setShowReplayGain(false);
                      }}
                      layout={{
                        flex: 1,
                        height: 34,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                      style={{
                        background:
                          state.replayGainMode === mode ? palette.tint : palette.panelSoft,
                        cornerRadius: 12,
                      }}
                    >
                      <Text
                        fontSize={12}
                        fontWeight="semibold"
                        color={state.replayGainMode === mode ? palette.onPrimary : palette.ink}
                      >
                        {mode === "off" ? "Off" : mode === "track" ? "Track" : "Album"}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              ) : null}

              {/* Sleep timer */}
              <MenuEntry
                label="Sleep timer"
                icon="bedtime"
                detail={sleepLabel}
                trailingChevron
                palette={palette}
                onPress={() => setShowSleep((v) => !v)}
              />
              {showSleep ? (
                <View
                  layout={{
                    flexDirection: "row",
                    flexWrap: "wrap",
                    gap: 6,
                    paddingHorizontal: 10,
                    paddingBottom: 6,
                  }}
                >
                  {SLEEP_OPTIONS.map((opt) => (
                    <Pressable
                      key={opt.label}
                      onPress={() => {
                        setSleepTimer(opt.minutes);
                        setShowSleep(false);
                      }}
                      layout={{
                        paddingHorizontal: 11,
                        height: 32,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                      style={{
                        background: sleepMinutes === opt.minutes ? palette.tint : palette.panelSoft,
                        cornerRadius: 12,
                      }}
                    >
                      <Text
                        fontSize={12}
                        fontWeight="semibold"
                        color={sleepMinutes === opt.minutes ? palette.onPrimary : palette.ink}
                      >
                        {opt.label}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              ) : null}

              {/* Cellular lossless */}
              <MenuEntry
                label="Cellular lossless"
                icon="signal_cellular_alt"
                detail={cellularLossless ? "On" : "Off"}
                selected={cellularLossless}
                palette={palette}
                onPress={onToggleCellularLossless}
              />

              {/* Offline downloads */}
              <MenuEntry
                label="Offline downloads"
                icon="offline_pin"
                detail={policyLabel}
                palette={palette}
                onPress={() => onShowPanel({ kind: "offlinePolicy" })}
              />

              {/* Appearance */}
              <MenuEntry
                label="Appearance"
                icon="contrast"
                detail={appearanceLabel}
                trailingChevron
                palette={palette}
                onPress={() => setShowAppearance((v) => !v)}
              />
              {showAppearance ? (
                <View
                  layout={{
                    flexDirection: "row",
                    gap: 6,
                    paddingHorizontal: 10,
                    paddingBottom: 6,
                  }}
                >
                  {(["system", "dark", "light"] as const).map((pref) => (
                    <Pressable
                      key={pref}
                      onPress={() => {
                        onSelectAppearance(pref);
                        setShowAppearance(false);
                      }}
                      layout={{
                        flex: 1,
                        height: 34,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                      style={{
                        background: appearance === pref ? palette.tint : palette.panelSoft,
                        cornerRadius: 12,
                      }}
                    >
                      <Text
                        fontSize={12}
                        fontWeight="semibold"
                        color={appearance === pref ? palette.onPrimary : palette.ink}
                      >
                        {pref === "system" ? "System" : pref === "dark" ? "Dark" : "Light"}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              ) : null}

              {/* Listening stats */}
              <MenuEntry
                label="Listening stats"
                icon="bar_chart"
                palette={palette}
                onPress={() => onShowPanel({ kind: "stats" })}
              />

              {/* Pair a device */}
              <MenuEntry
                label="Pair a device"
                icon="qr_code_2"
                palette={palette}
                onPress={() => onShowPanel({ kind: "pair" })}
              />

              <Hairline palette={palette} marginHorizontal={10} marginVertical={4} />

              {/* More settings */}
              <MenuEntry
                label="More settings"
                icon="tune"
                trailingChevron
                palette={palette}
                onPress={() => setShowMore((v) => !v)}
              />

              {showMore ? (
                <View layout={{ gap: 2 }}>
                  <MenuEntry
                    label="Refresh library"
                    icon="sync"
                    palette={palette}
                    onPress={() => {
                      onDismiss();
                      void store.api
                        .triggerScan()
                        .then(() => store.syncAll())
                        .catch(() => store.syncAll());
                    }}
                  />
                  <MenuEntry
                    label="Clear offline downloads"
                    icon="cleaning_services"
                    detail={`${state.pinnedTrackIds.size}`}
                    palette={palette}
                    onPress={() => {
                      onDismiss();
                      void store.clearOfflinePins();
                    }}
                  />
                  <MenuEntry
                    label="Sign out"
                    icon="logout"
                    danger
                    palette={palette}
                    onPress={() => {
                      onDismiss();
                      store.disconnect();
                    }}
                  />
                </View>
              ) : null}
            </View>
          ) : panel.kind === "offlinePolicy" ? (
            <View layout={{ gap: 4 }}>
              <Text
                fontSize={13}
                lineHeight={18}
                color={palette.quiet}
                layout={{ paddingHorizontal: 10, paddingBottom: 6 }}
              >
                Choose which songs Grace automatically keeps downloaded for offline listening.
              </Text>
              {OFFLINE_POLICIES.map((opt) => {
                const selected = offlinePolicy === opt.id;
                return (
                  <Pressable
                    key={opt.id}
                    onPress={() => {
                      onSelectOfflinePolicy(opt.id);
                      onDismiss();
                    }}
                    layout={{
                      flexDirection: "row",
                      alignItems: "center",
                      paddingHorizontal: 10,
                      paddingVertical: 10,
                      gap: 12,
                    }}
                    style={{
                      background: selected ? palette.primarySoft : undefined,
                      cornerRadius: 14,
                      cornerCurve: "continuous",
                    }}
                  >
                    <View layout={{ width: 22, alignItems: "center" }}>
                      {selected ? (
                        <MaterialIcon name="check" size={18} color={palette.accent} />
                      ) : null}
                    </View>
                    <View layout={{ flex: 1, gap: 2 }}>
                      <Text
                        fontSize={15}
                        fontWeight="semibold"
                        color={selected ? palette.accent : palette.ink}
                      >
                        {opt.label}
                      </Text>
                      <Text fontSize={12} color={palette.quiet}>
                        {opt.summary}
                      </Text>
                    </View>
                  </Pressable>
                );
              })}
            </View>
          ) : panel.kind === "stats" ? (
            <ListeningStatsContent palette={palette} />
          ) : panel.kind === "pair" ? (
            <PairDeviceContent palette={palette} />
          ) : panel.kind === "track" ? (
            <View layout={{ gap: 2 }}>
              {/* Track header matching 13-menu-track.png */}
              <View
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 12,
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                }}
              >
                <RemoteImage
                  url={store.getTrackCoverUrl(panel.track, 128)}
                  authHeader={authHeader}
                  album={panel.track.album}
                  artist={panel.track.artist}
                  title={panel.track.title}
                  size={46}
                  cornerRadius={10}
                />
                <View layout={{ flex: 1, gap: 2 }}>
                  <Text fontSize={15} fontWeight="bold" color={palette.ink} numberOfLines={1}>
                    {panel.track.title}
                  </Text>
                  <Text fontSize={13} color={palette.quiet} numberOfLines={1}>
                    {panel.track.artist}
                  </Text>
                </View>
              </View>

              <Hairline palette={palette} marginHorizontal={10} marginVertical={4} />

              <MenuEntry
                label="Start sonic radio"
                icon="radio"
                palette={palette}
                onPress={() => {
                  onDismiss();
                  void store.startSonicRadio(panel.track);
                }}
              />
              <MenuEntry
                label="Play next"
                icon="playlist_play"
                palette={palette}
                onPress={() => {
                  onDismiss();
                  store.playNext(panel.track);
                }}
              />
              <MenuEntry
                label="Add to queue"
                icon="playlist_add"
                palette={palette}
                onPress={() => {
                  onDismiss();
                  store.addToQueue(panel.track);
                }}
              />
              <MenuEntry
                label="Save memory"
                icon="bookmark_add"
                palette={palette}
                onPress={() => onShowPanel({ kind: "memory", track: panel.track })}
              />
              <MenuEntry
                label={
                  state.favoriteIds.has(panel.track.id)
                    ? "Remove from favorites"
                    : "Add to favorites"
                }
                icon={state.favoriteIds.has(panel.track.id) ? "favorite" : "favorite_border"}
                selected={state.favoriteIds.has(panel.track.id)}
                palette={palette}
                onPress={() => {
                  onDismiss();
                  void store.toggleFavorite(panel.track.id);
                }}
              />
              <MenuEntry
                label={state.pinnedTrackIds.has(panel.track.id) ? "Pinned offline" : "Pin offline"}
                icon={state.pinnedTrackIds.has(panel.track.id) ? "offline_pin" : "download"}
                selected={state.pinnedTrackIds.has(panel.track.id)}
                palette={palette}
                onPress={() => {
                  onDismiss();
                  void store.togglePinTrack(panel.track);
                }}
              />

              <Hairline palette={palette} marginHorizontal={10} marginVertical={4} />

              <MenuEntry
                label="View album"
                icon="album"
                detail={panel.track.album || "Singles"}
                palette={palette}
                onPress={() => {
                  onDismiss();
                  onOpenAlbum(panel.track.album || "Singles", panel.track.artist, panel.track);
                }}
              />
              <MenuEntry
                label="View artist"
                icon="person"
                detail={panel.track.artist}
                palette={palette}
                onPress={() => {
                  onDismiss();
                  onOpenArtist(panel.track.artist);
                }}
              />
            </View>
          ) : (
            // SAVE MEMORY FORM
            <View layout={{ gap: 12, paddingHorizontal: 8, paddingTop: 4 }}>
              <Text fontSize={14} color={palette.quiet}>
                {panel.track.title} · {panel.track.artist}
              </Text>
              <View
                layout={{ paddingHorizontal: 12, paddingVertical: 4, borderWidth: 1 }}
                style={{
                  background: palette.panelSoft,
                  cornerRadius: 14,
                  borderColor: palette.outlineVariant,
                }}
              >
                <TextInput
                  defaultValue={memoryPlace}
                  onTextChanged={(e) => setMemoryPlace(e.text)}
                  placeholder="Where were you? (optional)"
                  layout={{ width: "100%", height: 38 }}
                  style={{ background: "#00000000" }}
                />
              </View>
              <View
                layout={{ paddingHorizontal: 12, paddingVertical: 6, borderWidth: 1 }}
                style={{
                  background: palette.panelSoft,
                  cornerRadius: 14,
                  borderColor: palette.outlineVariant,
                }}
              >
                <TextInput
                  defaultValue={memoryNote}
                  onTextChanged={(e) => setMemoryNote(e.text)}
                  placeholder="Add a short note..."
                  layout={{ width: "100%", height: 64 }}
                  style={{ background: "#00000000" }}
                />
              </View>
              <Pressable
                disabled={savingMemory}
                onPress={() => {
                  setSavingMemory(true);
                  void store
                    .saveMemory(panel.track, memoryPlace.trim(), memoryNote.trim())
                    .finally(() => {
                      setSavingMemory(false);
                      onDismiss();
                    });
                }}
                layout={{ height: 46, alignItems: "center", justifyContent: "center" }}
                style={{ background: palette.tint, cornerRadius: 16 }}
              >
                <Text fontSize={15} fontWeight="bold" color={palette.onPrimary}>
                  {savingMemory ? "Saving..." : "Save memory"}
                </Text>
              </Pressable>
            </View>
          )}
        </MenuBodyContainer>
      </Glass>
    </View>
  );
}
