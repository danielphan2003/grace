import { View } from "nitro-ui-renderer";
import { CONTENT_GUTTER } from "../../ui/theme.ts";
import { AlbumCard } from "./AlbumCard.tsx";
import type { AlbumSummary } from "./libraryList.logic.ts";

export function AlbumPairRow(props: {
  readonly left: AlbumSummary;
  readonly right: AlbumSummary | null;
  readonly onOpenAlbum: (album: AlbumSummary) => void;
  readonly padded?: boolean;
}) {
  const { left, right, onOpenAlbum } = props;
  return (
    <View
      layout={{
        flexDirection: "row",
        gap: 16,
        ...(props.padded ? { paddingHorizontal: CONTENT_GUTTER, paddingBottom: 20 } : {}),
      }}
    >
      <AlbumCard album={left} onPress={() => onOpenAlbum(left)} />
      {right ? (
        <AlbumCard album={right} onPress={() => onOpenAlbum(right)} />
      ) : (
        <View layout={{ flex: 1 }} />
      )}
    </View>
  );
}
