import type { LyricsBackgroundStyle } from "@grace/client-runtime";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";
import { getGraceStore, useGraceState } from "../../state/graceStore.ts";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3ButtonGroup } from "../../ui/M3ButtonGroup.tsx";
import { M3Switch } from "../../ui/M3Switch.tsx";
import { colorWithAlpha } from "../../ui/materialYou.logic.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { triggerHaptic } from "../../ui/uikit.ts";

const BACKGROUND_OPTIONS: ReadonlyArray<{
  readonly style: LyricsBackgroundStyle;
  readonly label: string;
}> = [
  { style: "blur", label: "Blur" },
  { style: "default", label: "Default" },
  { style: "solid", label: "Solid" },
];

const ALIGNMENT_OPTIONS = [
  { center: false, label: "Left" },
  { center: true, label: "Center" },
] as const;

function formatOffsetLabel(offsetMs: number): string {
  if (offsetMs > 0) return `+${offsetMs} ms`;
  return `${offsetMs} ms`;
}

function SwitchRow(props: {
  readonly label: string;
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => void;
}) {
  const theme = useTheme();
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        minHeight: 48,
        gap: 12,
      }}
    >
      <Pressable
        onPress={() => {
          triggerHaptic("selection");
          props.onChange(!props.checked);
        }}
        layout={{ flex: 1, minHeight: 44, justifyContent: "center" }}
      >
        <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
          {props.label}
        </Text>
      </Pressable>
      <M3Switch
        checked={props.checked}
        contentDescription={props.label}
        onCheckedChange={(checked) => {
          triggerHaptic("selection");
          props.onChange(checked);
        }}
      />
    </View>
  );
}

