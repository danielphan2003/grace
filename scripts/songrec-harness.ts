// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- standalone CLI benchmark runner for SongRec acoustic profiles.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeURL from "node:url";
import {
  RecognitionRateLimitedError,
  RemoteRecognitionProvider,
  type RecognizedSong,
} from "../packages/providers/src/index.ts";
import {
  ACOUSTIC_PROFILES,
  MAX_CLIP_BYTES,
  aggregateScorecard,
  createSongRecProvider,
  formatScorecardTable,
  getAcousticProfile,
  matchRecognizedSong,
  resolveFfmpegBinary,
  resolveSongRecBinary,
  simulateClip,
  type AcousticProfile,
  type BenchmarkRunResult,
} from "../packages/providers/src/SongRecHarness.ts";

export interface OrderedPoolItem<Job, Result> {
  readonly job: Job;
  readonly result: Result;
}

export interface OrderedPool<Job, Result> {
  next(): Promise<OrderedPoolItem<Job, Result> | undefined>;
  cancel(): Promise<void>;
}

const parsePositiveInt = (raw: string | undefined): number | undefined => {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/u.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
};

export const resolveClipConcurrency = (
  options: {
    readonly override?: number | undefined;
    readonly envValue?: string | undefined;
    readonly parallelism?: number | undefined;
  } = {},
): number => {
  if (
    options.override !== undefined &&
    Number.isInteger(options.override) &&
    options.override > 0
  ) {
    return options.override;
  }
  const fromEnv = parsePositiveInt(
    "envValue" in options ? options.envValue : NodeProcess.env.GRACE_SONGREC_CLIP_CONCURRENCY,
  );
  if (fromEnv !== undefined) return fromEnv;
  const parallelism = options.parallelism ?? NodeOS.availableParallelism();
  return Math.max(1, Math.min(8, Math.floor(parallelism)));
};

export function createOrderedPool<Job, Result>(options: {
  readonly jobs: ReadonlyArray<Job>;
  readonly concurrency: number;
  readonly generate: (job: Job, index: number) => Promise<Result>;
}): OrderedPool<Job, Result> {
  const { jobs, generate } = options;
  if (jobs.length === 0) {
    return {
      next: async () => undefined,
      cancel: async () => {},
    };
  }
  const limit = Math.max(1, Math.min(jobs.length, Math.floor(options.concurrency)));
  const maxBuffered = limit;
  const completed = new Map<number, Result>();
  const waiters: Array<() => void> = [];
  let nextToStart = 0;
  let nextToYield = 0;
  let cancelled = false;
  let failure: { readonly index: number; readonly error: unknown } | null = null;

  const signal = () => {
    while (waiters.length > 0) waiters.shift()!();
  };
  const waitForSignal = () => new Promise<void>((resolve) => waiters.push(resolve));

  const worker = async (): Promise<void> => {
    while (true) {
      while (true) {
        if (cancelled || failure !== null || nextToStart >= jobs.length) return;
        if (nextToStart - nextToYield < maxBuffered) break;
        await waitForSignal();
      }
      const index = nextToStart;
      nextToStart += 1;
      try {
        const result = await generate(jobs[index]!, index);
        if (!cancelled) {
          completed.set(index, result);
        }
      } catch (error) {
        if (failure === null) failure = { index, error };
      } finally {
        signal();
      }
    }
  };

  const workersPromise = Promise.all(Array.from({ length: limit }, () => worker())).then(
    () => undefined,
  );
  let cancelPromise: Promise<void> | null = null;

  const cancel = (): Promise<void> => {
    if (cancelPromise === null) {
      cancelled = true;
      completed.clear();
      signal();
      cancelPromise = workersPromise;
    }
    return cancelPromise;
  };

  const next = async (): Promise<OrderedPoolItem<Job, Result> | undefined> => {
    while (true) {
      if (cancelled) return undefined;
      if (completed.has(nextToYield)) {
        const result = completed.get(nextToYield)!;
        completed.delete(nextToYield);
        const index = nextToYield;
        nextToYield += 1;
        signal();
        return { job: jobs[index]!, result };
      }
      if (failure !== null && failure.index === nextToYield) {
        const error = failure.error;
        await cancel();
        throw error;
      }
      if (nextToYield >= jobs.length) {
        await workersPromise;
        if (failure !== null) {
          const error = failure.error;
          await cancel();
          throw error;
        }
        return undefined;
      }
      await waitForSignal();
    }
  };

  return { next, cancel };
}

