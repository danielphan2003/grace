// @effect-diagnostics globalTimers:off -- Shared token refresh is independent of the Effect runtime.
import { createColdStartToken } from "bgutils-js/webpo";

export interface TokenSession {
  ttlSeconds: number;
  mintCallback: (videoId: string) => Promise<string>;
  dispose: () => void;
}

export class PoTokenMinter {
  private readonly initialize: () => Promise<TokenSession>;
  private readonly now: () => number;
  private readonly cache = new Map<string, Promise<string>>();
  private session: TokenSession | undefined;
  private expires = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pending: Promise<void> | undefined;
  private disposed = false;

  constructor(initialize: () => Promise<TokenSession>, now = Date.now) {
    this.initialize = initialize;
    this.now = now;
  }

  get warm() {
    return !!this.session && this.now() < this.expires;
  }

  get state() {
    if (this.warm) return "ready";
    if (this.pending) return "warming";
    return this.timer ? "degraded" : "cold";
  }

  start(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    return (this.pending ??= this.refresh().finally(() => {
      this.pending = undefined;
    }));
  }

  private async refresh() {
    let delay = 60_000;
    try {
      const next = await this.initialize();
      if (this.disposed || !Number.isFinite(next.ttlSeconds) || next.ttlSeconds <= 0) {
        next.dispose();
        return;
      }
      this.session?.dispose();
      this.session = next;
      this.cache.clear();
      this.expires = this.now() + next.ttlSeconds * 1000;
      delay = Math.min(next.ttlSeconds * 800, 2_000_000_000);
    } catch {
      // Keep the previous session usable until expiry during an outage.
    } finally {
      if (!this.disposed) {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => void this.start(), delay);
        this.timer.unref?.();
      }
    }
  }

  mint(videoId: string, renew = false): Promise<string> {
    if (!this.warm) return Promise.resolve(createColdStartToken(videoId));
    const cached = this.cache.get(videoId);
    this.cache.delete(videoId);
    const token =
      (!renew && cached) ||
      this.session!.mintCallback(videoId).catch(() => {
        if (this.cache.get(videoId) === token) this.cache.delete(videoId);
        return createColdStartToken(videoId);
      });
    if (this.cache.size >= 32) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(videoId, token);
    return token;
  }

  prefetch(ids: readonly string[]) {
    if (this.warm) for (const id of ids.slice(0, 32)) void this.mint(id);
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.cache.clear();
    this.session?.dispose();
    this.session = undefined;
  }
}
