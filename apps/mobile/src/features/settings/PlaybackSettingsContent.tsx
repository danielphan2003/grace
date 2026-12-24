import { useState, useSyncExternalStore } from "react";
import type { FederatedPrivacyMode } from "@grace/contracts";
import { DEFAULT_SHUFFLE_TIERS } from "@grace/domain";
import { Text, View } from "nitro-ui-renderer";
import { useAppPrefs } from "../../state/appPrefs.tsx";
import { getGraceStore, setSleepTimer, useSleepTimer } from "../../state/graceStore.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3ButtonGroup } from "../../ui/M3ButtonGroup.tsx";
import { M3Switch } from "../../ui/M3Switch.tsx";
import { useTheme } from "../../ui/theme.ts";
import { triggerHaptic } from "../../ui/uikit.ts";
import {
  appendTierRule,
  ARTWORK_POSITION_OPTIONS,
  describeShuffleTier,
  formatSleepSummary,
  formatSpeedLabel,
  moveTierRule,
  removeTierRule,
  SEEKBAR_STYLE_OPTIONS,
  SHUFFLE_MODE_OPTIONS,
  SHUFFLE_ORDER_OPTIONS,
  SHUFFLE_SOURCE_OPTIONS,
  SHUFFLE_WINDOW_OPTIONS,
  SLEEP_OPTIONS,
  SPEED_STEPS,
  STREAM_QUALITY_OPTIONS,
  summarizeShuffleConfig,
  updateTierRule,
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
  const {
    speed,
    ignoreAudioFocus,
    volumeLongPressSkip,
    artworkStyle,
    seekbarStyle,
    tapArtworkSideToSeek,
    setSpeed,
    setIgnoreAudioFocus,
    setVolumeLongPressSkip,
    setArtworkStyle,
    setSeekbarStyle,
    setTapArtworkSideToSeek,
  } = useAppPrefs();

  const sleepIdx = Math.max(
    0,
    SLEEP_OPTIONS.findIndex((opt) => opt.minutes === sleepMinutes),
  );
  const artworkIdx = Math.max(
    0,
    ARTWORK_POSITION_OPTIONS.findIndex((opt) => opt.style === artworkStyle),
  );
  const seekbarIdx = Math.max(
    0,
    SEEKBAR_STYLE_OPTIONS.findIndex((opt) => opt.style === seekbarStyle),
  );
  const normalized = replayGainMode !== "off";
  const setNormalization = (enabled: boolean) => {
    triggerHaptic("selection");
    store.setReplayGainMode(enabled ? "track" : "off");
  };

  return (
    <View layout={{ gap: 20 }}>
      <GroupedSection title="Playback">
        <View layout={{ padding: 16, gap: 8 }}>
          <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
            Streaming quality
          </Text>
          <Text fontSize={13} color={theme.muted} numberOfLines={2}>
            Auto saves mobile data by streaming at 128 kbps on metered networks.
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
          subtitle="Use ReplayGain to balance volume"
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
          subtitle="Hold Volume Up or Down while playing with the screen off"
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
        <View layout={{ paddingLeft: 52, paddingRight: 16, paddingBottom: 14 }}>
          <Text fontSize={12} color={theme.muted} numberOfLines={0}>
            Hold Volume Up for next track or Volume Down for previous while playing with the screen
            off. Turn this off if you use Keysh or another volume-button remapper so skips do not
            trigger twice.
          </Text>
        </View>
      </GroupedSection>

      <ShuffleSettings />

      <PlaybackMlSettingsSection />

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
              Auto picks Normal or Immersive once per album with cover art.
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
    </View>
  );
}

