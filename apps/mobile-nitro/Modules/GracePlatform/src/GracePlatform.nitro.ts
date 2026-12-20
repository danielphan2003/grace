import { Android, type HybridObject } from "nitro-core";

export * from "#nitro/GracePlatform";

@Android({ language: "kotlin", implementation: { className: "HybridGracePlatform" } })
export declare class GracePlatform extends HybridObject {
  public constructor();

  randomBytes(length: number): ArrayBuffer;
  getItem(key: string): string | undefined;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;

  listPinnedTrackIds(): string[];
  getLocalAudioUri(trackId: string): string | undefined;
  pinTrack(trackId: string, url: string, authHeader: string): Promise<string>;
  unpinTrack(trackId: string): Promise<void>;
  clearOfflineFiles(): Promise<void>;

  extractImageHue(url: string, authHeader: string): Promise<number>;
  setOpenUrlListener(listener?: (url: string) => void): void;
  setBackPressListener(listener?: () => void): void;
  exitApp(): void;
  openBrowser(url: string): void;
  getDeviceName(): string;
}
