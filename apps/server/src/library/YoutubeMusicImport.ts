import {
  type LibraryPlaylist,
  parseYoutubeWatchHistoryJson,
  TrackId,
  type YoutubeMusicCommit,
  type YoutubeMusicExport,
  type YoutubeMusicInput,
  type YoutubeMusicPlayEvent,
  type YoutubeMusicReport,
  type YoutubeMusicTakeoutFile,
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

const VIDEO_ID_HEADERS = ["video id", "mã video"] as const;
const TITLE_HEADERS = ["song title", "title", "tên bài hát", "tiêu đề bài hát", "tiêu đề"] as const;
const ALBUM_HEADERS = ["album", "album title", "tên album"] as const;
const ADDED_AT_HEADERS = [
  "playlist video creation timestamp",
  "time added",
  "timestamp",
  "dấu thời gian đã tạo video trong danh sách phát",
] as const;
const PLAYLIST_ID_HEADERS = ["playlist id", "mã nhận dạng danh sách phát"] as const;
const PLAYLIST_TITLE_HEADERS = [
  "title",
  "playlist title",
  "tiêu đề gốc của danh sách phát",
  "tiêu đề danh sách phát",
] as const;
const PLAYLIST_DESC_HEADERS = [
  "description",
  "playlist description",
  "nội dung mô tả gốc của danh sách phát",
] as const;
const PLAYLIST_CREATED_HEADERS = [
  "time created",
  "playlist create timestamp",
  "dấu thời gian đã tạo danh sách phát",
] as const;

const ARTIST_HEADER_RE = /^(?:artist(?: name)?|tên nghệ sĩ|nghệ sĩ)(?: \d+)?$/u;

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
  if (!value) return undefined;
  const ms = Date.parse(value.replace(/ UTC$/u, "Z").replace(/^(\d{4}-\d\d-\d\d) /u, "$1T"));
  return Number.isFinite(ms) && ms >= 0 ? Math.trunc(ms) : undefined;
}

const normalizeHeader = (value: string) => value.normalize("NFC").trim().toLowerCase();

const hasHeader = (header: readonly string[], names: readonly string[]) =>
  header.some((h) => names.includes(h));

const getField = (header: readonly string[], row: readonly string[], names: readonly string[]) => {
  const idx = header.findIndex((h) => names.includes(h));
  return idx >= 0 ? (row[idx] ?? "") : "";
};

function chronological(rows: YoutubeMusicTrack[], direction: number) {
  if (rows.some((row) => row.addedAtMs !== undefined)) {
    rows.sort((a, b) => {
      const aHas = a.addedAtMs !== undefined;
      const bHas = b.addedAtMs !== undefined;
      if (aHas && bHas) {
        const diff = direction * ((a.addedAtMs ?? 0) - (b.addedAtMs ?? 0));
        return diff !== 0 ? diff : a.orderIndex - b.orderIndex;
      }
      if (aHas !== bHas) return aHas ? -1 : 1;
      return a.orderIndex - b.orderIndex;
    });
  }
  return rows.map((row, orderIndex) => ({ ...row, orderIndex }));
}

