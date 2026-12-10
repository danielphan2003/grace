import type { GraceThemeTokens } from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import { Pause, Play, SkipForward } from "lucide-react-native";
import { Pressable, Text, View } from "react-native";

import { CoverArt } from "./CoverArt.tsx";

export interface MiniPlayerProps {
  readonly track: Track | null;
  readonly serverUrl: string;
  readonly authToken: string;
  readonly tokens: GraceThemeTokens;
  readonly isPlaying: boolean;
  readonly positionMs: number;
  readonly durationMs: number;
  readonly bottomInset: number;
  readonly canNext: boolean;
  readonly onOpenNowPlaying: () => void;
  readonly onTogglePlay: () => void;
  readonly onNext: () => void;
}

export function MiniPlayer({
  track,
  serverUrl,
  authToken,
  tokens,
  isPlaying,
  positionMs,
  durationMs,
  bottomInset,
  canNext,
  onOpenNowPlaying,
  onTogglePlay,
  onNext,
}: MiniPlayerProps) {
  const progressPct =
    durationMs > 0 ? Math.min(100, Math.max(0, (positionMs / durationMs) * 100)) : 0;

  return (
    <View
      style={{
        paddingBottom: Math.max(bottomInset, 8),
        borderTopColor: tokens.border,
        borderTopWidth: 1,
      }}
      className="relative shrink-0 overflow-hidden bg-deck"
    >
      {/* Full-bleed Symfonium tonal progress wash */}
      <View
        pointerEvents="none"
        style={{
          position: "absolute",
          top: 0,
          bottom: 0,
          left: 0,
          width: `${progressPct}%`,
          backgroundColor: tokens.accentSoft,
        }}
      />

      {/* Crisp 2px accent progress rail along the top edge */}
      <View
        pointerEvents="none"
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          height: 2,
          width: `${progressPct}%`,
          backgroundColor: tokens.accent,
        }}
      />

      <View className="h-[64px] flex-row items-center px-3" style={{ gap: 4 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            track !== null ? `Open now playing for ${track.title}` : "Now playing"
          }
          disabled={track === null}
          onPress={onOpenNowPlaying}
          className="min-h-[48px] flex-1 flex-row items-center active:opacity-80"
          style={{ gap: 12, opacity: track === null ? 0.6 : 1 }}
        >
          <View
            style={{ borderColor: tokens.border, borderWidth: 1 }}
            className="h-11 w-11 shrink-0 overflow-hidden rounded-lg bg-surface"
          >
            <CoverArt
              serverUrl={serverUrl}
              authToken={authToken}
              coverHash={track?.coverHash}
              seedText={track?.album ?? track?.title ?? "Grace"}
              size={44}
              monogramClassName="text-base"
            />
          </View>

          <View className="min-w-0 flex-1">
            <Text numberOfLines={1} className="text-[14px] font-semibold tracking-tight text-ink">
              {track?.title ?? "Nothing playing"}
            </Text>
            <Text numberOfLines={1} className="mt-0.5 text-xs text-ink-secondary">
              {track?.artist ?? "Choose a song to play"}
            </Text>
          </View>
        </Pressable>

        <View className="flex-row items-center">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={isPlaying ? "Pause" : "Play"}
            onPress={onTogglePlay}
            className="h-11 w-11 items-center justify-center rounded-full active:bg-hover"
          >
            {isPlaying ? (
              <Pause size={21} color={tokens.ink} fill={tokens.ink} />
            ) : (
              <Play size={21} color={tokens.ink} fill={tokens.ink} />
            )}
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Next track"
            disabled={!canNext}
            onPress={onNext}
            style={{ opacity: canNext ? 1 : 0.35 }}
            className="h-11 w-11 items-center justify-center rounded-full active:bg-hover"
          >
            <SkipForward size={20} color={tokens.inkSecondary} strokeWidth={1.9} />
          </Pressable>
        </View>
      </View>
    </View>
  );
}
