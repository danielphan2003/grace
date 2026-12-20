// @effect-diagnostics globalTimers:off globalDate:off -- ticks short-code pairing countdown inside the Pair a device menu panel.
import { useEffect, useState } from "react";
import { formatDuration, type ReplayGainMode } from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import {
  ScrollView,
  ScrollViewContent,
  Text,
  TextInput,
  useSafeAreaInsets,
  View,
} from "nitro-ui-renderer";
import {
  getGraceStore,
  LIBRARY_SORTS,
  type LibrarySort,
  useGraceState,
} from "../state/graceStore.ts";
import { Glass, Hairline } from "./Glass.tsx";
import { M3EConnectedButtonGroup, M3EFab, M3EGroupedCard } from "./M3E.tsx";
import { Pressable } from "./Pressable.tsx";
import { RemoteImage } from "./RemoteImage.tsx";
import type { GraceAppearancePref, GracePalette } from "./theme.ts";
import type { MenuPanel } from "../screens/CollectionScreen.tsx";

declare function setInterval(callback: () => void, ms: number): unknown;
declare function clearInterval(handle: unknown): void;

function formatCountdown(remainingMs: number): string {
  if (remainingMs <= 0) return "Expired";
  const totalSec = Math.ceil(remainingMs / 1_000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function MenuEntry({
  palette,
  icon,
  label,
  value,
  selected,
  expandable,
  expanded,
  danger,
  onPress,
}: {
  readonly palette: GracePalette;
  readonly icon?: string;
  readonly label: string;
  readonly value?: string;
  readonly selected?: boolean;
  readonly expandable?: boolean;
  readonly expanded?: boolean;
  readonly danger?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        minHeight: 48,
        paddingHorizontal: 10,
        paddingVertical: 8,
        gap: 10,
      }}
      style={{
        background: selected ? palette.secondaryContainerSoft : undefined,
        cornerRadius: 14,
      }}
    >
      <View layout={{ width: 22, alignItems: "center" }}>
        {icon ? (
          <Text
            fontSize={16}
            color={danger ? palette.danger : selected ? palette.accent : palette.ink}
          >
            {icon}
          </Text>
        ) : null}
      </View>
      <Text
        fontSize={15}
        fontWeight="semibold"
        color={danger ? palette.danger : palette.ink}
        layout={{ flex: 1 }}
        numberOfLines={1}
      >
        {label}
      </Text>
      {value ? (
        <Text fontSize={13} color={palette.quiet} numberOfLines={1}>
          {value}
        </Text>
      ) : null}
      {expandable ? (
        <Text fontSize={13} color={palette.quiet}>
          {expanded ? "▴" : "▾"}
        </Text>
      ) : null}
    </Pressable>
  );
}

function ChoiceChips<T extends string>({
  palette,
  options,
  selected,
  onSelect,
}: {
  readonly palette: GracePalette;
  readonly options: ReadonlyArray<{ readonly id: T; readonly label: string }>;
  readonly selected: T;
  readonly onSelect: (value: T) => void;
}) {
  return (
    <View
      layout={{
        paddingLeft: 32,
        paddingRight: 10,
        paddingTop: 4,
        paddingBottom: 8,
      }}
    >
      <M3EConnectedButtonGroup
        palette={palette}
        options={options}
        selected={selected}
        size="small"
        onSelect={onSelect}
      />
    </View>
  );
}

