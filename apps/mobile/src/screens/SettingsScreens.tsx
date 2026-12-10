import {
  formatBytes,
  getNativeThemeTokens,
  getThemePreset,
  GRACE_BUILT_IN_THEMES,
  type GraceAppearanceMode,
  type GraceThemePreset,
} from "@grace/client-runtime";
import type { ReplayGainMode } from "@grace/mobile-audio-native";
import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronUp,
  HardDrive,
  Headphones,
  LogIn,
  LogOut,
  MicVocal,
  Monitor,
  Moon,
  Palette,
  RefreshCw,
  Server,
  Sparkles,
  Sun,
  Trash2,
  Wifi,
} from "lucide-react-native";
import { useState, type ReactNode } from "react";
import { ScrollView, Text, TextInput, View } from "react-native";

import { ListRow, ListSection, ListSwitchRow } from "../components/ListSection.tsx";
import { RowPressable } from "../components/RowPressable.tsx";
import { cn } from "../lib/cn.ts";
import { formatPlaybackRate } from "../lib/library.ts";
import { TABULAR_NUMS_STYLE } from "../lib/typography.ts";
import { useGraceApp } from "../navigation/GraceAppContext.tsx";
import type { GraceRootStackParamList } from "../navigation/types.ts";

type SettingsNav = NativeStackNavigationProp<GraceRootStackParamList>;

function SettingsShell({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}) {
  const navigation = useNavigation<SettingsNav>();
  const { tokens, insets } = useGraceApp();

  return (
    <View style={{ flex: 1, paddingTop: insets.top }} className="bg-canvas">
      <View className="h-14 shrink-0 flex-row items-center px-4">
        <RowPressable
          accessibilityRole="button"
          accessibilityLabel="Back"
          haptic="light"
          onPress={() => navigation.goBack()}
          className="-ml-2 h-12 w-12 items-center justify-center rounded-full"
        >
          <ArrowLeft size={21} color={tokens.ink} strokeWidth={2} />
        </RowPressable>
        <Text numberOfLines={1} className="ml-1 flex-1 font-grace-bold text-title text-ink">
          {title}
        </Text>
      </View>

      <ScrollView
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{
          paddingHorizontal: 16,
          paddingTop: 12,
          paddingBottom: Math.max(insets.bottom, 24) + 16,
          gap: 20,
        }}
      >
        {children}
      </ScrollView>
    </View>
  );
}

const CONNECTION_LABELS = {
  online: "Connected",
  connecting: "Connecting",
  "auth-expired": "Session expired",
  offline: "Offline",
  unauthenticated: "Not signed in",
} as const;

const REPLAY_GAIN_LABELS: Record<ReplayGainMode, string> = {
  album: "Album",
  track: "Track",
  off: "Off",
};

