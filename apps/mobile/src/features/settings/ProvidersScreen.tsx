import { useCallback, useEffect, useState } from "react";
import type { ProviderSetting, ProviderSettingsResponse } from "@grace/contracts";
import { Text, TextInput, View } from "nitro-ui-renderer";
import { gracePlatform } from "../../platform/native.ts";
import { getGraceStore, useAppVisible } from "../../state/graceStore.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { copyText, dismissKeyboard, triggerHaptic } from "../../ui/uikit.ts";
import {
  type InternalAudioCaptureStatus,
  parseInternalAudioCaptureStatus,
  parseShizukuGrantResult,
} from "./settings.logic.ts";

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

const readInternalAudioStatus = (): InternalAudioCaptureStatus => {
  try {
    return parseInternalAudioCaptureStatus(gracePlatform().getInternalAudioCaptureStatus());
  } catch {
    return parseInternalAudioCaptureStatus("");
  }
};

export function ProvidersScreen() {
  const store = getGraceStore();
  const theme = useTheme();
  const appVisible = useAppVisible();
  const [internalAudio, setInternalAudio] = useState<InternalAudioCaptureStatus>(() =>
    readInternalAudioStatus(),
  );
  const [grantingShizuku, setGrantingShizuku] = useState(false);
  const [grantFeedback, setGrantFeedback] = useState<{
    readonly ok: boolean;
    readonly message: string;
  } | null>(null);
  const [copiedAdb, setCopiedAdb] = useState(false);

  const [settings, setSettings] = useState<ProviderSettingsResponse | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Record<string, string>>>({});
  const [error, setError] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [savedId, setSavedId] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);

  const refreshInternalAudioStatus = useCallback(() => {
    const next = readInternalAudioStatus();
    setInternalAudio(next);
    if (next.allowed) {
      setGrantFeedback((current) =>
        current?.ok === false
          ? { ok: true, message: "Internal audio capture is now enabled without prompts." }
          : current,
      );
    }
    return next;
  }, []);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- refreshes native PROJECT_MEDIA AppOp status whenever Grace returns to foreground after ADB or Shizuku
  useEffect(() => {
    if (!appVisible) return;
    refreshInternalAudioStatus();
  }, [appVisible, refreshInternalAudioStatus]);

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

  const handleGrantViaShizuku = async () => {
    if (grantingShizuku) return;
    setGrantingShizuku(true);
    setGrantFeedback(null);
    try {
      const raw = await gracePlatform().grantInternalAudioViaShizuku();
      const result = parseShizukuGrantResult(raw);
      refreshInternalAudioStatus();
      setGrantFeedback({ ok: result.ok || result.allowed, message: result.message });
      triggerHaptic(result.ok || result.allowed ? "confirm" : "reject");
    } catch (err) {
      refreshInternalAudioStatus();
      setGrantFeedback({
        ok: false,
        message: err instanceof Error ? err.message : "Could not grant permission via Shizuku.",
      });
      triggerHaptic("reject");
    } finally {
      setGrantingShizuku(false);
    }
  };

  const handleOpenShizuku = () => {
    triggerHaptic("selection");
    const opened = gracePlatform().openShizukuApp();
    if (!opened) {
      setGrantFeedback({
        ok: false,
        message: "Could not open Shizuku. Start Shizuku manually or use the ADB command below.",
      });
    }
  };

  const handleCopyAdbCommand = () => {
    copyText(internalAudio.adbCommand);
    setCopiedAdb(true);
    triggerHaptic("confirm");
  };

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
          Song recognition
        </Text>
        <Text fontSize={13} color={theme.muted} numberOfLines={0}>
          Configure no-prompt phone audio capture and server-side recognition providers.
        </Text>
      </View>

      {internalAudio.supported ? (
        <GroupedSection
          title="Internal audio capture"
          footer="Works the same way as Audile: setting PROJECT_MEDIA to allow skips Android's per-session cast dialog and persists even after Shizuku is stopped."
        >
          <View layout={{ padding: 14, gap: 12 }}>
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Text fontSize={13} color={theme.muted}>
                Status
              </Text>
              <Text
                fontSize={13}
                fontWeight="semibold"
                color={internalAudio.allowed ? theme.primary : theme.foreground}
              >
                {internalAudio.allowed ? "Enabled (no prompt)" : "Prompts every session"}
              </Text>
            </View>

            <Text fontSize={13} color={theme.muted} numberOfLines={0}>
              {internalAudio.allowed
                ? "Grace can capture phone audio immediately without Android's screen-capture dialog, including from the Quick Settings tile."
                : "Android asks to start recording or casting each time you recognize phone audio. Grant permanent PROJECT_MEDIA access once via Shizuku or ADB to skip the dialog."}
            </Text>

            {internalAudio.allowed ? (
              <M3Button
                variant="outlined"
                icon="refresh"
                label="Check status"
                onPress={() => {
                  triggerHaptic("selection");
                  refreshInternalAudioStatus();
                }}
              />
            ) : (
              <View layout={{ gap: 10 }}>
                {internalAudio.shizukuRunning ? (
                  <M3Button
                    variant="filled"
                    icon="vpn_key"
                    label={grantingShizuku ? "Granting via Shizuku..." : "Grant via Shizuku"}
                    enabled={!grantingShizuku}
                    onPress={() => {
                      void handleGrantViaShizuku();
                    }}
                  />
                ) : internalAudio.shizukuInstalled ? (
                  <View layout={{ gap: 8 }}>
                    <Text fontSize={12} color={theme.muted} numberOfLines={0}>
                      Shizuku is installed but not running. Start Shizuku, then return here to grant
                      in one tap.
                    </Text>
                    <M3Button
                      variant="tonal"
                      icon="open_in_browser"
                      label="Open Shizuku"
                      onPress={handleOpenShizuku}
                    />
                  </View>
                ) : (
                  <Text fontSize={12} color={theme.muted} numberOfLines={0}>
                    Shizuku is not running on this device. Start Shizuku or run this ADB command
                    once from a computer:
                  </Text>
                )}

                <View
                  layout={{ padding: 12, gap: 6 }}
                  style={{
                    background: theme.surfaceContainerLowest,
                    cornerRadius: 16,
                  }}
                >
                  <Text fontSize={11} fontWeight="medium" color={theme.muted}>
                    ADB command
                  </Text>
                  <Text fontSize={12} color={theme.foreground} numberOfLines={0}>
                    {internalAudio.adbCommand}
                  </Text>
                </View>

                <View layout={{ flexDirection: "row", gap: 8 }}>
                  <M3Button
                    variant="tonal"
                    icon={copiedAdb ? "check" : "key"}
                    label={copiedAdb ? "Copied ADB" : "Copy ADB"}
                    layout={{ flex: 1 }}
                    onPress={handleCopyAdbCommand}
                  />
                  <M3Button
                    variant="outlined"
                    icon="refresh"
                    label="Check status"
                    layout={{ flex: 1 }}
                    onPress={() => {
                      triggerHaptic("selection");
                      setCopiedAdb(false);
                      refreshInternalAudioStatus();
                    }}
                  />
                </View>
              </View>
            )}

            {grantFeedback === null ? null : (
              <Text
                fontSize={12}
                color={grantFeedback.ok ? theme.primary : theme.danger}
                numberOfLines={0}
              >
                {grantFeedback.message}
              </Text>
            )}
          </View>
        </GroupedSection>
      ) : null}

      <View layout={{ gap: 4, paddingLeft: 16, paddingRight: 16 }}>
        <Text fontSize={16} fontWeight="semibold" color={theme.foreground} numberOfLines={0}>
          Recognition providers
        </Text>
        <Text fontSize={12} color={theme.muted} numberOfLines={0}>
          Server-side credentials apply immediately. Sensitive values are redacted after saving.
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
