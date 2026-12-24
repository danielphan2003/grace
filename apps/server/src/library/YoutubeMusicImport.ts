import {
  type LibraryPlaylist,
  TrackId,
  type YoutubeMusicCommit,
  type YoutubeMusicExport,
  type YoutubeMusicInput,
  type YoutubeMusicReport,
  type YoutubeMusicTrack,
} from "@grace/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SearchText from "./SearchText.ts";

class InvalidYoutubeMusicExport extends Schema.TaggedError<InvalidYoutubeMusicExport>()(
  "InvalidYoutubeMusicExport",
  {},
) {
  override get message() {
    return "Invalid YouTube Music export";
  }
}

function csvRows(content: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const source = content.replace(/^\uFEFF/u, "");
  for (let i = 0; i <= source.length; i++) {
    const c = source[i];
    if (quoted) {
      if (c === '"' && source[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && !field) quoted = true;
    else if (c === "," || c === "\r" || c === "\n" || c === undefined) {
      row.push(field.trim());
      field = "";
      if (c !== ",") {
        if (row.some(Boolean)) rows.push(row);
        row = [];
      }
    } else field += c;
  }
  if (quoted) throw new InvalidYoutubeMusicExport();
  return rows;
}

function timestamp(value: string) {
  const ms = Date.parse(value.replace(/ UTC$/u, "Z").replace(/^(\d{4}-\d\d-\d\d) /u, "$1T"));
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

const getField = (header: string[], row: string[], ...names: string[]) =>
  row[header.findIndex((h) => names.includes(h))] ?? "";

function chronological(rows: YoutubeMusicTrack[], direction: number) {
  if (rows.every((row) => row.addedAtMs !== undefined)) {
    rows.sort((a, b) => direction * ((a.addedAtMs ?? 0) - (b.addedAtMs ?? 0)));
  }
  return rows.map((row, orderIndex) => ({ ...row, orderIndex }));
}

export function parseTakeout(
  files: readonly { filename: string; content: string }[],
  now: number,
): YoutubeMusicExport {
  const playlists: YoutubeMusicExport["playlists"][number][] = [];
  const likes: YoutubeMusicTrack[] = [];
  const songs: YoutubeMusicTrack[] = [];
  const byId = new Map<string, YoutubeMusicTrack>();
  for (const file of files) {
    const rows = csvRows(file.content);
    const header = rows[0]?.map((c) => c.toLowerCase()) ?? [];
    const hasMeta = header.includes("playlist id");
    const meta = (...names: string[]) => (hasMeta ? getField(header, rows[1] ?? [], ...names) : "");
    const fields = hasMeta ? (rows[2]?.map((c) => c.toLowerCase()) ?? []) : header;
    const isPlaylist = hasMeta || fields.includes("playlist video creation timestamp");
    if (
      !(isPlaylist
        ? fields.includes("video id")
        : fields.includes("song title") ||
          (fields.includes("video id") && fields.includes("title")))
    )
      throw new InvalidYoutubeMusicExport();
    const tracks: YoutubeMusicTrack[] = [];
    for (const row of rows.slice(hasMeta ? 3 : 1)) {
      const get = (...names: string[]) => getField(fields, row, ...names);
      const videoId = get("video id");
      const title = get("song title", "title") || videoId;
      if (!title) throw new InvalidYoutubeMusicExport();
      const artists = row.filter(
        (value, i) => value && /^artist(?: name)?(?: \d+)?$/u.test(fields[i] ?? ""),
      );
      const album = get("album", "album title");
      const addedAtMs = timestamp(
        get("playlist video creation timestamp", "time added", "timestamp"),
      );
      const track = {
        ...(videoId && { videoId }),
        title,
        artists,
        ...(album && { album }),
        ...(addedAtMs !== undefined && { addedAtMs }),
        orderIndex: tracks.length,
      };
      tracks.push(track);
      if (videoId && artists.length) byId.set(videoId, track);
    }
    const rawName = meta("title", "playlist title") || file.filename.replace(/\.csv$/iu, "");
    const name = rawName.trim() || "Imported Playlist";
    const externalId = meta("playlist id");
    const description = meta("description", "playlist description");
    const createdAtMs = timestamp(meta("time created", "playlist create timestamp"));
    if (!isPlaylist) {
      for (const track of tracks) songs.push(track);
    } else if (
      /^(?:VL)?(?:LM|LL)$/u.test(externalId) ||
      /^liked (?:music|videos|songs)(?:-videos)?$/iu.test(name)
    ) {
      for (const track of tracks) likes.push(track);
    } else {
      playlists.push({
        ...(externalId && { externalId }),
        name,
        ...(description && { description }),
        ...(createdAtMs !== undefined && { createdAtMs }),
        orderIndex: playlists.length,
        tracks: chronological(tracks, 1),
      });
    }
  }
  const enrich = (track: YoutubeMusicTrack) => {
    const song = track.videoId && byId.get(track.videoId);
    if (!song || track.artists.length) return track;
    return {
      ...track,
      title: song.title,
      artists: song.artists,
      ...(song.album && { album: song.album }),
    };
  };
  const enrichedPlaylists = playlists.map((playlist) => {
    const entry: {
      externalId?: string;
      name: string;
      description?: string;
      createdAtMs?: number;
      orderIndex: number;
      tracks: ReadonlyArray<YoutubeMusicTrack>;
    } = {
      name: playlist.name,
      orderIndex: playlist.orderIndex,
      tracks: playlist.tracks.map(enrich),
    };
    if (playlist.externalId !== undefined) entry.externalId = playlist.externalId;
    if (playlist.description !== undefined) entry.description = playlist.description;
    if (playlist.createdAtMs !== undefined) entry.createdAtMs = playlist.createdAtMs;
    return entry;
  });
  return {
    schemaVersion: 1,
    source: "ytmusic-takeout",
    exportedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
    likedTracks: chronological(likes.length ? likes : songs, -1).map(enrich),
    playlists: enrichedPlaylists,
  };
}

export const readInput = (input: YoutubeMusicInput, now: number) =>
  Effect.try({
    try: () => {
      const data = "source" in input ? input : parseTakeout(input, now);
      if (!Number.isFinite(Date.parse(data.exportedAt))) throw new InvalidYoutubeMusicExport();
      return data;
    },
    catch: () => new InvalidYoutubeMusicExport(),
  });

export interface CatalogRow {
  readonly id: string;
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly duration_ms: number;
  readonly file_path: string;
}

const normalize = (text: string) =>
  SearchText.foldSearchText(text)
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
const key = (artist: string, title: string) => normalize(artist) + "\n" + normalize(title);

function matcher(catalog: ReadonlyArray<CatalogRow>) {
  const videos = new Map<string, string>();
  const metadata = new Map<string, CatalogRow[]>();
  for (const row of catalog) {
    if (row.file_path.startsWith("youtube://")) videos.set(row.file_path.slice(10), row.id);
    const k = key(row.artist, row.title);
    const group = metadata.get(k) ?? [];
    group.push(row);
    metadata.set(k, group);
  }
  return (track: YoutubeMusicTrack) => {
    const video = track.videoId && videos.get(track.videoId);
    if (video) return TrackId.make(video);
    if (!normalize(track.title)) return;
    let best: CatalogRow | undefined;
    let score = Infinity;
    for (const artist of [track.artists.join(", "), ...track.artists]) {
      if (!normalize(artist)) continue;
      for (const row of metadata.get(key(artist, track.title)) ?? []) {
        const diff =
          track.durationMs && row.duration_ms ? Math.abs(track.durationMs - row.duration_ms) : 0;
        if (diff > 3000) continue;
        const rank =
          diff + (track.album && normalize(track.album) !== normalize(row.album) ? 4000 : 0);
        if (rank < score) {
          best = row;
          score = rank;
        }
      }
    }
    return best && TrackId.make(best.id);
  };
}

const ordered = <T extends { orderIndex: number }>(items: readonly T[]) =>
  [...items].sort((a, b) => a.orderIndex - b.orderIndex);

export function planImport(
  data: YoutubeMusicExport,
  catalog: readonly CatalogRow[],
  existing: readonly LibraryPlaylist[],
  options?: YoutubeMusicCommit,
) {
  const match = matcher(catalog);
  const unmatchedTracks: YoutubeMusicTrack[] = [];
  const unmatchedKeys = new Set<string>();
  const playlists = [...existing];
  const sections: YoutubeMusicReport["playlists"][number][] = [];
  const favorites = new Map<TrackId, number>();
  const selected = options && new Set(options.selectedPlaylists);
  const keys = new Set<string>();
  const unmatchedKey = (track: YoutubeMusicTrack) =>
    track.videoId
      ? `v:${track.videoId}`
      : `m:${normalize(track.artists.join(", "))}\0${normalize(track.title)}\0${normalize(track.album ?? "")}`;
  const resolve = (rows: readonly YoutubeMusicTrack[]) => {
    const matches = [];
    for (const track of ordered(rows)) {
      const id = match(track);
      if (id) matches.push({ id, track });
      else {
        const uk = unmatchedKey(track);
        if (!unmatchedKeys.has(uk)) {
          unmatchedKeys.add(uk);
          unmatchedTracks.push(track);
        }
      }
    }
    return matches;
  };
  const liked = options?.importLiked === false ? [] : data.likedTracks;
  const matched = resolve(liked);
  const base = Date.parse(data.exportedAt);
  let previous = Infinity;
  for (const { id, track } of matched) {
    if (favorites.has(id)) continue;
    previous = Math.min(previous - 1, track.addedAtMs ?? base - track.orderIndex * 1000);
    favorites.set(id, previous);
  }
  for (const source of ordered(data.playlists)) {
    const root = source.externalId ?? source.name;
    let id = root;
    for (let n = 2; keys.has(id); n++) id = root + "#" + n;
    keys.add(id);
    if (selected && !selected.has(id)) continue;
    const ids = resolve(source.tracks).map((m) => m.id);
    const sameName = (name: string) =>
      playlists.findIndex(
        (p) => SearchText.foldSearchText(p.name) === SearchText.foldSearchText(name),
      );
    const index = sameName(source.name);
    const collision = index !== -1;
    let name = source.name;
    const mode = options?.playlistCollisionMode;
    if (options && ids.length) {
      const target = playlists[index];
      if (mode === "create_new") {
        for (let n = 2; sameName(name) !== -1; n++) {
          const prior = playlists[sameName(name)];
          if (
            prior?.copyOf === id &&
            prior.trackIds.length === ids.length &&
            prior.trackIds.every((v, i) => v === ids[i])
          )
            break;
          name = source.name + " (" + n + ")";
        }
        if (sameName(name) === -1) playlists.push({ name, trackIds: ids, copyOf: id });
      } else if (target && mode === "merge") {
        const seen = new Set(target.trackIds);
        const extra = ids.filter((v) => {
          if (seen.has(v)) return false;
          seen.add(v);
          return true;
        });
        playlists[index] = { ...target, trackIds: [...target.trackIds, ...extra] };
      } else {
        const next = {
          name,
          trackIds: ids,
          ...(source.description && { description: source.description }),
          ...(source.createdAtMs !== undefined && { createdAtMs: source.createdAtMs }),
        };
        if (collision) playlists[index] = next;
        else playlists.push(next);
      }
    }
    sections.push({
      id,
      name,
      collision,
      matched: ids.length,
      unmatched: source.tracks.length - ids.length,
    });
  }
  const report: YoutubeMusicReport = {
    likedTracks: { matched: matched.length, unmatched: liked.length - matched.length },
    playlists: sections,
    unmatchedTracks,
    ...(options?.queueMissingForAcquisition && { acquisitionCandidates: unmatchedTracks }),
  };
  return { report, favorites, playlists };
}