const formatServerHost = (rawUrl: string): string =>
  rawUrl
    .trim()
    .replace(/^https?:\/\//iu, "")
    .replace(/\/.*$/u, "");

export function SettingsScreen() {
  const navigation = useNavigation<SettingsNav>();
  const { state, tokens } = useGraceApp();
  const baseThemeLabel =
    state.themeId === "material-you" ? "Material You" : getThemePreset(state.themeId).label;
  const themeLabel = state.matchSongColors ? `${baseThemeLabel} · Song` : baseThemeLabel;
  const connectionLabel = CONNECTION_LABELS[state.connectionState];
  const audioValue = `${REPLAY_GAIN_LABELS[state.replayGainMode]} · ${formatPlaybackRate(state.playbackRate)}`;

  return (
    <SettingsShell title="Settings">
      <ListSection>
        <ListRow
          leading={<Palette size={19} color={tokens.accent} strokeWidth={1.9} />}
          title="Appearance"
          value={themeLabel}
          showChevron
          tokens={tokens}
          onPress={() => navigation.navigate("SettingsAppearance")}
        />
        <ListRow
          showDivider
          leading={<Server size={19} color={tokens.inkSecondary} strokeWidth={1.9} />}
          title="Account & Server"
          value={connectionLabel}
          showChevron
          tokens={tokens}
          onPress={() => navigation.navigate("SettingsAccount")}
        />
        <ListRow
          showDivider
          leading={<Headphones size={19} color={tokens.inkSecondary} strokeWidth={1.9} />}
          title="Audio & Playback"
          value={audioValue}
          showChevron
          tokens={tokens}
          onPress={() => navigation.navigate("SettingsAudio")}
        />
        <ListRow
          showDivider
          leading={<MicVocal size={19} color={tokens.inkSecondary} strokeWidth={1.9} />}
          title="Lyrics"
          showChevron
          tokens={tokens}
          onPress={() => navigation.navigate("SettingsLyrics")}
        />
        <ListRow
          showDivider
          leading={<HardDrive size={19} color={tokens.inkSecondary} strokeWidth={1.9} />}
          title="Storage & About"
          value={formatBytes(state.playback.cacheUsedBytes)}
          showChevron
          tokens={tokens}
          onPress={() => navigation.navigate("SettingsStorage")}
        />
      </ListSection>
    </SettingsShell>
  );
}

const APPEARANCE_MODES: ReadonlyArray<{
  readonly id: GraceAppearanceMode;
  readonly label: string;
  readonly icon: typeof Monitor;
}> = [
  { id: "system", label: "System", icon: Monitor },
  { id: "light", label: "Light", icon: Sun },
  { id: "dark", label: "Dark", icon: Moon },
];

const THEME_ROWS: ReadonlyArray<ReadonlyArray<GraceThemePreset>> = [
  GRACE_BUILT_IN_THEMES.slice(0, 2),
  GRACE_BUILT_IN_THEMES.slice(2, 4),
  GRACE_BUILT_IN_THEMES.slice(4, 6),
];

export function SettingsAppearanceScreen() {
  const { controller, state, resolvedAppearance, tokens } = useGraceApp();
  const materialYouSupported = state.materialYouPalettes !== null;
  const materialYouPreview =
    state.materialYouPalettes?.[resolvedAppearance] ??
    getNativeThemeTokens("t3-code", resolvedAppearance);
  const materialYouActive = state.themeId === "material-you";

  return (
    <SettingsShell title="Appearance">
      <ListSection
        title="Theme mode"
        footer="Follow your device appearance or lock Light or Dark mode."
      >
        <View className="p-2">
          <View className="flex-row rounded-2xl bg-surface p-1" style={{ gap: 6 }}>
            {APPEARANCE_MODES.map((opt) => {
              const Icon = opt.icon;
              const active = state.appearanceMode === opt.id;
              return (
                <RowPressable
                  key={opt.id}
                  accessibilityRole="button"
                  haptic="selection"
                  onPress={() => controller.setAppearanceMode(opt.id)}
                  className={cn(
                    "h-12 flex-1 flex-row items-center justify-center rounded-xl",
                    active ? "bg-elevated" : "bg-transparent",
                  )}
                >
                  <Icon
                    size={15}
                    color={active ? tokens.accent : tokens.inkMuted}
                    strokeWidth={2}
                  />
                  <Text
                    className={cn(
                      "ml-1.5 text-xs",
                      active ? "font-grace-bold text-ink" : "font-grace-medium text-ink-secondary",
                    )}
                  >
                    {opt.label}
                  </Text>
                </RowPressable>
              );
            })}
          </View>
        </View>
      </ListSection>

      <ListSection
        title="Dynamic color"
        footer="Material You adapts to your Android wallpaper. Match playing song tints the app using the active cover art."
      >
        <View className="p-3" style={{ gap: 8 }}>
          <RowPressable
            accessibilityRole="button"
            accessibilityLabel="Select Material You wallpaper theme"
            haptic="selection"
            onPress={() => controller.setThemeId("material-you")}
            style={{
              borderWidth: 2,
              borderColor: materialYouActive ? tokens.accent : "transparent",
            }}
            className="min-h-[56px] flex-row items-center justify-between rounded-2xl bg-elevated px-3.5 py-2.5"
          >
            <View className="min-w-0 flex-1 flex-row items-center" style={{ gap: 12 }}>
              <View
                style={{
                  width: 24,
                  height: 24,
                  borderRadius: 999,
                  backgroundColor: materialYouPreview.canvas,
                  borderColor: materialYouPreview.borderStrong,
                  borderWidth: 1,
                }}
                className="shrink-0 items-center justify-center"
              >
                <View
                  style={{
                    width: 11,
                    height: 11,
                    borderRadius: 999,
                    backgroundColor: materialYouPreview.accent,
                  }}
                />
              </View>
              <View className="min-w-0 flex-1">
                <Text className="font-grace-bold text-sm text-ink">Material You</Text>
                <Text className="text-xs text-ink-secondary">
                  {materialYouSupported
                    ? "Uses your Android wallpaper palette"
                    : "System dynamic color unavailable on this device"}
                </Text>
              </View>
            </View>
            {materialYouActive ? <Check size={16} color={tokens.accent} strokeWidth={2.5} /> : null}
          </RowPressable>
        </View>

        <ListSwitchRow
          showDivider
          leading={
            <Sparkles
              size={18}
              color={state.matchSongColors ? tokens.accent : tokens.inkSecondary}
              strokeWidth={1.9}
            />
          }
          title="Match playing song"
          subtitle="Tint surfaces and accents from current artwork"
          value={state.matchSongColors}
          tokens={tokens}
          onValueChange={(value) => controller.setMatchSongColors(value)}
        />
      </ListSection>

      <ListSection title="Color palette" footer="Applies immediately across every screen.">
        <View className="p-3" style={{ gap: 10 }}>
          {THEME_ROWS.map((pair, rowIdx) => (
            <View key={rowIdx} className="flex-row" style={{ gap: 10 }}>
              {pair.map((preset) => {
                const active = state.themeId === preset.id;
                const preview = getNativeThemeTokens(preset.id, resolvedAppearance);
                return (
                  <RowPressable
                    key={preset.id}
                    accessibilityRole="button"
                    accessibilityLabel={`Select ${preset.label} theme`}
                    haptic="selection"
                    onPress={() => controller.setThemeId(preset.id)}
                    style={{
                      borderWidth: 2,
                      borderColor: active ? tokens.accent : "transparent",
                    }}
                    className="h-14 flex-1 flex-row items-center justify-between rounded-2xl bg-elevated px-3.5"
                  >
                    <View className="min-w-0 flex-1 flex-row items-center" style={{ gap: 10 }}>
                      <View
                        style={{
                          width: 22,
                          height: 22,
                          borderRadius: 999,
                          backgroundColor: preview.canvas,
                          borderColor: preview.borderStrong,
                          borderWidth: 1,
                        }}
                        className="shrink-0 items-center justify-center"
                      >
                        <View
                          style={{
                            width: 10,
                            height: 10,
                            borderRadius: 999,
                            backgroundColor: preview.accent,
                          }}
                        />
                      </View>
                      <Text
                        numberOfLines={1}
                        className={cn(
                          "shrink text-xs",
                          active
                            ? "font-grace-bold text-ink"
                            : "font-grace-medium text-ink-secondary",
                        )}
                      >
                        {preset.label}
                      </Text>
                    </View>
                    {active ? <Check size={15} color={tokens.accent} strokeWidth={2.5} /> : null}
                  </RowPressable>
                );
              })}
            </View>
          ))}
        </View>
      </ListSection>
    </SettingsShell>
  );
}

export function SettingsAccountScreen() {
  const { controller, state, tokens, openAutheliaSignIn } = useGraceApp();
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const isSignedIn = state.authToken.trim().length > 0;
  const needsSignIn = !isSignedIn || state.connectionState === "auth-expired";
  const serverHost = formatServerHost(state.serverUrl) || "Not configured";

  const statusHeadline =
    state.connectionState === "online"
      ? state.wsStatus === "live"
        ? "Connected"
        : "Connected"
      : CONNECTION_LABELS[state.connectionState];

  const statusDetail =
    state.connectionState === "online"
      ? state.wsStatus === "live"
        ? `${serverHost} · Live updates active`
        : state.wsStatus === "connecting"
          ? `${serverHost} · Connecting live updates...`
          : `${serverHost} · Manual sync only (tap Sync or Reconnect)`
      : state.connectionState === "auth-expired"
        ? `${serverHost} · Sign in again to refresh your token`
        : state.connectionState === "offline"
          ? `${serverHost} · Playing local cached library`
          : state.connectionState === "connecting"
            ? `${serverHost} · Checking server...`
            : "Sign in to sync your library";

  const badgeColor =
    state.connectionState === "online"
      ? state.wsStatus === "live"
        ? tokens.live
        : tokens.accent
      : state.connectionState === "connecting"
        ? tokens.accent
        : state.connectionState === "auth-expired"
          ? "#f59e0b"
          : tokens.inkMuted;

  return (
    <SettingsShell title="Account & Server">
      <ListSection title="Status">
        <View className="p-4" style={{ gap: 14 }}>
          <View className="flex-row items-center" style={{ gap: 12 }}>
            <View
              style={{
                width: 10,
                height: 10,
                borderRadius: 999,
                backgroundColor: badgeColor,
              }}
            />
            <View className="min-w-0 flex-1">
              <Text className="font-grace-bold text-base text-ink">{statusHeadline}</Text>
              <Text numberOfLines={2} className="mt-0.5 text-xs text-ink-secondary">
                {statusDetail}
              </Text>
            </View>
          </View>

          {needsSignIn ? (
            <RowPressable
              accessibilityRole="button"
              haptic="light"
              onPress={() => void openAutheliaSignIn()}
              style={{ backgroundColor: tokens.ink }}
              className="h-12 flex-row items-center justify-center rounded-full px-5"
            >
              <LogIn size={16} color={tokens.canvas} strokeWidth={2} />
              <Text style={{ color: tokens.canvas }} className="ml-2 font-grace-bold text-sm">
                Sign in with Authelia
              </Text>
            </RowPressable>
          ) : (
            <>
              <RowPressable
                accessibilityRole="button"
                disabled={state.isSyncing}
                haptic="light"
                onPress={() => void controller.syncLibrary({ silent: false })}
                style={{ backgroundColor: tokens.accent }}
                className="h-12 flex-row items-center justify-center rounded-full px-5"
              >
                <RefreshCw size={15} color={tokens.canvas} strokeWidth={2.2} />
                <Text style={{ color: tokens.canvas }} className="ml-2 font-grace-bold text-sm">
                  {state.isSyncing ? "Syncing library..." : "Sync library"}
                </Text>
              </RowPressable>

              <View className="flex-row" style={{ gap: 10 }}>
                <RowPressable
                  accessibilityRole="button"
                  haptic="light"
                  onPress={() => void openAutheliaSignIn()}
                  className="h-11 flex-1 flex-row items-center justify-center rounded-full bg-elevated px-4"
                >
                  <LogIn size={14} color={tokens.inkSecondary} strokeWidth={2} />
                  <Text className="ml-1.5 font-grace-medium text-xs text-ink-secondary">
                    Re-authenticate
                  </Text>
                </RowPressable>

                <RowPressable
                  accessibilityRole="button"
                  haptic="light"
                  onPress={() => void controller.signOut()}
                  className="h-11 flex-1 flex-row items-center justify-center rounded-full bg-elevated px-4"
                >
                  <LogOut size={14} color={tokens.inkSecondary} strokeWidth={2} />
                  <Text className="ml-1.5 font-grace-medium text-xs text-ink-secondary">
                    Sign out
                  </Text>
                </RowPressable>
              </View>
            </>
          )}
        </View>
      </ListSection>

      <ListSection>
        <ListRow
          leading={<Wifi size={18} color={tokens.inkSecondary} strokeWidth={1.9} />}
          title="Advanced: Server URL & token"
          subtitle={state.serverUrl}
          trailing={
            advancedOpen ? (
              <ChevronUp size={18} color={tokens.inkMuted} />
            ) : (
              <ChevronDown size={18} color={tokens.inkMuted} />
            )
          }
          tokens={tokens}
          onPress={() => setAdvancedOpen((prev) => !prev)}
        />

        {advancedOpen ? (
          <View className="px-4 pt-1 pb-4" style={{ gap: 14 }}>
            <View className="h-[0.5px] bg-edge" />

            <View>
              <Text className="mb-1.5 font-grace-medium text-xs text-ink-secondary">
                Server URL
              </Text>
              <TextInput
                value={state.serverUrl}
                onChangeText={(url) => controller.setServerUrl(url)}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                placeholder="https://grace.c-137.me"
                placeholderTextColor={tokens.inkMuted}
                style={{ color: tokens.ink }}
                className="h-12 rounded-2xl bg-elevated px-3.5 text-sm"
              />
            </View>

            <View>
              <Text className="mb-1.5 font-grace-medium text-xs text-ink-secondary">
                Bearer token {isSignedIn ? "(connected)" : "(manual override)"}
              </Text>
              <TextInput
                value={state.authToken}
                onChangeText={(token) => controller.setAuthToken(token)}
                autoCapitalize="none"
                autoCorrect={false}
                secureTextEntry
                placeholder="grc_..."
                placeholderTextColor={tokens.inkMuted}
                style={{ color: tokens.ink }}
                className="h-12 rounded-2xl bg-elevated px-3.5 text-sm"
              />
            </View>

            <View className="flex-row" style={{ gap: 10 }}>
              <RowPressable
                accessibilityRole="button"
                haptic="light"
                onPress={() => void controller.probeServer()}
                className="h-11 flex-1 items-center justify-center rounded-full bg-elevated px-4"
              >
                <Text className="font-grace-medium text-xs text-ink">Test connection</Text>
              </RowPressable>
              <RowPressable
                accessibilityRole="button"
                haptic="light"
                onPress={() => void controller.connectWebSocket()}
                className="h-11 flex-1 items-center justify-center rounded-full bg-elevated px-4"
              >
                <Text className="font-grace-medium text-xs text-ink">Reconnect live sync</Text>
              </RowPressable>
            </View>
          </View>
        ) : null}
      </ListSection>
    </SettingsShell>
  );
}

const REPLAY_GAIN_OPTIONS: ReadonlyArray<{
  readonly id: ReplayGainMode;
  readonly label: string;
}> = [
  { id: "album", label: "Album" },
  { id: "track", label: "Track" },
  { id: "off", label: "Off" },
];

const SPEED_PRESETS: ReadonlyArray<number> = [0.75, 1.0, 1.25, 1.5, 2.0];

export function SettingsAudioScreen() {
  const { controller, state } = useGraceApp();

  return (
    <SettingsShell title="Audio & Playback">
      <ListSection title="ReplayGain loudness">
        <View className="p-2">
          <View className="flex-row rounded-2xl bg-surface p-1" style={{ gap: 6 }}>
            {REPLAY_GAIN_OPTIONS.map((opt) => {
              const active = state.replayGainMode === opt.id;
              return (
                <RowPressable
                  key={opt.id}
                  accessibilityRole="button"
                  haptic="selection"
                  onPress={() => controller.setReplayGainMode(opt.id)}
                  className={cn(
                    "h-12 flex-1 items-center justify-center rounded-xl",
                    active ? "bg-elevated" : "bg-transparent",
                  )}
                >
                  <Text
                    className={cn(
                      "text-xs",
                      active ? "font-grace-bold text-ink" : "font-grace-medium text-ink-secondary",
                    )}
                  >
                    {opt.label}
                  </Text>
                </RowPressable>
              );
            })}
          </View>
        </View>
      </ListSection>

      <ListSection title="Playback speed">
        <View className="p-2">
          <View className="flex-row rounded-2xl bg-surface p-1" style={{ gap: 4 }}>
            {SPEED_PRESETS.map((rate) => {
              const active = Math.abs(state.playbackRate - rate) < 0.01;
              return (
                <RowPressable
                  key={rate}
                  accessibilityRole="button"
                  haptic="selection"
                  onPress={() => controller.setPlaybackRate(rate)}
                  className={cn(
                    "h-12 flex-1 items-center justify-center rounded-xl",
                    active ? "bg-elevated" : "bg-transparent",
                  )}
                >
                  <Text
                    style={TABULAR_NUMS_STYLE}
                    className={cn(
                      "text-xs",
                      active ? "font-grace-bold text-ink" : "font-grace-medium text-ink-secondary",
                    )}
                  >
                    {formatPlaybackRate(rate)}
                  </Text>
                </RowPressable>
              );
            })}
          </View>
        </View>
      </ListSection>

      <ListSection title="Streaming quality">
        <View className="p-2">
          <View className="flex-row rounded-2xl bg-surface p-1" style={{ gap: 6 }}>
            {(
              [
                { id: "lan-wifi", label: "Lossless (Wi-Fi)" },
                { id: "cellular", label: "Opus 320 (Cellular)" },
              ] as const
            ).map((opt) => {
              const active = state.network === opt.id;
              return (
                <RowPressable
                  key={opt.id}
                  accessibilityRole="button"
                  haptic="selection"
                  onPress={() => controller.setNetworkProfile(opt.id)}
                  className={cn(
                    "h-12 flex-1 items-center justify-center rounded-xl",
                    active ? "bg-elevated" : "bg-transparent",
                  )}
                >
                  <Text
                    className={cn(
                      "text-xs",
                      active ? "font-grace-bold text-ink" : "font-grace-medium text-ink-secondary",
                    )}
                  >
                    {opt.label}
                  </Text>
                </RowPressable>
              );
            })}
          </View>
        </View>
      </ListSection>
    </SettingsShell>
  );
}

export function SettingsLyricsScreen() {
  const { controller, state, tokens } = useGraceApp();

  return (
    <SettingsShell title="Lyrics">
      <ListSection
        title="Display"
        footer="Per-track timing offset is adjusted directly inside Now Playing."
      >
        <ListSwitchRow
          title="Show romanization"
          value={state.lyricsPrefs.showRomanization}
          tokens={tokens}
          onValueChange={(value) => controller.updateLyricsPrefs({ showRomanization: value })}
        />
        <ListSwitchRow
          showDivider
          title="Show translations"
          value={state.lyricsPrefs.showTranslation}
          tokens={tokens}
          onValueChange={(value) => controller.updateLyricsPrefs({ showTranslation: value })}
        />
        <ListSwitchRow
          showDivider
          title="Show background vocals"
          value={state.lyricsPrefs.showBackgroundVoices}
          tokens={tokens}
          onValueChange={(value) => controller.updateLyricsPrefs({ showBackgroundVoices: value })}
        />
      </ListSection>
    </SettingsShell>
  );
}

export function SettingsStorageScreen() {
  const { controller, state, tokens } = useGraceApp();

  return (
    <SettingsShell title="Storage & About">
      <ListSection title="Offline storage">
        <ListRow title="Pinned tracks" value={String(state.pinnedTrackIds.size)} tokens={tokens} />
        <ListRow
          showDivider
          title="Cached tracks"
          value={String(state.cachedTrackIds.size)}
          tokens={tokens}
        />
        <ListRow
          showDivider
          title="Audio cache used"
          value={formatBytes(state.playback.cacheUsedBytes)}
          tokens={tokens}
        />
        <ListRow
          showDivider
          leading={<Trash2 size={18} color="#ef4444" strokeWidth={1.9} />}
          title="Clear offline cache"
          destructive
          tokens={tokens}
          onPress={() => controller.clearOfflineCache()}
        />
      </ListSection>

      <ListSection title="About">
        <ListRow title="Version" value="0.1.0 (26121005)" tokens={tokens} />
        <ListRow
          showDivider
          title="Indexed tracks"
          value={String(state.trackCount)}
          tokens={tokens}
        />
        <ListRow showDivider title="Sync cursor" value={String(state.syncCursor)} tokens={tokens} />
        <ListRow showDivider title="Engine" value="Nitro Media3 + SQLite FTS4" tokens={tokens} />
      </ListSection>
    </SettingsShell>
  );
}
