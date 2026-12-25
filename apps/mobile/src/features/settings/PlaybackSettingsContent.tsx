import { useState, useSyncExternalStore } from "react";
import type { FederatedPrivacyMode } from "@grace/contracts";
import { Text, View } from "nitro-ui-renderer";
import { useAppPrefs } from "../../state/appPrefs.tsx";
import { getGraceStore, setSleepTimer, useSleepTimer } from "../../state/graceStore.ts";
import { GroupedDisclosureRow, GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3ButtonGroup } from "../../ui/M3ButtonGroup.tsx";
import { M3Switch } from "../../ui/M3Switch.tsx";
import { useTheme } from "../../ui/theme.ts";
import { triggerHaptic } from "../../ui/uikit.ts";
import {
  ARTWORK_POSITION_OPTIONS,
  formatSleepSummary,
  formatSpeedLabel,
  resolveShufflePreset,
  SEEKBAR_STYLE_OPTIONS,
  SHUFFLE_PRESET_OPTIONS,
  shufflePresetToSettings,
  SLEEP_OPTIONS,
  SPEED_STEPS,
  STREAM_QUALITY_OPTIONS,
  summarizeShufflePreset,
} from "./settings.logic.ts";

export function PlaybackSettingsContent(): React.JSX.Element {
  const store = getGraceStore();
  const replayGainMode = useSyncExternalStore(
    store.subscribe,
    () => store.getSnapshot().replayGainMode,
  );
  const cellularLossless = useSyncExternalStore(
    store.subscribe,
    () => store.getSnapshot().cellularLossless,
  );
  const theme = useTheme();
  const sleepMinutes = useSleepTimer();
  const [offloadExpanded, setOffloadExpanded] = useState(false);
  const {
    speed,
    audioOffloadEnabled,
    aacOffloadEnabled,
    ignoreAudioFocus,
    volumeLongPressSkip,
    setSpeed,
    setAudioOffloadEnabled,
    setAacOffloadEnabled,
    setIgnoreAudioFocus,
    setVolumeLongPressSkip,
  } = useAppPrefs();

  const sleepIdx = Math.max(
    0,
    SLEEP_OPTIONS.findIndex((opt) => opt.minutes === sleepMinutes),
  );
  const normalized = replayGainMode !== "off";
  const setNormalization = (enabled: boolean) => {
    triggerHaptic("selection");
    store.setReplayGainMode(enabled ? "track" : "off");
  };

  return (
    <View layout={{ gap: 20 }}>
      <GroupedSection title="Audio">
        <View layout={{ padding: 16, gap: 6 }}>
          <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
            Streaming quality
          </Text>
          <Text fontSize={13} color={theme.muted} numberOfLines={2}>
            Auto streams at 128 kbps on metered networks.
          </Text>
          <M3ButtonGroup
            items={STREAM_QUALITY_OPTIONS.map(({ label }) => ({
              label,
              contentDescription: `Streaming quality: ${label}`,
            }))}
            selectedIndex={cellularLossless ? 1 : 0}
            onSelect={(index) => {
              const option = STREAM_QUALITY_OPTIONS[index];
              if (option) {
                triggerHaptic("selection");
                store.setCellularLossless(option.lossless);
              }
            }}
          />
        </View>
        <GroupedRow
          icon="graphic_eq"
          title="Volume normalization"
          subtitle="Balance loudness with ReplayGain"
          onPress={() => setNormalization(!normalized)}
          accessory={
            <M3Switch
              checked={normalized}
              contentDescription="Volume normalization"
              onCheckedChange={setNormalization}
            />
          }
        />
        <View layout={{ paddingHorizontal: 16, paddingBottom: 16, gap: 16 }}>
          {normalized ? (
            <M3ButtonGroup
              items={[
                { label: "Track", contentDescription: "Normalize by track" },
                { label: "Album", contentDescription: "Normalize by album" },
              ]}
              selectedIndex={replayGainMode === "album" ? 1 : 0}
              onSelect={(index) => {
                triggerHaptic("selection");
                store.setReplayGainMode(index === 1 ? "album" : "track");
              }}
            />
          ) : null}
          <View layout={{ gap: 8 }}>
            <View layout={{ flexDirection: "row", justifyContent: "space-between" }}>
              <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
                Playback speed
              </Text>
              <Text fontSize={13} color={theme.muted}>
                {formatSpeedLabel(speed)}
              </Text>
            </View>
            <M3ButtonGroup
              items={SPEED_STEPS.map((step) => ({
                label: formatSpeedLabel(step),
                contentDescription: `Playback speed: ${formatSpeedLabel(step)}`,
              }))}
              selectedIndex={SPEED_STEPS.findIndex((step) => step === speed)}
              scrollable
              onSelect={(index) => {
                const step = SPEED_STEPS[index];
                if (step !== undefined) {
                  triggerHaptic("selection");
                  setSpeed(step);
                }
              }}
            />
          </View>

          <View layout={{ gap: 8 }}>
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
              }}
            >
              <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
                Sleep timer
              </Text>
              <Text fontSize={13} color={theme.muted}>
                {formatSleepSummary(sleepMinutes)}
              </Text>
            </View>
            <M3ButtonGroup
              items={SLEEP_OPTIONS.map((o) => ({
                label: o.label,
                contentDescription: `Sleep timer: ${o.label === "End" ? "End of song" : o.label}`,
              }))}
              selectedIndex={sleepIdx}
              scrollable
              onSelect={(idx) => {
                const picked = SLEEP_OPTIONS[idx];
                if (picked) {
                  triggerHaptic("selection");
                  setSleepTimer(picked.minutes);
                }
              }}
            />
          </View>
        </View>
      </GroupedSection>

      <GroupedSection
        title="Controls"
        footer="Turn off volume skip if another app remaps volume keys."
      >
        <GroupedRow
          icon="headphones"
          title="Ignore audio focus"
          subtitle="Keep playing when other apps play audio"
          onPress={() => {
            triggerHaptic("selection");
            setIgnoreAudioFocus(!ignoreAudioFocus);
          }}
          accessory={
            <M3Switch
              checked={ignoreAudioFocus}
              contentDescription="Ignore audio focus"
              onCheckedChange={(checked) => {
                triggerHaptic("selection");
                setIgnoreAudioFocus(checked);
              }}
            />
          }
        />
        <GroupedRow
          icon="skip_next"
          title="Volume button track skip"
          subtitle="Hold volume keys to skip with screen off"
          onPress={() => {
            triggerHaptic("selection");
            setVolumeLongPressSkip(!volumeLongPressSkip);
          }}
          accessory={
            <M3Switch
              checked={volumeLongPressSkip}
              contentDescription="Volume button track skip"
              onCheckedChange={(checked) => {
                triggerHaptic("selection");
                setVolumeLongPressSkip(checked);
              }}
            />
          }
        />
      </GroupedSection>

      <GroupedSection title="Advanced">
        <GroupedDisclosureRow
          title="Hardware offload"
          detail={audioOffloadEnabled ? (aacOffloadEnabled ? "On · AAC" : "On") : "Off"}
          expanded={offloadExpanded}
          onToggle={() => {
            triggerHaptic("selection");
            setOffloadExpanded((value) => !value);
          }}
        />
        {offloadExpanded ? (
          <>
            <GroupedRow
              icon="speed"
              title="Audio offload"
              subtitle="Use hardware DSP for supported formats"
              onPress={() => {
                triggerHaptic("selection");
                setAudioOffloadEnabled(!audioOffloadEnabled);
              }}
              accessory={
                <M3Switch
                  checked={audioOffloadEnabled}
                  contentDescription="Audio offload"
                  onCheckedChange={(checked) => {
                    triggerHaptic("selection");
                    setAudioOffloadEnabled(checked);
                  }}
                />
              }
            />
            <View layout={{ paddingLeft: 52, paddingRight: 16, paddingBottom: 12 }}>
              <Text fontSize={12} color={theme.muted} numberOfLines={0}>
                Saves battery during screen-off playback. May stall or silence audio on some
                devices.
              </Text>
            </View>
            <GroupedRow
              icon="tune"
              title="Offload AAC"
              subtitle="Allow hardware offload for AAC tracks"
              disabled={!audioOffloadEnabled}
              onPress={() => {
                triggerHaptic("selection");
                setAacOffloadEnabled(!aacOffloadEnabled);
              }}
              accessory={
                <M3Switch
                  checked={aacOffloadEnabled}
                  enabled={audioOffloadEnabled}
                  contentDescription="Offload AAC"
                  onCheckedChange={(checked) => {
                    triggerHaptic("selection");
                    setAacOffloadEnabled(checked);
                  }}
                />
              }
            />
            <View layout={{ paddingLeft: 52, paddingRight: 16, paddingBottom: 14 }}>
              <Text
                fontSize={12}
                color={audioOffloadEnabled ? theme.muted : theme.tertiaryText}
                numberOfLines={0}
              >
                Can stall or crash audio firmware on some phones, including Pixel/Tensor.
              </Text>
            </View>
          </>
        ) : null}
      </GroupedSection>
    </View>
  );
}

