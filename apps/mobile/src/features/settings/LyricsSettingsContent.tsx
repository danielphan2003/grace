import { useSyncExternalStore } from "react";
import {
  formatLyricsOffsetMs,
  LYRICS_OFFSET_MAX_MS,
  LYRICS_OFFSET_MIN_MS,
  LYRICS_OFFSET_STEP_MS,
  type LyricsDisplayPrefs,
} from "@grace/client-runtime";
import { Text, View } from "nitro-ui-renderer";
import { getGraceStore } from "../../state/graceStore.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3ButtonGroup } from "../../ui/M3ButtonGroup.tsx";
import { M3Switch } from "../../ui/M3Switch.tsx";
import { useTheme } from "../../ui/theme.ts";
import { triggerHaptic } from "../../ui/uikit.ts";
import {
  LYRICS_ALIGNMENT_OPTIONS,
  LYRICS_SIZE_OPTIONS,
  lyricsSizeIndex,
} from "./settings.logic.ts";

const LYRIC_SWITCHES = [
  {
    key: "syllableSync",
    title: "Word-by-word syllables",
    subtitle: "Highlight syllables as they are sung",
  },
  { key: "showTranslation", title: "Translation" },
  { key: "showRomanization", title: "Romanization" },
  { key: "showBackgroundVoices", title: "Background vocals" },
] as const;

export function LyricsSettingsContent(props: {
  readonly compact?: boolean;
  readonly onRefetchLyrics?: () => void;
}): React.JSX.Element {
  const theme = useTheme();
  const store = getGraceStore();
  const lyricsPrefs = useSyncExternalStore(store.subscribe, () => store.getSnapshot().lyricsPrefs);
  const lyricsOffsetMs = useSyncExternalStore(
    store.subscribe,
    () => store.getSnapshot().lyricsOffsetMs,
  );
  const update = (patch: Partial<LyricsDisplayPrefs>) => {
    triggerHaptic("selection");
    store.updateLyricsPrefs(patch);
  };
  const setOffset = (nextMs: number) => {
    triggerHaptic("selection");
    store.setLyricsOffsetMs(nextMs);
  };
  const compact = props.compact === true;
  return (
    <View layout={{ gap: compact ? 10 : 24 }}>
      <GroupedSection title={compact ? undefined : "Display"}>
        {LYRIC_SWITCHES.map((option) => {
          const checked = lyricsPrefs[option.key];
          const change = (next: boolean) => update({ [option.key]: next });
          return (
            <GroupedRow
              key={option.key}
              title={option.title}
              subtitle={"subtitle" in option ? option.subtitle : undefined}
              onPress={() => change(!checked)}
              accessory={
                <M3Switch
                  checked={checked}
                  contentDescription={option.title}
                  onCheckedChange={change}
                />
              }
            />
          );
        })}
      </GroupedSection>
      <GroupedSection title={compact ? undefined : "Typography"}>
        <View layout={{ padding: compact ? 12 : 16, gap: compact ? 8 : 16 }}>
          <View layout={{ gap: 6 }}>
            <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
              Text size
            </Text>
            <M3ButtonGroup
              items={LYRICS_SIZE_OPTIONS.map(({ label }) => ({
                label,
                contentDescription: `Text size: ${label}`,
              }))}
              selectedIndex={lyricsSizeIndex(lyricsPrefs.fontSizePx)}
              onSelect={(index) => {
                const option = LYRICS_SIZE_OPTIONS[index];
                if (option) update({ fontSizePx: option.px });
              }}
            />
          </View>
          <View layout={{ gap: 6 }}>
            <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
              Alignment
            </Text>
            <M3ButtonGroup
              items={LYRICS_ALIGNMENT_OPTIONS.map(({ label }) => ({
                label,
                contentDescription: `Alignment: ${label}`,
              }))}
              selectedIndex={lyricsPrefs.centerText ? 1 : 0}
              onSelect={(index) => {
                const option = LYRICS_ALIGNMENT_OPTIONS[index];
                if (option) update({ centerText: option.center });
              }}
            />
          </View>
        </View>
      </GroupedSection>
      <GroupedSection title={compact ? undefined : "Timing"}>
        <View layout={{ padding: compact ? 12 : 16, gap: compact ? 8 : 10 }}>
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
              Timing offset
            </Text>
            <Text fontSize={13} color={theme.muted}>
              {formatLyricsOffsetMs(lyricsOffsetMs)}
            </Text>
          </View>
          {compact ? null : (
            <Text fontSize={13} color={theme.muted}>
              Shift synced lyrics in 100 ms steps.
            </Text>
          )}
          <View layout={{ flexDirection: "row", gap: 8 }}>
            <M3Button
              variant="tonal"
              label="-100 ms"
              enabled={lyricsOffsetMs > LYRICS_OFFSET_MIN_MS}
              contentDescription="Shift lyrics earlier 100 ms"
              layout={{ flex: 1 }}
              onPress={() => setOffset(lyricsOffsetMs - LYRICS_OFFSET_STEP_MS)}
            />
            <M3Button
              variant={lyricsOffsetMs === 0 ? "outlined" : "tonal"}
              label="Reset"
              enabled={lyricsOffsetMs !== 0}
              contentDescription={`Reset lyrics timing offset, currently ${formatLyricsOffsetMs(lyricsOffsetMs)}`}
              layout={{ flex: 1 }}
              onPress={() => setOffset(0)}
            />
            <M3Button
              variant="tonal"
              label="+100 ms"
              enabled={lyricsOffsetMs < LYRICS_OFFSET_MAX_MS}
              contentDescription="Shift lyrics later 100 ms"
              layout={{ flex: 1 }}
              onPress={() => setOffset(lyricsOffsetMs + LYRICS_OFFSET_STEP_MS)}
            />
          </View>
        </View>
      </GroupedSection>
      {props.onRefetchLyrics ? (
        <GroupedSection>
          <GroupedRow
            icon="refresh"
            title="Refetch lyrics"
            chevron
            onPress={() => {
              triggerHaptic("selection");
              props.onRefetchLyrics?.();
            }}
          />
        </GroupedSection>
      ) : null}
    </View>
  );
}
