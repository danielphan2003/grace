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
import { csvRows } from "./Csv.ts";
import { normalizeSongText as normalize } from "./SearchText.ts";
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

    const rows = csvRows(file.content, () => new InvalidYoutubeMusicExport());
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

function fitMonotonicLikedTimestamps(
  count: number,
  observedMs: readonly (number | undefined)[],
  ceilingMs: number,
): number[] {
  if (count <= 0) return [];
  const blocks: Array<{ sum: number; count: number; indices: number[] }> = [];
  for (let i = 0; i < count; i++) {
    const obs = observedMs[i];
    if (obs === undefined || !Number.isFinite(obs)) continue;
    blocks.push({ sum: obs, count: 1, indices: [i] });
    while (blocks.length >= 2) {
      const prev = blocks[blocks.length - 2]!;
      const last = blocks[blocks.length - 1]!;
      if (prev.sum / prev.count >= last.sum / last.count) break;
      blocks.pop();
      prev.sum += last.sum;
      prev.count += last.count;
      prev.indices.push(...last.indices);
    }
  }

  const fitted = new Map<number, number>();
  for (const block of blocks) {
    const avg = Math.trunc(block.sum / block.count);
    for (const idx of block.indices) fitted.set(idx, avg);
  }

  const known = [...fitted.keys()].sort((a, b) => a - b);
  const timestamps: number[] = new Array<number>(count);
  if (known.length === 0) {
    for (let i = 0; i < count; i++) timestamps[i] = ceilingMs - i * 1000;
    return timestamps;
  }

  let cursor = 0;
  for (let i = 0; i < count; i++) {
    const exact = fitted.get(i);
    if (exact !== undefined) {
      timestamps[i] = exact;
      while (cursor < known.length && known[cursor]! <= i) cursor++;
      continue;
    }
    const rightIdx = cursor < known.length ? known[cursor] : undefined;
    const leftIdx = cursor > 0 ? known[cursor - 1] : undefined;
    if (leftIdx !== undefined && rightIdx !== undefined) {
      const leftVal = fitted.get(leftIdx)!;
      const rightVal = fitted.get(rightIdx)!;
      const frac = (i - leftIdx) / (rightIdx - leftIdx);
      timestamps[i] = Math.trunc(leftVal + frac * (rightVal - leftVal));
    } else if (leftIdx !== undefined) {
      timestamps[i] = fitted.get(leftIdx)! - (i - leftIdx) * 1000;
    } else {
      timestamps[i] = fitted.get(rightIdx!)! + (rightIdx! - i) * 1000;
    }
  }

  let prev = ceilingMs + 1000;
  for (let i = 0; i < count; i++) {
    const next = Math.min(timestamps[i]!, prev - 1000);
    timestamps[i] = next;
    prev = next;
  }
  return timestamps;
}