export function FabMenu({
  panel,
  palette,
  sort,
  appearance,
  onSelectSort,
  onSelectAppearance,
  onShowPanel,
  onOpenAlbum,
  onOpenArtist,
  onDismiss,
}: {
  readonly panel: MenuPanel;
  readonly palette: GracePalette;
  readonly sort: LibrarySort;
  readonly appearance: GraceAppearancePref;
  readonly onSelectSort: (sort: LibrarySort) => void;
  readonly onSelectAppearance: (appearance: GraceAppearancePref) => void;
  readonly onShowPanel: (panel: MenuPanel) => void;
  readonly onOpenAlbum: (album: string, artist: string, seed: Track) => void;
  readonly onOpenArtist: (artist: string) => void;
  readonly onDismiss: () => void;
}) {
  const store = getGraceStore();
  const state = useGraceState();
  const insets = useSafeAreaInsets();

  const [expandedSection, setExpandedSection] = useState<string>("");
  const [rescanning, setRescanning] = useState(false);
  const [cacheCleared, setCacheCleared] = useState(false);

  // Pair panel state (both Jellyfin Quick Connect approval and short pairing code generation)
  const [approveInput, setApproveInput] = useState("");
  const [pairBusy, setPairBusy] = useState(false);
  const [pairError, setPairError] = useState<string | null>(null);
  const [pairNotice, setPairNotice] = useState<string | null>(null);
  const [issuedCode, setIssuedCode] = useState<{
    readonly code: string;
    readonly expiresAtMs: number;
  } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Memory panel state
  const [memoryPlace, setMemoryPlace] = useState("");
  const [memoryNote, setMemoryNote] = useState("");
  const [savingMemory, setSavingMemory] = useState(false);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- ticks countdown for issued short pairing code
  useEffect(() => {
    if (!issuedCode) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [issuedCode]);

  const title =
    panel.kind === "sort"
      ? "Sort library"
      : panel.kind === "playback"
        ? "Playback"
        : panel.kind === "pair"
          ? "Pair a device"
          : panel.kind === "track"
            ? "Track actions"
            : panel.kind === "memory"
              ? "Save memory"
              : "Audio source";

  const panelHeight =
    panel.kind === "sort"
      ? 380
      : panel.kind === "pair"
        ? 410
        : panel.kind === "memory"
          ? 390
          : panel.kind === "audioSource"
            ? 380
            : 520;

  const authHeader = store.api.getAuthHeader();
  const issuedRemaining = issuedCode ? Math.max(0, issuedCode.expiresAtMs - nowMs) : 0;
  const issuedExpired = issuedCode !== null && issuedRemaining <= 0;

  const handleApproveCode = async () => {
    const trimmed = approveInput.trim();
    if (!trimmed) return;
    setPairBusy(true);
    setPairError(null);
    setPairNotice(null);
    try {
      const res = await store.api.approveDeviceCode(trimmed);
      setApproveInput("");
      setPairNotice(`Approved ${res.label}.`);
    } catch (err) {
      setPairError(err instanceof Error ? err.message : "Could not approve code.");
    } finally {
      setPairBusy(false);
    }
  };

  const handleIssueShortCode = async () => {
    setPairBusy(true);
    setPairError(null);
    setPairNotice(null);
    try {
      const created = await store.api.createPairingCode();
      setNowMs(Date.now());
      setIssuedCode({ code: created.code, expiresAtMs: created.expiresAtMs });
    } catch (err) {
      setPairError(err instanceof Error ? err.message : "Could not create pairing code.");
    } finally {
      setPairBusy(false);
    }
  };

  return (
    <View
      layout={{
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
      }}
    >
      {/* Dimming scrim matching Menus.kt */}
      <Pressable
        onPress={onDismiss}
        layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
        style={{ background: palette.scrim }}
      />

      {/* Floating Glass Panel matching Menus.kt FabMenu */}
      <View
        layout={{
          position: "absolute",
          top: Math.max(20, insets.top + 14),
          left: panel.kind === "sort" ? 80 : 16,
          right: 16,
          height: panelHeight,
        }}
      >
        <Glass palette={palette} radius={26} strong layout={{ flex: 1, padding: 12 }}>
          {/* Header with bold title + primary circular Close button */}
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              paddingLeft: 10,
              paddingBottom: 10,
              gap: 8,
            }}
          >
            <Text fontSize={22} fontWeight="bold" color={palette.ink} layout={{ flex: 1 }}>
              {title}
            </Text>
            <M3EFab
              palette={palette}
              icon="✕"
              size={44}
              iconSize={16}
              radius={16}
              onPress={onDismiss}
            />
          </View>

          <Hairline palette={palette} marginHorizontal={4} />

          <ScrollView layout={{ flex: 1 }} showsVerticalScrollIndicator={false}>
            <ScrollViewContent layout={{ paddingTop: 6, paddingBottom: 12, gap: 2 }}>
              {/* Sort Panel with M3E Grouped Cards */}
              {panel.kind === "sort" ? (
                <View layout={{ gap: 3 }}>
                  <Text
                    fontSize={12}
                    fontWeight="semibold"
                    color={palette.quiet}
                    layout={{ paddingHorizontal: 10, paddingTop: 6, paddingBottom: 4 }}
                  >
                    Date added
                  </Text>
                  {LIBRARY_SORTS.slice(0, 2).map((item, idx) => (
                    <M3EGroupedCard
                      key={item}
                      palette={palette}
                      position={idx === 0 ? "first" : "last"}
                      selected={sort === item}
                    >
                      <MenuEntry
                        palette={palette}
                        icon={sort === item ? "✓" : undefined}
                        label={item}
                        selected={sort === item}
                        onPress={() => {
                          onSelectSort(item);
                          onDismiss();
                        }}
                      />
                    </M3EGroupedCard>
                  ))}
                  <Text
                    fontSize={12}
                    fontWeight="semibold"
                    color={palette.quiet}
                    layout={{ paddingHorizontal: 10, paddingTop: 10, paddingBottom: 4 }}
                  >
                    A to Z
                  </Text>
                  {LIBRARY_SORTS.slice(2).map((item, idx) => (
                    <M3EGroupedCard
                      key={item}
                      palette={palette}
                      position={idx === 0 ? "first" : "last"}
                      selected={sort === item}
                    >
                      <MenuEntry
                        palette={palette}
                        icon={sort === item ? "✓" : undefined}
                        label={item}
                        selected={sort === item}
                        onPress={() => {
                          onSelectSort(item);
                          onDismiss();
                        }}
                      />
                    </M3EGroupedCard>
                  ))}
                </View>
              ) : panel.kind === "playback" ? (
                /* Playback Settings Panel matching Menus.kt PlaybackOptions */
                <>
                  <View
                    layout={{
                      flexDirection: "row",
                      alignItems: "center",
                      padding: 10,
                      gap: 10,
                    }}
                  >
                    <Text fontSize={18} color={palette.ink}>
                      ♫
                    </Text>
                    <View layout={{ flex: 1, gap: 2 }}>
                      <Text fontSize={15} fontWeight="semibold" color={palette.ink}>
                        System audio
                      </Text>
                      <Text fontSize={12} color={palette.quiet} numberOfLines={1}>
                        {state.currentTrack
                          ? `${state.currentTrack.codec.toUpperCase()} · ${state.currentTrack.title}`
                          : "No track selected"}
                      </Text>
                    </View>
                  </View>

                  <Hairline palette={palette} marginVertical={4} />

                  <MenuEntry
                    palette={palette}
                    icon="≋"
                    label="ReplayGain"
                    value={
                      state.replayGainMode.charAt(0).toUpperCase() + state.replayGainMode.slice(1)
                    }
                    expandable
                    expanded={expandedSection === "gain"}
                    onPress={() => setExpandedSection((prev) => (prev === "gain" ? "" : "gain"))}
                  />
                  {expandedSection === "gain" ? (
                    <ChoiceChips<ReplayGainMode>
                      palette={palette}
                      selected={state.replayGainMode}
                      options={[
                        { id: "off", label: "Off" },
                        { id: "track", label: "Track" },
                        { id: "album", label: "Album" },
                      ]}
                      onSelect={(mode) => {
                        store.setReplayGainMode(mode);
                        setExpandedSection("");
                      }}
                    />
                  ) : null}

                  <MenuEntry
                    palette={palette}
                    icon="◐"
                    label="Appearance"
                    value={appearance.charAt(0).toUpperCase() + appearance.slice(1)}
                    expandable
                    expanded={expandedSection === "appearance"}
                    onPress={() =>
                      setExpandedSection((prev) => (prev === "appearance" ? "" : "appearance"))
                    }
                  />
                  {expandedSection === "appearance" ? (
                    <ChoiceChips<GraceAppearancePref>
                      palette={palette}
                      selected={appearance}
                      options={[
                        { id: "system", label: "System" },
                        { id: "light", label: "Light" },
                        { id: "dark", label: "Dark" },
                      ]}
                      onSelect={(pref) => {
                        onSelectAppearance(pref);
                        setExpandedSection("");
                      }}
                    />
                  ) : null}

                  <MenuEntry
                    palette={palette}
                    icon="⊞"
                    label="Pair a device"
                    onPress={() => onShowPanel({ kind: "pair" })}
                  />

                  <Hairline palette={palette} marginVertical={4} />

                  <MenuEntry
                    palette={palette}
                    icon="≡"
                    label="More settings"
                    expandable
                    expanded={expandedSection === "more"}
                    onPress={() => setExpandedSection((prev) => (prev === "more" ? "" : "more"))}
                  />
                  {expandedSection === "more" ? (
                    <View layout={{ gap: 2 }}>
                      <MenuEntry
                        palette={palette}
                        icon="♪"
                        label="Lyrics timing"
                        value={`${state.lyricsOffsetMs} ms`}
                        onPress={() => store.setLyricsOffsetMs(0)}
                      />
                      <View
                        layout={{
                          flexDirection: "row",
                          justifyContent: "center",
                          gap: 12,
                          paddingBottom: 6,
                        }}
                      >
                        <Pressable
                          onPress={() => store.setLyricsOffsetMs(state.lyricsOffsetMs - 100)}
                          layout={{ paddingHorizontal: 14, paddingVertical: 8 }}
                          style={{ background: palette.base, cornerRadius: 12 }}
                        >
                          <Text fontSize={13} fontWeight="semibold" color={palette.ink}>
                            -100 ms
                          </Text>
                        </Pressable>
                        <Pressable
                          onPress={() => store.setLyricsOffsetMs(state.lyricsOffsetMs + 100)}
                          layout={{ paddingHorizontal: 14, paddingVertical: 8 }}
                          style={{ background: palette.base, cornerRadius: 12 }}
                        >
                          <Text fontSize={13} fontWeight="semibold" color={palette.ink}>
                            +100 ms
                          </Text>
                        </Pressable>
                      </View>

                      <MenuEntry
                        palette={palette}
                        icon="↓"
                        label={cacheCleared ? "Offline pins cleared" : "Clear offline pins"}
                        value={`${state.pinnedTrackIds.size} pinned`}
                        onPress={() => {
                          void store.clearOfflinePins();
                          setCacheCleared(true);
                        }}
                      />

                      {state.queue.length > 0 ? (
                        <MenuEntry
                          palette={palette}
                          icon="✕"
                          label="Clear queue"
                          value={`${state.queue.length} queued`}
                          onPress={() => store.clearQueue()}
                        />
                      ) : null}

                      <Text
                        fontSize={12}
                        color={palette.quiet}
                        layout={{ paddingHorizontal: 12, paddingTop: 6 }}
                      >
                        {state.serverUrl}
                      </Text>

                      <MenuEntry
                        palette={palette}
                        icon="↻"
                        label={state.syncStatus === "syncing" ? "Syncing..." : "Sync now"}
                        value={`${state.tracks.length} songs`}
                        onPress={() => {
                          if (state.syncStatus !== "syncing") void store.syncAll();
                        }}
                      />

                      <MenuEntry
                        palette={palette}
                        icon="◎"
                        label={rescanning ? "Scanning server..." : "Rescan library"}
                        onPress={() => {
                          if (rescanning) return;
                          setRescanning(true);
                          void store.api
                            .triggerScan()
                            .then(() => store.syncAll())
                            .finally(() => setRescanning(false));
                        }}
                      />

                      <MenuEntry
                        palette={palette}
                        icon="⎋"
                        label="Sign out"
                        danger
                        onPress={() => {
                          onDismiss();
                          store.disconnect();
                        }}
                      />
                    </View>
                  ) : null}
                </>
              ) : panel.kind === "pair" ? (
                /* Pair a device Panel: Approve Jellyfin Quick Connect code OR create short code */
                <View layout={{ paddingHorizontal: 8, paddingVertical: 6, gap: 14 }}>
                  <View layout={{ gap: 8 }}>
                    <Text fontSize={14} fontWeight="bold" color={palette.ink}>
                      Approve a device code
                    </Text>
                    <Text fontSize={13} color={palette.quiet}>
                      Enter the 6-character code shown on a new Grace device.
                    </Text>
                    <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                      <View
                        layout={{
                          flex: 1,
                          paddingHorizontal: 12,
                          paddingVertical: 2,
                          borderWidth: 1,
                        }}
                        style={{
                          background: palette.base,
                          cornerRadius: 14,
                          cornerCurve: "continuous",
                          borderColor: palette.outline,
                        }}
                      >
                        <TextInput
                          defaultValue={approveInput}
                          onTextChanged={(e) => setApproveInput(e.text.toUpperCase())}
                          placeholder="A7K-92M"
                          layout={{ width: "100%", height: 40 }}
                          style={{ background: "#00000000" }}
                        />
                      </View>
                      <Pressable
                        disabled={pairBusy || approveInput.trim().length < 6}
                        onPress={() => void handleApproveCode()}
                        layout={{
                          height: 44,
                          paddingHorizontal: 16,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                        style={{
                          background: palette.tint,
                          cornerRadius: 14,
                          opacity: pairBusy || approveInput.trim().length < 6 ? 0.5 : 1,
                        }}
                      >
                        <Text fontSize={14} fontWeight="bold" color={palette.onPrimary}>
                          Approve
                        </Text>
                      </Pressable>
                    </View>
                    {pairNotice ? (
                      <Text fontSize={13} fontWeight="semibold" color={palette.accent}>
                        {pairNotice}
                      </Text>
                    ) : null}
                  </View>

                  <Hairline palette={palette} />

                  <View layout={{ gap: 8 }}>
                    <Text fontSize={14} fontWeight="bold" color={palette.ink}>
                      Create a short pairing code
                    </Text>
                    {issuedCode && !issuedExpired ? (
                      <View
                        layout={{ alignItems: "center", gap: 6, padding: 14, borderWidth: 1 }}
                        style={{
                          background: palette.base,
                          cornerRadius: 16,
                          cornerCurve: "continuous",
                          borderColor: palette.outline,
                        }}
                      >
                        <Text fontSize={30} fontWeight="bold" color={palette.accent}>
                          {issuedCode.code}
                        </Text>
                        <Text fontSize={12} color={palette.quiet}>
                          {`Expires in ${formatCountdown(issuedRemaining)}`}
                        </Text>
                      </View>
                    ) : (
                      <Pressable
                        disabled={pairBusy}
                        onPress={() => void handleIssueShortCode()}
                        layout={{
                          height: 46,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                        style={{
                          background: palette.secondaryContainer,
                          cornerRadius: 16,
                        }}
                      >
                        <Text
                          fontSize={14}
                          fontWeight="semibold"
                          color={palette.onSecondaryContainer}
                        >
                          {pairBusy
                            ? "Creating code..."
                            : issuedExpired
                              ? "Get a new code"
                              : "Generate 6-character code"}
                        </Text>
                      </Pressable>
                    )}
                  </View>

                  {pairError ? (
                    <Text fontSize={13} color={palette.danger}>
                      {pairError}
                    </Text>
                  ) : null}
                </View>
              ) : panel.kind === "track" ? (
                /* Track Options Panel matching Menus.kt TrackOptions */
                <>
                  <View
                    layout={{
                      flexDirection: "row",
                      alignItems: "center",
                      padding: 10,
                      gap: 12,
                    }}
                  >
                    <RemoteImage
                      url={store.getTrackCoverUrl(panel.track, 128)}
                      authHeader={authHeader}
                      seed={`${panel.track.artist}:${panel.track.album}`}
                      label={panel.track.album || panel.track.title}
                      size={48}
                      cornerRadius={10}
                    />
                    <View layout={{ flex: 1, gap: 2 }}>
                      <Text fontSize={15} fontWeight="bold" color={palette.ink} numberOfLines={2}>
                        {panel.track.title}
                      </Text>
                      <Text fontSize={13} color={palette.quiet} numberOfLines={1}>
                        {panel.track.artist}
                      </Text>
                    </View>
                  </View>

                  <Hairline palette={palette} marginVertical={4} />

                  <MenuEntry
                    palette={palette}
                    icon="◎"
                    label="Start sonic radio"
                    onPress={() => {
                      void store.startSonicRadio(panel.track);
                      onDismiss();
                    }}
                  />
                  <MenuEntry
                    palette={palette}
                    icon="⏭"
                    label="Play next"
                    onPress={() => {
                      store.playNext(panel.track);
                      onDismiss();
                    }}
                  />
                  <MenuEntry
                    palette={palette}
                    icon="+"
                    label="Add to queue"
                    onPress={() => {
                      store.addToQueue(panel.track);
                      onDismiss();
                    }}
                  />
                  <MenuEntry
                    palette={palette}
                    icon="✦"
                    label="Save memory"
                    onPress={() => onShowPanel({ kind: "memory", track: panel.track })}
                  />
                  <MenuEntry
                    palette={palette}
                    icon={state.favoriteIds.has(panel.track.id) ? "♥" : "♡"}
                    label={
                      state.favoriteIds.has(panel.track.id)
                        ? "Remove from favorites"
                        : "Add to favorites"
                    }
                    selected={state.favoriteIds.has(panel.track.id)}
                    onPress={() => void store.toggleFavorite(panel.track.id)}
                  />
                  <MenuEntry
                    palette={palette}
                    icon={state.pinnedTrackIds.has(panel.track.id) ? "✓" : "↓"}
                    label={
                      state.pinnedTrackIds.has(panel.track.id) ? "Unpin offline" : "Pin offline"
                    }
                    value={state.pinningTrackIds.has(panel.track.id) ? "Saving..." : undefined}
                    selected={state.pinnedTrackIds.has(panel.track.id)}
                    onPress={() => void store.togglePinTrack(panel.track)}
                  />

                  <Hairline palette={palette} marginVertical={4} />

                  <MenuEntry
                    palette={palette}
                    icon="◉"
                    label="View album"
                    value={panel.track.album}
                    onPress={() => {
                      onDismiss();
                      onOpenAlbum(panel.track.album, panel.track.artist, panel.track);
                    }}
                  />
                  <MenuEntry
                    palette={palette}
                    icon="●"
                    label="View artist"
                    value={panel.track.artist}
                    onPress={() => {
                      onDismiss();
                      onOpenArtist(panel.track.artist);
                    }}
                  />
                </>
              ) : panel.kind === "memory" ? (
                /* Save Memory Form matching Menus.kt MemoryForm */
                <View layout={{ paddingHorizontal: 10, paddingVertical: 6, gap: 12 }}>
                  <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
                    <RemoteImage
                      url={store.getTrackCoverUrl(panel.track, 128)}
                      authHeader={authHeader}
                      seed={`${panel.track.artist}:${panel.track.album}`}
                      label={panel.track.album || panel.track.title}
                      size={48}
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

                  <View
                    layout={{ paddingHorizontal: 12, paddingVertical: 2, borderWidth: 1 }}
                    style={{
                      background: palette.base,
                      cornerRadius: 14,
                      cornerCurve: "continuous",
                      borderColor: palette.outline,
                    }}
                  >
                    <TextInput
                      defaultValue={memoryPlace}
                      onTextChanged={(e) => setMemoryPlace(e.text)}
                      placeholder="Place (optional)"
                      layout={{ width: "100%", height: 40 }}
                      style={{ background: "#00000000" }}
                    />
                  </View>

                  <View
                    layout={{ paddingHorizontal: 12, paddingVertical: 2, borderWidth: 1 }}
                    style={{
                      background: palette.base,
                      cornerRadius: 14,
                      cornerCurve: "continuous",
                      borderColor: palette.outline,
                    }}
                  >
                    <TextInput
                      defaultValue={memoryNote}
                      onTextChanged={(e) => setMemoryNote(e.text)}
                      placeholder="Note (optional)"
                      multiline
                      layout={{ width: "100%", height: 56 }}
                      style={{ background: "#00000000" }}
                    />
                  </View>

                  <View layout={{ flexDirection: "row", justifyContent: "flex-end", gap: 10 }}>
                    <Pressable
                      disabled={savingMemory}
                      onPress={onDismiss}
                      layout={{ paddingHorizontal: 14, paddingVertical: 10 }}
                    >
                      <Text fontSize={14} fontWeight="semibold" color={palette.quiet}>
                        Cancel
                      </Text>
                    </Pressable>
                    <Pressable
                      disabled={savingMemory}
                      onPress={() => {
                        setSavingMemory(true);
                        void store
                          .saveMemory(panel.track, memoryPlace, memoryNote)
                          .then((ok) => {
                            if (ok) onDismiss();
                          })
                          .finally(() => setSavingMemory(false));
                      }}
                      layout={{ paddingHorizontal: 18, paddingVertical: 10 }}
                      style={{ background: palette.tint, cornerRadius: 16 }}
                    >
                      <Text fontSize={14} fontWeight="bold" color={palette.onPrimary}>
                        {savingMemory ? "Saving..." : "Save memory"}
                      </Text>
                    </Pressable>
                  </View>
                </View>
              ) : (
                /* Audio Source Panel for On Demand tracks matching Menus.kt AudioSourceOptions */
                (() => {
                  const entry = state.onDemand[panel.track.id];
                  if (!entry) return null;
                  const readyTrack =
                    entry.upgradeStatus === "ready" ? entry.upgradedTrack : undefined;
                  return (
                    <View layout={{ paddingHorizontal: 8, paddingVertical: 6, gap: 10 }}>
                      {readyTrack ? (
                        <Pressable
                          onPress={() => {
                            store.playQueue([readyTrack], 0, "Library", true);
                            onDismiss();
                          }}
                          layout={{
                            height: 46,
                            alignItems: "center",
                            justifyContent: "center",
                          }}
                          style={{ background: palette.tint, cornerRadius: 14 }}
                        >
                          <Text fontSize={14} fontWeight="bold" color={palette.onPrimary}>
                            {`Switch to ${readyTrack.codec.toUpperCase()} in library`}
                          </Text>
                        </Pressable>
                      ) : (
                        <Text fontSize={13} color={palette.quiet} layout={{ paddingHorizontal: 6 }}>
                          {entry.upgradeStatus === "searching"
                            ? "Searching Soulseek for highest-quality match..."
                            : entry.upgradeStatus === "downloading"
                              ? `Downloading ${entry.upgradeCodec?.toUpperCase() ?? "audio"}...`
                              : entry.upgradeStatus === "importing"
                                ? "Applying ReplayGain and importing to library..."
                                : (entry.upgradeError ?? "No library upgrade available yet.")}
                        </Text>
                      )}
                      {entry.youtubeCandidates.length > 0 ? (
                        <>
                          <Hairline palette={palette} />
                          <Text
                            fontSize={12}
                            fontWeight="semibold"
                            color={palette.quiet}
                            layout={{ paddingHorizontal: 6 }}
                          >
                            YouTube matches
                          </Text>
                          {entry.youtubeCandidates.map((candidate) => (
                            <View
                              key={candidate.id}
                              layout={{
                                flexDirection: "row",
                                alignItems: "center",
                                padding: 8,
                                gap: 10,
                              }}
                              style={{
                                background:
                                  candidate.id === entry.youtubeVideoId
                                    ? palette.secondaryContainerSoft
                                    : undefined,
                                cornerRadius: 12,
                              }}
                            >
                              <View layout={{ flex: 1, gap: 2 }}>
                                <Text
                                  fontSize={13}
                                  fontWeight="semibold"
                                  color={palette.ink}
                                  numberOfLines={1}
                                >
                                  {candidate.title}
                                </Text>
                                <Text fontSize={12} color={palette.quiet} numberOfLines={1}>
                                  {candidate.durationMs > 0
                                    ? `${candidate.channel} · ${formatDuration(candidate.durationMs)}`
                                    : candidate.channel}
                                </Text>
                              </View>
                              {candidate.id === entry.youtubeVideoId ? (
                                <Text fontSize={14} fontWeight="bold" color={palette.accent}>
                                  ✓
                                </Text>
                              ) : null}
                            </View>
                          ))}
                        </>
                      ) : null}
                    </View>
                  );
                })()
              )}
            </ScrollViewContent>
          </ScrollView>
        </Glass>
      </View>
    </View>
  );
}
