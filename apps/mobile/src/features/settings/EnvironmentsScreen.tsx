import { useState } from "react";
import { Text, TextInput, View } from "nitro-ui-renderer";
import type { RootNavigationProp } from "../../navigation/routes.ts";
import { gracePlatform } from "../../platform/native.ts";
import {
  getGraceStore,
  pickAndScanLocalAudioFolder,
  refreshLocalAudioLibrary,
  removeLocalAudioFolderAndRescan,
  setLocalModeDismissed,
  useGraceState,
} from "../../state/graceStore.ts";
import { ContextMenu } from "../../ui/ContextMenu.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3LoadingIndicator } from "../../ui/M3LoadingIndicator.tsx";
import { MaterialIcon } from "../../ui/MaterialIcon.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import {
  dismissKeyboard,
  showNativeMenu,
  triggerHaptic,
  type NativeMenuAction,
} from "../../ui/uikit.ts";
import { requestPairingCode } from "./PairDeviceSheet.tsx";
import {
  formatEnvironmentSubtitle,
  formatEnvironmentTags,
  formatEnvironmentTitle,
  formatLocalFolderLabel,
  isRemoteEnvironment,
} from "./settings.logic.ts";

export function EnvironmentsScreen(props: { readonly navigation: RootNavigationProp }) {
  const store = getGraceStore();
  const state = useGraceState();
  const theme = useTheme();

  const [folders, setFolders] = useState<ReadonlyArray<string>>(() =>
    gracePlatform().listLocalAudioFolders(),
  );
  const [scanningLocal, setScanningLocal] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [renamingEnvId, setRenamingEnvId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");

  const remoteEnvironments = state.environments.filter(isRemoteEnvironment);

  const handleAddLocalFolder = async () => {
    if (scanningLocal) return;
    setScanningLocal(true);
    setLocalError(null);
    try {
      const picked = await pickAndScanLocalAudioFolder();
      setFolders(gracePlatform().listLocalAudioFolders());
      if (picked) {
        triggerHaptic("confirm");
      }
    } catch (err) {
      triggerHaptic("reject");
      setLocalError(err instanceof Error ? err.message : "Could not scan the selected folder.");
    } finally {
      setScanningLocal(false);
    }
  };

  const handleRescanLocal = async () => {
    if (scanningLocal) return;
    setScanningLocal(true);
    setLocalError(null);
    try {
      await refreshLocalAudioLibrary();
      setFolders(gracePlatform().listLocalAudioFolders());
      triggerHaptic("confirm");
    } catch (err) {
      triggerHaptic("reject");
      setLocalError(err instanceof Error ? err.message : "Could not rescan local music folders.");
    } finally {
      setScanningLocal(false);
    }
  };

  const handleRemoveLocalFolder = (treeUri: string) => {
    const label = formatLocalFolderLabel(treeUri);
    showNativeMenu(
      `Remove ${label}?`,
      [
        {
          id: "remove",
          title: "Remove folder",
          subtitle: "Audio files on disk are not deleted",
          icon: "delete_outline",
          destructive: true,
        },
      ],
      (actionId) => {
        if (actionId !== "remove") return;
        triggerHaptic("impact");
        setScanningLocal(true);
        setLocalError(null);
        void removeLocalAudioFolderAndRescan(treeUri)
          .then(() => {
            setFolders(gracePlatform().listLocalAudioFolders());
          })
          .catch((err: unknown) => {
            setLocalError(
              err instanceof Error ? err.message : "Could not update local music folders.",
            );
          })
          .finally(() => {
            setScanningLocal(false);
          });
      },
    );
  };

  return (
    <ScrollPage gap={22} paddingTop={16}>
      <GroupedSection
        title="Local on-device"
        footer="Scanned with Android folder access only. Your audio files never leave this device."
      >
        <GroupedRow
          icon="smartphone"
          title="On-device tracks"
          subtitle={
            folders.length === 0
              ? "Add a folder to play MP3, FLAC, M4A, Opus, or WAV files"
              : `${folders.length} ${folders.length === 1 ? "folder" : "folders"} linked`
          }
          detail={`${state.localTrackCount} ${state.localTrackCount === 1 ? "song" : "songs"}`}
        />

        {folders.map((treeUri) => {
          const label = formatLocalFolderLabel(treeUri);
          return (
            <GroupedRow
              key={treeUri}
              icon="folder_open"
              title={label}
              subtitle="Tap to remove from Grace"
              onPress={() => handleRemoveLocalFolder(treeUri)}
              accessory={<MaterialIcon name="delete_outline" size={20} color={theme.muted} />}
            />
          );
        })}

        <View layout={{ padding: 14, gap: 10 }}>
          {scanningLocal ? (
            <View
              layout={{ flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 4 }}
            >
              <M3LoadingIndicator size={22} contentDescription="Scanning local music folders" />
              <Text fontSize={14} color={theme.muted}>
                Scanning music folders...
              </Text>
            </View>
          ) : null}

          {localError ? (
            <Text fontSize={13} color={theme.danger} numberOfLines={0}>
              {localError}
            </Text>
          ) : null}

          <View layout={{ flexDirection: "row", gap: 10 }}>
            <M3Button
              variant="tonal"
              label="Add music folder"
              icon="create_new_folder"
              enabled={!scanningLocal}
              onPress={() => {
                triggerHaptic("selection");
                void handleAddLocalFolder();
              }}
              layout={{ flex: 1 }}
            />
            {folders.length > 0 ? (
              <M3Button
                variant="outlined"
                label="Rescan"
                icon="refresh"
                enabled={!scanningLocal}
                onPress={() => {
                  triggerHaptic("selection");
                  void handleRescanLocal();
                }}
              />
            ) : null}
          </View>
        </View>
      </GroupedSection>

      <GroupedSection
        title="Linked servers"
        footer="Connect multiple Grace servers to browse them together or filter your library by server."
      >
        {remoteEnvironments.length === 0 ? (
          <View layout={{ padding: 16, gap: 6 }}>
            <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
              No remote servers linked
            </Text>
            <Text fontSize={13} color={theme.muted} numberOfLines={0}>
              Add a Grace server to stream your library, sync favorites, or request On Demand
              tracks.
            </Text>
          </View>
        ) : (
          remoteEnvironments.map((env) => {
            const titleText = formatEnvironmentTitle(env);
            const subtitleText = formatEnvironmentSubtitle(env);
            const tags = formatEnvironmentTags(env);

            const menuActions: ReadonlyArray<NativeMenuAction> = [
              { id: "sync", title: "Sync now", icon: "sync" },
              { id: "pair", title: "Pair another device", icon: "qr_code_2" },
              { id: "rename", title: "Rename", icon: "edit" },
              { id: "disconnect", title: "Disconnect", icon: "logout", destructive: true },
            ];

            const handleAction = (actionId: string) => {
              if (actionId === "sync") {
                triggerHaptic("selection");
                void store.syncEnvironment(env.id);
              } else if (actionId === "pair") {
                triggerHaptic("selection");
                requestPairingCode(env.id);
                props.navigation.navigate("PairDevice", { envId: env.id });
              } else if (actionId === "rename") {
                triggerHaptic("selection");
                setRenamingEnvId(env.id);
                setRenameDraft(env.name);
              } else if (actionId === "disconnect") {
                showNativeMenu(
                  `Disconnect ${env.name}?`,
                  [
                    {
                      id: "confirm_disconnect",
                      title: "Disconnect",
                      subtitle: "Tracks from this server will be removed from this device",
                      icon: "logout",
                      destructive: true,
                    },
                  ],
                  (confirmId) => {
                    if (confirmId === "confirm_disconnect") {
                      triggerHaptic("impact");
                      if (renamingEnvId === env.id) setRenamingEnvId(null);
                      store.removeEnvironment(env.id);
                    }
                  },
                );
              }
            };

            return (
              <View key={env.id}>
                <GroupedRow
                  icon={env.isRelayed ? "public" : "dns"}
                  title={titleText}
                  subtitle={subtitleText}
                  tint={env.status === "error" ? theme.danger : undefined}
                  onPress={() => {
                    showNativeMenu(env.name, menuActions, handleAction);
                  }}
                  accessory={
                    <ContextMenu
                      opensOnTap
                      menuGravity="end"
                      title={env.name}
                      items={menuActions}
                      onSelect={handleAction}
                    >
                      <M3Button
                        variant="icon"
                        icon="more_horiz"
                        contentDescription={`Options for ${env.name}`}
                        onPress={() => {}}
                      />
                    </ContextMenu>
                  }
                />
                {tags.length > 0 ? (
                  <View
                    layout={{
                      flexDirection: "row",
                      flexWrap: "wrap",
                      gap: 6,
                      paddingLeft: 52,
                      paddingRight: 16,
                      paddingBottom: 12,
                    }}
                  >
                    {tags.map((tag) => {
                      const isRelayTag = tag === "E2EE Relay";
                      return (
                        <View
                          key={tag}
                          layout={{ paddingHorizontal: 10, paddingVertical: 4 }}
                          style={{
                            background: isRelayTag
                              ? theme.primaryContainer
                              : theme.secondaryContainer,
                            cornerRadius: 999,
                          }}
                        >
                          <Text
                            fontSize={12}
                            fontWeight="medium"
                            color={
                              isRelayTag ? theme.onPrimaryContainer : theme.onSecondaryContainer
                            }
                          >
                            {tag}
                          </Text>
                        </View>
                      );
                    })}
                  </View>
                ) : null}
                {renamingEnvId === env.id ? (
                  <View layout={{ paddingHorizontal: 16, paddingBottom: 14, gap: 10 }}>
                    <TextInput
                      defaultValue={renameDraft}
                      onTextChanged={(change) => setRenameDraft(change.text)}
                      placeholder="Environment name"
                      layout={{ height: 44, paddingHorizontal: 12 }}
                      style={{
                        background: theme.surfaceContainerLowest,
                        cornerRadius: 14,
                      }}
                    />
                    <View layout={{ flexDirection: "row", gap: 10 }}>
                      <M3Button
                        variant="filled"
                        label="Save"
                        icon="check"
                        enabled={renameDraft.trim().length > 0}
                        onPress={() => {
                          dismissKeyboard();
                          triggerHaptic("confirm");
                          store.renameEnvironment(env.id, renameDraft);
                          setRenamingEnvId(null);
                        }}
                        layout={{ flex: 1 }}
                      />
                      <M3Button
                        variant="text"
                        label="Cancel"
                        onPress={() => {
                          dismissKeyboard();
                          setRenamingEnvId(null);
                        }}
                      />
                    </View>
                  </View>
                ) : null}
              </View>
            );
          })
        )}
      </GroupedSection>

      <M3Button
        variant="filled"
        label="Add environment"
        icon="add"
        onPress={() => {
          triggerHaptic("selection");
          props.navigation.navigate("AddEnvironment");
        }}
      />

      {state.effectiveCapabilities.streaming || state.connected ? (
        <GroupedSection title="Library & Devices">
          {state.effectiveCapabilities.streaming && state.connected ? (
            <GroupedRow
              icon="refresh"
              title="Refresh library"
              detail={state.syncStatus === "syncing" ? "Syncing..." : undefined}
              onPress={() => {
                if (state.syncStatus === "syncing") return;
                triggerHaptic("selection");
                void store.syncAll();
              }}
            />
          ) : null}
          {state.effectiveCapabilities.streaming ? (
            <GroupedRow
              icon="qr_code_2"
              title="Pair another device"
              chevron
              onPress={() => {
                triggerHaptic("selection");
                requestPairingCode();
                props.navigation.navigate("PairDevice");
              }}
            />
          ) : null}
          {state.connected ? (
            <GroupedRow
              icon="logout"
              title="Disconnect"
              tint={theme.danger}
              onPress={() => {
                showNativeMenu(
                  "Disconnect server?",
                  [
                    {
                      id: "disconnect",
                      title: "Disconnect",
                      subtitle: "You will need to pair again to reconnect",
                      icon: "logout",
                      destructive: true,
                    },
                  ],
                  (actionId) => {
                    if (actionId === "disconnect") {
                      triggerHaptic("impact");
                      setLocalModeDismissed(false);
                      store.disconnect();
                    }
                  },
                );
              }}
            />
          ) : null}
        </GroupedSection>
      ) : null}
    </ScrollPage>
  );
}
