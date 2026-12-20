import { useEffect, useState } from "react";
import type { Track } from "@grace/contracts";
import { View } from "nitro-ui-renderer";
import { gracePlatform } from "./platform/native.ts";
import {
  CollectionScreen,
  type CollectionRoute,
  type MenuPanel,
} from "./screens/CollectionScreen.tsx";
import { PairingScreen } from "./screens/PairingScreen.tsx";
import { PlayerOverlay, type PlayerPage } from "./screens/PlayerOverlay.tsx";
import {
  readStoredAppearance,
  readStoredCellularLossless,
  readStoredFilter,
  readStoredOfflinePolicy,
  readStoredSort,
  readStoredSpeed,
  reconcileOfflinePolicy,
  useActiveArtworkHue,
  useActiveBlurredCover,
  useGraceState,
  writeStoredAppearance,
  writeStoredCellularLossless,
  writeStoredFilter,
  writeStoredOfflinePolicy,
  writeStoredSort,
  writeStoredSpeed,
  type LibraryFilter,
  type LibrarySort,
  type OfflinePolicyId,
} from "./state/graceStore.ts";
import { FabMenu } from "./ui/FabMenu.tsx";
import { MiniPlayerPill } from "./ui/MiniPlayerPill.tsx";
import { useGracePalette, type GraceAppearancePref } from "./ui/theme.ts";

export function App() {
  const state = useGraceState();
  const hue = useActiveArtworkHue();
  const blurredCover = useActiveBlurredCover();
  const [appearance, setAppearance] = useState<GraceAppearancePref>(readStoredAppearance);
  const palette = useGracePalette(hue, appearance);

  const [filter, setFilter] = useState<LibraryFilter>(readStoredFilter);
  const [sort, setSort] = useState<LibrarySort>(readStoredSort);
  const [offlinePolicy, setOfflinePolicy] = useState<OfflinePolicyId>(readStoredOfflinePolicy);
  const [speed, setSpeed] = useState<number>(readStoredSpeed);
  const [cellularLossless, setCellularLossless] = useState<boolean>(readStoredCellularLossless);
  const [routeStack, setRouteStack] = useState<ReadonlyArray<CollectionRoute>>([
    { kind: "library" },
  ]);
  const [playerPage, setPlayerPage] = useState<PlayerPage>("mini");
  const [panel, setPanel] = useState<MenuPanel | null>(null);

  const currentRoute = routeStack[routeStack.length - 1] ?? { kind: "library" };

  const pushRoute = (next: CollectionRoute) => {
    setRouteStack((prev) => [...prev, next]);
  };

  const popRoute = () => {
    setRouteStack((prev) => (prev.length > 1 ? prev.slice(0, -1) : prev));
  };

  const openAlbum = (album: string, artist: string, seed: Track) => {
    setPlayerPage("mini");
    pushRoute({ kind: "album", album, artist, seed });
  };

  const openArtist = (artist: string) => {
    setPlayerPage("mini");
    pushRoute({ kind: "artist", artist });
  };

  const handleSelectFilter = (next: LibraryFilter) => {
    setFilter(next);
    writeStoredFilter(next);
  };

  const handleSelectSort = (next: LibrarySort) => {
    setSort(next);
    writeStoredSort(next);
  };

  const handleSelectAppearance = (next: GraceAppearancePref) => {
    setAppearance(next);
    writeStoredAppearance(next);
  };

  const handleSelectOfflinePolicy = (next: OfflinePolicyId) => {
    setOfflinePolicy(next);
    writeStoredOfflinePolicy(next);
    void reconcileOfflinePolicy(next);
  };

  const handleChangeSpeed = (next: number) => {
    setSpeed(next);
    writeStoredSpeed(next);
  };

  const handleToggleCellularLossless = () => {
    setCellularLossless((prev) => {
      const next = !prev;
      writeStoredCellularLossless(next);
      return next;
    });
  };

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- auto-reconciles offline policy whenever favorites, recent plays, or tracks update
  useEffect(() => {
    if (state.connected && offlinePolicy !== "custom") {
      void reconcileOfflinePolicy(offlinePolicy);
    }
  }, [
    state.connected,
    offlinePolicy,
    state.tracks.length,
    state.favoriteIds.size,
    state.recentTrackIds.length,
  ]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- routes Android hardware Back button through Grace overlay/player/route layers
  useEffect(() => {
    const platform = gracePlatform();
    platform.setBackPressListener(() => {
      if (panel !== null) {
        setPanel(null);
        return;
      }
      if (playerPage === "lyrics" || playerPage === "queue") {
        setPlayerPage("cover");
        return;
      }
      if (playerPage === "cover") {
        setPlayerPage("mini");
        return;
      }
      if (routeStack.length > 1) {
        setRouteStack((prev) => (prev.length > 1 ? prev.slice(0, -1) : prev));
        return;
      }
      platform.exitApp();
    });
    return () => {
      platform.setBackPressListener(undefined);
    };
  }, [panel, playerPage, routeStack.length]);

  if (!state.connected) {
    return <PairingScreen palette={palette} />;
  }

  return (
    <View layout={{ flex: 1 }} style={{ background: palette.base }}>
      {/* Single-surface Collection matching Screen.kt + Collection.kt */}
      <CollectionScreen
        palette={palette}
        blurredCover={blurredCover}
        route={currentRoute}
        filter={filter}
        sort={sort}
        offlinePolicy={offlinePolicy}
        onSelectFilter={handleSelectFilter}
        onNavigate={pushRoute}
        onBack={popRoute}
        onShowPanel={setPanel}
        onExpandPlayer={() => setPlayerPage("cover")}
      />

      {/* Floating Glass MiniPlayerPill matching Listen.kt */}
      {state.currentTrack !== null && playerPage === "mini" ? (
        <MiniPlayerPill palette={palette} onOpenCover={() => setPlayerPage("cover")} />
      ) : null}

      {/* Full-screen Cover / Queue / Lyrics Player Overlay matching Listen.kt */}
      {state.currentTrack !== null && playerPage !== "mini" ? (
        <PlayerOverlay
          palette={palette}
          blurredCover={blurredCover}
          page={playerPage}
          onChangePage={setPlayerPage}
          onOpenAlbum={openAlbum}
          onOpenArtist={openArtist}
          onShowPanel={setPanel}
        />
      ) : null}

      {/* Floating Glass FabMenu Overlay matching Menus.kt */}
      {panel !== null ? (
        <FabMenu
          panel={panel}
          palette={palette}
          sort={sort}
          appearance={appearance}
          offlinePolicy={offlinePolicy}
          speed={speed}
          cellularLossless={cellularLossless}
          onSelectSort={handleSelectSort}
          onSelectAppearance={handleSelectAppearance}
          onSelectOfflinePolicy={handleSelectOfflinePolicy}
          onChangeSpeed={handleChangeSpeed}
          onToggleCellularLossless={handleToggleCellularLossless}
          onShowPanel={setPanel}
          onOpenAlbum={openAlbum}
          onOpenArtist={openArtist}
          onDismiss={() => setPanel(null)}
        />
      ) : null}
    </View>
  );
}