function mergeTakeoutWithSnippet(
  takeout: YoutubeMusicExport,
  snippet: YoutubeMusicExport,
): YoutubeMusicExport {
  const snippetByVideoId = new Map<string, YoutubeMusicTrack>();
  for (const track of snippet.likedTracks) {
    if (track.videoId) snippetByVideoId.set(track.videoId, track);
  }
  for (const playlist of snippet.playlists) {
    for (const track of playlist.tracks) {
      if (track.videoId && !snippetByVideoId.has(track.videoId)) {
        snippetByVideoId.set(track.videoId, track);
      }
    }
  }

  const takeoutDatesByVideoId = new Map<string, number>();
  for (const track of takeout.likedTracks) {
    if (track.videoId && track.addedAtMs !== undefined) {
      const existing = takeoutDatesByVideoId.get(track.videoId);
      if (existing === undefined || track.addedAtMs < existing) {
        takeoutDatesByVideoId.set(track.videoId, track.addedAtMs);
      }
    }
  }
  const historyEarliestByVideoId = new Map<string, number>();
  let maxPlayAtMs = -Infinity;
  for (const play of takeout.playHistory ?? []) {
    if (play.playedAtMs > maxPlayAtMs) maxPlayAtMs = play.playedAtMs;
    if (!play.videoId) continue;
    const existing = historyEarliestByVideoId.get(play.videoId);
    if (existing === undefined || play.playedAtMs < existing) {
      historyEarliestByVideoId.set(play.videoId, play.playedAtMs);
    }
  }

  const enrichFromSnippet = (track: YoutubeMusicTrack): YoutubeMusicTrack => {
    const ref = track.videoId ? snippetByVideoId.get(track.videoId) : undefined;
    const fallbackAddedAt =
      track.addedAtMs ??
      (track.videoId ? takeoutDatesByVideoId.get(track.videoId) : undefined) ??
      (track.videoId ? historyEarliestByVideoId.get(track.videoId) : undefined);
    if (!ref) {
      return fallbackAddedAt !== undefined && track.addedAtMs === undefined
        ? { ...track, addedAtMs: fallbackAddedAt }
        : track;
    }
    const useRefTitle = !track.artists.length || track.title === track.videoId;
    return {
      ...track,
      title: useRefTitle ? ref.title : track.title,
      artists: track.artists.length ? track.artists : ref.artists,
      ...(track.album ? { album: track.album } : ref.album ? { album: ref.album } : {}),
      ...(track.durationMs !== undefined
        ? { durationMs: track.durationMs }
        : ref.durationMs !== undefined
          ? { durationMs: ref.durationMs }
          : {}),
      ...(fallbackAddedAt !== undefined ? { addedAtMs: fallbackAddedAt } : {}),
    };
  };

  // Preserve Snippet's authoritative newest-to-oldest Liked Music order using monotonic
  // timestamp fitting, then append any Takeout-only tracks strictly below it.
  const seenVideoIds = new Set<string>();
  const seenMetaKeys = new Set<string>();
  const metaKey = (t: YoutubeMusicTrack) => {
    const title = normalize(t.title);
    const artist = normalize(t.artists[0] ?? "");
    return title && artist ? `${artist}\0${title}` : "";
  };

  const snippetOrdered: YoutubeMusicTrack[] = [];
  const snippetObserved: Array<number | undefined> = [];
  const sortedSnippetLikes = [...snippet.likedTracks].sort((a, b) => a.orderIndex - b.orderIndex);
  let maxExplicitSnippetAddedAt = -Infinity;
  for (const track of sortedSnippetLikes) {
    if (track.addedAtMs !== undefined && track.addedAtMs > maxExplicitSnippetAddedAt) {
      maxExplicitSnippetAddedAt = track.addedAtMs;
    }
    const enriched = enrichFromSnippet(track);
    if (enriched.videoId) {
      if (seenVideoIds.has(enriched.videoId)) continue;
      seenVideoIds.add(enriched.videoId);
    }
    const mk = metaKey(enriched);
    if (mk) seenMetaKeys.add(mk);
    snippetOrdered.push(enriched);
    snippetObserved.push(enriched.addedAtMs);
  }

  const takeoutExtras: YoutubeMusicTrack[] = [];
  for (const track of takeout.likedTracks) {
    const enriched = enrichFromSnippet(track);
    if (enriched.videoId && seenVideoIds.has(enriched.videoId)) continue;
    const mk = metaKey(enriched);
    if (mk && seenMetaKeys.has(mk)) continue;
    if (enriched.videoId) seenVideoIds.add(enriched.videoId);
    if (mk) seenMetaKeys.add(mk);
    takeoutExtras.push({ ...enriched, orderIndex: takeoutExtras.length });
  }

  const takeoutExportedMs = Date.parse(takeout.exportedAt);
  const snippetExportedMs = Date.parse(snippet.exportedAt);
  const exportedCeilingMs =
    Number.isFinite(takeoutExportedMs) && Number.isFinite(snippetExportedMs)
      ? Math.min(takeoutExportedMs, snippetExportedMs)
      : Number.isFinite(takeoutExportedMs)
        ? takeoutExportedMs
        : snippetExportedMs;
  const ceilingMs =
    Number.isFinite(maxPlayAtMs) &&
    maxPlayAtMs < exportedCeilingMs &&
    maxExplicitSnippetAddedAt <= maxPlayAtMs
      ? maxPlayAtMs
      : exportedCeilingMs;

  let mergedLikes: YoutubeMusicTrack[];
  if (snippetOrdered.length > 0) {
    const fittedTimestamps = fitMonotonicLikedTimestamps(
      snippetOrdered.length,
      snippetObserved,
      ceilingMs,
    );
    mergedLikes = [];
    for (let orderIndex = 0; orderIndex < snippetOrdered.length; orderIndex++) {
      mergedLikes.push({
        ...snippetOrdered[orderIndex]!,
        addedAtMs: fittedTimestamps[orderIndex]!,
        orderIndex,
      });
    }
    let prev = fittedTimestamps[fittedTimestamps.length - 1] ?? ceilingMs;
    for (const track of chronological(takeoutExtras, -1)) {
      const next = Math.min(track.addedAtMs ?? prev - 1000, prev - 1000);
      prev = next;
      mergedLikes.push({ ...track, addedAtMs: next, orderIndex: mergedLikes.length });
    }
  } else {
    mergedLikes = chronological(takeoutExtras, -1);
  }

  // Merge playlists: keep Snippet's complete metadata and enrich with Takeout timestamps/descriptions; append any Takeout-only playlists enriched from Snippet.
  const takeoutByExternalId = new Map<string, YoutubeMusicExport["playlists"][number]>();
  const takeoutByName = new Map<string, YoutubeMusicExport["playlists"][number]>();
  for (const playlist of takeout.playlists) {
    if (playlist.externalId) takeoutByExternalId.set(playlist.externalId, playlist);
    const folded = SearchText.foldSearchText(playlist.name);
    if (!takeoutByName.has(folded)) takeoutByName.set(folded, playlist);
  }
  const usedTakeoutPlaylists = new Set<YoutubeMusicExport["playlists"][number]>();
  const mergedPlaylists: YoutubeMusicExport["playlists"][number][] = [];
  for (const playlist of snippet.playlists) {
    const matchTakeout =
      (playlist.externalId ? takeoutByExternalId.get(playlist.externalId) : undefined) ??
      takeoutByName.get(SearchText.foldSearchText(playlist.name));
    const perPlaylistDates = new Map<string, number>();
    if (matchTakeout) {
      usedTakeoutPlaylists.add(matchTakeout);
      for (const t of matchTakeout.tracks) {
        if (t.videoId && t.addedAtMs !== undefined && !perPlaylistDates.has(t.videoId)) {
          perPlaylistDates.set(t.videoId, t.addedAtMs);
        }
      }
    }
    const mergedTracks: YoutubeMusicTrack[] = [];
    for (const track of playlist.tracks) {
      const addedAtMs =
        track.addedAtMs ?? (track.videoId ? perPlaylistDates.get(track.videoId) : undefined);
      mergedTracks.push({
        ...track,
        ...(addedAtMs !== undefined ? { addedAtMs } : {}),
        orderIndex: mergedTracks.length,
      });
    }
    const description = playlist.description || matchTakeout?.description;
    const createdAtMs = playlist.createdAtMs ?? matchTakeout?.createdAtMs;
    mergedPlaylists.push({
      ...(playlist.externalId ? { externalId: playlist.externalId } : {}),
      name: playlist.name,
      ...(description ? { description } : {}),
      ...(createdAtMs !== undefined ? { createdAtMs } : {}),
      orderIndex: mergedPlaylists.length,
      tracks: mergedTracks,
    });
  }
  for (const playlist of takeout.playlists) {
    if (usedTakeoutPlaylists.has(playlist)) continue;
    mergedPlaylists.push({
      ...playlist,
      orderIndex: mergedPlaylists.length,
      tracks: playlist.tracks.map(enrichFromSnippet),
    });
  }

  return {
    schemaVersion: 1,
    source: "ytmusic-takeout",
    exportedAt: takeout.exportedAt,
    likedTracks: mergedLikes,
    playlists: mergedPlaylists,
    ...(takeout.playHistory && takeout.playHistory.length > 0
      ? { playHistory: takeout.playHistory }
      : {}),
  };
}

