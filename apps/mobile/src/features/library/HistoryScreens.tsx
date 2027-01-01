// @effect-diagnostics globalDate:off -- fixes the history paging window when the screen opens.
import { useMemo, useState } from "react";
import type { HistoryExportListen } from "@grace/contracts";
import { Text, TextInput, View } from "nitro-ui-renderer";
import type { RootNavigationProp } from "../../navigation/routes.ts";
import { getGraceStore, useGraceSelector } from "../../state/graceStore.ts";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3ButtonGroup } from "../../ui/M3ButtonGroup.tsx";
import { M3LoadingIndicator } from "../../ui/M3LoadingIndicator.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { MINI_PLAYER_HEIGHT, useTheme } from "../../ui/theme.ts";
import { useOnDevicePlaybackHistory, usePlaybackHistory } from "./playbackHistory.ts";
import {
  forgetAllSearches,
  forgetSearch,
  rememberSearch,
  useSearchHistory,
} from "./searchHistory.ts";

const PAGE_SIZE = 50;

function HistoryHeading(props: { readonly title: string; readonly onViewAll: () => void }) {
  const theme = useTheme();
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 16 }}>
      <Text fontSize={18} fontWeight="bold" color={theme.foreground} layout={{ flex: 1 }}>
        {props.title}
      </Text>
      <M3Button variant="text" label="View all" onPress={props.onViewAll} />
    </View>
  );
}

function PlaybackRow(props: {
  readonly listen: HistoryExportListen;
  readonly navigation: RootNavigationProp;
}) {
  const theme = useTheme();
  const store = getGraceStore();
  const { track_metadata: metadata, listened_at: listenedAt } = props.listen;
  const trackId = metadata.additional_info.grace_track_id;
  return (
    <Pressable
      onPress={() => {
        const track = store.getSnapshot().tracks.find((item) => item.id === trackId);
        const fromCurrentServer =
          track && store.getApiForTrack(track.id) === store.getApiForCapability("streaming");
        if (track && (fromCurrentServer || !store.getApiForTrack(track.id)))
          store.playQueue([track], 0, "Playback history", true);
        else
          props.navigation.navigate("Search", {
            initialQuery: `${metadata.artist_name} ${metadata.track_name}`.trim(),
          });
      }}
      layout={{ paddingHorizontal: 16, paddingVertical: 10, gap: 3 }}
    >
      <Text fontSize={15} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
        {metadata.track_name}
      </Text>
      <Text fontSize={13} color={theme.muted} numberOfLines={1}>
        {metadata.artist_name} · {new Date(listenedAt * 1000).toLocaleString()}
      </Text>
    </Pressable>
  );
}

export function SearchHistoryPreview(props: {
  readonly navigation: RootNavigationProp;
  readonly onSelectSearch: (query: string) => void;
}) {
  const theme = useTheme();
  const searches = useSearchHistory();
  const playback = usePlaybackHistory(0, 3);
  const localPlays = useOnDevicePlaybackHistory();
  const preview = [...localPlays.slice(0, 3), ...playback.items]
    .sort((a, b) => b.listened_at - a.listened_at)
    .slice(0, 3);
  return (
    <View layout={{ gap: 2, paddingTop: 8 }}>
      <HistoryHeading
        title="Recent searches"
        onViewAll={() => props.navigation.navigate("SearchHistory")}
      />
      {searches.length === 0 ? (
        <Text
          fontSize={14}
          color={theme.muted}
          layout={{ paddingHorizontal: 16, paddingVertical: 10 }}
        >
          Your searches will appear here.
        </Text>
      ) : (
        searches.slice(0, 3).map((query) => (
          <Pressable
            key={query}
            onPress={() => props.onSelectSearch(query)}
            layout={{ paddingHorizontal: 16, paddingVertical: 10 }}
          >
            <Text fontSize={15} color={theme.foreground} numberOfLines={1}>
              {query}
            </Text>
          </Pressable>
        ))
      )}
      <HistoryHeading
        title="Playback history"
        onViewAll={() => props.navigation.navigate("PlaybackHistory")}
      />
      {playback.loading && preview.length === 0 ? (
        <M3LoadingIndicator size={22} contentDescription="Loading playback history" />
      ) : playback.error && preview.length === 0 ? (
        <Text
          fontSize={14}
          color={theme.muted}
          layout={{ paddingHorizontal: 16, paddingVertical: 10 }}
        >
          {playback.error}
        </Text>
      ) : preview.length === 0 ? (
        <Text
          fontSize={14}
          color={theme.muted}
          layout={{ paddingHorizontal: 16, paddingVertical: 10 }}
        >
          Played songs will appear here.
        </Text>
      ) : (
        preview.map((item, index) => (
          <PlaybackRow
            key={`${item.listened_at}:${index}`}
            listen={item}
            navigation={props.navigation}
          />
        ))
      )}
    </View>
  );
}

