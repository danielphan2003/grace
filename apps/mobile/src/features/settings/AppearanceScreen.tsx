import { View } from "nitro-ui-renderer";
import { useAppPrefs } from "../../state/appPrefs.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { M3ButtonGroup } from "../../ui/M3ButtonGroup.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { triggerHaptic } from "../../ui/uikit.ts";
import { APPEARANCE_OPTIONS } from "./settings.logic.ts";

export function AppearanceScreen() {
  const { appearance, setAppearance } = useAppPrefs();
  return (
    <ScrollPage>
      <GroupedSection title="Theme mode" footer="Accent colors follow the current album artwork.">
        <View layout={{ padding: 16 }}>
          <M3ButtonGroup
            items={APPEARANCE_OPTIONS.map(({ label }) => ({
              label,
              contentDescription: `Theme mode: ${label}`,
            }))}
            selectedIndex={APPEARANCE_OPTIONS.findIndex((option) => option.pref === appearance)}
            onSelect={(index) => {
              const option = APPEARANCE_OPTIONS[index];
              if (option) {
                triggerHaptic("selection");
                setAppearance(option.pref);
              }
            }}
          />
        </View>
      </GroupedSection>
    </ScrollPage>
  );
}