export function NowPlayingSettingsContent(): React.JSX.Element {
  const theme = useTheme();
  const {
    artworkStyle,
    seekbarStyle,
    tapArtworkSideToSeek,
    setArtworkStyle,
    setSeekbarStyle,
    setTapArtworkSideToSeek,
  } = useAppPrefs();

  const artworkIdx = Math.max(
    0,
    ARTWORK_POSITION_OPTIONS.findIndex((opt) => opt.style === artworkStyle),
  );
  const seekbarIdx = Math.max(
    0,
    SEEKBAR_STYLE_OPTIONS.findIndex((opt) => opt.style === seekbarStyle),
  );

  return (
    <GroupedSection title="Now Playing">
      <View layout={{ padding: 16, gap: 14 }}>
        <View layout={{ gap: 8 }}>
          <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
            Artwork position
          </Text>
          <M3ButtonGroup
            items={ARTWORK_POSITION_OPTIONS.map((o) => ({
              label: o.label,
              contentDescription: `Artwork position: ${o.label}`,
            }))}
            selectedIndex={artworkIdx}
            onSelect={(idx) => {
              const picked = ARTWORK_POSITION_OPTIONS[idx];
              if (picked) {
                triggerHaptic("selection");
                setArtworkStyle(picked.style);
              }
            }}
          />
          <Text fontSize={13} color={theme.muted}>
            Auto picks Normal or Immersive per album.
          </Text>
        </View>

        <View layout={{ gap: 8 }}>
          <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
            Seekbar style
          </Text>
          <M3ButtonGroup
            items={SEEKBAR_STYLE_OPTIONS.map((o) => ({
              label: o.label,
              contentDescription: `Seekbar style: ${o.label}`,
            }))}
            selectedIndex={seekbarIdx}
            scrollable
            onSelect={(idx) => {
              const picked = SEEKBAR_STYLE_OPTIONS[idx];
              if (picked) {
                triggerHaptic("selection");
                setSeekbarStyle(picked.style);
              }
            }}
          />
        </View>
      </View>

      <GroupedRow
        icon="tune"
        title="Tap artwork sides to seek"
        subtitle="Skip back or forward 10 seconds"
        onPress={() => {
          triggerHaptic("selection");
          setTapArtworkSideToSeek(!tapArtworkSideToSeek);
        }}
        accessory={
          <M3Switch
            checked={tapArtworkSideToSeek}
            contentDescription="Tap artwork sides to seek"
            onCheckedChange={(checked) => {
              triggerHaptic("selection");
              setTapArtworkSideToSeek(checked);
            }}
          />
        }
      />
    </GroupedSection>
  );
}