export const readInput = (input: YoutubeMusicInput, now: number) =>
  Effect.try({
    try: () => {
      let data: YoutubeMusicExport;
      if ("source" in input) {
        if (input.source === "ytmusic-takeout-bundle") {
          const parsedTakeout = parseTakeout(input.files, now, input.playHistory);
          data = input.snippetExport
            ? mergeTakeoutWithSnippet(parsedTakeout, input.snippetExport)
            : parsedTakeout;
        } else {
          data = input;
        }
      } else {
        data = parseTakeout(input, now);
      }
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

export interface MissingOnDemandTrackSpec {
  readonly trackId: TrackId;
  readonly videoId: string;
  readonly title: string;
  readonly artist: string;
  readonly artists: readonly string[];
  readonly album: string;
  readonly durationMs: number;
}

const YOUTUBE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/u;

function isImportableMissingTrack(
  track: YoutubeMusicTrack,
): track is YoutubeMusicTrack & { readonly videoId: string } {
  if (!track.videoId || !YOUTUBE_VIDEO_ID_RE.test(track.videoId)) return false;
  const title = track.title.trim();
  if (!title || title === track.videoId) return false;
  return track.artists.some((artist) => artist.trim().length > 0);
}

const PAREN_NOISE_RE =
  /[([{][^)\]}]*(?:official|lyric|audio|video|m\/?v|remaster|visualizer|hd|4k|hq|prod\.?|feat\.?|ft\.?|cung voi|with |taylor'?s version|from ["'“”]|ost|single version|album version|explicit|clean|radio edit)[^)\]}]*[)\]}]/giu;
