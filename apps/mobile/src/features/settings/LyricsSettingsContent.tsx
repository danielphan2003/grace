import { useSyncExternalStore } from "react";
import type { LyricsDisplayPrefs } from "@grace/client-runtime";
import { Text, View } from "nitro-ui-renderer";
import { getGraceStore } from "../../state/graceStore.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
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
    subtitle: "Highlight each syllable as it is sung",
  },
  { key: "showTranslation", title: "Translation" },
  { key: "showRomanization", title: "Romanization" },
  { key: "showBackgroundVoices", title: "Background vocals" },
] as const;

export function LyricsSettingsContent(props: { readonly compact?: boolean }): React.JSX.Element {
  const theme = useTheme();
  const store = getGraceStore();
  const lyricsPrefs = useSyncExternalStore(store.subscribe, () => store.getSnapshot().lyricsPrefs);
  const update = (patch: Partial<LyricsDisplayPrefs>) => {
    triggerHaptic("selection");
    store.updateLyricsPrefs(patch);
  };
  const compact = props.compact === true;
  return (
    <View layout={{ gap: compact ? 10 : 24 }}>
      <GroupedSection title={compact ? undefined : "Lyrics display"}>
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
    </View>
  );
}
