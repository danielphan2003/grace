import type { Track, TrackId } from "@grace/contracts";
import {
  createPlaybackState,
  deterministicShuffle,
  reducePlayback,
  type PlaybackCommand,
  type PlaybackState,
} from "@grace/domain";
import type { AudioQueueItem } from "@grace/mobile-audio-native";
import { normalizeServerUrl, type RuntimeContext } from "./MobileState.ts";

export const toAudioQueueItem = (serverUrl: string, track: Track): AudioQueueItem => ({
  trackId: track.id,
  streamUrl: `${serverUrl}/api/tracks/${encodeURIComponent(track.id)}/stream`,
  title: track.title,
  artist: track.artist,
  album: track.album,
  durationMs: track.durationMs,
  sizeBytes: track.sizeBytes,
  ...(track.replayGainTrackDb !== undefined ? { replayGainTrackDb: track.replayGainTrackDb } : {}),
  ...(track.replayGainAlbumDb !== undefined ? { replayGainAlbumDb: track.replayGainAlbumDb } : {}),
  ...(track.coverHash !== undefined
    ? { artworkUrl: `${serverUrl}/api/covers/${encodeURIComponent(track.coverHash)}` }
    : {}),
});

export class PlaybackQueue {
  private readonly context: RuntimeContext;
  private original: readonly TrackId[] | null = null;
  private seed = 1;
  constructor(context: RuntimeContext) {
    this.context = context;
  }
  private get audio() {
    return this.context.deps.audio;
  }
  private item(track: Track) {
    return toAudioQueueItem(normalizeServerUrl(this.context.state.serverUrl), track);
  }

  load(tracks: readonly Track[], startIndex: number, shuffle: boolean) {
    const queue = shuffle ? deterministicShuffle(tracks, ++this.seed * 2654435761) : tracks;
    const loaded = reducePlayback(createPlaybackState(), {
      _tag: "LoadQueue",
      queue: queue.map((t) => t.id),
      startIndex,
      shuffle,
    });
    this.original = shuffle ? tracks.map((t) => t.id) : null;
    return { queue, currentIndex: loaded.currentIndex };
  }

  transition(command: PlaybackCommand) {
    const { queue, currentIndex, playback, shuffle, repeatMode, playbackRate } = this.context.state;
    return reducePlayback(
      {
        queue: queue.map((t) => t.id),
        unshuffledQueue: this.original,
        currentIndex,
        shuffle,
        repeatMode,
        playbackRate,
        positionMs:
          command._tag === "Previous" ? this.audio.getPlaybackClockMs() : playback.positionMs,
        durationMs: playback.durationMs,
        status: playback.state === "error" ? "idle" : playback.state,
      },
      command,
    );
  }

  private commit(next: PlaybackState, extra?: Track) {
    const { queue: previous, queueSourceLabel } = this.context.state;
    const tracks = new Map(previous.map((t) => [t.id, t]));
    if (extra) tracks.set(extra.id, extra);
    const queue = next.queue.map((id) => tracks.get(id)!);
    const { currentIndex, shuffle } = next;
    this.original = next.unshuffledQueue;
    this.context.setState({
      queue,
      currentIndex,
      currentTrack: queue[currentIndex] ?? null,
      shuffle,
    });
    this.context.persistQueueState(queue, currentIndex, queueSourceLabel);
    return queue;
  }

  toggleShuffle() {
    const next = this.transition({ _tag: "ToggleShuffle", seed: ++this.seed * 2654435761 });
    const queue = this.commit(next);
    if (queue.length > 1 && this.context.state.playback.state !== "idle") {
      this.audio.reorderQueue(
        queue.map((track) => this.item(track)),
        next.currentIndex,
      );
    }
  }

  async add(track: Track, insert: boolean) {
    this.commit(
      this.transition({ _tag: insert ? "InsertNext" : "AppendQueue", trackId: track.id }),
      track,
    );
    const items = [this.item(track)];
    if (insert) await this.audio.insertNext(items);
    else await this.audio.appendQueue(items);
    this.context.setState({
      statusMessage: insert ? "Playing next: " + track.title : "Added to queue: " + track.title,
    });
  }

  async remove(index: number) {
    const track = this.context.state.queue[index];
    if (!track) return;
    const next = this.transition({ _tag: "RemoveQueueItem", index });
    const original = next.unshuffledQueue?.slice() ?? null;
    const removed = original?.indexOf(track.id) ?? -1;
    if (removed >= 0) original?.splice(removed, 1);
    this.commit({ ...next, unshuffledQueue: original });
    await this.audio.removeQueueItem(index);
  }

  async move(fromIndex: number, toIndex: number) {
    const { queue } = this.context.state;
    if (!queue[fromIndex] || !queue[toIndex] || fromIndex === toIndex) return;
    this.commit(this.transition({ _tag: "MoveQueueItem", fromIndex, toIndex }));
    await this.audio.moveQueueItem(fromIndex, toIndex);
  }
}