interface TrackManifestEntry {
  readonly file: string;
  readonly title: string;
  readonly artist: string;
  readonly startSec?: number;
  readonly license?: string;
}

interface PresetTrack {
  readonly slug: string;
  readonly genre: string;
  readonly title: string;
  readonly artist: string;
  readonly query?: string;
  readonly url?: string;
  readonly extension?: "m4a" | "mp3";
  readonly license?: string;
  readonly startSec: number;
}

const DIRECT_DOWNLOAD_TIMEOUT_MS = 30_000;

const ROYALTY_FREE_PRESET: readonly PresetTrack[] = [
  {
    slug: "kevin-macleod-monkeys-spinning-monkeys",
    genre: "orchestral",
    title: "Monkeys Spinning Monkeys",
    artist: "Kevin MacLeod",
    url: "https://incompetech.com/music/royalty-free/mp3-royaltyfree/Monkeys%20Spinning%20Monkeys.mp3",
    extension: "mp3",
    license: "CC BY 4.0",
    startSec: 20,
  },
  {
    slug: "kevin-macleod-carefree",
    genre: "acoustic",
    title: "Carefree",
    artist: "Kevin MacLeod",
    url: "https://incompetech.com/music/royalty-free/mp3-royaltyfree/Carefree.mp3",
    extension: "mp3",
    license: "CC BY 4.0",
    startSec: 25,
  },
  {
    slug: "ncs-cartoon-on-and-on",
    genre: "vocal-pop-edm",
    title: "On & On",
    artist: "Cartoon",
    query: "ytsearch1:Cartoon Jéja On & On feat Daniel Levi NCS Release",
    extension: "m4a",
    license: "NCS Free Release",
    startSec: 50,
  },
  {
    slug: "ncs-elektronomia-sky-high",
    genre: "electronic",
    title: "Sky High",
    artist: "Elektronomia",
    query: "ytsearch1:Elektronomia Sky High NCS Release",
    extension: "m4a",
    license: "NCS Free Release",
    startSec: 45,
  },
];

const YOUTUBE_PRESET: readonly PresetTrack[] = [
  {
    slug: "pop-the-weeknd-blinding-lights",
    genre: "pop",
    title: "Blinding Lights",
    artist: "The Weeknd",
    query: "ytsearch1:The Weeknd Blinding Lights Official Audio",
    startSec: 55,
  },
  {
    slug: "rock-queen-bohemian-rhapsody",
    genre: "rock",
    title: "Bohemian Rhapsody",
    artist: "Queen",
    query: "ytsearch1:Queen Bohemian Rhapsody Official Video",
    startSec: 70,
  },
  {
    slug: "electronic-daft-punk-get-lucky",
    genre: "electronic",
    title: "Get Lucky",
    artist: "Daft Punk",
    query: "ytsearch1:Daft Punk Get Lucky Official Audio",
    startSec: 65,
  },
  {
    slug: "acoustic-ed-sheeran-thinking-out-loud",
    genre: "acoustic",
    title: "Thinking Out Loud",
    artist: "Ed Sheeran",
    query: "ytsearch1:Ed Sheeran Thinking Out Loud Official Audio",
    startSec: 50,
  },
];

interface ParsedArgs {
  readonly tracksPath?: string;
  readonly youtubePreset: boolean;
  readonly royaltyFreePreset: boolean;
  readonly cacheDir: string;
  readonly profiles?: ReadonlyArray<AcousticProfile>;
  readonly durations?: ReadonlyArray<number>;
  readonly endpoint?: string;
  readonly jsonPath?: string;
  readonly requestIntervalMs: number;
  readonly stopOn429: boolean;
  readonly dryRun: boolean;
  readonly help: boolean;
}

const DEFAULT_REQUEST_INTERVAL_MS = 8000;

