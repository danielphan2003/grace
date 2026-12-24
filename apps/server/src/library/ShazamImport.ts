// @effect-diagnostics nodeBuiltinImport:off -- Stable per-user memory IDs for idempotent imports.
import * as NodeCrypto from "node:crypto";

import { MemoryId, type UserId } from "@grace/contracts";
import * as Schema from "effect/Schema";
import { csvRows } from "./Csv.ts";
import { normalizeSongText } from "./SearchText.ts";

export class InvalidShazamExport extends Schema.TaggedError<InvalidShazamExport>()(
  "InvalidShazamExport",
  {},
) {
  override get message() {
    return "Invalid SyncedSongs.csv";
  }
}

export function songKey(artist: string, title: string) {
  return JSON.stringify([
    normalizeSongText(artist) || artist.trim(),
    normalizeSongText(title) || title.trim(),
  ]);
}

interface Listen {
  artist: string;
  title: string;
  key: string;
  heardAtMs: number;
  placeLabel?: string;
}

function location(lat: string, lon: string) {
  if (!lat || !lon) return;
  const latitude = Number(lat);
  const longitude = Number(lon);
  if (!(Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180)) return;
  return latitude.toFixed(4) + ", " + longitude.toFixed(4);
}

export function parseShazam(csv: string) {
  const [header, ...rows] = csvRows(csv, () => new InvalidShazamExport(), 50000);
  const names = header?.map((field) => field.toLowerCase()) ?? [];
  const columns = ["artist", "title", "status", "date", "longitude", "latitude"].map((name) =>
    names.indexOf(name),
  );
  if (columns.some((index) => index < 0) || !rows.length) throw new InvalidShazamExport();
  const valid: Listen[] = [];
  for (const row of rows) {
    const [artist, title, , date, lon = "", lat = ""] = columns.map((index) => row[index]);
    const heardAtMs =
      date && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)$/u.test(date)
        ? Date.parse(date)
        : NaN;
    if (!artist || !title || !(heardAtMs >= 0)) continue;
    const placeLabel = location(lat, lon);
    valid.push({
      artist,
      title,
      heardAtMs,
      key: songKey(artist, title),
      ...(placeLabel && { placeLabel }),
    });
  }
  if (!valid.length) throw new InvalidShazamExport();
  const listens: Listen[] = [];
  const last = new Map<string, Listen>();
  for (const listen of valid.sort((a, b) => a.heardAtMs - b.heardAtMs)) {
    const previous = last.get(listen.key);
    if (previous && listen.heardAtMs - previous.heardAtMs <= 15 * 60_000) {
      if (listen.placeLabel) previous.placeLabel ??= listen.placeLabel;
    } else {
      last.set(listen.key, listen);
      listens.push(listen);
    }
  }
  return {
    rows: rows.length,
    invalid: rows.length - valid.length,
    duplicates: valid.length - listens.length,
    listens,
  };
}

export function memoryId(userId: UserId, listen: Listen) {
  const digest = NodeCrypto.createHash("sha256")
    .update(JSON.stringify([userId, listen.key, listen.heardAtMs]))
    .digest("hex");
  return MemoryId.make("mem_shazam_" + digest);
}
