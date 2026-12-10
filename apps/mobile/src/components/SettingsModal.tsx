import {
  formatBytes,
  getNativeThemeTokens,
  GRACE_BUILT_IN_THEMES,
  type GraceAppearanceMode,
  type GraceResolvedAppearance,
  type GraceThemeId,
  type GraceThemeTokens,
} from "@grace/client-runtime";
import type { ReplayGainMode } from "@grace/mobile-audio-native";
import { Check, LogIn, Monitor, Moon, RefreshCw, Sun, X } from "lucide-react-native";
import { Modal, Pressable, ScrollView, Switch, Text, TextInput, View } from "react-native";

import type { MobileGraceState, MobileLyricsPrefs } from "../runtime/MobileGraceStore.ts";

export interface SettingsModalProps {
  readonly visible: boolean;
  readonly state: MobileGraceState;
  readonly resolvedAppearance: GraceResolvedAppearance;
  readonly tokens: GraceThemeTokens;
  readonly topInset: number;
  readonly bottomInset: number;
  readonly onClose: () => void;
  readonly onSetAppearanceMode: (mode: GraceAppearanceMode) => void;
  readonly onSetThemeId: (themeId: GraceThemeId) => void;
  readonly onSetServerUrl: (url: string) => void;
  readonly onSetAuthToken: (token: string) => void;
  readonly onSignInAuthelia: () => void;
  readonly onSyncNow: () => void;
  readonly onDisconnect: () => void;
  readonly onSetReplayGainMode: (mode: ReplayGainMode) => void;
  readonly onSetNetworkProfile: (profile: "lan-wifi" | "cellular") => void;
  readonly onUpdateLyricsPrefs: (patch: Partial<MobileLyricsPrefs>) => void;
  readonly onAdjustLyricsOffset: (deltaMs: number) => void;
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

const REPLAY_GAIN_OPTIONS: ReadonlyArray<{
  readonly id: ReplayGainMode;
  readonly label: string;
}> = [
  { id: "album", label: "Album" },
  { id: "track", label: "Track" },
  { id: "off", label: "Off" },
];

export function SettingsModal({
  visible,
  state,
  resolvedAppearance,
  tokens,
  topInset,
  bottomInset,
  onClose,
  onSetAppearanceMode,
  onSetThemeId,
  onSetServerUrl,
  onSetAuthToken,
  onSignInAuthelia,
  onSyncNow,
  onDisconnect,
  onSetReplayGainMode,
  onSetNetworkProfile,
  onUpdateLyricsPrefs,
  onAdjustLyricsOffset,
}: SettingsModalProps) {
  const isSignedIn = state.authToken.trim().length > 0;

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="fullScreen"
      onRequestClose={onClose}
    >
      <View
        style={{
          flex: 1,
          paddingTop: topInset,
        }}
        className="bg-canvas"
      >
        {/* Clean Borderless T3 Settings Header */}
        <View
          style={{ borderBottomColor: tokens.border, borderBottomWidth: 1 }}
          className="h-13 flex-row items-center justify-between px-4"
        >
          <Text className="text-base font-semibold tracking-tight text-ink">Settings</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close settings"
            onPress={onClose}
            className="h-10 w-10 items-center justify-center rounded-full active:bg-hover"
          >
            <X size={20} color={tokens.inkSecondary} strokeWidth={1.9} />
          </Pressable>
        </View>

        <ScrollView
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{
            paddingHorizontal: 16,
            paddingTop: 18,
            paddingBottom: Math.max(bottomInset, 24) + 16,
            gap: 24,
          }}
        >
          {/* Appearance Section (Matches T3 Code + Grace Web Settings 1:1) */}
          <View style={{ gap: 10 }}>
            <Text className="px-1 text-[13px] font-semibold text-ink">Appearance</Text>

            <View
              style={{ borderColor: tokens.border, borderWidth: 1 }}
              className="rounded-2xl bg-card p-3.5"
            >
              <Text className="text-[13px] font-medium text-ink">Theme mode</Text>
              <Text className="mt-0.5 text-xs text-ink-muted">
                Follow system setting or lock Light or Dark mode.
              </Text>