function usage(): string {
  return [
    "Usage: bun scripts/songrec-harness.ts [options]",
    "",
    "Options:",
    "  --tracks <manifest.json>   JSON array of { file, title, artist, startSec? }",
    "  --youtube-preset           Download/cache 4 diverse preset tracks via yt-dlp (default when no source flag given)",
    "  --royalty-free-preset      Download/cache 4 royalty-free tracks (CC BY 4.0 direct MP3 + NCS Free Release via yt-dlp)",
    "  --cache-dir <dir>          Cache directory for preset downloads (default: ~/.cache/grace-songrec-harness)",
    `  --profiles <comma-list>    Subset of profile IDs to run (default: all ${ACOUSTIC_PROFILES.length} profiles)`,
    "  --durations <comma-list>   Optional clip duration override in seconds (e.g. 5,8,10,12)",
    "  --endpoint <url>           Send base64 clips to POST <url>/recognition/identify instead of local SongRec",
    "  --json <path>              Write full structured JSON report to <path>",
    `  --request-interval-ms <n>  Minimum delay between live recognition calls in ms (default: ${DEFAULT_REQUEST_INTERVAL_MS}, 0 for --dry-run)`,
    "  --no-stop-on-429           Continue running after HTTP 429 rate-limit responses instead of stopping early",
    "  --env GRACE_SONGREC_CLIP_CONCURRENCY=<n>  Max parallel clip generation workers (default: min(8, CPUs))",
    "  --dry-run                  Generate clips and verify RMS/SNR/size <= 5 MiB without calling Shazam API",
    "  --help, -h                 Show this help",
    "",
    "Available profiles:",
    ...ACOUSTIC_PROFILES.map((profile) => `  ${profile.id.padEnd(29)} ${profile.description}`),
  ].join("\n");
}

function requireValue(argv: ReadonlyArray<string>, index: number, flag: string): string {
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
}

function parseArgs(argv: ReadonlyArray<string>): ParsedArgs {
  let tracksPath: string | undefined;
  let youtubePreset = false;
  let royaltyFreePreset = false;
  let cacheDir = NodePath.join(NodeOS.homedir(), ".cache", "grace-songrec-harness");
  let profiles: ReadonlyArray<AcousticProfile> | undefined;
  let durations: ReadonlyArray<number> | undefined;
  let endpoint: string | undefined;
  let jsonPath: string | undefined;
  let requestIntervalMs: number | undefined;
  let stopOn429 = true;
  let dryRun = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg) continue;
    switch (arg) {
      case "--help":
      case "-h":
        help = true;
        break;
      case "--tracks":
        tracksPath = requireValue(argv, i, arg);
        i++;
        break;
      case "--youtube-preset":
        youtubePreset = true;
        break;
      case "--royalty-free-preset":
        royaltyFreePreset = true;
        break;
      case "--cache-dir":
        cacheDir = requireValue(argv, i, arg);
        i++;
        break;
      case "--profiles": {
        const raw = requireValue(argv, i, arg);
        i++;
        const ids = raw
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean);
        if (ids.length === 0) throw new Error("--profiles must contain at least one profile ID");
        profiles = ids.map((id) => getAcousticProfile(id));
        break;
      }
      case "--durations": {
        const raw = requireValue(argv, i, arg);
        i++;
        const parsed = raw
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean)
          .map((item) => Number(item));
        if (parsed.length === 0 || parsed.some((value) => !Number.isFinite(value) || value <= 0)) {
          throw new Error("--durations must be positive comma-separated numbers in seconds");
        }
        durations = parsed;
        break;
      }
      case "--endpoint":
        endpoint = requireValue(argv, i, arg);
        i++;
        break;
      case "--json":
        jsonPath = requireValue(argv, i, arg);
        i++;
        break;
      case "--request-interval-ms": {
        const raw = Number(requireValue(argv, i, arg));
        i++;
        if (!Number.isFinite(raw) || raw < 0) {
          throw new Error("--request-interval-ms must be a non-negative number");
        }
        requestIntervalMs = Math.round(raw);
        break;
      }
      case "--no-stop-on-429":
        stopOn429 = false;
        break;
      case "--dry-run":
        dryRun = true;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (tracksPath !== undefined && (youtubePreset || royaltyFreePreset)) {
    throw new Error(
      "Conflicting source flags: do not combine --tracks with --youtube-preset or --royalty-free-preset",
    );
  }
  if (youtubePreset && royaltyFreePreset) {
    throw new Error(
      "Conflicting preset flags: choose either --youtube-preset or --royalty-free-preset",
    );
  }

  return {
    ...(tracksPath !== undefined ? { tracksPath } : {}),
    youtubePreset: youtubePreset || (tracksPath === undefined && !royaltyFreePreset),
    royaltyFreePreset,
    cacheDir,
    ...(profiles !== undefined ? { profiles } : {}),
    ...(durations !== undefined ? { durations } : {}),
    ...(endpoint !== undefined ? { endpoint } : {}),
    ...(jsonPath !== undefined ? { jsonPath } : {}),
    requestIntervalMs: requestIntervalMs ?? (dryRun ? 0 : DEFAULT_REQUEST_INTERVAL_MS),
    stopOn429,
    dryRun,
    help,
  };
}

