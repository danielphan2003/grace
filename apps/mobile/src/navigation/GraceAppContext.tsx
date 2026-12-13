import type { GraceResolvedAppearance, GraceThemeTokens } from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import { createContext, use, type ReactNode } from "react";
import type { EdgeInsets } from "react-native-safe-area-context";

import type { AlbumSummary, ArtistSummary } from "../lib/library.ts";
import type { MobileGraceController, MobileGraceState } from "../runtime/MobileGraceStore.ts";

export interface GraceAppContextValue {
  readonly controller: MobileGraceController;
  readonly state: MobileGraceState;
  readonly tokens: GraceThemeTokens;
  readonly resolvedAppearance: GraceResolvedAppearance;
  readonly insets: EdgeInsets;
  readonly miniPlayerInset: number;
  readonly albums: ReadonlyArray<AlbumSummary>;
  readonly artists: ReadonlyArray<ArtistSummary>;
  readonly albumMap: ReadonlyMap<string, AlbumSummary>;
  readonly artistMap: ReadonlyMap<string, ArtistSummary>;
  readonly favoriteTracks: ReadonlyArray<Track>;
  readonly offlineTracks: ReadonlyArray<Track>;
  readonly recentTracks: ReadonlyArray<Track>;
  readonly openAutheliaSignIn: () => Promise<void>;
  readonly openTrackActions: (
    track: Track,
    options?: { readonly fromNowPlaying?: boolean },
  ) => void;
  readonly openQueue: () => void;
  readonly openDsp: () => void;
  readonly openSleepTimer: () => void;
  readonly openSpeedSheet: () => void;
  readonly openLyricsOffset: () => void;
}

const GraceAppContext = createContext<GraceAppContextValue | null>(null);

export function GraceAppProvider({
  value,
  children,
}: {
  readonly value: GraceAppContextValue;
  readonly children: ReactNode;
}) {
  return <GraceAppContext value={value}>{children}</GraceAppContext>;
}

export function useGraceApp(): GraceAppContextValue {
  const ctx = use(GraceAppContext);
  if (ctx === null) {
    throw new Error("useGraceApp must be used inside GraceAppProvider");
  }
  return ctx;
}
