import { useEffect, useState } from "react";
import type { ProviderSetting, ProviderSettingsResponse } from "@grace/contracts";
import { Text, TextInput, View } from "nitro-ui-renderer";
import { getGraceStore } from "../../state/graceStore.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard, triggerHaptic } from "../../ui/uikit.ts";

const draftsFromSettings = (
  settings: ProviderSettingsResponse,
): Record<string, Record<string, string>> => {
  const drafts: Record<string, Record<string, string>> = {};
  for (const provider of settings.providers) {
    const providerDrafts: Record<string, string> = {};
    for (const variable of provider.environment) {
      providerDrafts[variable.name] = variable.sensitive ? "" : variable.value;
    }
    drafts[provider.id] = providerDrafts;
  }
  return drafts;
};

export function ProvidersScreen() {
  const store = getGraceStore();
  const theme = useTheme();
  const [settings, setSettings] = useState<ProviderSettingsResponse | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Record<string, string>>>({});
  const [error, setError] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [savedId, setSavedId] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- loads server-side provider settings and environment values when the screen opens
  useEffect(() => {
    let cancelled = false;
    void store
      .getProviderSettings()
      .then((next) => {
        if (cancelled) return;
        setSettings(next);
        setDrafts(draftsFromSettings(next));
        setRevision((value) => value + 1);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(
          err instanceof Error ? err.message : "Could not load provider settings from the server.",
        );
      });
    return () => {
      cancelled = true;
    };
  }, [store]);

  const saveProvider = async (provider: ProviderSetting) => {
    if (savingId !== null) return;
    setSavingId(provider.id);
    setError(null);
    setSavedId(null);
    const providerDrafts = drafts[provider.id] ?? {};
    const environment = provider.environment.flatMap((variable) => {
      const draft = providerDrafts[variable.name];
      if (variable.sensitive) {
        if (draft === undefined || draft.trim().length === 0) return [];
        return [{ name: variable.name, value: draft.trim() }];
      }
      return [{ name: variable.name, value: draft ?? variable.value }];
    });
    try {
      const next = await store.updateProviderEnvironment(provider.id, { environment });
      setSettings(next);
      setDrafts(draftsFromSettings(next));
      setRevision((value) => value + 1);
      setSavedId(provider.id);
      triggerHaptic("confirm");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save provider settings.");
      triggerHaptic("reject");
    } finally {
      setSavingId(null);
    }
  };

  return (
    <ScrollPage gap={22} paddingTop={16}>
      <View layout={{ gap: 6, paddingLeft: 16, paddingRight: 16 }}>
        <Text fontSize={22} fontWeight="bold" color={theme.foreground} numberOfLines={0}>
          Recognition providers
        </Text>
        <Text fontSize={13} color={theme.muted} numberOfLines={0}>
          Configure server-side provider environment variables. Sensitive values are redacted after
          saving and apply immediately.
        </Text>
      </View>
      {error === null ? null : (
        <Text
          fontSize={13}
          color={theme.danger}
          numberOfLines={0}
          layout={{ paddingLeft: 16, paddingRight: 16 }}
        >
          {error}
        </Text>
      )}
      {settings === null ? (
        <Text fontSize={14} color={theme.muted} layout={{ paddingLeft: 16, paddingRight: 16 }}>
          Loading providers...
        </Text>
      ) : (
        settings.providers.map((provider) => (
          <GroupedSection key={provider.id} title={provider.name} footer={provider.description}>
            <View layout={{ padding: 14, gap: 12 }}>
              <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Text fontSize={13} color={theme.muted}>
                  Status
                </Text>
                <Text
                  fontSize={13}
                  fontWeight="medium"
                  color={provider.health.state === "ready" ? theme.primary : theme.muted}
                >
                  {provider.health.state}
                </Text>
              </View>
              {provider.environment.map((variable) => (
                <View key={`${provider.id}:${variable.name}:${revision}`} layout={{ gap: 6 }}>
                  <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
                    {variable.label}
                  </Text>
                  <Text fontSize={12} color={theme.muted} numberOfLines={0}>
                    {variable.name} - {variable.description}
                  </Text>
                  <TextInput
                    defaultValue={drafts[provider.id]?.[variable.name] ?? ""}
                    onTextChanged={(change) => {
                      setDrafts((current) => ({
                        ...current,
                        [provider.id]: {
                          ...current[provider.id],
                          [variable.name]: change.text,
                        },
                      }));
                      setSavedId(null);
                    }}
                    placeholder={
                      variable.sensitive
                        ? variable.configured
                          ? `Saved value from ${variable.source === "server" ? "server env" : "storage"}. Leave blank to keep.`
                          : "Not configured"
                        : variable.configured
                          ? `Current value from ${variable.source === "server" ? "server env" : "storage"}`
                          : "Not configured"
                    }
                    layout={{ height: 46, paddingHorizontal: 14 }}
                    style={{
                      background: theme.surfaceContainerLowest,
                      cornerRadius: 16,
                    }}
                  />
                </View>
              ))}
              {provider.environment.length > 0 ? (
                <M3Button
                  variant="filled"
                  icon="check"
                  label={savingId === provider.id ? "Saving..." : "Save"}
                  enabled={savingId !== provider.id}
                  onPress={() => {
                    dismissKeyboard();
                    void saveProvider(provider);
                  }}
                />
              ) : null}
              {savedId === provider.id ? (
                <Text fontSize={12} color={theme.primary} numberOfLines={0}>
                  Saved. New provider values apply immediately.
                </Text>
              ) : null}
            </View>
          </GroupedSection>
        ))
      )}
    </ScrollPage>
  );
}
