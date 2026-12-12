import type { Track, TrackId } from "@grace/contracts";
import { type CSSProperties, useEffect, useState, useSyncExternalStore } from "react";

import { gracePlayerStore } from "./audio/GracePlayerStore.ts";
import { collectAlbums } from "./components/AlbumCard.tsx";
import { CommandPalette } from "./components/CommandPalette.tsx";
import { Destinations, type Route } from "./components/Destinations.tsx";
import { FullScreenLyrics } from "./components/FullScreenLyrics.tsx";
import { NowPlayingView } from "./components/NowPlayingView.tsx";
import { PlayerBar } from "./components/PlayerBar.tsx";
import { SettingsDialog, type SettingsTab } from "./components/SettingsDialog.tsx";
import {
  AudioDspSheet,
  QueueSheet,
  SleepTimerSheet,
  TrackActionSheet,
} from "./components/Sheets.tsx";
import {
  DEFAULT_COVER_PALETTE,
  type DynamicCoverPalette,
  extractCoverPalette,
} from "./lib/coverTint.ts";

export function App() {
  const state = useSyncExternalStore(gracePlayerStore.subscribe, gracePlayerStore.getSnapshot);
  const [route, setRoute] = useState<Route>({ page: "Listen" });
  const [selection, select] = useState<ReadonlySet<TrackId> | null>(null);
  const navigate = (next: Route) => {
    select(null);
    setRoute(next);
  };
  const [paletteOpen, setPaletteOpen] = useState(false);

  const [showPlayer, setNowPlayingOpen] = useState(false);
  const [inlineLyricsOpen, setInlineLyricsOpen] = useState(false);
  const [showLyrics, setFullLyricsOpen] = useState(false);
  const [queueOpen, setQueueOpen] = useState(false);
  const [audioDspOpen, setAudioDspOpen] = useState(false);
  const [sleepTimerOpen, setSleepTimerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("general");
  const [actionTrack, setActionTrack] = useState<Track | null>(null);

  const [paletteByCover, setPaletteByCover] = useState<{
    readonly hash: string;
    readonly palette: DynamicCoverPalette;
  } | null>(null);

  const openSettingsAt = (tab: SettingsTab = "general") => {
    setSettingsTab(tab);
    setSettingsOpen(true);
  };

  const currentTrack = state.currentTrack;
  const nowPlayingOpen = showPlayer && currentTrack !== null;
  const fullLyricsOpen = showLyrics && currentTrack !== null;
  const activePalette =
    currentTrack?.coverHash !== undefined && paletteByCover?.hash === currentTrack.coverHash
      ? paletteByCover.palette
      : DEFAULT_COVER_PALETTE;

  const handleCoverImageLoad = (image: HTMLImageElement) => {
    const hash = currentTrack?.coverHash;
    if (hash === undefined) return;
    if (paletteByCover?.hash === hash) return;
    setPaletteByCover({ hash, palette: extractCoverPalette(image) });
  };

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- attaches and cleans up global window keyboard shortcuts while mounted
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const isEditable =
        target !== null &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);

      if (
        ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") ||
        (event.key === "/" && !isEditable)
      ) {
        event.preventDefault();
        setFullLyricsOpen(false);
        setNowPlayingOpen(false);
        setSettingsOpen(false);
        setPaletteOpen((prev) => !prev);
        return;
      }

      if ((event.metaKey || event.ctrlKey) && event.key === ",") {
        event.preventDefault();
        setFullLyricsOpen(false);
        setNowPlayingOpen(false);
        setPaletteOpen(false);
        setSettingsOpen((prev) => !prev);
        return;
      }

      if (event.key === "Escape") {
        if (queueOpen || audioDspOpen || sleepTimerOpen || actionTrack) return;
        if (paletteOpen) setPaletteOpen(false);
        else if (settingsOpen) setSettingsOpen(false);
        else if (fullLyricsOpen) setFullLyricsOpen(false);
        else if (nowPlayingOpen) setNowPlayingOpen(false);
        return;
      }

      if (event.key === " " && !isEditable && target?.tagName !== "BUTTON") {
        event.preventDefault();
        gracePlayerStore.togglePlay();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    fullLyricsOpen,
    nowPlayingOpen,
    paletteOpen,
    settingsOpen,
    queueOpen,
    audioDspOpen,
    sleepTimerOpen,
    actionTrack,
  ]);

  const baseTracks = state.tracks;

  const albums = collectAlbums(baseTracks);
  const rootStyle = {
    "--grace-accent-rgb": activePalette.accentRgb,
    "--grace-backdrop-rgb": activePalette.backdropRgb,
  } as CSSProperties;

  return (
    <div
      style={rootStyle}
      className="flex h-dvh w-full flex-col overflow-hidden bg-canvas text-ink"
    >
      <div className="flex min-h-0 flex-1 flex-col" inert={nowPlayingOpen}>
        <Destinations
          route={route}
          navigate={navigate}
          state={state}
          albums={albums}
          actions={setActionTrack}
          selection={selection}
          select={select}
          search={() => setPaletteOpen(true)}
          settings={() => openSettingsAt()}
        />
      </div>
      {nowPlayingOpen && (
        <NowPlayingView
          state={state}
          open={nowPlayingOpen}
          inlineLyricsOpen={inlineLyricsOpen}
          onToggleInlineLyrics={() => setInlineLyricsOpen((prev) => !prev)}
          onOpenFullLyrics={() => setFullLyricsOpen(true)}
          onOpenQueue={() => setQueueOpen(true)}
          onOpenAudioDsp={() => setAudioDspOpen(true)}
          onSetPlaybackRate={(rate) => gracePlayerStore.setPlaybackRate(rate)}
          onOpenSleepTimer={() => setSleepTimerOpen(true)}
          onOpenMoreActions={() => {
            if (currentTrack !== null) setActionTrack(currentTrack);
          }}
          onClose={() => setNowPlayingOpen(false)}
          onPlayPrevious={() => gracePlayerStore.playPrevious()}
          onTogglePlay={() => gracePlayerStore.togglePlay()}
          onAdvanceNext={() => gracePlayerStore.advanceNext()}
          onSeekTo={(ms) => gracePlayerStore.seekTo(ms)}
          onToggleShuffle={() => gracePlayerStore.toggleShuffle()}
          onCycleRepeat={() => gracePlayerStore.cycleRepeatMode()}
          onToggleFavorite={() => {
            if (currentTrack !== null) void gracePlayerStore.toggleFavorite(currentTrack.id);
          }}
          onCoverImageLoad={handleCoverImageLoad}
        />
      )}

      {fullLyricsOpen && (
        <FullScreenLyrics
          state={state}
          open={fullLyricsOpen}
          onClose={() => setFullLyricsOpen(false)}
          onSeekToMs={(ms) => gracePlayerStore.seekTo(ms)}
          onAdjustOffset={(delta) => gracePlayerStore.adjustLyricsOffset(delta)}
          onUpdatePrefs={(patch) => gracePlayerStore.updateLyricsPrefs(patch)}
        />
      )}

      <QueueSheet
        state={state}
        open={queueOpen}
        onClose={() => setQueueOpen(false)}
        onPlayQueueAt={(idx) => void gracePlayerStore.playQueueAt(idx)}
        onMoveItem={(from, to) => gracePlayerStore.moveQueueItem(from, to)}
        onRemoveItem={(idx) => gracePlayerStore.removeFromQueue(idx)}
        onClearQueue={() => {
          gracePlayerStore.clearQueue();
          setNowPlayingOpen(false);
          setFullLyricsOpen(false);
          setQueueOpen(false);
        }}
        onToggleShuffle={() => gracePlayerStore.toggleShuffle()}
        onCycleRepeat={() => gracePlayerStore.cycleRepeatMode()}
      />

      <AudioDspSheet
        state={state}
        open={audioDspOpen}
        onClose={() => setAudioDspOpen(false)}
        onSetReplayGainMode={(mode) => gracePlayerStore.setReplayGainMode(mode)}
        onSetPlaybackRate={(rate) => gracePlayerStore.setPlaybackRate(rate)}
      />

      <SleepTimerSheet
        state={state}
        open={sleepTimerOpen}
        onClose={() => setSleepTimerOpen(false)}
        onSetSleepTimer={(setting) => gracePlayerStore.setSleepTimer(setting)}
      />

      <TrackActionSheet
        track={actionTrack}
        isFavorite={actionTrack !== null && state.favoriteIds.has(actionTrack.id)}
        onClose={() => setActionTrack(null)}
        onPlayNext={(track) => gracePlayerStore.playNext(track)}
        onAddToQueue={(track) => gracePlayerStore.addToQueue(track)}
        onToggleFavorite={(track) => void gracePlayerStore.toggleFavorite(track.id)}
        onGoToAlbum={(album, artist) => {
          setNowPlayingOpen(false);
          navigate({ page: "Library", tab: "Albums", detail: JSON.stringify([album, artist]) });
        }}
        onGoToArtist={(artist) => {
          setNowPlayingOpen(false);
          navigate({ page: "Library", tab: "Artists", detail: artist });
        }}
        onOpenAudioDsp={() => setAudioDspOpen(true)}
        onOpenSleepTimer={() => setSleepTimerOpen(true)}
        onOpenFullLyrics={
          actionTrack !== null && actionTrack.id === currentTrack?.id
            ? () => setFullLyricsOpen(true)
            : undefined
        }
        onSelectMultiple={(track) => {
          setNowPlayingOpen(false);
          select(new Set([track.id]));
        }}
      />

      {paletteOpen && (
        <CommandPalette
          open={paletteOpen}
          state={state}
          albums={albums}
          onClose={() => setPaletteOpen(false)}
          onPlayTrack={(track) => {
            const idx = baseTracks.findIndex((t) => t.id === track.id);
            void gracePlayerStore.playFromList(baseTracks, idx >= 0 ? idx : 0, "Grace");
          }}
          onOpenAlbum={(albumKey) => {
            navigate({ page: "Library", tab: "Albums", detail: albumKey });
          }}
          onShuffleAll={() => gracePlayerStore.playShuffleAll()}
          onTogglePlay={() => gracePlayerStore.togglePlay()}
          onOpenQueue={() => setQueueOpen(true)}
          onOpenAudioDsp={() => openSettingsAt("audio")}
          onOpenSettings={() => openSettingsAt("general")}
          onTriggerScan={() => void gracePlayerStore.triggerScan()}
        />
      )}

      {settingsOpen && (
        <SettingsDialog
          open={settingsOpen}
          activeTab={settingsTab}
          state={state}
          onSelectTab={setSettingsTab}
          onClose={() => setSettingsOpen(false)}
          onTriggerScan={() => void gracePlayerStore.triggerScan()}
          onClearCache={() => void gracePlayerStore.clearOfflineCache()}
          onSetReplayGainMode={(mode) => gracePlayerStore.setReplayGainMode(mode)}
          onSetPlaybackRate={(rate) => gracePlayerStore.setPlaybackRate(rate)}
          onUpdateLyricsPrefs={(patch) => gracePlayerStore.updateLyricsPrefs(patch)}
          onAdjustLyricsOffset={(delta) => gracePlayerStore.adjustLyricsOffset(delta)}
          onToggleShuffle={() => gracePlayerStore.toggleShuffle()}
          onCycleRepeat={() => gracePlayerStore.cycleRepeatMode()}
          onSetSleepTimer={(setting) => gracePlayerStore.setSleepTimer(setting)}
        />
      )}

      {currentTrack && (
        <PlayerBar
          state={state}
          nowPlayingOpen={nowPlayingOpen}
          onOpenNowPlaying={(withLyrics) => {
            if (withLyrics !== undefined) setInlineLyricsOpen(withLyrics);
            setNowPlayingOpen(true);
          }}
          onToggleNowPlaying={() => setNowPlayingOpen((prev) => !prev)}
          onOpenQueue={() => setQueueOpen(true)}
          onOpenAudioDsp={() => setAudioDspOpen(true)}
          onPlayPrevious={() => gracePlayerStore.playPrevious()}
          onTogglePlay={() => gracePlayerStore.togglePlay()}
          onAdvanceNext={() => gracePlayerStore.advanceNext()}
          onSeekTo={(ms) => gracePlayerStore.seekTo(ms)}
          onSetVolume={(vol) => gracePlayerStore.setVolume(vol)}
          onToggleShuffle={() => gracePlayerStore.toggleShuffle()}
          onCycleRepeat={() => gracePlayerStore.cycleRepeatMode()}
          onToggleFavorite={() => {
            if (currentTrack !== null) void gracePlayerStore.toggleFavorite(currentTrack.id);
          }}
          onCoverImageLoad={handleCoverImageLoad}
        />
      )}
    </div>
  );
}
