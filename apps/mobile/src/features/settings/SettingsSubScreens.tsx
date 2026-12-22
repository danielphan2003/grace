import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { LyricsSettingsContent } from "./LyricsSettingsContent.tsx";
import { PlaybackSettingsContent } from "./PlaybackSettingsContent.tsx";

export function SettingsPlaybackScreen() {
  return (
    <ScrollPage>
      <PlaybackSettingsContent />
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