const FEAT_TAIL_RE = /\s+(?:feat\.?|ft\.?|featuring|cung voi)\s+.*$/iu;
const ARTIST_SPLIT_RE = /\s*(?:,|&|\/|;|\bfeat\.?\b|\bft\.?\b|\bx\b|\bwith\b|·|、)\s*/iu;
const PAREN_ALIAS_RE = /\(([^)]+)\)/gu;

function cleanTitle(folded: string): string {
  return SearchText.stripSongPunctuation(
    folded.replace(PAREN_NOISE_RE, " ").replace(FEAT_TAIL_RE, " "),
  );
}

function artistAliases(raw: string | readonly string[]): string[] {
  const out = new Set<string>();
  const items: string[] = [];
  if (typeof raw === "string") {
    items.push(raw);
  } else {
    for (const entry of raw) items.push(entry);
    if (raw.length > 1) items.push(raw.join(", "));
  }
  for (const item of items) {
    const full = normalize(item);
    if (full) out.add(full);
    for (const match of item.matchAll(PAREN_ALIAS_RE)) {
      const inner = normalize(match[1] ?? "");
      if (inner) out.add(inner);
    }
    const withoutParen = item.replace(/\([^)]*\)/gu, " ");
    const stripped = normalize(withoutParen);
    if (stripped) out.add(stripped);
    for (const part of withoutParen.split(ARTIST_SPLIT_RE)) {
      const token = normalize(part);
      if (token) out.add(token);
    }
  }
  return [...out];
}

const key = (artist: string, title: string) => artist + "\n" + title;

export interface YoutubeMusicMatcher {
  (track: YoutubeMusicTrack): TrackId | undefined;
  readonly add: (rows: ReadonlyArray<CatalogRow>) => void;
}

const MAX_MATCH_CACHE = 65_536;

const trackMatchKey = (track: YoutubeMusicTrack): string =>
  JSON.stringify([track.title, track.artists, track.album ?? null, track.durationMs ?? null]);

