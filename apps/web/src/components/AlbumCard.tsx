import type { Track } from "@grace/contracts";
import { Play } from "lucide-react";
import { gracePlayerStore } from "../audio/GracePlayerStore.ts";
import { CoverArt } from "./CoverArt.tsx";

export interface AlbumSummary {
  readonly key: string;
  readonly album: string;
  readonly artist: string;
  readonly tracks: Track[];
}

export function collectAlbums(tracks: readonly Track[]) {
  const groups = new Map<string, AlbumSummary>();
  for (const track of tracks) {
    const { album, artist } = track;
    const key = JSON.stringify([album, artist]);
    const group: AlbumSummary = groups.get(key) ?? { key, album, artist, tracks: [] };
    group.tracks.push(track);
    groups.set(key, group);
  }
  return [...groups.values()];
}

export function AlbumCard({ item, open }: { item: AlbumSummary; open: (key: string) => void }) {
  return (
    <article className="sleeve group">
      <button
        onClick={() => open(item.key)}
        aria-label={`View album ${item.album} by ${item.artist}`}
      >
        <span className="art">
          <CoverArt coverHash={item.tracks[0]?.coverHash} seedText={item.album} sizes={240} />
        </span>
        <strong>{item.album}</strong>
        <span>{item.artist}</span>
      </button>
      <button
        className="play-album"
        aria-label={`Play album ${item.album}`}
        onClick={() => void gracePlayerStore.playFromList(item.tracks, 0, item.album)}
      >
        <Play size={16} fill="currentColor" />
      </button>
    </article>
  );
}
