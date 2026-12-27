import type { RootNavigationProp } from "../../navigation/routes.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { triggerHaptic } from "../../ui/uikit.ts";

export function ArtistChooserScreen(props: {
  readonly navigation: RootNavigationProp;
  readonly artists: ReadonlyArray<string>;
}) {
  return (
    <ScrollPage>
      <GroupedSection title="Credited artists">
        {props.artists.map((artist) => (
          <GroupedRow
            key={artist}
            title={artist}
            icon="person"
            chevron
            onPress={() => {
              triggerHaptic("selection");
              props.navigation.navigate("ArtistDetail", { artist });
            }}
          />
        ))}
      </GroupedSection>
    </ScrollPage>
  );
}