export function createMatcher(catalog: ReadonlyArray<CatalogRow>): YoutubeMusicMatcher {
  const videos = new Map<string, string>();
  const exactIndex = new Map<string, CatalogRow[]>();
  const cleanIndex = new Map<string, CatalogRow[]>();
  const stringAliasCache = new Map<string, string[]>();
  const listAliasCache = new Map<string, string[]>();
  const matchCache = new Map<string, TrackId | undefined>();

  const cachedArtistAliases = (raw: string | readonly string[]): string[] => {
    if (typeof raw === "string") {
      const cached = stringAliasCache.get(raw);
      if (cached !== undefined) return cached;
      const aliases = artistAliases(raw);
      stringAliasCache.set(raw, aliases);
      return aliases;
    }
    const cacheKey = JSON.stringify(raw);
    const cached = listAliasCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const aliases = artistAliases(raw);
    listAliasCache.set(cacheKey, aliases);
    return aliases;
  };

  const addToIndex = (
    index: Map<string, CatalogRow[]>,
    indexKey: string,
    row: CatalogRow,
    ordered: boolean,
  ) => {
    const group = index.get(indexKey);
    if (group === undefined) {
      index.set(indexKey, [row]);
      return;
    }
    if (!ordered) {
      group.push(row);
      return;
    }
    let position = group.length;
    while (position > 0 && group[position - 1]!.id > row.id) position -= 1;
    group.splice(position, 0, row);
  };

  const indexRow = (row: CatalogRow, ordered: boolean) => {
    if (row.file_path.startsWith("youtube://")) videos.set(row.file_path.slice(10), row.id);
    const foldedTitle = SearchText.foldSearchText(row.title);
    const exactTitle = SearchText.stripSongPunctuation(foldedTitle);
    const cleanedTitle = cleanTitle(foldedTitle);
    const aliases = cachedArtistAliases(row.artist);
    for (const alias of aliases) {
      if (exactTitle) {
        addToIndex(exactIndex, key(alias, exactTitle), row, ordered);
      }
      if (cleanedTitle) {
        addToIndex(cleanIndex, key(alias, cleanedTitle), row, ordered);
      }
    }
  };

  for (const row of catalog) indexRow(row, false);

  const add = (rows: ReadonlyArray<CatalogRow>) => {
    const sorted = [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const row of sorted) indexRow(row, true);
    matchCache.clear();
  };

  const bestMatch = (
    index: ReadonlyMap<string, ReadonlyArray<CatalogRow>>,
    aliases: readonly string[],
    title: string,
    trackDurationMs: number | undefined,
    albumNorm: string,
    tolerance: { readonly cap: number; readonly floor: number; readonly ratio: number },
    penalty: number,
  ): CatalogRow | undefined => {
    let best: CatalogRow | undefined;
    let score = Infinity;
    for (const alias of aliases) {
      for (const row of index.get(key(alias, title)) ?? []) {
        const diff =
          trackDurationMs && row.duration_ms ? Math.abs(trackDurationMs - row.duration_ms) : 0;
        const maxDiff = row.duration_ms
          ? Math.min(
              tolerance.cap,
              Math.max(tolerance.floor, Math.round(row.duration_ms * tolerance.ratio)),
            )
          : tolerance.floor;
        if (diff > maxDiff) continue;
        const rank = diff + (albumNorm && albumNorm !== normalize(row.album) ? 4_000 : 0) + penalty;
        if (rank < score) {
          best = row;
          score = rank;
        }
      }
    }
    return best;
  };

  const matchMetadata = (track: YoutubeMusicTrack): TrackId | undefined => {
    const foldedTitle = SearchText.foldSearchText(track.title);
    const exactTitle = SearchText.stripSongPunctuation(foldedTitle);
    if (!exactTitle) return;
    const aliases = cachedArtistAliases(track.artists);
    if (aliases.length === 0) return;
    const albumNorm = track.album ? normalize(track.album) : "";

    // Pass 1: exact normalized title + any artist alias (proportional 4% tolerance, 5s..10s).
    const exactMatch = bestMatch(
      exactIndex,
      aliases,
      exactTitle,
      track.durationMs,
      albumNorm,
      { cap: 10_000, floor: 5_000, ratio: 0.04 },
      0,
    );
    if (exactMatch) return TrackId.make(exactMatch.id);

    // Pass 2: cleaned title (stripping official/remaster/feat suffixes) + tighter 3% tolerance (4s..6s).
    const cleanedTitle = cleanTitle(foldedTitle);
    if (!cleanedTitle) return;
    const cleanedMatch = bestMatch(
      cleanIndex,
      aliases,
      cleanedTitle,
      track.durationMs,
      albumNorm,
      { cap: 6_000, floor: 4_000, ratio: 0.03 },
      1_000,
    );
    return cleanedMatch && TrackId.make(cleanedMatch.id);
  };

  const match = Object.assign(
    (track: YoutubeMusicTrack): TrackId | undefined => {
      const video = track.videoId && videos.get(track.videoId);
      if (video) return TrackId.make(video);
      const cacheKey = trackMatchKey(track);
      if (matchCache.has(cacheKey)) return matchCache.get(cacheKey);
      const result = matchMetadata(track);
      if (matchCache.size >= MAX_MATCH_CACHE) {
        const oldest = matchCache.keys().next().value;
        if (oldest !== undefined) matchCache.delete(oldest);
      }
      matchCache.set(cacheKey, result);
      return result;
    },
    { add },
  );
  return match;
}

const ordered = <T extends { orderIndex: number }>(items: readonly T[]) =>
  [...items].sort((a, b) => a.orderIndex - b.orderIndex);

const playlistKey = (
  source: { readonly externalId?: string | undefined; readonly name: string },
  keys: Set<string>,
): string => {
  const root = source.externalId ?? source.name;
  let id = root;
  for (let n = 2; keys.has(id); n++) id = root + "#" + n;
  keys.add(id);
  return id;
};