function ShuffleSettings() {
  const theme = useTheme();
  const store = getGraceStore();
  const shuffleConfig = useSyncExternalStore(
    store.subscribe,
    () => store.getSnapshot().shuffleConfig,
  );
  const shuffleModeIdx = Math.max(
    0,
    SHUFFLE_MODE_OPTIONS.findIndex((opt) => opt.mode === shuffleConfig.mode),
  );
  const shuffleTiers = shuffleConfig.tiers.length > 0 ? shuffleConfig.tiers : DEFAULT_SHUFFLE_TIERS;
  const setTiers = (tiers: typeof shuffleTiers) => {
    triggerHaptic("selection");
    store.updateShuffleConfig({ ...shuffleConfig, tiers });
  };
  return (
    <GroupedSection title="Shuffle">
      <View layout={{ padding: 16, gap: 14 }}>
        <View layout={{ gap: 8 }}>
          <View layout={{ gap: 2 }}>
            <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
              Shuffle mode
            </Text>
            <Text fontSize={13} color={theme.muted} numberOfLines={2}>
              {summarizeShuffleConfig(shuffleConfig)}
            </Text>
            {shuffleConfig.mode === "tiered" ? (
              <Text fontSize={12} color={theme.tertiaryText} numberOfLines={2}>
                Week windows group favorites by calendar week, starting on Monday. Long-press any
                Shuffle button to ignore tiering once.
              </Text>
            ) : (
              <Text fontSize={12} color={theme.tertiaryText} numberOfLines={2}>
                Long-press any Shuffle button for a pure uniform shuffle.
              </Text>
            )}
          </View>
          <M3ButtonGroup
            items={SHUFFLE_MODE_OPTIONS.map((o) => ({
              label: o.label,
              contentDescription: `Shuffle mode: ${o.label}`,
            }))}
            selectedIndex={shuffleModeIdx}
            onSelect={(idx) => {
              const picked = SHUFFLE_MODE_OPTIONS[idx];
              if (picked) {
                triggerHaptic("selection");
                store.updateShuffleConfig({
                  ...shuffleConfig,
                  mode: picked.mode,
                });
              }
            }}
          />
        </View>

        {shuffleConfig.mode === "tiered" ? (
          <View layout={{ gap: 10 }}>
            {shuffleTiers.map((tier, idx) => {
              const sourceIdx = Math.max(
                0,
                SHUFFLE_SOURCE_OPTIONS.findIndex((o) => o.source === tier.source),
              );
              const orderIdx = Math.max(
                0,
                SHUFFLE_ORDER_OPTIONS.findIndex((o) => o.order === tier.order),
              );
              const windowIdx = Math.max(
                0,
                SHUFFLE_WINDOW_OPTIONS.findIndex((o) => o.weeks === tier.withinWeeks),
              );

              return (
                <View
                  key={tier.id}
                  layout={{ padding: 12, gap: 10 }}
                  style={{
                    background: theme.surfaceContainerHigh,
                    cornerRadius: 18,
                  }}
                >
                  <View
                    layout={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                    }}
                  >
                    <View layout={{ flex: 1, gap: 2 }}>
                      <Text fontSize={14} fontWeight="semibold" color={theme.primary}>
                        {`Tier ${idx + 1}`}
                      </Text>
                      <Text fontSize={12} color={theme.muted} numberOfLines={2}>
                        {describeShuffleTier(tier)}
                      </Text>
                    </View>
                    <View layout={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
                      <M3Button
                        variant="icon"
                        icon="keyboard_arrow_up"
                        iconSize={20}
                        enabled={idx > 0}
                        contentDescription={`Move tier ${idx + 1} up`}
                        layout={{ width: 40, height: 40, minHeight: 40 }}
                        onPress={() => {
                          setTiers(moveTierRule(shuffleTiers, idx, -1));
                        }}
                      />
                      <M3Button
                        variant="icon"
                        icon="keyboard_arrow_down"
                        iconSize={20}
                        enabled={idx < shuffleTiers.length - 1}
                        contentDescription={`Move tier ${idx + 1} down`}
                        layout={{ width: 40, height: 40, minHeight: 40 }}
                        onPress={() => {
                          setTiers(moveTierRule(shuffleTiers, idx, 1));
                        }}
                      />
                      <M3Button
                        variant="icon"
                        icon="delete_outline"
                        iconSize={20}
                        enabled={shuffleTiers.length > 1}
                        contentDescription={`Remove tier ${idx + 1}`}
                        layout={{ width: 40, height: 40, minHeight: 40 }}
                        onPress={() => {
                          setTiers(removeTierRule(shuffleTiers, idx));
                        }}
                      />
                    </View>
                  </View>

                  <View layout={{ gap: 6 }}>
                    <Text fontSize={12} fontWeight="medium" color={theme.muted}>
                      Source
                    </Text>
                    <M3ButtonGroup
                      items={SHUFFLE_SOURCE_OPTIONS.map((o) => ({
                        label: o.label,
                        contentDescription: `Tier ${idx + 1} source: ${o.label}`,
                      }))}
                      selectedIndex={sourceIdx}
                      onSelect={(pickedIdx) => {
                        const picked = SHUFFLE_SOURCE_OPTIONS[pickedIdx];
                        if (picked) {
                          setTiers(updateTierRule(shuffleTiers, idx, { source: picked.source }));
                        }
                      }}
                    />
                  </View>

                  <View layout={{ gap: 6 }}>
                    <Text fontSize={12} fontWeight="medium" color={theme.muted}>
                      Order
                    </Text>
                    <M3ButtonGroup
                      items={SHUFFLE_ORDER_OPTIONS.map((o) => ({
                        label: o.label,
                        contentDescription: `Tier ${idx + 1} order: ${o.label}`,
                      }))}
                      selectedIndex={orderIdx}
                      onSelect={(pickedIdx) => {
                        const picked = SHUFFLE_ORDER_OPTIONS[pickedIdx];
                        if (picked) {
                          setTiers(updateTierRule(shuffleTiers, idx, { order: picked.order }));
                        }
                      }}
                    />
                  </View>

                  {tier.source === "favorites" ? (
                    <View layout={{ gap: 6 }}>
                      <Text fontSize={12} fontWeight="medium" color={theme.muted}>
                        ISO week window
                      </Text>
                      <M3ButtonGroup
                        items={SHUFFLE_WINDOW_OPTIONS.map((o) => ({
                          label: o.shortLabel,
                          contentDescription: `Tier ${idx + 1} window: ${o.label}`,
                        }))}
                        selectedIndex={windowIdx}
                        scrollable={false}
                        onSelect={(pickedIdx) => {
                          const picked = SHUFFLE_WINDOW_OPTIONS[pickedIdx];
                          if (picked) {
                            setTiers(
                              updateTierRule(shuffleTiers, idx, {
                                withinWeeks: picked.weeks,
                              }),
                            );
                          }
                        }}
                      />
                    </View>
                  ) : null}
                </View>
              );
            })}

            <View layout={{ flexDirection: "row", gap: 10 }}>
              <M3Button
                variant="tonal"
                label="Add tier"
                icon="add"
                contentDescription="Add shuffle tier"
                onPress={() => {
                  setTiers(appendTierRule(shuffleTiers));
                }}
                layout={{ flex: 1 }}
              />
              <M3Button
                variant="outlined"
                label="Reset defaults"
                contentDescription="Reset shuffle tiers to defaults"
                onPress={() => {
                  setTiers(DEFAULT_SHUFFLE_TIERS);
                }}
                layout={{ flex: 1 }}
              />
            </View>
          </View>
        ) : null}
      </View>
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

function PlaybackMlSettingsSection() {
  const theme = useTheme();
  const store = getGraceStore();
  const mlSettings = useSyncExternalStore(store.subscribe, () => store.getSnapshot().mlSettings);
  const telemetryRevision = useSyncExternalStore(
    store.subscribe,
    () => store.getSnapshot().telemetryRevision,
  );
  const [syncing, setSyncing] = useState(false);
  const mlStatus = telemetryRevision >= 0 ? store.getMlStatus() : null;
  const privacyIdx = Math.max(
    0,
    FEDERATED_PRIVACY_OPTIONS.findIndex((o) => o.mode === mlSettings.federatedPrivacyMode),
  );

  return (
    <GroupedSection title="Playback Intelligence (On-Device ML)">
      <GroupedRow
        icon="shuffle"
        title="Smart shuffle (ML)"
        subtitle="Uses on-device shuffle ranker and skip predictor (long-press Shuffle bypasses once)"
        onPress={() => {
          triggerHaptic("selection");
          store.setMlSettings({ smartShuffle: !mlSettings.smartShuffle });
        }}
        accessory={
          <M3Switch
            checked={mlSettings.smartShuffle}
            contentDescription="Smart shuffle"
            onCheckedChange={(enabled) => {
              triggerHaptic("selection");
              store.setMlSettings({ smartShuffle: enabled });
            }}
          />
        }
      />
      <GroupedRow
        icon="auto_awesome"
        title="Context suggestions (ML)"
        subtitle="Suggests songs for right now and reranks sonic radio offline"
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
        subtitle={`Skip auto-queued tracks predicted above ${Math.round(mlSettings.autoSkipThreshold * 100)}% skip chance (never manual picks)`}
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
      <View layout={{ padding: 16, gap: 12 }}>
        <View layout={{ gap: 4 }}>
          <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
            Federated learning privacy
          </Text>
          <Text fontSize={13} color={theme.muted}>
            Models train 100% offline inside the app. Raw listening logs never leave this device;
            federated mode shares only clipped, differentially-private weight deltas.
          </Text>
          {mlStatus ? (
            <Text fontSize={12} color={theme.tertiaryText}>
              {`${mlStatus.localEventCount} local samples · Federated round ${mlStatus.federatedRound}${
                mlStatus.pendingFederatedSamples > 0
                  ? ` · ${mlStatus.pendingFederatedSamples} pending`
                  : ""
              }`}
            </Text>
          ) : null}
        </View>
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
        <View layout={{ flexDirection: "row", gap: 8 }}>
          <M3Button
            variant="tonal"
            icon="sync"
            label={syncing ? "Syncing..." : "Sync federated"}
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
    </GroupedSection>
  );
}
