// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- uses node:fs recursive inotify watcher with debounced rescan timers.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const WATCHED_EXTENSIONS = new Set([
  ".flac",
  ".opus",
  ".m4a",
  ".aac",
  ".mp3",
  ".alac",
  ".wav",
  ".ttml",
  ".elrc",
  ".lrc",
  ".txt",
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".avif",
]);

const IGNORED_TEMP_SUFFIXES = [".tmp", ".part", ".crdownload", ".swp", ".swx", "~"];

const MAX_DEBOUNCE_PATHS = 256;

export const shouldTriggerLibraryScan = (filename: string | null | undefined): boolean => {
  if (filename === null || filename === undefined) return true;
  const trimmed = filename.trim();
  if (trimmed.length === 0) return true;
  const base = NodePath.basename(trimmed);
  if (base.startsWith(".")) return false;
  const lower = base.toLowerCase();
  if (IGNORED_TEMP_SUFFIXES.some((suffix) => lower.endsWith(suffix))) return false;
  const ext = NodePath.extname(lower);
  if (ext.length === 0) return true;
  return WATCHED_EXTENSIONS.has(ext);
};

export interface LibraryWatcherHandle {
  readonly close: () => void;
}

export interface MusicDirWatcherDeps {
  readonly watch?: (
    dir: string,
    options: { readonly recursive: true },
    listener: (eventType: string, filename: string | Buffer | null) => void,
  ) => {
    on(event: "error", listener: (error: unknown) => void): unknown;
    close(): void;
  };
  readonly schedule?: (callback: () => void, delayMs: number) => () => void;
}

export const startMusicDirWatcher = (options: {
  readonly dir: string;
  readonly debounceMs: number;
  readonly onTrigger: (changedPaths: ReadonlyArray<string> | null) => void;
  readonly onError?: (error: unknown) => void;
  readonly deps?: MusicDirWatcherDeps;
}): LibraryWatcherHandle | undefined => {
  let cancelTimer: (() => void) | undefined;
  let closed = false;
  let fullScanPending = false;
  const pendingPaths = new Set<string>();

  const watch: NonNullable<MusicDirWatcherDeps["watch"]> =
    options.deps?.watch ??
    ((dir, watchOptions, listener) =>
      NodeFS.watch(dir, watchOptions, (eventType, filename) => listener(eventType, filename)));
  const scheduleTimer: NonNullable<MusicDirWatcherDeps["schedule"]> =
    options.deps?.schedule ??
    ((callback, delayMs) => {
      const timer = setTimeout(callback, delayMs);
      return () => clearTimeout(timer);
    });

  const schedule = () => {
    if (closed) return;
    cancelTimer?.();
    cancelTimer = scheduleTimer(
      () => {
        cancelTimer = undefined;
        if (closed) return;
        const changedPaths = fullScanPending ? null : [...pendingPaths];
        fullScanPending = false;
        pendingPaths.clear();
        options.onTrigger(changedPaths);
      },
      Math.max(50, options.debounceMs),
    );
  };

  const recordPath = (name: string | undefined) => {
    if (name === undefined) {
      fullScanPending = true;
      pendingPaths.clear();
      return;
    }
    if (fullScanPending) return;
    const trimmed = name.trim();
    if (trimmed.length === 0) {
      fullScanPending = true;
      pendingPaths.clear();
      return;
    }
    if (!pendingPaths.has(trimmed) && pendingPaths.size >= MAX_DEBOUNCE_PATHS) {
      fullScanPending = true;
      pendingPaths.clear();
      return;
    }
    pendingPaths.add(trimmed);
  };

  let watcher: ReturnType<NonNullable<MusicDirWatcherDeps["watch"]>>;
  try {
    watcher = watch(options.dir, { recursive: true }, (_eventType, filename) => {
      const name = typeof filename === "string" ? filename : undefined;
      if (shouldTriggerLibraryScan(name)) {
        recordPath(name);
        schedule();
      }
    });
  } catch (error) {
    options.onError?.(error);
    return undefined;
  }

  watcher.on("error", (error) => {
    options.onError?.(error);
    fullScanPending = true;
    pendingPaths.clear();
    schedule();
  });

  return {
    close: () => {
      closed = true;
      cancelTimer?.();
      cancelTimer = undefined;
      try {
        watcher.close();
      } catch {
        // Ignore double-close errors during shutdown.
      }
    },
  };
};
