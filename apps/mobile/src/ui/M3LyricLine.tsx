import { useMemo } from "react";
import type { LyricWord } from "@grace/contracts";
import { M3LyricLineView } from "app-graceuikit";
import {
  registerView,
  type SharedViewProps,
  type ViewProps,
  viewPropsSetters,
} from "nitro-ui-renderer";

export type LyricLineAlignment = "start" | "center" | "end";

interface CompactLyricPart {
  readonly t: string;
  readonly s: number;
  readonly e: number;
}

interface CompactLyricWord {
  readonly t: string;
  readonly s: number;
  readonly e: number;
  readonly sp?: boolean;
  readonly p?: ReadonlyArray<CompactLyricPart>;
}

interface NativeM3LyricLineProps extends SharedViewProps {
  readonly text: string;
  readonly wordsJson: string;
  readonly active: boolean;
  readonly playing: boolean;
  readonly positionMs: number;
  readonly syllableSync: boolean;
  readonly reducedMotion: boolean;
  readonly fontSizeSp: number;
  readonly alignment: string;
  readonly backgroundVoice: boolean;
  readonly activeColor: string;
  readonly inactiveColor: string;
  readonly accentColor: string;
  readonly onWordTap?: (startMs: number) => void;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    M3LyricLineView: { view: M3LyricLineView; props: NativeM3LyricLineProps };
  }
}

const NativeM3LyricLine = registerView("M3LyricLineView", () => new M3LyricLineView(), {
  ...viewPropsSetters,
  text: (view, text) => {
    view.text = text;
  },
  wordsJson: (view, wordsJson) => {
    view.wordsJson = wordsJson;
  },
  active: (view, active) => {
    view.active = active;
  },
  playing: (view, playing) => {
    view.playing = playing;
  },
  positionMs: (view, positionMs) => {
    view.positionMs = positionMs;
  },
  syllableSync: (view, syllableSync) => {
    view.syllableSync = syllableSync;
  },
  reducedMotion: (view, reducedMotion) => {
    view.reducedMotion = reducedMotion;
  },
  fontSizeSp: (view, fontSizeSp) => {
    view.fontSizeSp = fontSizeSp;
  },
  alignment: (view, alignment) => {
    view.alignment = alignment;
  },
  backgroundVoice: (view, backgroundVoice) => {
    view.backgroundVoice = backgroundVoice;
  },
  activeColor: (view, activeColor) => {
    view.activeColor = activeColor;
  },
  inactiveColor: (view, inactiveColor) => {
    view.inactiveColor = inactiveColor;
  },
  accentColor: (view, accentColor) => {
    view.accentColor = accentColor;
  },
  onWordTap: (view, onWordTap) => {
    view.setOnWordTap(onWordTap);
  },
});

/**
 * Native 60fps Canvas karaoke lyric line with word/syllable gradient wipe,
 * active-word vertical lift, Choreographer playhead interpolation, and word tap hit-testing.
 */
export function M3LyricLine(props: {
  readonly words: ReadonlyArray<LyricWord>;
  readonly text: string;
  readonly active: boolean;
  readonly playing: boolean;
  readonly positionMs: number;
  readonly syllableSync?: boolean;
  readonly reducedMotion?: boolean;
  readonly fontSizeSp?: number;
  readonly alignment?: LyricLineAlignment;
  readonly backgroundVoice?: boolean;
  readonly activeColor: string;
  readonly inactiveColor: string;
  readonly accentColor?: string;
  readonly onWordTap?: (startMs: number) => void;
  readonly layout?: ViewProps["layout"];
}) {
  const wordsJson = useMemo(() => {
    if (props.words.length === 0) return "";
    const compact: Array<CompactLyricWord> = props.words.map((word) => {
      const parts =
        word.parts && word.parts.length > 0
          ? word.parts.map((part) => ({
              t: part.text,
              s: part.startMs,
              e: part.endMs,
            }))
          : undefined;
      return {
        t: word.text,
        s: word.startMs,
        e: word.endMs,
        ...(word.spaceBefore !== undefined ? { sp: word.spaceBefore } : {}),
        ...(parts !== undefined ? { p: parts } : {}),
      };
    });
    return JSON.stringify(compact);
  }, [props.words]);

  return (
    <NativeM3LyricLine
      text={props.text}
      wordsJson={wordsJson}
      active={props.active}
      playing={props.playing}
      positionMs={props.positionMs}
      syllableSync={props.syllableSync ?? true}
      reducedMotion={props.reducedMotion ?? false}
      fontSizeSp={props.fontSizeSp ?? 24}
      alignment={props.alignment ?? "start"}
      backgroundVoice={props.backgroundVoice ?? false}
      activeColor={props.activeColor}
      inactiveColor={props.inactiveColor}
      accentColor={props.accentColor ?? props.activeColor}
      onWordTap={props.onWordTap}
      layout={{
        width: "100%",
        ...props.layout,
      }}
    />
  );
}