              <View className="mt-3 flex-row rounded-xl bg-surface p-1" style={{ gap: 4 }}>
                {APPEARANCE_MODES.map((opt) => {
                  const Icon = opt.icon;
                  const active = state.appearanceMode === opt.id;
                  return (
                    <Pressable
                      key={opt.id}
                      accessibilityRole="button"
                      onPress={() => onSetAppearanceMode(opt.id)}
                      style={
                        active
                          ? { borderColor: tokens.borderStrong, borderWidth: 1 }
                          : { borderColor: "transparent", borderWidth: 1 }
                      }
                      className={
                        active
                          ? "h-9 flex-1 flex-row items-center justify-center rounded-lg bg-elevated"
                          : "h-9 flex-1 flex-row items-center justify-center rounded-lg"
                      }
                    >
                      <Icon
                        size={14}
                        color={active ? tokens.accent : tokens.inkMuted}
                        strokeWidth={2}
                      />
                      <Text
                        className={
                          active
                            ? "ml-1.5 text-xs font-semibold text-ink"
                            : "ml-1.5 text-xs font-medium text-ink-secondary"
                        }
                      >
                        {opt.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              {/* All 6 Built-in T3 Code Theme Presets */}
              <View
                style={{ borderTopColor: tokens.border, borderTopWidth: 1 }}
                className="mt-4 pt-3.5"
              >
                <Text className="text-[13px] font-medium text-ink">Color palette</Text>
                <Text className="mt-0.5 text-xs text-ink-muted">
                  Shared across Grace Web and Grace Mobile via Uniwind.
                </Text>

                <View className="mt-3 flex-row flex-wrap" style={{ gap: 8 }}>
                  {GRACE_BUILT_IN_THEMES.map((preset) => {
                    const active = state.themeId === preset.id;
                    const preview = getNativeThemeTokens(preset.id, resolvedAppearance);
                    return (
                      <Pressable
                        key={preset.id}
                        accessibilityRole="button"
                        accessibilityLabel={`Select ${preset.label} theme`}
                        onPress={() => onSetThemeId(preset.id)}
                        style={{
                          width: "48%",
                          borderColor: active ? tokens.accent : tokens.border,
                          borderWidth: active ? 1.5 : 1,
                        }}
                        className="flex-row items-center justify-between rounded-xl bg-surface px-3 py-2.5 active:opacity-85"
                      >
                        <View className="flex-row items-center" style={{ gap: 8 }}>
                          <View
                            style={{
                              width: 20,
                              height: 20,
                              borderRadius: 999,
                              backgroundColor: preview.canvas,
                              borderColor: preview.borderStrong,
                              borderWidth: 1,
                            }}
                            className="items-center justify-center"
                          >
                            <View
                              style={{
                                width: 9,
                                height: 9,
                                borderRadius: 999,
                                backgroundColor: preview.accent,
                              }}
                            />
                          </View>
                          <Text
                            className={
                              active
                                ? "text-xs font-semibold text-ink"
                                : "text-xs font-medium text-ink-secondary"
                            }
                          >
                            {preset.label}
                          </Text>
                        </View>
                        {active ? (
                          <Check size={14} color={tokens.accent} strokeWidth={2.4} />
                        ) : null}
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            </View>
          </View>

          {/* Account & Server Section */}
          <View style={{ gap: 10 }}>
            <Text className="px-1 text-[13px] font-semibold text-ink">Account & Server</Text>

            <View
              style={{ borderColor: tokens.border, borderWidth: 1 }}
              className="rounded-2xl bg-card p-3.5"
            >
              <Pressable
                accessibilityRole="button"
                onPress={onSignInAuthelia}
                style={{ backgroundColor: tokens.ink }}
                className="h-11 flex-row items-center justify-center rounded-xl active:opacity-90"
              >
                <LogIn size={16} color={tokens.canvas} strokeWidth={2} />
                <Text style={{ color: tokens.canvas }} className="ml-2 text-[13.5px] font-semibold">
                  {isSignedIn ? "Re-authenticate with Authelia" : "Sign in with Authelia"}
                </Text>
              </Pressable>

              <View className="mt-3.5">
                <Text className="text-xs font-medium text-ink-secondary">Server URL</Text>
                <TextInput
                  value={state.serverUrl}
                  onChangeText={onSetServerUrl}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  placeholder="https://grace.c-137.me"
                  placeholderTextColor={tokens.inkMuted}
                  style={{
                    color: tokens.ink,
                    borderColor: tokens.border,
                    borderWidth: 1,
                  }}
                  className="mt-1.5 h-10 rounded-xl bg-surface px-3 text-[13px]"
                />
              </View>

              <View className="mt-3">
                <Text className="text-xs font-medium text-ink-secondary">
                  Bearer token {isSignedIn ? "(connected)" : "(optional manual override)"}
                </Text>
                <TextInput
                  value={state.authToken}
                  onChangeText={onSetAuthToken}
                  autoCapitalize="none"
                  autoCorrect={false}
                  secureTextEntry
                  placeholder="grc_..."
                  placeholderTextColor={tokens.inkMuted}
                  style={{
                    color: tokens.ink,
                    borderColor: tokens.border,
                    borderWidth: 1,
                  }}
                  className="mt-1.5 h-10 rounded-xl bg-surface px-3 text-[13px]"
                />
              </View>

              <View className="mt-3.5 flex-row" style={{ gap: 8 }}>
                <Pressable
                  accessibilityRole="button"
                  disabled={state.isSyncing}
                  onPress={onSyncNow}
                  style={{ borderColor: tokens.borderStrong, borderWidth: 1 }}
                  className="h-10 flex-1 flex-row items-center justify-center rounded-xl bg-surface active:opacity-80"
                >
                  <RefreshCw size={14} color={tokens.accent} strokeWidth={2} />
                  <Text className="ml-1.5 text-xs font-semibold text-ink">
                    {state.isSyncing ? "Syncing..." : "Sync library"}
                  </Text>
                </Pressable>

                {isSignedIn ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={onDisconnect}
                    style={{ borderColor: tokens.border, borderWidth: 1 }}
                    className="h-10 items-center justify-center rounded-xl bg-surface px-4 active:opacity-80"
                  >
                    <Text className="text-xs font-medium text-ink-secondary">Sign out</Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          </View>

          {/* Audio & Playback Section */}
          <View style={{ gap: 10 }}>
            <Text className="px-1 text-[13px] font-semibold text-ink">Audio & Playback</Text>

            <View
              style={{ borderColor: tokens.border, borderWidth: 1 }}
              className="rounded-2xl bg-card p-3.5"
            >
              <Text className="text-[13px] font-medium text-ink">ReplayGain loudness</Text>
              <View className="mt-2.5 flex-row rounded-xl bg-surface p-1" style={{ gap: 4 }}>
                {REPLAY_GAIN_OPTIONS.map((opt) => {
                  const active = state.replayGainMode === opt.id;
                  return (
                    <Pressable
                      key={opt.id}
                      accessibilityRole="button"
                      onPress={() => onSetReplayGainMode(opt.id)}
                      style={
                        active
                          ? { borderColor: tokens.borderStrong, borderWidth: 1 }
                          : { borderColor: "transparent", borderWidth: 1 }
                      }
                      className={
                        active
                          ? "h-9 flex-1 items-center justify-center rounded-lg bg-elevated"
                          : "h-9 flex-1 items-center justify-center rounded-lg"
                      }
                    >
                      <Text
                        className={
                          active
                            ? "text-xs font-semibold text-ink"
                            : "text-xs font-medium text-ink-secondary"
                        }
                      >
                        {opt.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              <View
                style={{ borderTopColor: tokens.border, borderTopWidth: 1 }}
                className="mt-4 pt-3.5"
              >
                <Text className="text-[13px] font-medium text-ink">Streaming quality</Text>
                <View className="mt-2.5 flex-row rounded-xl bg-surface p-1" style={{ gap: 4 }}>
                  {(
                    [
                      { id: "lan-wifi", label: "Lossless (Wi-Fi)" },
                      { id: "cellular", label: "Opus 320 (Cellular)" },
                    ] as const
                  ).map((opt) => {
                    const active = state.network === opt.id;
                    return (
                      <Pressable
                        key={opt.id}
                        accessibilityRole="button"
                        onPress={() => onSetNetworkProfile(opt.id)}
                        style={
                          active
                            ? { borderColor: tokens.borderStrong, borderWidth: 1 }
                            : { borderColor: "transparent", borderWidth: 1 }
                        }
                        className={
                          active
                            ? "h-9 flex-1 items-center justify-center rounded-lg bg-elevated"
                            : "h-9 flex-1 items-center justify-center rounded-lg"
                        }
                      >
                        <Text
                          className={
                            active
                              ? "text-xs font-semibold text-ink"
                              : "text-xs font-medium text-ink-secondary"
                          }
                        >
                          {opt.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            </View>
          </View>

          {/* Lyrics Preferences */}
          <View style={{ gap: 10 }}>
            <Text className="px-1 text-[13px] font-semibold text-ink">Lyrics</Text>

            <View
              style={{ borderColor: tokens.border, borderWidth: 1 }}
              className="rounded-2xl bg-card px-3.5 py-2"
            >
              <View className="flex-row items-center justify-between py-2.5">
                <Text className="text-[13px] font-medium text-ink">Show romanization</Text>
                <Switch
                  value={state.lyricsPrefs.showRomanization}
                  onValueChange={(value) => onUpdateLyricsPrefs({ showRomanization: value })}
                  trackColor={{ false: tokens.borderStrong, true: tokens.accent }}
                  thumbColor="#ffffff"
                />
              </View>

              <View
                style={{ borderTopColor: tokens.border, borderTopWidth: 1 }}
                className="flex-row items-center justify-between py-2.5"
              >
                <Text className="text-[13px] font-medium text-ink">Show translations</Text>
                <Switch
                  value={state.lyricsPrefs.showTranslation}
                  onValueChange={(value) => onUpdateLyricsPrefs({ showTranslation: value })}
                  trackColor={{ false: tokens.borderStrong, true: tokens.accent }}
                  thumbColor="#ffffff"
                />
              </View>

              <View
                style={{ borderTopColor: tokens.border, borderTopWidth: 1 }}
                className="flex-row items-center justify-between py-2.5"
              >
                <Text className="text-[13px] font-medium text-ink">Show background vocals</Text>
                <Switch
                  value={state.lyricsPrefs.showBackgroundVoices}
                  onValueChange={(value) => onUpdateLyricsPrefs({ showBackgroundVoices: value })}
                  trackColor={{ false: tokens.borderStrong, true: tokens.accent }}
                  thumbColor="#ffffff"
                />
              </View>

              <View
                style={{ borderTopColor: tokens.border, borderTopWidth: 1 }}
                className="flex-row items-center justify-between py-2.5"
              >
                <Text className="text-[13px] font-medium text-ink">Timing offset</Text>
                <View className="flex-row items-center" style={{ gap: 6 }}>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => onAdjustLyricsOffset(-100)}
                    className="rounded-lg bg-surface px-2.5 py-1.5"
                  >
                    <Text className="text-xs font-medium text-ink">-100</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => onAdjustLyricsOffset(0)}
                    className="rounded-lg bg-surface px-2.5 py-1.5"
                  >
                    <Text className="text-xs font-medium text-ink-secondary">
                      {state.lyricsOffsetMs} ms
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => onAdjustLyricsOffset(100)}
                    className="rounded-lg bg-surface px-2.5 py-1.5"
                  >
                    <Text className="text-xs font-medium text-ink">+100</Text>
                  </Pressable>
                </View>
              </View>
            </View>
          </View>

          {/* About & Offline Storage */}
          <View style={{ gap: 10 }}>
            <Text className="px-1 text-[13px] font-semibold text-ink">About</Text>
            <View
              style={{ borderColor: tokens.border, borderWidth: 1 }}
              className="rounded-2xl bg-card px-3.5 py-3"
            >
              <View className="flex-row items-center justify-between py-1">
                <Text className="text-xs text-ink-secondary">Version</Text>
                <Text className="text-xs font-medium text-ink">0.1.0 (26121003)</Text>
              </View>
              <View className="flex-row items-center justify-between py-1">
                <Text className="text-xs text-ink-secondary">Indexed tracks</Text>
                <Text className="text-xs font-medium text-ink">{state.trackCount}</Text>
              </View>
              <View className="flex-row items-center justify-between py-1">
                <Text className="text-xs text-ink-secondary">Audio cache used</Text>
                <Text className="text-xs font-medium text-ink">
                  {formatBytes(state.playback.cacheUsedBytes)}
                </Text>
              </View>
              <View className="flex-row items-center justify-between py-1">
                <Text className="text-xs text-ink-secondary">Engine</Text>
                <Text className="text-xs font-medium text-ink">Nitro Media3 + SQLite FTS5</Text>
              </View>
            </View>
          </View>
        </ScrollView>
      </View>
    </Modal>
  );
}