function baseCsvStem(filename: string): string {
  const normalized = filename.normalize("NFC").replaceAll("\\", "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  return base
    .replace(/\.csv$/iu, "")
    .replace(/^video trong danh sách phát\s+/iu, "")
    .replace(/-videos$/iu, "")
    .trim();
}

function sanitizeTakeoutName(title: string): string {
  return title
    .normalize("NFC")
    .replace(/[/?":*<>|\\']/gu, "_")
    .trim();
}

interface ManifestEntry {
  readonly externalId: string;
  readonly name: string;
  readonly description: string;
  readonly createdAtMs: number | undefined;
  readonly sanitizedKey: string;
  readonly exactKey: string;
  used: boolean;
}

function matchManifestEntry(
  manifest: readonly ManifestEntry[],
  stem: string,
): ManifestEntry | undefined {
  if (!manifest.length || !stem) return undefined;
  const stemKey = stem.normalize("NFC").toLowerCase();
  const stripped = stem.replace(/\(\d+\)$/u, "").trim();
  const strippedKey = stripped.normalize("NFC").toLowerCase();

  // 1. Exact case-sensitive match on un-sanitized or sanitized title first.
  const exactCase = manifest.find(
    (entry) =>
      !entry.used &&
      (entry.name.normalize("NFC") === stem || sanitizeTakeoutName(entry.name) === stem),
  );
  if (exactCase) {
    exactCase.used = true;
    return exactCase;
  }

  // 2. Case-insensitive match on full stem (or stripped "(1)" collision suffix).
  const candidate =
    manifest.find(
      (entry) => !entry.used && (entry.exactKey === stemKey || entry.sanitizedKey === stemKey),
    ) ??
    manifest.find(
      (entry) =>
        !entry.used && (entry.exactKey === strippedKey || entry.sanitizedKey === strippedKey),
    );
  if (candidate) {
    candidate.used = true;
    return candidate;
  }
  return undefined;
}

export function parseTakeout(
  files: readonly YoutubeMusicTakeoutFile[],
  now: number,
  initialPlayHistory?: readonly YoutubeMusicPlayEvent[],
): YoutubeMusicExport {
  const playlists: YoutubeMusicExport["playlists"][number][] = [];
  const likes: YoutubeMusicTrack[] = [];
  let hasLikedPlaylist = false;
  const songs: YoutubeMusicTrack[] = [];
  const byId = new Map<string, YoutubeMusicTrack>();
  const rawPlayHistory: YoutubeMusicPlayEvent[] = [...(initialPlayHistory ?? [])];
  const manifest: ManifestEntry[] = [];
  const csvFiles: Array<{ readonly file: YoutubeMusicTakeoutFile; readonly rows: string[][] }> = [];

  for (const file of files) {
    if (/\.json$/iu.test(file.filename)) {
      let parsed: Array<YoutubeMusicPlayEvent>;
      try {
        parsed = parseYoutubeWatchHistoryJson(file.content);
      } catch {
        throw new InvalidYoutubeMusicExport();
      }
      for (const play of parsed) rawPlayHistory.push(play);
      continue;
    }

    const rows = csvRows(file.content);
    const header = rows[0]?.map(normalizeHeader) ?? [];
    const thirdRow = rows[2]?.map(normalizeHeader) ?? [];
    const hasInlineTrackTable =
      hasHeader(header, PLAYLIST_ID_HEADERS) && hasHeader(thirdRow, VIDEO_ID_HEADERS);
    const isManifest =
      hasHeader(header, PLAYLIST_ID_HEADERS) &&
      hasHeader(header, PLAYLIST_TITLE_HEADERS) &&
      !hasInlineTrackTable;

    if (isManifest) {
      for (const row of rows.slice(1)) {
        const externalId = getField(header, row, PLAYLIST_ID_HEADERS);
        const name = getField(header, row, PLAYLIST_TITLE_HEADERS);
        if (!externalId && !name) continue;
        const normalizedName = name.normalize("NFC").trim();
        manifest.push({
          externalId,
          name: normalizedName,
          description: getField(header, row, PLAYLIST_DESC_HEADERS),
          createdAtMs: timestamp(getField(header, row, PLAYLIST_CREATED_HEADERS)),
          exactKey: normalizedName.toLowerCase(),
          sanitizedKey: sanitizeTakeoutName(normalizedName).toLowerCase(),
          used: false,
        });
      }
      continue;
    }

    csvFiles.push({ file, rows });
  }

  if (csvFiles.length === 0 && manifest.length === 0 && rawPlayHistory.length === 0) {
    throw new InvalidYoutubeMusicExport();
  }

  for (const { file, rows } of csvFiles) {
    const header = rows[0]?.map(normalizeHeader) ?? [];
    const thirdRow = rows[2]?.map(normalizeHeader) ?? [];
    const hasMeta = hasHeader(header, PLAYLIST_ID_HEADERS) && hasHeader(thirdRow, VIDEO_ID_HEADERS);
    const meta = (names: readonly string[]) =>
      hasMeta ? getField(header, rows[1] ?? [], names) : "";
    const fields = hasMeta ? thirdRow : header;
    const isPlaylist = hasMeta || hasHeader(fields, ADDED_AT_HEADERS);
    const hasVideoId = hasHeader(fields, VIDEO_ID_HEADERS);
    const hasSongTitle = fields.includes("song title") || fields.includes("tên bài hát");
    const hasGenericTitle = hasHeader(fields, TITLE_HEADERS);

    if (!(isPlaylist ? hasVideoId : hasSongTitle || (hasVideoId && hasGenericTitle))) {
      throw new InvalidYoutubeMusicExport();
    }

    const tracks: YoutubeMusicTrack[] = [];
    for (const row of rows.slice(hasMeta ? 3 : 1)) {
      const videoId = getField(fields, row, VIDEO_ID_HEADERS);
      const title = getField(fields, row, TITLE_HEADERS) || videoId;
      if (!title) continue;
      const artists = row.filter((value, i) => value && ARTIST_HEADER_RE.test(fields[i] ?? ""));
      const album = getField(fields, row, ALBUM_HEADERS);
      const addedAtMs = timestamp(getField(fields, row, ADDED_AT_HEADERS));
      const track: YoutubeMusicTrack = {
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

    const stem = baseCsvStem(file.filename);
    const manifestMatch = !hasMeta && isPlaylist ? matchManifestEntry(manifest, stem) : undefined;
    const rawName = meta(PLAYLIST_TITLE_HEADERS) || manifestMatch?.name || stem;
    const name = rawName.trim() || "Imported Playlist";
    const externalId = meta(PLAYLIST_ID_HEADERS) || manifestMatch?.externalId || "";
    const description = meta(PLAYLIST_DESC_HEADERS) || manifestMatch?.description || "";
    const createdAtMs = timestamp(meta(PLAYLIST_CREATED_HEADERS)) ?? manifestMatch?.createdAtMs;

    const isOfficialLikedId = /^(?:VL)?(?:LM|LL)$/u.test(externalId);
    const isUserPlaylistId = Boolean(externalId) && !isOfficialLikedId;
    const isLikedPlaylist =
      isOfficialLikedId ||
      (!isUserPlaylistId &&
        /^(?:liked (?:music|videos|songs)(?:-videos)?|(?:nhạc|video) đã thích)$/iu.test(name));

    if (!isPlaylist) {
      for (const track of tracks) songs.push(track);
    } else if (isLikedPlaylist) {
      hasLikedPlaylist = true;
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

  // Deduplicate play history and build videoId metadata + earliest-seen timestamp index.
  const playHistory: YoutubeMusicPlayEvent[] = [];
  const seenPlays = new Set<string>();
  const historyByVideoId = new Map<
    string,
    { title: string; artists: readonly string[]; earliestAtMs: number; latestAtMs: number }
  >();
  for (const play of rawPlayHistory) {
    const dedupKey = `${play.playedAtMs}\0${play.videoId ?? play.title.toLowerCase()}`;
    if (seenPlays.has(dedupKey)) continue;
    seenPlays.add(dedupKey);
    playHistory.push(play);
    if (play.videoId) {
      const existing = historyByVideoId.get(play.videoId);
      if (!existing) {
        historyByVideoId.set(play.videoId, {
          title: play.title,
          artists: play.artists,
          earliestAtMs: play.playedAtMs,
          latestAtMs: play.playedAtMs,
        });
      } else {
        if (play.playedAtMs < existing.earliestAtMs) existing.earliestAtMs = play.playedAtMs;
        if (play.playedAtMs > existing.latestAtMs) existing.latestAtMs = play.playedAtMs;
        if (existing.artists.length === 0 && play.artists.length > 0) {
          existing.artists = play.artists;
        }
      }
    }
  }

  const enrich = (track: YoutubeMusicTrack): YoutubeMusicTrack => {
    const song = track.videoId ? byId.get(track.videoId) : undefined;
    const hist = track.videoId ? historyByVideoId.get(track.videoId) : undefined;
    let next = track;
    if (song && !next.artists.length) {
      next = {
        ...next,
        title: song.title,
        artists: song.artists,
        ...(song.album && { album: song.album }),
      };
    } else if (hist && !next.artists.length && hist.artists.length) {
      next = {
        ...next,
        title: next.title === next.videoId ? hist.title : next.title,
        artists: hist.artists,
      };
    }
    return next;
  };

  // Reconstruct favorite timestamps for undated library songs from play history when available.
  const datedSongs: YoutubeMusicTrack[] = [];
  for (const track of songs) {
    if (track.addedAtMs === undefined && track.videoId) {
      const hist = historyByVideoId.get(track.videoId);
      if (hist) {
        datedSongs.push({ ...track, addedAtMs: hist.earliestAtMs });
        continue;
      }
    }
    datedSongs.push(track);
  }

  const enrichedPlaylists = [];
  for (const playlist of playlists) {
    enrichedPlaylists.push({
      ...playlist,
      tracks: playlist.tracks.map(enrich),
    });
  }

  return {
    schemaVersion: 1,
    source: "ytmusic-takeout",
    exportedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
    likedTracks: chronological(hasLikedPlaylist ? likes : datedSongs, -1).map(enrich),
    playlists: enrichedPlaylists,
    ...(playHistory.length > 0 && { playHistory }),
  };
}

export const readInput = (input: YoutubeMusicInput, now: number) =>
  Effect.try({
    try: () => {
      const data: YoutubeMusicExport =
        "source" in input
          ? input.source === "ytmusic-takeout-bundle"
            ? parseTakeout(input.files, now, input.playHistory)
            : input
          : parseTakeout(input, now);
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

export interface ResolvedYoutubeMusicPlay {
  readonly trackId: TrackId | null;
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly durationMs: number;
  readonly playedAtMs: number;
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
  const catalogById = new Map(catalog.map((row) => [row.id, row]));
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
  const names = new Set<string>();
  const byName = new Map(playlists.map((p, i) => [SearchText.foldSearchText(p.name), i]));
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
    // Assign names before filtering so a partial selection targets the same lists as preview.
    let name = source.name;
    for (let n = 2; names.has(SearchText.foldSearchText(name)); n++)
      name = source.name + " (" + n + ")";
    names.add(SearchText.foldSearchText(name));
    if (selected && !selected.has(id)) continue;
    const ids = resolve(source.tracks).map((m) => m.id);
    let index = byName.get(SearchText.foldSearchText(name));
    const collision = index !== undefined;
    if (options && ids.length) {
      const mode = options.playlistCollisionMode;
      if (mode === "create_new") {
        const baseName = name;
        for (let n = 2; index !== undefined; n++) {
          const prior = playlists[index];
          if (
            prior?.copyOf === id &&
            prior.trackIds.length === ids.length &&
            prior.trackIds.every((v, i) => v === ids[i])
          )
            break;
          name = baseName + " (" + n + ")";
          index = byName.get(SearchText.foldSearchText(name));
        }
      }
      const target = index === undefined ? undefined : playlists[index];
      const next = {
        name,
        trackIds: mode === "merge" ? [...new Set(ids)] : ids,
        ...(mode === "create_new" && { copyOf: id }),
        ...(source.description && { description: source.description }),
        ...(source.createdAtMs !== undefined && { createdAtMs: source.createdAtMs }),
      };
      if (index === undefined) {
        byName.set(SearchText.foldSearchText(name), playlists.length);
        playlists.push(next);
      } else if (mode === "replace") {
        playlists[index] = next;
      } else if (target && mode === "merge") {
        const seen = new Set(target.trackIds);
        const extra = next.trackIds.filter((v) => !seen.has(v));
        if (extra.length)
          playlists[index] = { ...target, trackIds: [...target.trackIds, ...extra] };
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

  const plays: ResolvedYoutubeMusicPlay[] = [];
  let playHistorySummary: YoutubeMusicReport["playHistory"];
  const rawHistory = options?.importHistory === false ? [] : (data.playHistory ?? []);
  if (rawHistory.length > 0) {
    let matchedPlays = 0;
    let unmatchedPlays = 0;
    let earliestAtMs = Infinity;
    let latestAtMs = -Infinity;
    for (const play of rawHistory) {
      if (play.playedAtMs < earliestAtMs) earliestAtMs = play.playedAtMs;
      if (play.playedAtMs > latestAtMs) latestAtMs = play.playedAtMs;
      const trackId = match({
        ...(play.videoId ? { videoId: play.videoId } : {}),
        title: play.title,
        artists: play.artists,
        orderIndex: 0,
      });
      if (trackId) {
        matchedPlays += 1;
        const row = catalogById.get(trackId);
        plays.push({
          trackId,
          title: row?.title ?? play.title,
          artist: row?.artist ?? play.artists.join(", "),
          album: row?.album ?? "",
          durationMs: row?.duration_ms ?? 0,
          playedAtMs: play.playedAtMs,
        });
      } else {
        unmatchedPlays += 1;
        plays.push({
          trackId: null,
          title: play.title,
          artist: play.artists.join(", "),
          album: "",
          durationMs: 0,
          playedAtMs: play.playedAtMs,
        });
      }
    }
    playHistorySummary = {
      matched: matchedPlays,
      unmatched: unmatchedPlays,
      inserted: 0,
      ...(Number.isFinite(earliestAtMs) && { earliestAtMs }),
      ...(Number.isFinite(latestAtMs) && { latestAtMs }),
    };
  }

  const report: YoutubeMusicReport = {
    likedTracks: { matched: matched.length, unmatched: liked.length - matched.length },
    playlists: sections,
    ...(playHistorySummary && { playHistory: playHistorySummary }),
    unmatchedTracks,
    ...(options?.queueMissingForAcquisition && { acquisitionCandidates: unmatchedTracks }),
  };
  return { report, favorites, playlists, plays };
}
