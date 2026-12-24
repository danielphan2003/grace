import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { LyricsSettingsContent } from "./LyricsSettingsContent.tsx";
import {
  IntelligenceSettingsContent,
  NowPlayingSettingsContent,
  PlaybackSettingsContent,
} from "./PlaybackSettingsContent.tsx";

export function SettingsPlaybackScreen() {
  return (
    <ScrollPage>
      <PlaybackSettingsContent />
    </ScrollPage>
  );
}

export function SettingsNowPlayingScreen() {
  return (
    <ScrollPage>
      <NowPlayingSettingsContent />
    </ScrollPage>
  );
}

export function SettingsIntelligenceScreen() {
  return (
    <ScrollPage>
      <IntelligenceSettingsContent />
    </ScrollPage>
  );
}

export function SettingsLyricsScreen() {
  return (
    <ScrollPage>
      <LyricsSettingsContent />
    </ScrollPage>
  );
}
