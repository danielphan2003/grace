import { Android, type HybridObject } from "nitro-core";

export * from "#nitro/GracePlatform";

@Android({ language: "kotlin", implementation: { className: "HybridGracePlatform" } })
export declare class GracePlatform extends HybridObject {
  public constructor();

  randomBytes(length: number): ArrayBuffer;
  aesGcmEncrypt(
    key: ArrayBuffer,
    nonce: ArrayBuffer,
    plaintext: ArrayBuffer,
    aad: ArrayBuffer,
  ): ArrayBuffer;
  aesGcmDecrypt(
    key: ArrayBuffer,
    nonce: ArrayBuffer,
    ciphertextWithTag: ArrayBuffer,
    aad: ArrayBuffer,
  ): ArrayBuffer;
  getItem(key: string): string | undefined;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;

  listPinnedTrackIds(): string[];
  getLocalAudioUri(trackId: string): string | undefined;
  pinTrack(trackId: string, url: string, authHeader: string): Promise<string>;
  unpinTrack(trackId: string): Promise<void>;
  clearOfflineFiles(): Promise<void>;
  getLocalCoverUri(trackId: string): string | undefined;
  pinCover(trackId: string, url: string, authHeader: string): Promise<string>;
  readLocalCover(uri: string): Promise<ArrayBuffer>;
  fetchCoverBytes(url: string, authHeader: string): Promise<ArrayBuffer>;
  getLocalLyrics(trackId: string): string | undefined;
  saveLocalLyrics(trackId: string, json: string): void;
  isNetworkMetered(): boolean;

  extractImageHue(url: string, authHeader: string): Promise<number>;
  renderGeneratedCover(
    album: string,
    artist: string,
    title: string,
    sizePx: number,
  ): Promise<ArrayBuffer>;
  renderBrandMark(sizePx: number): ArrayBuffer;
  renderBlurredCover(
    url: string,
    authHeader: string,
    album: string,
    artist: string,
    title: string,
  ): Promise<ArrayBuffer>;
  renderQrCode(content: string, sizePx: number): ArrayBuffer;
  setOpenUrlListener(listener?: (url: string) => void): void;
  setBackPressListener(listener?: () => void): void;
  setAppVisibilityListener(listener?: (visible: boolean) => void): void;
  getMediaVolume(): number;
  setMediaVolumeListener(listener?: (volume: number) => void): void;
  isAppVisible(): boolean;
  exitApp(): void;
  openBrowser(url: string): void;
  getDeviceName(): string;
  setRelayConfigs(json: string): void;

  captureSong(): void;
  getInternalAudioCaptureStatus(): string;
  grantInternalAudioViaShizuku(): Promise<string>;
  openShizukuApp(): boolean;
  pickLocalAudioFolder(): Promise<string>;
  listLocalAudioFolders(): string[];
  removeLocalAudioFolder(treeUri: string): void;
  scanLocalAudioFolders(forceFull: boolean): Promise<string>;
}
