import type { RootNavigationProp } from "../../navigation/routes.ts";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { SheetHeader } from "../../ui/SheetHeader.tsx";
import { PlaybackSettingsContent } from "./PlaybackSettingsContent.tsx";

export function PlaybackSheet(props: { readonly navigation: RootNavigationProp }) {
  return (
    <ScrollPage
      sheet
      header={
        <SheetHeader title="Playback & Now Playing" onClose={() => props.navigation.goBack()} />
      }
    >
      <PlaybackSettingsContent />
    </ScrollPage>
  );
}