const FEDERATED_PRIVACY_OPTIONS: ReadonlyArray<{
  readonly mode: FederatedPrivacyMode;
  readonly label: string;
}> = [
  { mode: "local_only", label: "Local only" },
  { mode: "dp_balanced", label: "DP Balanced" },
  { mode: "dp_strict", label: "DP Strict" },
];

export function IntelligenceSettingsContent(): React.JSX.Element {
  const theme = useTheme();
  const store = getGraceStore();
  const shuffleConfig = useSyncExternalStore(
    store.subscribe,
    () => store.getSnapshot().shuffleConfig,
  );
  const mlSettings = useSyncExternalStore(store.subscribe, () => store.getSnapshot().mlSettings);
  const telemetryRevision = useSyncExternalStore(
    store.subscribe,
    () => store.getSnapshot().telemetryRevision,
  );
  const [syncing, setSyncing] = useState(false);
  const [privacyExpanded, setPrivacyExpanded] = useState(false);

  const activePreset = resolveShufflePreset(shuffleConfig, mlSettings);
  const presetIdx = Math.max(
    0,
    SHUFFLE_PRESET_OPTIONS.findIndex((opt) => opt.preset === activePreset),
  );
  const mlStatus = telemetryRevision >= 0 ? store.getMlStatus() : null;
  const privacyIdx = Math.max(
    0,
    FEDERATED_PRIVACY_OPTIONS.findIndex((o) => o.mode === mlSettings.federatedPrivacyMode),
  );

  return (
    <View layout={{ gap: 20 }}>
      <GroupedSection
        title="Shuffle"
        footer="Long-press any Shuffle button to run a pure random shuffle once."
      >
        <View layout={{ padding: 16, gap: 10 }}>
          <View layout={{ gap: 3 }}>
            <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
              Shuffle mode
            </Text>
            <Text fontSize={13} color={theme.muted} numberOfLines={2}>
              {summarizeShufflePreset(activePreset)}
            </Text>
          </View>
          <M3ButtonGroup
            items={SHUFFLE_PRESET_OPTIONS.map((o) => ({
              label: o.label,
              contentDescription: `Shuffle mode: ${o.label}`,
            }))}
            selectedIndex={presetIdx}
            onSelect={(idx) => {
              const picked = SHUFFLE_PRESET_OPTIONS[idx];
              if (picked) {
                triggerHaptic("selection");
                const next = shufflePresetToSettings(picked.preset);
                store.updateShuffleConfig(next.shuffleConfig);
                store.setMlSettings({ smartShuffle: next.smartShuffle });
              }
            }}
          />
        </View>
      </GroupedSection>

      <GroupedSection title="On-Device Learning">
        <GroupedRow
          icon="auto_awesome"
          title="Context suggestions"
          subtitle="Suggest songs for right now and sonic radio"
          onPress={() => {
            triggerHaptic("selection");
            store.setMlSettings({ smartSuggestions: !mlSettings.smartSuggestions });
          }}
          accessory={
            <M3Switch
              checked={mlSettings.smartSuggestions}
              contentDescription="Context suggestions"
              onCheckedChange={(enabled) => {
                triggerHaptic("selection");
                store.setMlSettings({ smartSuggestions: enabled });
              }}
            />
          }
        />
        <GroupedRow
          icon="skip_next"
          title="Auto-skip high-risk tracks"
          subtitle={`Skip above ${Math.round(mlSettings.autoSkipThreshold * 100)}% predicted skip chance`}
          onPress={() => {
            triggerHaptic("selection");
            store.setMlSettings({ autoSkipHighRisk: !mlSettings.autoSkipHighRisk });
          }}
          accessory={
            <M3Switch
              checked={mlSettings.autoSkipHighRisk}
              contentDescription="Auto-skip high-risk tracks"
              onCheckedChange={(enabled) => {
                triggerHaptic("selection");
                store.setMlSettings({ autoSkipHighRisk: enabled });
              }}
            />
          }
        />
      </GroupedSection>

      <GroupedSection footer="Models train on this device. Federated mode shares only private weight deltas, never raw logs.">
        <GroupedDisclosureRow
          icon="lock"
          title="Privacy & data"
          detail={FEDERATED_PRIVACY_OPTIONS[privacyIdx]!.label}
          expanded={privacyExpanded}
          onToggle={() => {
            triggerHaptic("selection");
            setPrivacyExpanded((value) => !value);
          }}
        />
        {privacyExpanded ? (
          <View layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 16, gap: 12 }}>
            {mlStatus ? (
              <Text fontSize={12} color={theme.tertiaryText}>
                {`${mlStatus.localEventCount} local samples · Round ${mlStatus.federatedRound}${
                  mlStatus.pendingFederatedSamples > 0
                    ? ` · ${mlStatus.pendingFederatedSamples} pending`
                    : ""
                }`}
              </Text>
            ) : null}
            <View layout={{ gap: 6 }}>
              <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
                Federated privacy
              </Text>
              <M3ButtonGroup
                items={FEDERATED_PRIVACY_OPTIONS.map((o) => ({
                  label: o.label,
                  contentDescription: `Federated privacy: ${o.label}`,
                }))}
                selectedIndex={privacyIdx}
                onSelect={(idx) => {
                  const picked = FEDERATED_PRIVACY_OPTIONS[idx];
                  if (picked) {
                    triggerHaptic("selection");
                    store.setMlSettings({ federatedPrivacyMode: picked.mode });
                  }
                }}
              />
            </View>
            <View layout={{ flexDirection: "row", gap: 8 }}>
              <M3Button
                variant="tonal"
                icon="sync"
                label={syncing ? "Syncing..." : "Sync weights"}
                contentDescription="Sync federated model weights"
                enabled={!syncing && mlSettings.federatedPrivacyMode !== "local_only"}
                onPress={() => {
                  triggerHaptic("selection");
                  setSyncing(true);
                  void store.syncFederatedMl().finally(() => setSyncing(false));
                }}
                layout={{ flex: 1 }}
              />
              <M3Button
                variant="outlined"
                icon="delete_outline"
                label="Reset local ML"
                contentDescription="Reset local on-device ML models and logs"
                onPress={() => {
                  triggerHaptic("impact");
                  store.resetLocalMlData();
                }}
                layout={{ flex: 1 }}
              />
            </View>
          </View>
        ) : null}
      </GroupedSection>
    </View>
  );
}
