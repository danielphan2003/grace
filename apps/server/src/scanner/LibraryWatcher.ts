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

export const startMusicDirWatcher = (options: {
  readonly dir: string;
  readonly debounceMs: number;
  readonly onTrigger: () => void;
  readonly onError?: (error: unknown) => void;
}): LibraryWatcherHandle | undefined => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const schedule = () => {
    if (closed) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(
      () => {
        timer = undefined;
        if (!closed) options.onTrigger();
      },
      Math.max(50, options.debounceMs),
    );
  };

  let watcher: NodeFS.FSWatcher;
  try {
    watcher = NodeFS.watch(options.dir, { recursive: true }, (_eventType, filename) => {
      const name = typeof filename === "string" ? filename : undefined;
      if (shouldTriggerLibraryScan(name)) {
        schedule();
      }
    });
  } catch (error) {
    options.onError?.(error);
    return undefined;
  }

  watcher.on("error", (error) => {
    options.onError?.(error);
  });

  return {
    close: () => {
      closed = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      try {
        watcher.close();
      } catch {
        // Ignore double-close errors during shutdown.
      }
    },
  };
};