export function SearchHistoryScreen(props: { readonly navigation: RootNavigationProp }) {
  const theme = useTheme();
  const hasCurrentTrack = useGraceSelector((state) => state.currentTrack !== null);
  const searches = useSearchHistory();
  const [page, setPage] = useState(0);
  const safePage = Math.min(page, Math.max(0, Math.ceil(searches.length / PAGE_SIZE) - 1));
  const visible = useMemo(
    () => searches.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE),
    [searches, safePage],
  );
  return (
    <ScrollPage gap={4} paddingBottom={hasCurrentTrack ? MINI_PLAYER_HEIGHT + 28 : 28}>
      {searches.length > 0 ? (
        <M3Button variant="text" label="Clear search history" onPress={forgetAllSearches} />
      ) : (
        <Text color={theme.muted}>No search history yet.</Text>
      )}
      {visible.map((query) => (
        <View key={query} layout={{ flexDirection: "row", alignItems: "center" }}>
          <Pressable
            onPress={() => {
              rememberSearch(query);
              props.navigation.navigate("Search", { initialQuery: query });
            }}
            layout={{ flex: 1, paddingVertical: 12 }}
          >
            <Text fontSize={15} color={theme.foreground} numberOfLines={1}>
              {query}
            </Text>
          </Pressable>
          <M3Button
            variant="icon"
            icon="close"
            contentDescription={`Remove ${query} from search history`}
            onPress={() => forgetSearch(query)}
          />
        </View>
      ))}
      <View layout={{ flexDirection: "row", justifyContent: "space-between" }}>
        {safePage > 0 ? (
          <M3Button variant="text" label="Previous" onPress={() => setPage(safePage - 1)} />
        ) : (
          <View />
        )}
        {(safePage + 1) * PAGE_SIZE < searches.length ? (
          <M3Button variant="text" label="Next" onPress={() => setPage(safePage + 1)} />
        ) : null}
      </View>
    </ScrollPage>
  );
}

export function PlaybackHistoryScreen(props: { readonly navigation: RootNavigationProp }) {
  const theme = useTheme();
  const hasCurrentTrack = useGraceSelector((state) => state.currentTrack !== null);
  const [page, setPage] = useState(0);
  const [source, setSource] = useState<"server" | "device">("server");
  const [pageInput, setPageInput] = useState("");
  const [beforeMs] = useState(() => Date.now());
  const history = usePlaybackHistory(page, PAGE_SIZE, beforeMs, source === "server");
  const local = useOnDevicePlaybackHistory();
  const items =
    source === "server" ? history.items : local.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  return (
    <ScrollPage gap={4} paddingBottom={hasCurrentTrack ? MINI_PLAYER_HEIGHT + 28 : 28}>
      <M3ButtonGroup
        items={[{ label: "Server" }, { label: "On device" }]}
        selectedIndex={source === "server" ? 0 : 1}
        onSelect={(index) => {
          setSource(index === 0 ? "server" : "device");
          setPage(0);
        }}
      />
      {source === "device" ? (
        <Text fontSize={13} color={theme.muted}>
          On Demand and local plays recorded on this device.
        </Text>
      ) : null}
      {source === "server" && history.loading ? (
        <M3LoadingIndicator size={24} contentDescription="Loading playback history" />
      ) : source === "server" && history.error ? (
        <Text color={theme.muted}>{history.error}</Text>
      ) : items.length === 0 ? (
        <Text color={theme.muted}>No playback history on this page.</Text>
      ) : (
        items.map((item, index) => (
          <PlaybackRow
            key={`${page}:${item.listened_at}:${index}`}
            listen={item}
            navigation={props.navigation}
          />
        ))
      )}
      <View layout={{ flexDirection: "row", justifyContent: "space-between" }}>
        {page > 0 ? (
          <M3Button variant="text" label="Previous" onPress={() => setPage(page - 1)} />
        ) : (
          <View />
        )}
        {items.length === PAGE_SIZE ? (
          <M3Button variant="text" label="Next" onPress={() => setPage(page + 1)} />
        ) : null}
      </View>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text fontSize={13} color={theme.muted}>{`Page ${page + 1}`}</Text>
        <TextInput
          defaultValue=""
          onTextChanged={(change) => setPageInput(change.text)}
          placeholder="Page number"
          layout={{ flex: 1, height: 44 }}
          style={{ background: theme.surfaceContainer, cornerRadius: 12 }}
        />
        <M3Button
          variant="text"
          label="Go"
          onPress={() => {
            const value = Number(pageInput.trim());
            if (Number.isSafeInteger(value) && value > 0 && value <= 1_000_000) setPage(value - 1);
          }}
        />
      </View>
    </ScrollPage>
  );
}