function runCommand(command: string, args: ReadonlyArray<string>): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.execFile(
      command,
      [...args],
      { timeout: 180_000, maxBuffer: 4 * 1024 * 1024 },
      (error, _stdout, stderr) => {
        if (error) {
          const detail = stderr.trim();
          reject(
            new Error(
              detail ? `${command} failed: ${detail}` : `${command} failed: ${error.message}`,
            ),
          );
          return;
        }
        resolve();
      },
    );
    child.stdin?.end();
  });
}

async function loadTrackManifest(manifestPath: string): Promise<ReadonlyArray<TrackManifestEntry>> {
  const resolved = NodePath.resolve(manifestPath);
  const raw = JSON.parse(await NodeFSP.readFile(resolved, "utf8")) as unknown;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("Track manifest must be a non-empty JSON array");
  }
  const baseDir = NodePath.dirname(resolved);
  return raw.map((entry, index) => {
    if (!entry || typeof entry !== "object") {
      throw new Error(`Invalid manifest entry at index ${index}`);
    }
    const obj = entry as Record<string, unknown>;
    const file = typeof obj.file === "string" ? obj.file.trim() : "";
    const title = typeof obj.title === "string" ? obj.title.trim() : "";
    const artist = typeof obj.artist === "string" ? obj.artist.trim() : "";
    if (!file || !title || !artist) {
      throw new Error(`Manifest entry ${index} must define non-empty file, title, and artist`);
    }
    const startSec =
      typeof obj.startSec === "number" && Number.isFinite(obj.startSec) && obj.startSec >= 0
        ? obj.startSec
        : undefined;
    const filePath = NodePath.isAbsolute(file) ? file : NodePath.resolve(baseDir, file);
    if (!NodeFS.existsSync(filePath)) {
      throw new Error(`Track file not found for "${title}" - "${artist}": ${filePath}`);
    }
    if (startSec !== undefined) {
      return {
        file: filePath,
        title,
        artist,
        startSec,
      };
    }
    return {
      file: filePath,
      title,
      artist,
    };
  });
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = NodeFS.statSync(filePath);
    if (!stat.isFile()) return false;
    NodeFS.accessSync(filePath, NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveYtDlpBinary(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const explicit = env.YTDLP_PATH?.trim();
  if (explicit && isExecutableFile(explicit)) return explicit;

  const fromPath = Bun.which("yt-dlp");
  if (fromPath && isExecutableFile(fromPath)) return fromPath;

  try {
    const entries = NodeFS.readdirSync("/nix/store")
      .filter((entry) => /yt-dlp/u.test(entry))
      .sort()
      .reverse();
    for (const entry of entries) {
      const candidate = NodePath.join("/nix/store", entry, "bin", "yt-dlp");
      if (isExecutableFile(candidate)) return candidate;
    }
  } catch {
    // Ignore missing or unreadable /nix/store on non-Nix hosts.
  }

  return undefined;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function downloadDirectFile(url: string, outPath: string): Promise<void> {
  const partPath = `${outPath}.part`;
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(DIRECT_DOWNLOAD_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText} fetching ${url}`);
    }
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength === 0) {
      throw new Error(`Downloaded empty file from ${url}`);
    }
    await NodeFSP.writeFile(partPath, buffer);
    await NodeFSP.rename(partPath, outPath);
  } catch (err) {
    await NodeFSP.rm(partPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function loadPresetTracks(
  presets: ReadonlyArray<PresetTrack>,
  cacheDir: string,
): Promise<ReadonlyArray<TrackManifestEntry>> {
  await NodeFSP.mkdir(cacheDir, { recursive: true });
  let ytDlp: string | undefined;
  let ytDlpResolved = false;
  const tracks: Array<TrackManifestEntry> = [];

  for (const preset of presets) {
    const extension = preset.extension ?? "m4a";
    const outPath = NodePath.join(cacheDir, `${preset.slug}.${extension}`);
    const licenseTag = preset.license ? ` [${preset.license}]` : "";
    if (NodeFS.existsSync(outPath) && NodeFS.statSync(outPath).size > 0) {
      console.log(
        `cache hit${licenseTag}: ${preset.genre} | ${preset.title} - ${preset.artist} (${outPath})`,
      );
    } else if (preset.url) {
      console.log(
        `downloading${licenseTag}: ${preset.genre} | ${preset.title} - ${preset.artist} ...`,
      );
      await downloadDirectFile(preset.url, outPath);
    } else if (preset.query) {
      if (!ytDlpResolved) {
        ytDlp = resolveYtDlpBinary();
        ytDlpResolved = true;
      }
      if (!ytDlp) {
        throw new Error(
          "yt-dlp not found on PATH or /nix/store; install yt-dlp, set YTDLP_PATH, or pass --tracks <manifest.json>",
        );
      }
      console.log(
        `downloading${licenseTag}: ${preset.genre} | ${preset.title} - ${preset.artist} ...`,
      );
      await runCommand(ytDlp, [
        "--no-playlist",
        "--quiet",
        "--no-warnings",
        "-f",
        "bestaudio[ext=m4a]/bestaudio",
        "-x",
        "--audio-format",
        extension,
        "-o",
        NodePath.join(cacheDir, `${preset.slug}.%(ext)s`),
        preset.query,
      ]);
      if (!NodeFS.existsSync(outPath)) {
        throw new Error(`Expected downloaded preset audio at ${outPath}`);
      }
    } else {
      throw new Error(`Preset track "${preset.slug}" defines neither url nor query`);
    }
    tracks.push({
      file: outPath,
      title: preset.title,
      artist: preset.artist,
      startSec: preset.startSec,
      ...(preset.license !== undefined ? { license: preset.license } : {}),
    });
  }

  return tracks;
}

async function loadYoutubePreset(cacheDir: string): Promise<ReadonlyArray<TrackManifestEntry>> {
  return loadPresetTracks(YOUTUBE_PRESET, cacheDir);
}

async function loadRoyaltyFreePreset(cacheDir: string): Promise<ReadonlyArray<TrackManifestEntry>> {
  return loadPresetTracks(ROYALTY_FREE_PRESET, NodePath.join(cacheDir, "royalty-free"));
}

async function main() {
  const args = parseArgs(NodeProcess.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return;
  }

  const ffmpegPath = resolveFfmpegBinary();
  if (!ffmpegPath) {
    throw new Error("ffmpeg binary not found; set FFMPEG_PATH or install ffmpeg");
  }

  const songrecPath = args.dryRun || args.endpoint ? undefined : resolveSongRecBinary();
  if (!args.dryRun && !args.endpoint && !songrecPath) {
    throw new Error(
      "songrec binary not found; set SONGREC_PATH, install songrec, or pass --endpoint/--dry-run",
    );
  }

  const profiles = args.profiles ?? ACOUSTIC_PROFILES;
  const tracks =
    args.tracksPath !== undefined
      ? await loadTrackManifest(args.tracksPath)
      : args.royaltyFreePreset
        ? await loadRoyaltyFreePreset(args.cacheDir)
        : await loadYoutubePreset(args.cacheDir);

  const recognizer = args.dryRun
    ? undefined
    : args.endpoint
      ? new RemoteRecognitionProvider(args.endpoint)
      : createSongRecProvider(songrecPath, ffmpegPath);

  if (recognizer && recognizer.health().state !== "ready") {
    throw new Error("Recognition provider is not ready");
  }

  const mode = args.dryRun
    ? "dry-run"
    : args.endpoint
      ? `endpoint:${args.endpoint}`
      : "local-songrec";
  const clipConcurrency = resolveClipConcurrency({
    envValue: NodeProcess.env.GRACE_SONGREC_CLIP_CONCURRENCY,
  });
  console.log(
    `Running SongRec acoustic harness (${mode}) | tracks=${tracks.length} | profiles=${profiles.length} | interval=${args.requestIntervalMs}ms | stopOn429=${args.stopOn429} | clips=${clipConcurrency} | ffmpeg=${ffmpegPath}${songrecPath ? ` | songrec=${songrecPath}` : ""}`,
  );

  const results: Array<BenchmarkRunResult> = [];
  const positiveProfiles = profiles.filter((profile) => profile.expectMatch);
  const negativeProfiles = profiles.filter((profile) => !profile.expectMatch);
  let requestCount = 0;
  let stoppedOn429 = false;

  interface PositiveClipJob {
    readonly track: TrackManifestEntry;
    readonly profile: AcousticProfile;
    readonly durationSec: number;
  }
  const positiveJobs: Array<PositiveClipJob> = [];
  for (const track of tracks) {
    for (const profile of positiveProfiles) {
      const durations = args.durations ?? [profile.defaultDurationSec];
      for (const durationSec of durations) {
        positiveJobs.push({ track, profile, durationSec });
      }
    }
  }
  const positivePool = createOrderedPool({
    jobs: positiveJobs,
    concurrency: clipConcurrency,
    generate: (job) =>
      simulateClip({
        sourcePath: job.track.file,
        profileId: job.profile.id,
        ...(job.track.startSec !== undefined ? { startSec: job.track.startSec } : {}),
        durationSec: job.durationSec,
        ffmpegPath,
      }),
  });
  try {
    while (true) {
      const item = await positivePool.next();
      if (!item) break;
      const { track, profile } = item.job;
      const clip = item.result;
      const trackId = `${track.artist} - ${track.title}`;

      let recognized: RecognizedSong | null = null;
      let latencyMs = 0;
      let throttled = false;
      let rateLimitRetryAfterSec: number | undefined;
      let error: string | undefined;

      if (recognizer) {
        if (requestCount > 0 && args.requestIntervalMs > 0) {
          await sleep(args.requestIntervalMs);
        }
        requestCount++;
        const startedAt = performance.now();
        try {
          recognized = await recognizer.recognize(clip.bytes, clip.mimeType);
        } catch (err) {
          if (err instanceof RecognitionRateLimitedError) {
            throttled = true;
            rateLimitRetryAfterSec = err.retryAfterSec;
          } else {
            error = err instanceof Error ? err.message : "recognition error";
          }
        }
        latencyMs = performance.now() - startedAt;
      }

      const hasError = !args.dryRun && !throttled && error !== undefined;
      const match = args.dryRun
        ? undefined
        : matchRecognizedSong({ title: track.title, artist: track.artist }, recognized);
      const passed = args.dryRun
        ? clip.withinSizeLimit && clip.byteLength > 0 && clip.metrics.sampleCount > 0
        : Boolean(match?.matched && !throttled && !hasError);
      const noMatch = !args.dryRun && !throttled && !hasError && recognized === null;
      const wrongMatch =
        !args.dryRun && !throttled && !hasError && recognized !== null && !match?.matched;
      const missed = noMatch;

      results.push({
        trackId,
        expectedTitle: track.title,
        expectedArtist: track.artist,
        profileId: profile.id,
        group: profile.group,
        capture: profile.capture,
        expectMatch: true,
        durationSec: clip.durationSec,
        byteLength: clip.byteLength,
        withinSizeLimit: clip.withinSizeLimit,
        ...(clip.targetSnrDb !== undefined ? { targetSnrDb: clip.targetSnrDb } : {}),
        ...(clip.actualSnrDb !== undefined ? { actualSnrDb: clip.actualSnrDb } : {}),
        rmsDbfs: clip.metrics.rmsDbfs,
        latencyMs,
        recognized,
        ...(match !== undefined ? { match } : {}),
        passed,
        missed,
        noMatch,
        wrongMatch,
        falsePositive: false,
        throttled,
        ...(error !== undefined ? { error } : {}),
      });

      if (throttled && args.stopOn429) {
        console.error(
          `Stopping early on HTTP 429 rate limit (retry-after ${rateLimitRetryAfterSec ?? 60}s). Pass --no-stop-on-429 to continue.`,
        );
        stoppedOn429 = true;
        break;
      }
    }
  } finally {
    await positivePool.cancel();
  }

  // Negative controls are deterministic and independent of source tracks, so run once per duration.
  const referenceTrack = tracks[0]!;
  if (!stoppedOn429) {
    interface NegativeClipJob {
      readonly profile: AcousticProfile;
      readonly durationSec: number;
    }
    const negativeJobs: Array<NegativeClipJob> = [];
    for (const profile of negativeProfiles) {
      const durations = args.durations ?? [profile.defaultDurationSec];
      for (const durationSec of durations) {
        negativeJobs.push({ profile, durationSec });
      }
    }
    const negativePool = createOrderedPool({
      jobs: negativeJobs,
      concurrency: clipConcurrency,
      generate: (job) =>
        simulateClip({
          sourcePath: referenceTrack.file,
          profileId: job.profile.id,
          durationSec: job.durationSec,
          ffmpegPath,
        }),
    });
    try {
      while (true) {
        const item = await negativePool.next();
        if (!item) break;
        const { profile } = item.job;
        const clip = item.result;

        let recognized: RecognizedSong | null = null;
        let latencyMs = 0;
        let throttled = false;
        let rateLimitRetryAfterSec: number | undefined;
        let error: string | undefined;

        if (recognizer) {
          if (requestCount > 0 && args.requestIntervalMs > 0) {
            await sleep(args.requestIntervalMs);
          }
          requestCount++;
          const startedAt = performance.now();
          try {
            recognized = await recognizer.recognize(clip.bytes, clip.mimeType);
          } catch (err) {
            if (err instanceof RecognitionRateLimitedError) {
              throttled = true;
              rateLimitRetryAfterSec = err.retryAfterSec;
            } else {
              error = err instanceof Error ? err.message : "recognition error";
            }
          }
          latencyMs = performance.now() - startedAt;
        }

        const hasError = !args.dryRun && !throttled && error !== undefined;
        const falsePositive = !args.dryRun && !throttled && !hasError && recognized !== null;
        const passed = args.dryRun
          ? clip.withinSizeLimit && clip.byteLength > 0 && clip.metrics.sampleCount > 0
          : recognized === null && !throttled && !hasError;

        results.push({
          trackId: "<negative-control>",
          expectedTitle: "",
          expectedArtist: "",
          profileId: profile.id,
          group: profile.group,
          capture: profile.capture,
          expectMatch: false,
          durationSec: clip.durationSec,
          byteLength: clip.byteLength,
          withinSizeLimit: clip.withinSizeLimit,
          ...(clip.targetSnrDb !== undefined ? { targetSnrDb: clip.targetSnrDb } : {}),
          ...(clip.actualSnrDb !== undefined ? { actualSnrDb: clip.actualSnrDb } : {}),
          rmsDbfs: clip.metrics.rmsDbfs,
          latencyMs,
          recognized,
          passed,
          missed: false,
          noMatch: false,
          wrongMatch: false,
          falsePositive,
          throttled,
          ...(error !== undefined ? { error } : {}),
        });

        if (throttled && args.stopOn429) {
          console.error(
            `Stopping early on HTTP 429 rate limit (retry-after ${rateLimitRetryAfterSec ?? 60}s). Pass --no-stop-on-429 to continue.`,
          );
          stoppedOn429 = true;
          break;
        }
      }
    } finally {
      await negativePool.cancel();
    }
  }

  const scorecard = aggregateScorecard(results);
  console.log(formatScorecardTable(scorecard, results, { dryRun: args.dryRun }));
  if (stoppedOn429) {
    console.log(
      `Partial run summary: stopped early after ${results.length} run(s) due to HTTP 429 rate limit.`,
    );
  }

  const oversized = results.filter((row) => !row.withinSizeLimit);
  if (oversized.length > 0) {
    console.error(
      `WARNING: ${oversized.length} generated clip(s) exceeded ${MAX_CLIP_BYTES} bytes (5 MiB limit).`,
    );
  }

  if (args.jsonPath) {
    const outPath = NodePath.resolve(args.jsonPath);
    await NodeFSP.mkdir(NodePath.dirname(outPath), { recursive: true });
    await NodeFSP.writeFile(
      outPath,
      `${JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          mode,
          dryRun: args.dryRun,
          requestIntervalMs: args.requestIntervalMs,
          stopOn429: args.stopOn429,
          stoppedOn429,
          ...(args.endpoint !== undefined ? { endpoint: args.endpoint } : {}),
          ...(songrecPath !== undefined ? { songrecPath } : {}),
          ffmpegPath,
          maxClipBytes: MAX_CLIP_BYTES,
          tracks: tracks.map((track) => ({
            title: track.title,
            artist: track.artist,
            startSec: track.startSec ?? 0,
            ...(track.license !== undefined ? { license: track.license } : {}),
          })),
          scorecard,
          results,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    console.log(`JSON report written to ${outPath}`);
  }

  if (args.dryRun && oversized.length > 0) {
    process.exitCode = 1;
  }
}

if (NodeProcess.argv[1] === NodeURL.fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
