import { useEffect, useState } from "react";
import type { Track } from "@grace/contracts";
import { Text, useSafeAreaInsets, View } from "nitro-ui-renderer";
import { gracePlatform } from "./platform/native.ts";
import { LibraryScreen } from "./screens/LibraryScreen.tsx";
import { LyricsScreen } from "./screens/LyricsScreen.tsx";
import { NowPlayingScreen } from "./screens/NowPlayingScreen.tsx";
import { PairingScreen } from "./screens/PairingScreen.tsx";
import { SettingsScreen } from "./screens/SettingsScreen.tsx";
import { useActiveArtworkHue, useGraceState } from "./state/graceStore.ts";
import { MiniPlayer } from "./ui/MiniPlayer.tsx";
import { Pressable } from "./ui/Pressable.tsx";
import { QueueSheet } from "./ui/QueueSheet.tsx";
import { SongMenuSheet } from "./ui/SongMenuSheet.tsx";
import { useGracePalette } from "./ui/theme.ts";

type ActiveTab = "library" | "player" | "lyrics" | "settings";

export function App() {
  const state = useGraceState();
  const hue = useActiveArtworkHue();
  const palette = useGracePalette(hue);
  const insets = useSafeAreaInsets();

  const [tab, setTab] = useState<ActiveTab>("library");
  const [filterAlbum, setFilterAlbum] = useState<string | null>(null);
  const [filterAlbumArtist, setFilterAlbumArtist] = useState<string | null>(null);
  const [filterArtist, setFilterArtist] = useState<string | null>(null);
  const [menuTrack, setMenuTrack] = useState<Track | null>(null);
  const [queueOpen, setQueueOpen] = useState(false);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- subscribes Android hardware Back button to app overlay/tab state
  useEffect(() => {
    const platform = gracePlatform();
    platform.setBackPressListener(() => {
      if (menuTrack !== null) {
        setMenuTrack(null);
        return;
      }
      if (queueOpen) {
        setQueueOpen(false);
        return;
      }
      if (filterAlbum !== null || filterArtist !== null) {
        setFilterAlbum(null);
        setFilterAlbumArtist(null);
        setFilterArtist(null);
        return;
      }
      if (state.connected && tab !== "library") {
        setTab("library");
        return;
      }
      platform.exitApp();
    });
    return () => {
      platform.setBackPressListener(undefined);
    };
  }, [filterAlbum, filterArtist, menuTrack, queueOpen, state.connected, tab]);

  if (!state.connected) {
    return <PairingScreen palette={palette} />;
  }

  const openAlbum = (album: string, artist?: string) => {
    setFilterArtist(null);
    setFilterAlbum(album);
    setFilterAlbumArtist(artist ?? null);
    setTab("library");
  };

  const openArtist = (artist: string) => {
    setFilterAlbum(null);
    setFilterAlbumArtist(null);
    setFilterArtist(artist);
    setTab("library");
  };

  const navItems: ReadonlyArray<{
    readonly id: ActiveTab;
    readonly label: string;
    readonly icon: string;
  }> = [
    { id: "library", label: "Library", icon: "♫" },
    { id: "player", label: "Playing", icon: "◎" },
    { id: "lyrics", label: "Lyrics", icon: "≡" },
    { id: "settings", label: "Settings", icon: "⚙" },
  ];

  return (
    <View layout={{ flex: 1 }} style={{ background: palette.bg }}>
      <View layout={{ flex: 1 }}>
        {tab === "library" ? (
          <LibraryScreen
            palette={palette}
            filterAlbum={filterAlbum}
            filterAlbumArtist={filterAlbumArtist}
            filterArtist={filterArtist}
            onClearFilter={() => {
              setFilterAlbum(null);
              setFilterAlbumArtist(null);
              setFilterArtist(null);
            }}
            onSelectAlbum={openAlbum}
            onSelectArtist={openArtist}
            onOpenQueue={() => setQueueOpen(true)}
            onOpenMenu={(track) => setMenuTrack(track)}
          />
        ) : tab === "player" ? (
          <NowPlayingScreen
            palette={palette}
            onOpenAlbum={openAlbum}
            onOpenArtist={openArtist}
            onOpenLyrics={() => setTab("lyrics")}
            onOpenQueue={() => setQueueOpen(true)}
            onOpenMenu={(track) => setMenuTrack(track)}
          />
        ) : tab === "lyrics" ? (
          <LyricsScreen palette={palette} />
        ) : (
          <SettingsScreen palette={palette} />
        )}
      </View>

      {tab !== "player" ? (
        <MiniPlayer palette={palette} onOpenPlayer={() => setTab("player")} />
      ) : null}

      <View layout={{ height: 1 }} style={{ background: palette.border }} />
      <View
        layout={{
          flexDirection: "row",
          paddingTop: 8,
          paddingBottom: Math.max(10, insets.bottom + 4),
          paddingHorizontal: 8,
        }}
        style={{ background: palette.surface }}
      >
        {navItems.map((item) => {
          const active = tab === item.id;
          return (
            <Pressable
              key={item.id}
              onPress={() => setTab(item.id)}
              layout={{
                flex: 1,
                alignItems: "center",
                justifyContent: "center",
                paddingVertical: 6,
                gap: 2,
              }}
              style={{
                background: active ? palette.accentSoft : undefined,
                cornerRadius: 12,
              }}
            >
              <Text fontSize={18} color={active ? palette.accent : palette.inkMuted}>
                {item.icon}
              </Text>
              <Text
                fontSize={11}
                fontWeight={active ? "semibold" : "medium"}
                color={active ? palette.accent : palette.inkMuted}
              >
                {item.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {queueOpen ? <QueueSheet palette={palette} onClose={() => setQueueOpen(false)} /> : null}

      <SongMenuSheet
        track={menuTrack}
        palette={palette}
        onClose={() => setMenuTrack(null)}
        onOpenAlbum={(album, artist) => openAlbum(album, artist)}
        onOpenArtist={(artist) => openArtist(artist)}
        onOpenLyrics={() => setTab("lyrics")}
      />
    </View>
  );
}