export function LyricSettingsPanel(props: {
  readonly onClose: () => void;
  readonly bottomInset: number;
}) {
  const store = getGraceStore();
  const state = useGraceState();
  const theme = useTheme();
  const prefs = state.lyricsPrefs;
  const fontSizePx = Math.max(16, Math.min(34, Math.round(prefs.fontSizePx || 26)));
  const offsetMs = state.lyricsOffsetMs;

  const backgroundIdx = Math.max(
    0,
    BACKGROUND_OPTIONS.findIndex((opt) => opt.style === prefs.backgroundStyle),
  );
  const alignmentIdx = prefs.centerText ? 1 : 0;

  return (
    <View
      layout={{
        flex: 1,
        overflow: "hidden",
        borderWidth: 1,
      }}
      style={{
        background: theme.surfaceContainer,
        cornerRadius: 24,
        maskedCorners: ["topLeft", "topRight"],
        borderColor: colorWithAlpha(theme.outlineVariant, theme.dark ? 0.5 : 0.65),
      }}
    >
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingLeft: 20,
          paddingRight: 8,
          paddingTop: 8,
          paddingBottom: 4,
          minHeight: 52,
        }}
      >
        <Text fontSize={17} fontWeight="bold" color={theme.foreground}>
          Lyrics settings
        </Text>
        <M3Button
          variant="icon"
          icon="close"
          contentDescription="Close lyrics settings"
          onPress={() => {
            triggerHaptic("selection");
            props.onClose();
          }}
        />
      </View>

      <View layout={{ height: 1, marginHorizontal: 16 }} style={{ background: theme.separator }} />

      <ScrollView layout={{ flex: 1 }} showsVerticalScrollIndicator={false}>
        <ScrollViewContent
          layout={{
            paddingHorizontal: 20,
            paddingTop: 12,
            paddingBottom: props.bottomInset + 8,
            gap: 12,
          }}
        >
          <View layout={{ gap: 6 }}>
            <Text fontSize={13} fontWeight="medium" color={theme.muted}>
              Background
            </Text>
            <M3ButtonGroup
              items={BACKGROUND_OPTIONS.map((opt) => ({
                label: opt.label,
                contentDescription: `Lyrics background: ${opt.label}`,
              }))}
              selectedIndex={backgroundIdx}
              onSelect={(idx) => {
                const picked = BACKGROUND_OPTIONS[idx];
                if (picked) {
                  triggerHaptic("selection");
                  store.updateLyricsPrefs({ backgroundStyle: picked.style });
                }
              }}
            />
          </View>

          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              minHeight: 48,
              gap: 10,
            }}
          >
            <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
              Text size
            </Text>
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <M3Button
                variant="iconTonal"
                icon="remove"
                enabled={fontSizePx > 16}
                contentDescription="Decrease lyrics text size"
                layout={{ width: 42, height: 42, minHeight: 42 }}
                onPress={() => {
                  triggerHaptic("selection");
                  store.updateLyricsPrefs({ fontSizePx: Math.max(16, fontSizePx - 2) });
                }}
              />
              <Text
                fontSize={14}
                fontWeight="bold"
                color={theme.foreground}
                textAlign="center"
                layout={{ minWidth: 50 }}
              >
                {`${fontSizePx}px`}
              </Text>
              <M3Button
                variant="iconTonal"
                icon="add"
                enabled={fontSizePx < 34}
                contentDescription="Increase lyrics text size"
                layout={{ width: 42, height: 42, minHeight: 42 }}
                onPress={() => {
                  triggerHaptic("selection");
                  store.updateLyricsPrefs({ fontSizePx: Math.min(34, fontSizePx + 2) });
                }}
              />
            </View>
          </View>

          <View layout={{ gap: 6 }}>
            <Text fontSize={13} fontWeight="medium" color={theme.muted}>
              Alignment
            </Text>
            <M3ButtonGroup
              items={ALIGNMENT_OPTIONS.map((opt) => ({
                label: opt.label,
                contentDescription: `Lyrics alignment: ${opt.label}`,
              }))}
              selectedIndex={alignmentIdx}
              onSelect={(idx) => {
                const picked = ALIGNMENT_OPTIONS[idx];
                if (picked) {
                  triggerHaptic("selection");
                  store.updateLyricsPrefs({ centerText: picked.center });
                }
              }}
            />
          </View>

          <View layout={{ gap: 2 }}>
            <SwitchRow
              label="Syllable motion"
              checked={prefs.syllableSync}
              onChange={(checked) => store.updateLyricsPrefs({ syllableSync: checked })}
            />
            <SwitchRow
              label="Reduced motion"
              checked={prefs.reducedMotion}
              onChange={(checked) => store.updateLyricsPrefs({ reducedMotion: checked })}
            />
            <SwitchRow
              label="Background voices"
              checked={prefs.showBackgroundVoices}
              onChange={(checked) => store.updateLyricsPrefs({ showBackgroundVoices: checked })}
            />
            <SwitchRow
              label="Translation"
              checked={prefs.showTranslation}
              onChange={(checked) => store.updateLyricsPrefs({ showTranslation: checked })}
            />
            <SwitchRow
              label="Romanization"
              checked={prefs.showRomanization}
              onChange={(checked) => store.updateLyricsPrefs({ showRomanization: checked })}
            />
          </View>

          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              minHeight: 48,
              gap: 10,
            }}
          >
            <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
              Timing offset
            </Text>
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <M3Button
                variant="tonal"
                label="-100ms"
                enabled={offsetMs > -10_000}
                contentDescription="Shift lyrics 100 ms earlier"
                layout={{ minHeight: 40, paddingHorizontal: 10 }}
                onPress={() => {
                  triggerHaptic("selection");
                  store.setLyricsOffsetMs(Math.max(-10_000, offsetMs - 100));
                }}
              />
              <Pressable
                disabled={offsetMs === 0}
                onPress={() => {
                  triggerHaptic("selection");
                  store.setLyricsOffsetMs(0);
                }}
                layout={{
                  minWidth: 66,
                  minHeight: 40,
                  paddingHorizontal: 6,
                  alignItems: "center",
                  justifyContent: "center",
                }}
                style={{ cornerRadius: 10 }}
              >
                <Text fontSize={14} fontWeight="bold" color={theme.foreground} textAlign="center">
                  {formatOffsetLabel(offsetMs)}
                </Text>
              </Pressable>
              <M3Button
                variant="tonal"
                label="+100ms"
                enabled={offsetMs < 10_000}
                contentDescription="Shift lyrics 100 ms later"
                layout={{ minHeight: 40, paddingHorizontal: 10 }}
                onPress={() => {
                  triggerHaptic("selection");
                  store.setLyricsOffsetMs(Math.min(10_000, offsetMs + 100));
                }}
              />
            </View>
          </View>
        </ScrollViewContent>
      </ScrollView>
    </View>
  );
}