export function collectMissingTracksToCreate(
  data: YoutubeMusicExport,
  catalog: readonly CatalogRow[],
  options: YoutubeMusicCommit,
  existingMatcher?: YoutubeMusicMatcher,
): MissingOnDemandTrackSpec[] {
  const match = existingMatcher ?? createMatcher(catalog);
  const existingIds = new Set(catalog.map((row) => row.id));
  const selected = new Set(options.selectedPlaylists);
  const specs: MissingOnDemandTrackSpec[] = [];
  const seenVideoIds = new Set<string>();

  const consider = (rows: readonly YoutubeMusicTrack[]) => {
    for (const track of ordered(rows)) {
      if (match(track)) continue;
      if (!isImportableMissingTrack(track)) continue;
      if (seenVideoIds.has(track.videoId)) continue;
      const trackId = TrackId.make(`od_yt_${track.videoId}`);
      if (existingIds.has(trackId)) continue;
      seenVideoIds.add(track.videoId);
      const artists = track.artists.map((a) => a.trim()).filter((a) => a.length > 0);
      specs.push({
        trackId,
        videoId: track.videoId,
        title: track.title.trim(),
        artist: artists.join(", "),
        artists,
        album: track.album?.trim() || "On Demand",
        durationMs: track.durationMs ?? 0,
      });
    }
  };

  if (options.importLiked) {
    consider(data.likedTracks);
  }
  const keys = new Set<string>();
  for (const source of ordered(data.playlists)) {
    const id = playlistKey(source, keys);
    if (!selected.has(id)) continue;
    consider(source.tracks);
  }
  return specs;
}

export function planImport(
  data: YoutubeMusicExport,
  catalog: readonly CatalogRow[],
  existing: readonly LibraryPlaylist[],
  options?: YoutubeMusicCommit,
  meta?: { readonly acquisitionAvailable?: boolean; readonly createdTracks?: number },
  existingMatcher?: YoutubeMusicMatcher,
) {
  const match = existingMatcher ?? createMatcher(catalog);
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
    let importableMissing = 0;
    for (const track of ordered(rows)) {
      const id = match(track);
      if (id) matches.push({ id, track });
      else {
        if (isImportableMissingTrack(track)) importableMissing += 1;
        const uk = unmatchedKey(track);
        if (!unmatchedKeys.has(uk)) {
          unmatchedKeys.add(uk);
          unmatchedTracks.push(track);
        }
      }
    }
    return { matches, importableMissing };
  };
  const liked = options?.importLiked === false ? [] : data.likedTracks;
  const likedResolved = resolve(liked);
  const base = Date.parse(data.exportedAt);
  let previous = Infinity;
  for (const { id, track } of likedResolved.matches) {
    if (favorites.has(id)) continue;
    previous = Math.min(previous - 1, track.addedAtMs ?? base - track.orderIndex * 1000);
    favorites.set(id, previous);
  }
  for (const source of ordered(data.playlists)) {
    const id = playlistKey(source, keys);
    // Assign names before filtering so a partial selection targets the same lists as preview.
    let name = source.name;
    for (let n = 2; names.has(SearchText.foldSearchText(name)); n++)
      name = source.name + " (" + n + ")";
    names.add(SearchText.foldSearchText(name));
    if (selected && !selected.has(id)) continue;
    const resolved = resolve(source.tracks);
    const ids = resolved.matches.map((m) => m.id);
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
      ...(resolved.importableMissing > 0 && { importableMissing: resolved.importableMissing }),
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
    likedTracks: {
      matched: likedResolved.matches.length,
      unmatched: liked.length - likedResolved.matches.length,
      ...(likedResolved.importableMissing > 0 && {
        importableMissing: likedResolved.importableMissing,
      }),
    },
    playlists: sections,
    ...(playHistorySummary && { playHistory: playHistorySummary }),
    unmatchedTracks,
    ...(options?.queueMissingForAcquisition && { acquisitionCandidates: unmatchedTracks }),
    ...(meta?.acquisitionAvailable !== undefined && {
      acquisitionAvailable: meta.acquisitionAvailable,
    }),
    ...(meta?.createdTracks !== undefined && { createdTracks: meta.createdTracks }),
  };
  return { report, favorites, playlists, plays };
}
