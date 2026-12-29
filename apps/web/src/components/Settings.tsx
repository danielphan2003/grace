// @effect-diagnostics globalDate:off -- device pairing countdown ticks against browser Date.now().
import {
  ARTWORK_POSITION_OPTIONS,
  formatLyricsOffsetMs,
  formatSampleRate,
  LYRICS_ALIGNMENT_OPTIONS,
  LYRICS_OFFSET_MAX_MS,
  LYRICS_OFFSET_MIN_MS,
  LYRICS_OFFSET_STEP_MS,
  LYRICS_SIZE_OPTIONS,
  resolveShufflePreset,
  SEEKBAR_STYLE_OPTIONS,
  SHUFFLE_PRESET_OPTIONS,
  shufflePresetLabel,
  shufflePresetToSettings,
  SLEEP_OPTIONS,
  SPEED_STEPS,
  summarizeShufflePreset,
  type ArtworkStylePref,
  type RelayConfig,
  type SeekbarStylePref,
} from "@grace/client-runtime";
import type {
  CoverUpgradeStatus,
  MusicMemory,
  ProviderSetting,
  ProviderSettingsResponse,
  Track,
} from "@grace/contracts";
import {
  AudioLines,
  BarChart3,
  BookmarkPlus,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Disc3,
  Download,
  FolderOpen,
  HardDrive,
  Headphones,
  Heart,
  ListChecks,
  ListEnd,
  ListPlus,
  Lock,
  LogOut,
  MessageSquareText,
  Monitor,
  MoonStar,
  Palette,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Server,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  Trash2,
  Upload,
  UserRound,
  X,
  type LucideIcon,
} from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type ReactNode,
} from "react";
import {
  gracePlayerStore as player,
  OFFLINE_POLICIES,
  type EnvironmentCapabilities,
  type EnvironmentConnectionStatus,
  type EnvironmentId,
  type GracePlayerState,
} from "../audio/GracePlayerStore.ts";
import {
  isLocalTrackId,
  LOCAL_AUDIO_ACCEPT,
  supportsDirectoryPicker,
} from "../audio/LocalLibrary.ts";
import { parsePairingLink } from "../audio/webAuth.ts";
import {
  getWebPlayerPrefsSnapshot,
  setWebArtworkStyle,
  setWebSeekbarStyle,
  setWebTapArtworkSideToSeek,
  subscribeWebPlayerPrefs,
} from "../audio/webHost.ts";
import { GRACE_APPEARANCE_MODES, initialMode, setAppearance } from "../lib/appearance.ts";
import { formatCountdown } from "../lib/countdown.ts";
import { pickLocalFiles } from "../lib/fileInput.ts";
import { copyToClipboard } from "../lib/longPress.ts";
import { CoverArt } from "./CoverArt.tsx";
import { formatTrackArtist, offlinePolicyFor, trackArtists } from "./Library.tsx";
import { ShazamImport } from "./ShazamImport.tsx";
import { YoutubeMusicImportModal } from "./YoutubeMusicImportModal.tsx";
import { Scrubber } from "./ui/Scrubber.tsx";

type SettingsView =
  | "shazam"
  | "ytmusic"
  | "import"
  | "main"
  | "environments"
  | "providers"
  | "playback"
  | "nowPlaying"
  | "intelligence"
  | "lyrics";

const providerDraftsFromSettings = (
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

const providerStatus = (
  provider: ProviderSetting,
): {
  readonly label: "Ready" | "Needs key" | "Disabled";
  readonly tone: "ready" | "needs" | "disabled";
} => {
  if (provider.health.state === "ready") return { label: "Ready", tone: "ready" };
  if (provider.environment.length === 0) return { label: "Disabled", tone: "disabled" };
  return provider.environment.some((variable) => !variable.configured)
    ? { label: "Needs key", tone: "needs" }
    : { label: "Disabled", tone: "disabled" };
};

const importLocalFilesFromInput = (event: ChangeEvent<HTMLInputElement>) =>
  pickLocalFiles(event, (files) => void player.importLocalFiles(files));

function ProvidersView({ onBack }: { onBack: () => void }) {
  const [settings, setSettings] = useState<ProviderSettingsResponse | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Record<string, string>>>({});
  const [error, setError] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [savedId, setSavedId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- loads server-side provider settings and environment values when the view opens
  useEffect(() => {
    let cancelled = false;
    void player
      .getProviderSettings()
      .then((next) => {
        if (cancelled) return;
        setSettings(next);
        setDrafts(providerDraftsFromSettings(next));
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
  }, []);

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
      const next = await player.updateProviderEnvironment(provider.id, { environment });
      setSettings(next);
      setDrafts(providerDraftsFromSettings(next));
      setSavedId(provider.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save provider settings.");
    } finally {
      setSavingId(null);
    }
  };

  return (
    <div className="settings-subview">
      <SubViewHeader title="Recognition providers" onBack={onBack} />
      {error !== null && (
        <div className="settings-error" role="alert">
          {error}
        </div>
      )}
      {settings === null ? (
        <p className="settings-note">Loading providers...</p>
      ) : (
        <div className="settings-card provider-list">
          {settings.providers.map((provider) => {
            const status = providerStatus(provider);
            const open = expandedId === provider.id;
            return (
              <div className="provider-item" key={provider.id}>
                <button
                  type="button"
                  className="provider-trigger"
                  aria-expanded={open}
                  onClick={() => setExpandedId(open ? null : provider.id)}
                >
                  <span className="meta">
                    <strong>{provider.name}</strong>
                  </span>
                  <span className={`provider-badge tone-${status.tone}`}>{status.label}</span>
                  <ChevronDown className="provider-chevron" />
                </button>
                {open && (
                  <div className="provider-panel">
                    <p className="provider-description">{provider.description}</p>
                    {provider.environment.map((variable) => (
                      <label key={`${provider.id}:${variable.name}`} className="provider-field">
                        <span className="provider-field-label">
                          <span>{variable.label}</span>
                          <code>{variable.name}</code>
                        </span>
                        <input
                          type={variable.sensitive ? "password" : "text"}
                          autoCapitalize="none"
                          autoCorrect="off"
                          spellCheck={false}
                          autoComplete="off"
                          aria-label={`${provider.name} ${variable.name}`}
                          value={drafts[provider.id]?.[variable.name] ?? ""}
                          placeholder={
                            variable.sensitive
                              ? variable.configured
                                ? "Saved (leave blank to keep)"
                                : "Enter value"
                              : variable.configured
                                ? "Current value saved"
                                : "Enter value"
                          }
                          onChange={(event) => {
                            const value = event.target.value;
                            setDrafts((current) => ({
                              ...current,
                              [provider.id]: {
                                ...current[provider.id],
                                [variable.name]: value,
                              },
                            }));
                            setSavedId(null);
                          }}
                        />
                        <small className="provider-field-hint">{variable.description}</small>
                      </label>
                    ))}
                    {provider.environment.length > 0 && (
                      <div className="provider-actions">
                        {savedId === provider.id && (
                          <small className="provider-saved" role="status">
                            Saved
                          </small>
                        )}
                        <button
                          type="button"
                          className="settings-button primary"
                          disabled={savingId !== null}
                          onClick={() => void saveProvider(provider)}
                        >
                          {savingId === provider.id ? "Saving..." : "Save"}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      <p className="settings-footer-note">Sensitive values are redacted after saving.</p>
    </div>
  );
}

function Setting({
  icon: Icon,
  name,
  value,
  children,
}: {
  icon: LucideIcon;
  name: string;
  value: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="menu-item" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon />
        {name}
        <span className="value">
          <span className="truncate">{value}</span>
          <ChevronDown />
        </span>
      </button>
      {open && <div className="choices">{children}</div>}
    </>
  );
}

function SubViewHeader({ title, onBack }: { title: string; onBack: () => void }) {
  return (
    <div className="settings-subhead">
      <button type="button" className="icon" aria-label="Back to settings" onClick={onBack}>
        <ChevronLeft />
      </button>
      <strong>{title}</strong>
    </div>
  );
}

function SwitchRow({
  label,
  subtitle,
  checked,
  onChange,
}: {
  label: string;
  subtitle?: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      className="settings-switch-row"
      onClick={() => onChange(!checked)}
    >
      <span className="meta">
        <strong>{label}</strong>
        {subtitle && <small>{subtitle}</small>}
      </span>
      <span className="toggle" aria-hidden="true" />
    </button>
  );
}

const sleepOptionMinutes = (state: GracePlayerState): number =>
  state.sleepTimerMode === "end-of-track"
    ? -1
    : state.sleepTimerMode === "countdown"
      ? (state.sleepTimerMinutes ?? 0)
      : 0;

const sleepTimerStatus = (state: GracePlayerState, withTimePrefix = false): string => {
  if (state.sleepTimerMode === "end-of-track") return "End of song";
  if (state.sleepDeadlineMs) {
    const time = new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format(
      state.sleepDeadlineMs,
    );
    return withTimePrefix ? `Until ${time}` : time;
  }
  return "Off";
};

function SleepTimerOptions({ state }: { state: GracePlayerState }) {
  const selectedMinutes = sleepOptionMinutes(state);
  return (
    <>
      {SLEEP_OPTIONS.map((option) => (
        <button
          key={option.minutes}
          type="button"
          aria-pressed={selectedMinutes === option.minutes}
          onClick={() => {
            if (option.minutes === 0) player.clearSleepTimer();
            else if (option.minutes === -1) player.setSleepTimer("end-of-track");
            else player.setSleepTimer(option.minutes);
          }}
        >
          {option.label}
        </button>
      ))}
    </>
  );
}

function Sleep({ state }: { state: GracePlayerState }) {
  return (
    <Setting icon={MoonStar} name="Sleep" value={sleepTimerStatus(state)}>
      <SleepTimerOptions state={state} />
    </Setting>
  );
}

export function OfflinePolicyPicker({
  state,
  close,
}: {
  state: GracePlayerState;
  close?: () => void;
}) {
  return (
    <div className="policy-list">
      {OFFLINE_POLICIES.map((policy) => {
        const selected = state.offlinePolicy === policy.id;
        return (
          <button
            key={policy.id}
            className="policy-option"
            aria-pressed={selected}
            onClick={() => {
              player.setOfflinePolicy(policy.id);
              close?.();
            }}
          >
            <span className="policy-check" aria-hidden="true">
              {selected && <Check />}
            </span>
            <span className="meta">
              <strong>{policy.label}</strong>
              <small>{policy.summary}</small>
            </span>
          </button>
        );
      })}
    </div>
  );
}

const capitalize = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);

// Ties keep Standard so midpoint sizes stay stable.
const closestLyricsSizeOption = (fontSizePx: number) => {
  const standard = LYRICS_SIZE_OPTIONS[1];
  return LYRICS_SIZE_OPTIONS.reduce(
    (best, option) =>
      Math.abs(fontSizePx - option.px) < Math.abs(fontSizePx - best.px) ? option : best,
    standard,
  );
};

const closestLyricsSizePx = (fontSizePx: number): number => closestLyricsSizeOption(fontSizePx).px;

const lyricsSizeLabel = (fontSizePx: number): string => closestLyricsSizeOption(fontSizePx).label;

const artworkStyleLabel = (style: ArtworkStylePref): string =>
  ARTWORK_POSITION_OPTIONS.find((option) => option.style === style)!.label;

const seekbarStyleLabel = (style: SeekbarStylePref): string =>
  SEEKBAR_STYLE_OPTIONS.find((option) => option.style === style)!.label;

const STATUS_LABELS: Readonly<Record<EnvironmentConnectionStatus, string>> = {
  local: "Local",
  connected: "Connected",
  connecting: "Connecting",
  offline: "Offline",
  "auth-required": "Auth expired",
  error: "Error",
};

const capabilityTagsFor = (caps: EnvironmentCapabilities): ReadonlyArray<string> => {
  const tags: Array<string> = [];
  if (caps.features.streaming) tags.push("Streaming");
  if (caps.features.acquisition) tags.push("On Demand");
  if (caps.features.liveSync) tags.push("Live sync");
  if (caps.features.scan) tags.push("Scan");
  return tags;
};

const formatRelayHost = (relayUrl: string): string => {
  try {
    return new URL(relayUrl).host;
  } catch {
    return relayUrl;
  }
};

function EnvironmentsView({ state, onBack }: { state: GracePlayerState; onBack: () => void }) {
  const remoteEnvs = state.environments.filter((env) => env.kind !== "local");
  const [showAddForm, setShowAddForm] = useState(remoteEnvs.length === 0);
  const [serverUrlInput, setServerUrlInput] = useState(() => {
    if (state.remoteServerUrl) return state.remoteServerUrl;
    if (typeof window !== "undefined" && window.location?.origin?.startsWith("http")) {
      return window.location.origin;
    }
    return "";
  });
  const [codeInput, setCodeInput] = useState("");
  const [parsedRelay, setParsedRelay] = useState<RelayConfig | undefined>(undefined);
  const [busyAction, setBusyAction] = useState<null | "connect" | "quick">(null);
  const [envError, setEnvError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [syncingIds, setSyncingIds] = useState<ReadonlySet<EnvironmentId>>(() => new Set());
  const [renamingId, setRenamingId] = useState<EnvironmentId | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [copiedPairCodeValue, setCopiedPairCodeValue] = useState<string | null>(null);
  const copiedPairCodeTimer = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const prevRemoteCountRef = useRef(remoteEnvs.length);

  const pairingSession = state.pairingSession;
  const copiedPairCode = pairingSession !== null && copiedPairCodeValue === pairingSession.code;

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- tick pairing countdown timer while a device pairing code is active
  useEffect(() => {
    if (pairingSession === null) return;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [pairingSession]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- clear copied pairing code timer on unmount
  useEffect(
    () => () => {
      if (copiedPairCodeTimer.current !== null) window.clearTimeout(copiedPairCodeTimer.current);
    },
    [],
  );

  const copyPairingCode = (code: string) => {
    copyToClipboard(code);
    setCopiedPairCodeValue(code);
    if (copiedPairCodeTimer.current !== null) window.clearTimeout(copiedPairCodeTimer.current);
    copiedPairCodeTimer.current = window.setTimeout(() => {
      copiedPairCodeTimer.current = null;
      setCopiedPairCodeValue(null);
    }, 2_000);
  };

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- collapse or reveal add-server form when remote environment count changes
  useEffect(() => {
    const prev = prevRemoteCountRef.current;
    prevRemoteCountRef.current = remoteEnvs.length;
    if (remoteEnvs.length === 0) {
      setShowAddForm(true);
    } else if (remoteEnvs.length > prev) {
      setShowAddForm(false);
    }
  }, [remoteEnvs.length]);

  const resetFormAfterConnect = () => {
    setCodeInput("");
    setParsedRelay(undefined);
    setEnvError(null);
    setShowAddForm(false);
  };

  const applySmartInput = (raw: string, field: "address" | "code") => {
    setEnvError(null);
    const trimmed = raw.trim();
    if (trimmed.includes("pair") || trimmed.includes("://")) {
      try {
        const parsed = parsePairingLink(trimmed);
        if (parsed !== null) {
          setServerUrlInput(parsed.serverUrl);
          setCodeInput(parsed.code);
          setParsedRelay(parsed.relay);
          return;
        }
      } catch (err) {
        setEnvError(err instanceof Error ? err.message : "Invalid pairing link.");
      }
    }
    if (field === "address") {
      setServerUrlInput(raw);
      if (parsedRelay !== undefined && trimmed !== serverUrlInput.trim()) {
        setParsedRelay(undefined);
      }
    } else {
      setCodeInput(raw);
    }
  };

  const handleConnect = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const address = serverUrlInput.trim();
    const code = codeInput.trim();
    if (!address || !code) return;
    setBusyAction("connect");
    setEnvError(null);
    try {
      const parsedFromCode = parsePairingLink(code);
      if (parsedFromCode !== null) {
        await player.connectWithPairCode(
          parsedFromCode.serverUrl,
          parsedFromCode.code,
          parsedFromCode.relay,
        );
      } else {
        await player.connectWithPairCode(address, code, parsedRelay);
      }
      resetFormAfterConnect();
    } catch (err) {
      setEnvError(err instanceof Error ? err.message : "Could not connect to Grace server.");
    } finally {
      setBusyAction(null);
    }
  };

  const handleShowCode = async () => {
    const address = serverUrlInput.trim();
    if (!address) {
      setEnvError("Enter a server address first.");
      return;
    }
    setBusyAction("quick");
    setEnvError(null);
    try {
      setNowMs(Date.now());
      await player.connectWithPairingCode(address, parsedRelay);
    } catch (err) {
      setEnvError(err instanceof Error ? err.message : "Could not request a pairing code.");
    } finally {
      setBusyAction(null);
    }
  };

  const handleSyncEnv = async (envId: EnvironmentId) => {
    setSyncingIds((prev) => new Set(prev).add(envId));
    try {
      await player.syncEnvironment(envId);
    } finally {
      setSyncingIds((prev) => {
        const next = new Set(prev);
        next.delete(envId);
        return next;
      });
    }
  };

  const pairingRemainingMs =
    pairingSession !== null ? Math.max(0, pairingSession.expiresAtMs - nowMs) : 0;

  return (
    <div className="settings-subview">
      <SubViewHeader title="Environments" onBack={onBack} />
      <div className="env-body">
        <div className="settings-section">
          <div className="settings-section-label">Linked servers</div>
          <div className="settings-card">
            {remoteEnvs.length === 0 ? (
              <p className="env-empty-row">No linked servers yet.</p>
            ) : (
              remoteEnvs.map((env) => {
                const capTags = capabilityTagsFor(env.capabilities);
                const isSyncing = syncingIds.has(env.id);
                const isRenaming = renamingId === env.id;
                const isDesktop = env.kind === "desktop";
                const metaLine = [
                  `${env.trackCount} ${env.trackCount === 1 ? "song" : "songs"}`,
                  capTags.join(", "),
                  isDesktop ? "Desktop" : "",
                  env.isRelayed && env.relayUrl
                    ? `E2EE relay via ${formatRelayHost(env.relayUrl)}`
                    : env.serverUrl
                      ? env.serverUrl
                      : "",
                ]
                  .filter((part) => part.length > 0)
                  .join(" · ");
                return (
                  <div className="env-item" key={env.id}>
                    <div className="env-item-head">
                      <span className="env-icon">{isDesktop ? <Monitor /> : <Server />}</span>
                      <span className="meta">
                        <span className="env-title-row">
                          <strong className="truncate">{env.name}</strong>
                          <span className={`env-status-badge status-${env.status}`}>
                            <span className="env-status-dot" aria-hidden="true" />
                            {STATUS_LABELS[env.status]}
                          </span>
                        </span>
                        <small className="truncate" title={metaLine}>
                          {metaLine}
                        </small>
                      </span>
                    </div>

                    {env.error && (
                      <small className="env-error" role="alert">
                        {env.error}
                      </small>
                    )}

                    {isRenaming ? (
                      <form
                        className="env-rename-form"
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (renameDraft.trim()) {
                            player.renameEnvironment(env.id, renameDraft);
                          }
                          setRenamingId(null);
                        }}
                      >
                        <input
                          type="text"
                          aria-label={`Rename ${env.name}`}
                          value={renameDraft}
                          onChange={(e) => setRenameDraft(e.target.value)}
                        />
                        <span className="env-rename-actions">
                          <button
                            type="submit"
                            className="settings-button primary"
                            disabled={!renameDraft.trim()}
                          >
                            Save
                          </button>
                          <button
                            type="button"
                            className="settings-button"
                            onClick={() => setRenamingId(null)}
                          >
                            Cancel
                          </button>
                        </span>
                      </form>
                    ) : (
                      <div className="env-action-row">
                        <button
                          type="button"
                          className="env-action-btn"
                          disabled={isSyncing}
                          onClick={() => void handleSyncEnv(env.id)}
                        >
                          <RefreshCw />
                          {isSyncing ? "Syncing…" : "Sync"}
                        </button>
                        <button
                          type="button"
                          className="env-action-btn"
                          onClick={() => {
                            setRenamingId(env.id);
                            setRenameDraft(env.name);
                          }}
                        >
                          <Pencil />
                          Rename
                        </button>
                        <button
                          type="button"
                          className="env-action-btn danger"
                          onClick={() => player.removeEnvironment(env.id)}
                        >
                          <LogOut />
                          {remoteEnvs.length === 1 ? "Disconnect" : "Remove"}
                        </button>
                      </div>
                    )}
                  </div>
                );
              })
            )}

            {remoteEnvs.length > 0 && (
              <button
                type="button"
                className="env-add-toggle"
                aria-expanded={showAddForm}
                onClick={() => {
                  setShowAddForm((prev) => !prev);
                  setEnvError(null);
                }}
              >
                <Plus />
                {showAddForm ? "Hide connection form" : "Add server"}
              </button>
            )}
          </div>
        </div>

        {showAddForm && (
          <form className="settings-panel env-connect-form" onSubmit={(e) => void handleConnect(e)}>
            <div className="env-form-intro">
              <strong>
                {remoteEnvs.length === 0 ? "Connect to a server" : "Connect another server"}
              </strong>
              <small>Enter your server address and pairing code, or paste a pairing link.</small>
            </div>

            <div className="env-grouped-inputs">
              <label className="env-input-row">
                <span>Address</span>
                <input
                  type="text"
                  inputMode="url"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  aria-label="Server address"
                  placeholder="https://grace.example.com"
                  value={serverUrlInput}
                  onChange={(e) => applySmartInput(e.target.value, "address")}
                />
              </label>
              <label className="env-input-row">
                <span>Code</span>
                <input
                  type="text"
                  autoCapitalize="characters"
                  autoCorrect="off"
                  spellCheck={false}
                  autoComplete="off"
                  aria-label="Pairing code"
                  placeholder="ABC-DEF"
                  className="env-code-input"
                  value={codeInput}
                  onChange={(e) => applySmartInput(e.target.value, "code")}
                />
              </label>
            </div>

            {parsedRelay !== undefined && (
              <div className="env-relay-ready">
                <Lock />
                <span className="truncate">
                  Encrypted relay via {formatRelayHost(parsedRelay.relayUrl)}
                </span>
                <button
                  type="button"
                  className="env-relay-clear"
                  aria-label="Clear relay configuration"
                  onClick={() => setParsedRelay(undefined)}
                >
                  <X />
                </button>
              </div>
            )}

            {pairingSession !== null ? (
              <div className="env-pairing-box">
                <small>
                  Approve this code on an existing Grace device or via <code>grace approve</code>:
                </small>
                <button
                  type="button"
                  className="pair-code-inline pair-code-copy"
                  dir="ltr"
                  aria-label={`Copy pairing code ${pairingSession.code}`}
                  onClick={() => copyPairingCode(pairingSession.code)}
                >
                  <span>{pairingSession.code}</span>
                  <span className="pair-code-copy-icon" aria-hidden="true">
                    {copiedPairCode ? <Check /> : <Copy />}
                    {copiedPairCode ? "Copied" : "Copy"}
                  </span>
                </button>
                <small>Expires in {formatCountdown(pairingRemainingMs)}</small>
                <button
                  type="button"
                  className="settings-button"
                  onClick={() => player.cancelPairingCode()}
                >
                  Cancel
                </button>
              </div>
            ) : (
              <>
                <button
                  type="submit"
                  className="settings-button primary env-submit-btn"
                  disabled={busyAction !== null || !serverUrlInput.trim() || !codeInput.trim()}
                >
                  {busyAction === "connect" ? "Connecting…" : "Connect"}
                </button>
                <button
                  type="button"
                  className="env-secondary-btn"
                  disabled={busyAction !== null || !serverUrlInput.trim()}
                  onClick={() => void handleShowCode()}
                >
                  {busyAction === "quick" ? "Requesting code…" : "Or show a code on this device"}
                </button>
              </>
            )}

            {envError && (
              <small className="env-error" role="alert">
                {envError}
              </small>
            )}
          </form>
        )}

        <div className="settings-section">
          <div className="settings-section-label">On-device library</div>
          <div className="settings-card">
            <div className="env-item">
              <div className="env-item-head">
                <span className="env-icon">
                  <HardDrive />
                </span>
                <span className="meta">
                  <strong>On-device library</strong>
                  <small>
                    {state.localTrackCount} {state.localTrackCount === 1 ? "song" : "songs"} stored
                    in this browser
                  </small>
                </span>
              </div>
              <div className="env-action-row">
                <button
                  type="button"
                  className="env-action-btn"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Upload />
                  Import files
                </button>
                <button
                  type="button"
                  className="env-action-btn"
                  onClick={() => {
                    if (supportsDirectoryPicker()) {
                      void player.pickLocalFolder();
                    } else {
                      folderInputRef.current?.click();
                    }
                  }}
                >
                  <FolderOpen />
                  Add folder
                </button>
              </div>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept={LOCAL_AUDIO_ACCEPT}
                hidden
                onChange={importLocalFilesFromInput}
              />
              <input
                ref={folderInputRef}
                type="file"
                multiple
                hidden
                {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
                onChange={importLocalFilesFromInput}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function PlaybackView({ state, onBack }: { state: GracePlayerState; onBack: () => void }) {
  const { audio } = state;
  const volume = Math.round(audio.volume * 100) + "%";
  const rate = audio.playbackRate;
  const normEnabled = audio.replayGainMode !== "off";

  return (
    <div className="settings-subview">
      <SubViewHeader title="Playback" onBack={onBack} />

      <div className="settings-section">
        <div className="settings-section-label">Audio</div>
        <div className="settings-card">
          <div className="settings-control-block">
            <div className="settings-control-head">
              <span>Volume</span>
              <strong>{volume}</strong>
            </div>
            <Scrubber
              label="Volume"
              value={audio.volume}
              valueText={volume}
              max={1}
              step={0.01}
              alwaysShowThumb
              onChange={(v) => player.setVolume(v)}
            />
          </div>

          <div className="settings-control-block">
            <div className="settings-control-head">
              <span>Playback speed</span>
              <strong>{rate}×</strong>
            </div>
            <div className="option-grid cols-4" role="group" aria-label="Playback speed">
              {SPEED_STEPS.map((step) => (
                <button
                  key={step}
                  type="button"
                  aria-pressed={Math.abs(rate - step) < 0.01}
                  onClick={() => player.setPlaybackRate(step)}
                >
                  {step}×
                </button>
              ))}
            </div>
          </div>

          <SwitchRow
            label="Volume normalization"
            subtitle={
              normEnabled
                ? `Active (${audio.appliedGainDb >= 0 ? "+" : ""}${audio.appliedGainDb.toFixed(1)} dB)`
                : "Balance loudness across songs"
            }
            checked={normEnabled}
            onChange={(enabled) => player.setReplayGainMode(enabled ? "track" : "off")}
          />
          {normEnabled && (
            <div className="settings-control-block settings-subcontrol">
              <div
                className="segmented-control wide"
                role="group"
                aria-label="Volume normalization mode"
              >
                {(["track", "album"] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    aria-label={`Volume normalization: ${mode}`}
                    aria-pressed={audio.replayGainMode === mode}
                    onClick={() => player.setReplayGainMode(mode)}
                  >
                    {capitalize(mode)}
                  </button>
                ))}
              </div>
            </div>
          )}

          {(state.remoteCapabilities.library || state.pinned.size > 0) && (
            <div className="settings-control-block">
              <div className="settings-control-head">
                <span>Streaming quality</span>
                <strong>{state.cellularLossless ? "Lossless" : "Auto"}</strong>
              </div>
              <div className="segmented-control wide" role="group" aria-label="Streaming quality">
                <button
                  type="button"
                  aria-pressed={!state.cellularLossless}
                  onClick={() => player.setCellularLossless(false)}
                >
                  Auto
                </button>
                <button
                  type="button"
                  aria-pressed={state.cellularLossless}
                  onClick={() => player.setCellularLossless(true)}
                >
                  Lossless
                </button>
              </div>
              <p className="settings-note">Auto streams Opus 160 kbps on metered connections.</p>
            </div>
          )}
        </div>
      </div>

      <div className="settings-section">
        <div className="settings-section-label">Sleep timer</div>
        <div className="settings-card">
          <div className="settings-control-block">
            <div className="settings-control-head">
              <span>Turn off after</span>
              <strong>{sleepTimerStatus(state, true)}</strong>
            </div>
            <div className="option-grid" role="group" aria-label="Sleep timer">
              <SleepTimerOptions state={state} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function NowPlayingView({ onBack }: { onBack: () => void }) {
  const playerPrefs = useSyncExternalStore(subscribeWebPlayerPrefs, getWebPlayerPrefsSnapshot);

  return (
    <div className="settings-subview">
      <SubViewHeader title="Now Playing" onBack={onBack} />

      <div className="settings-section">
        <div className="settings-section-label">Layout</div>
        <div className="settings-card">
          <div className="settings-control-block">
            <div className="settings-control-head">
              <span>Artwork position</span>
              <strong>{artworkStyleLabel(playerPrefs.artworkStyle)}</strong>
            </div>
            <div className="segmented-control wide" role="group" aria-label="Artwork position">
              {ARTWORK_POSITION_OPTIONS.map((option) => (
                <button
                  key={option.style}
                  type="button"
                  aria-pressed={playerPrefs.artworkStyle === option.style}
                  onClick={() => setWebArtworkStyle(option.style)}
                >
                  {option.label}
                </button>
              ))}
            </div>
            {playerPrefs.artworkStyle === "auto" && (
              <p className="settings-note">Picks a consistent layout per album.</p>
            )}
          </div>

          <div className="settings-control-block">
            <div className="settings-control-head">
              <span>Seekbar style</span>
              <strong>{seekbarStyleLabel(playerPrefs.seekbarStyle)}</strong>
            </div>
            <div className="option-grid" role="group" aria-label="Seekbar style">
              {SEEKBAR_STYLE_OPTIONS.map((option) => (
                <button
                  key={option.style}
                  type="button"
                  aria-pressed={playerPrefs.seekbarStyle === option.style}
                  onClick={() => setWebSeekbarStyle(option.style)}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      <div className="settings-section">
        <div className="settings-section-label">Gestures</div>
        <div className="settings-card">
          <SwitchRow
            label="Double-tap artwork sides to seek"
            subtitle="Double-tap edges of album art to skip 10s"
            checked={playerPrefs.tapArtworkSideToSeek}
            onChange={(next) => setWebTapArtworkSideToSeek(next)}
          />
        </div>
      </div>
    </div>
  );
}

function IntelligenceView({ state, onBack }: { state: GracePlayerState; onBack: () => void }) {
  const activePreset = resolveShufflePreset(state.shuffleConfig, state.mlSettings);
  const mlStatus = player.getMlStatus();
  const [privacyOpen, setPrivacyOpen] = useState(false);
  const privacyLabel =
    state.mlSettings.federatedPrivacyMode === "local_only"
      ? "Local only"
      : state.mlSettings.federatedPrivacyMode === "dp_strict"
        ? "DP Strict"
        : "DP Balanced";

  return (
    <div className="settings-subview">
      <SubViewHeader title="Intelligence" onBack={onBack} />

      <div className="settings-section">
        <div className="settings-section-label">Shuffle</div>
        <div className="settings-card">
          <div className="settings-control-block">
            <div className="settings-control-head">
              <span>Shuffle mode</span>
              <strong>{shufflePresetLabel(activePreset)}</strong>
            </div>
            <div className="segmented-control wide" role="group" aria-label="Shuffle mode">
              {SHUFFLE_PRESET_OPTIONS.map((option) => (
                <button
                  key={option.preset}
                  type="button"
                  aria-pressed={activePreset === option.preset}
                  onClick={() => {
                    const next = shufflePresetToSettings(option.preset);
                    player.updateShuffleConfig(next.shuffleConfig);
                    player.setMlSettings({ smartShuffle: next.smartShuffle });
                  }}
                >
                  {option.label}
                </button>
              ))}
            </div>
            <p className="settings-note">
              {summarizeShufflePreset(activePreset)}. Hold Shuffle for one-time random.
            </p>
          </div>
        </div>
      </div>

      <div className="settings-section">
        <div className="settings-section-label">Suggestions</div>
        <div className="settings-card">
          <SwitchRow
            label="Context suggestions"
            subtitle="Suggest songs for right now"
            checked={state.mlSettings.smartSuggestions}
            onChange={(next) => player.setMlSettings({ smartSuggestions: next })}
          />
          <SwitchRow
            label="Auto-skip high-risk tracks"
            subtitle={`Skip queued tracks above ${Math.round(state.mlSettings.autoSkipThreshold * 100)}% risk`}
            checked={state.mlSettings.autoSkipHighRisk}
            onChange={(next) => player.setMlSettings({ autoSkipHighRisk: next })}
          />
        </div>
      </div>

      <div className="settings-card">
        <div className="settings-disclosure">
          <button
            type="button"
            className="settings-disclosure-trigger"
            aria-expanded={privacyOpen}
            onClick={() => setPrivacyOpen((prev) => !prev)}
          >
            <Lock />
            <span className="settings-row-name">Privacy &amp; on-device data</span>
            <span className="value">
              {privacyLabel}
              <ChevronDown />
            </span>
          </button>
          {privacyOpen && (
            <div className="settings-disclosure-panel">
              <div className="settings-control-block">
                <div className="settings-control-head">
                  <span>Federated privacy</span>
                  <strong>{privacyLabel}</strong>
                </div>
                <div className="segmented-control wide" role="group" aria-label="Federated privacy">
                  {(
                    [
                      { mode: "local_only", label: "Local only" },
                      { mode: "dp_balanced", label: "DP Balanced" },
                      { mode: "dp_strict", label: "DP Strict" },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.mode}
                      type="button"
                      aria-pressed={state.mlSettings.federatedPrivacyMode === opt.mode}
                      onClick={() => player.setMlSettings({ federatedPrivacyMode: opt.mode })}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
                <div className="settings-action-row">
                  {state.mlSettings.federatedPrivacyMode !== "local_only" && (
                    <button
                      type="button"
                      className="settings-button"
                      onClick={() => void player.syncFederatedMl()}
                    >
                      Sync weights
                    </button>
                  )}
                  <button
                    type="button"
                    className="settings-button"
                    onClick={() => player.resetLocalMlData()}
                  >
                    Reset local ML
                  </button>
                </div>
                <p className="settings-note">
                  Trains offline on this device. Round {mlStatus.federatedRound} ·{" "}
                  {mlStatus.localEventCount} local samples.
                </p>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function LyricsView({ state, onBack }: { state: GracePlayerState; onBack: () => void }) {
  const { lyricsPrefs: prefs, lyricsOffsetMs } = state;
  const activeSizePx = closestLyricsSizePx(prefs.fontSizePx);

  return (
    <div className="settings-subview">
      <SubViewHeader title="Lyrics" onBack={onBack} />

      <div className="settings-section">
        <div className="settings-section-label">Display</div>
        <div className="settings-card">
          <SwitchRow
            label="Word-by-word syllables"
            subtitle="Highlight syllables as they are sung"
            checked={prefs.syllableSync}
            onChange={(next) => player.updateLyricsPrefs({ syllableSync: next })}
          />
          <SwitchRow
            label="Translation"
            checked={prefs.showTranslation}
            onChange={(next) => player.updateLyricsPrefs({ showTranslation: next })}
          />
          <SwitchRow
            label="Romanization"
            checked={prefs.showRomanization}
            onChange={(next) => player.updateLyricsPrefs({ showRomanization: next })}
          />
          <SwitchRow
            label="Background vocals"
            checked={prefs.showBackgroundVoices}
            onChange={(next) => player.updateLyricsPrefs({ showBackgroundVoices: next })}
          />
        </div>
      </div>

      <div className="settings-section">
        <div className="settings-section-label">Layout</div>
        <div className="settings-card">
          <div className="settings-control-block">
            <div className="settings-control-head">
              <span>Text size</span>
              <strong>{lyricsSizeLabel(prefs.fontSizePx)}</strong>
            </div>
            <div className="segmented-control wide" role="group" aria-label="Lyrics text size">
              {LYRICS_SIZE_OPTIONS.map((option) => (
                <button
                  key={option.px}
                  type="button"
                  aria-pressed={activeSizePx === option.px}
                  onClick={() => player.updateLyricsPrefs({ fontSizePx: option.px })}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>

          <div className="settings-control-block">
            <div className="settings-control-head">
              <span>Alignment</span>
              <strong>{prefs.centerText ? "Center" : "Left"}</strong>
            </div>
            <div className="segmented-control wide" role="group" aria-label="Lyrics alignment">
              {LYRICS_ALIGNMENT_OPTIONS.map((option) => (
                <button
                  key={option.label}
                  type="button"
                  aria-pressed={prefs.centerText === option.center}
                  onClick={() => player.updateLyricsPrefs({ centerText: option.center })}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      <div className="settings-section">
        <div className="settings-section-label">Sync</div>
        <div className="settings-card">
          <div className="settings-control-block">
            <div className="settings-control-head">
              <span>Timing offset</span>
              <strong>{formatLyricsOffsetMs(lyricsOffsetMs)}</strong>
            </div>
            <div className="segmented-control wide" role="group" aria-label="Lyrics timing offset">
              <button
                type="button"
                aria-label={`Shift lyrics earlier ${LYRICS_OFFSET_STEP_MS} ms`}
                disabled={lyricsOffsetMs <= LYRICS_OFFSET_MIN_MS}
                onClick={() => player.adjustLyricsOffset(-LYRICS_OFFSET_STEP_MS)}
              >
                -{LYRICS_OFFSET_STEP_MS} ms
              </button>
              <button
                type="button"
                aria-label={`Reset lyrics timing offset, currently ${lyricsOffsetMs} ms`}
                disabled={lyricsOffsetMs === 0}
                onClick={() => player.adjustLyricsOffset(0)}
              >
                Reset
              </button>
              <button
                type="button"
                aria-label={`Shift lyrics later ${LYRICS_OFFSET_STEP_MS} ms`}
                disabled={lyricsOffsetMs >= LYRICS_OFFSET_MAX_MS}
                onClick={() => player.adjustLyricsOffset(LYRICS_OFFSET_STEP_MS)}
              >
                +{LYRICS_OFFSET_STEP_MS} ms
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function Settings({
  state,
  focusEnvironments = false,
  pair,
  onOfflinePolicy,
  onStats,
}: {
  state: GracePlayerState;
  focusEnvironments?: boolean;
  pair: () => void;
  onOfflinePolicy: () => void;
  onStats: () => void;
}) {
  const [view, setView] = useState<SettingsView>(() =>
    focusEnvironments ? "environments" : "main",
  );
  const [mode, select] = useState(initialMode);
  const [playlistsOpen, setPlaylistsOpen] = useState(false);
  const [coverArtOpen, setCoverArtOpen] = useState(false);
  const [coverStatus, setCoverStatus] = useState<CoverUpgradeStatus | null>(null);
  const [coverBusy, setCoverBusy] = useState(false);
  const playerPrefs = useSyncExternalStore(subscribeWebPlayerPrefs, getWebPlayerPrefsSnapshot);

  const canCoverUpgrade = state.remoteCapabilities.library;

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- fetches low-res cover upgrade status when Settings opens
  useEffect(() => {
    if (!canCoverUpgrade) return;
    let cancelled = false;
    void player
      .getCoverUpgradeStatus()
      .then((next) => {
        if (!cancelled) setCoverStatus(next);
      })
      .catch(() => {
        // Keep last known status when offline or non-admin.
      });
    return () => {
      cancelled = true;
    };
  }, [canCoverUpgrade]);

  const refreshCoverStatus = () => {
    if (!canCoverUpgrade || coverBusy) return;
    setCoverBusy(true);
    void player
      .getCoverUpgradeStatus()
      .then((next) => {
        setCoverStatus(next);
      })
      .catch(() => {
        // Keep last known status on error.
      })
      .finally(() => {
        setCoverBusy(false);
      });
  };

  const triggerCoverUpgrade = () => {
    if (!canCoverUpgrade || coverBusy || coverStatus?.running) return;
    setCoverBusy(true);
    void player
      .triggerCoverUpgrade()
      .then((next) => {
        setCoverStatus(next);
      })
      .catch(() => {
        // Keep last known status on error.
      })
      .finally(() => {
        setCoverBusy(false);
      });
  };

  const target = player.getImportTarget();
  const importServerName = target
    ? (state.environments.find((env) => env.id === target.id)?.name ?? "Grace")
    : "Grace";
  const backToMain = () => setView("main");
  const renderSubView = (): ReactNode => {
    switch (view) {
      case "shazam": {
        if (!target) return null;
        return (
          <>
            <SubViewHeader title="Import from Shazam" onBack={backToMain} />
            <ShazamImport key={target.id} api={target.api} serverName={importServerName} />
          </>
        );
      }
      case "ytmusic": {
        if (!target) return null;
        return (
          <>
            <SubViewHeader title="Import from YouTube Music" onBack={backToMain} />
            <YoutubeMusicImportModal
              key={target.id}
              api={target.api}
              serverName={importServerName}
              onComplete={async () => {
                await Promise.all([
                  player.refreshFavorites(target.id),
                  player.syncEnvironment(target.id),
                  player.hydrateMlPriors(),
                ]);
              }}
            />
          </>
        );
      }
      case "import": {
        if (!target) return null;
        return (
          <>
            <SubViewHeader title="Import library" onBack={backToMain} />
            <div className="settings-card">
              {state.remoteCapabilities.library && (
                <button
                  type="button"
                  className="menu-item settings-nav-row"
                  onClick={() => setView("ytmusic")}
                >
                  <Upload />
                  Import from YouTube Music
                  <span className="value">
                    <ChevronRight />
                  </span>
                </button>
              )}
              {state.remoteCapabilities.memories && (
                <button
                  type="button"
                  className="menu-item settings-nav-row"
                  onClick={() => setView("shazam")}
                >
                  <Upload />
                  Import from Shazam
                  <span className="value">
                    <ChevronRight />
                  </span>
                </button>
              )}
            </div>
            <p className="settings-footer-note">Imports are processed by your connected server.</p>
          </>
        );
      }
      case "environments":
        return <EnvironmentsView state={state} onBack={backToMain} />;
      case "providers":
        return <ProvidersView onBack={backToMain} />;
      case "playback":
        return <PlaybackView state={state} onBack={backToMain} />;
      case "nowPlaying":
        return <NowPlayingView onBack={backToMain} />;
      case "intelligence":
        return <IntelligenceView state={state} onBack={backToMain} />;
      case "lyrics":
        return <LyricsView state={state} onBack={backToMain} />;
      case "main":
        return null;
    }
  };
  const subView = renderSubView();
  if (subView) {
    return <div className="settings">{subView}</div>;
  }

  const { audio, lyricsPrefs: prefs, currentTrack: track } = state;
  const remoteEnvs = state.environments.filter((env) => env.kind !== "local");
  const connectedRemoteCount = remoteEnvs.filter((env) => env.status === "connected").length;
  const envSummary =
    remoteEnvs.length === 0
      ? state.localTrackCount > 0
        ? `${state.localTrackCount} local`
        : "Not connected"
      : remoteEnvs.length === 1
        ? remoteEnvs[0]!.name
        : `${connectedRemoteCount}/${remoteEnvs.length} servers`;

  const artworkLabel = artworkStyleLabel(playerPrefs.artworkStyle);
  const playbackSummary =
    audio.playbackRate !== 1
      ? `${audio.playbackRate}×`
      : state.cellularLossless
        ? "Lossless"
        : "Auto";
  const intelligenceSummary = shufflePresetLabel(
    resolveShufflePreset(state.shuffleConfig, state.mlSettings),
  );

  const lyricsSummary =
    state.lyricsOffsetMs !== 0
      ? `${lyricsSizeLabel(prefs.fontSizePx)} · ${formatLyricsOffsetMs(state.lyricsOffsetMs)}`
      : lyricsSizeLabel(prefs.fontSizePx);

  const activePolicy = offlinePolicyFor(state.offlinePolicy);

  const quality = track
    ? [
        track.codec.toUpperCase(),
        track.bitDepth && track.bitDepth + "-bit",
        formatSampleRate(track.sampleRateHz),
      ]
        .filter(Boolean)
        .join(" · ")
    : null;

  const showOffline = state.remoteCapabilities.library || state.pinned.size > 0;
  const showCoverArt = canCoverUpgrade;
  const showStats = state.remoteCapabilities.stats;
  const showImport =
    target !== null && (state.remoteCapabilities.library || state.remoteCapabilities.memories);
  const playlists = target?.playlists ?? [];
  const showPlaylists = playlists.length > 0;
  const showScan = state.remoteCapabilities.scan;
  const showLibrary =
    showOffline || showCoverArt || showStats || showImport || showPlaylists || showScan;

  const coverArtSummary = coverStatus?.running
    ? "Upgrading..."
    : coverStatus
      ? coverStatus.lowResCount > 0
        ? `${coverStatus.lowResCount} low-res`
        : "Up to date"
      : "High-res check";

  const offlineSummary =
    state.offlineProgress.active && state.offlineProgress.total > 0
      ? `${state.offlineProgress.completed} / ${state.offlineProgress.total}`
      : activePolicy.label;

  return (
    <div className="settings">
      {quality && (
        <div className="device">
          <span className="output">
            <Headphones />
          </span>
          <span className="meta">
            <strong>System audio</strong>
            <small>{quality}</small>
          </span>
        </div>
      )}

      <div className="settings-section">
        <div className="settings-section-label">Listening</div>
        <div className="settings-card">
          <button
            type="button"
            className="menu-item settings-nav-row"
            onClick={() => setView("playback")}
          >
            <SlidersHorizontal />
            Playback
            <span className="value">
              <span className="truncate">{playbackSummary}</span>
              <ChevronRight />
            </span>
          </button>

          <button
            type="button"
            className="menu-item settings-nav-row"
            onClick={() => setView("nowPlaying")}
          >
            <Disc3 />
            Now Playing
            <span className="value">
              <span className="truncate">{artworkLabel}</span>
              <ChevronRight />
            </span>
          </button>

          <button
            type="button"
            className="menu-item settings-nav-row"
            onClick={() => setView("lyrics")}
          >
            <MessageSquareText />
            Lyrics
            <span className="value">
              <span className="truncate">{lyricsSummary}</span>
              <ChevronRight />
            </span>
          </button>

          <button
            type="button"
            className="menu-item settings-nav-row"
            onClick={() => setView("intelligence")}
          >
            <Sparkles />
            Intelligence
            <span className="value">
              <span className="truncate">{intelligenceSummary}</span>
              <ChevronRight />
            </span>
          </button>

          <div className="settings-row settings-appearance-row">
            <span className="settings-row-label">
              <Palette />
              Appearance
            </span>
            <div className="segmented-control" role="group" aria-label="Appearance">
              {GRACE_APPEARANCE_MODES.map((value) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={value === mode}
                  onClick={() => {
                    setAppearance(value);
                    select(value);
                  }}
                >
                  {capitalize(value)}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      {showLibrary && (
        <div className="settings-section">
          <div className="settings-section-label">Library</div>
          <div className="settings-card">
            {showOffline && (
              <button
                type="button"
                className="menu-item settings-nav-row"
                onClick={onOfflinePolicy}
              >
                <Download />
                Offline downloads
                <span className="value truncate">{offlineSummary}</span>
              </button>
            )}
            {showCoverArt && (
              <div className="settings-disclosure">
                <button
                  type="button"
                  className="settings-disclosure-trigger"
                  aria-expanded={coverArtOpen}
                  onClick={() => setCoverArtOpen((prev) => !prev)}
                >
                  <Disc3 />
                  <span className="settings-row-name">Cover art</span>
                  <span className="value">
                    {coverArtSummary}
                    <ChevronDown />
                  </span>
                </button>
                {coverArtOpen && (
                  <div className="settings-disclosure-panel">
                    <button
                      type="button"
                      className="settings-list-row"
                      disabled={coverBusy || Boolean(coverStatus?.running)}
                      onClick={triggerCoverUpgrade}
                    >
                      <span className="truncate">
                        {coverStatus?.running ? "Upgrading now..." : "Upgrade low-res covers"}
                      </span>
                      <small>
                        {coverStatus && coverStatus.lowResCount > 0
                          ? `${coverStatus.lowResCount} low-res`
                          : "Check sharp art"}
                      </small>
                    </button>
                    <button
                      type="button"
                      className="settings-list-row"
                      disabled={coverBusy}
                      onClick={refreshCoverStatus}
                    >
                      <span className="truncate">Refresh status</span>
                      <small>{coverBusy ? "Checking..." : "Reload"}</small>
                    </button>
                  </div>
                )}
              </div>
            )}
            {showStats && (
              <button type="button" className="menu-item settings-nav-row" onClick={onStats}>
                <BarChart3 />
                Listening stats
              </button>
            )}
            {showImport && (
              <button
                type="button"
                className="menu-item settings-nav-row"
                onClick={() => setView("import")}
              >
                <Upload />
                <span className="settings-row-name">Import library</span>
                <span className="value">
                  <ChevronRight />
                </span>
              </button>
            )}
            {showPlaylists && (
              <div className="settings-disclosure">
                <button
                  type="button"
                  className="settings-disclosure-trigger"
                  aria-expanded={playlistsOpen}
                  onClick={() => setPlaylistsOpen((prev) => !prev)}
                >
                  <ListChecks />
                  <span className="settings-row-name">Imported playlists</span>
                  <span className="value">
                    {playlists.length}
                    <ChevronDown />
                  </span>
                </button>
                {playlistsOpen && (
                  <div className="settings-disclosure-panel">
                    {playlists.map((list) => (
                      <button
                        key={list.name}
                        type="button"
                        className="settings-list-row"
                        onClick={() => {
                          const tracks = new Map(state.tracks.map((track) => [track.id, track]));
                          const ordered = list.trackIds.flatMap((id) => tracks.get(id) ?? []);
                          void player.playFromList(ordered, 0, list.name);
                        }}
                      >
                        <span className="truncate">Play {list.name}</span>
                        <small>{list.trackIds.length}</small>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
            {showScan && (
              <button
                type="button"
                className="menu-item settings-nav-row"
                disabled={state.isScanning}
                onClick={() => void player.triggerScan()}
              >
                <RefreshCw />
                {state.isScanning ? "Scanning…" : "Scan music folder"}
              </button>
            )}
          </div>
        </div>
      )}

      <div className="settings-section">
        <div className="settings-section-label">Connections</div>
        <div className="settings-card">
          <button
            type="button"
            className="menu-item settings-nav-row"
            onClick={() => setView("environments")}
          >
            <Server />
            Environments
            <span className="value">
              <span className="truncate">{envSummary}</span>
              <ChevronRight />
            </span>
          </button>

          {target && (
            <button
              type="button"
              className="menu-item settings-nav-row"
              onClick={() => setView("providers")}
            >
              <AudioLines />
              <span className="settings-row-name">Recognition providers</span>
              <span className="value">
                <ChevronRight />
              </span>
            </button>
          )}

          {state.remoteCapabilities.devicePairing && (
            <button type="button" className="menu-item settings-nav-row" onClick={pair}>
              <Smartphone />
              Connect a device
            </button>
          )}
        </div>
      </div>

      <div className="settings-section">
        <div className="settings-section-label">App</div>
        <div className="settings-card">
          <button
            type="button"
            className="menu-item settings-nav-row"
            onClick={() => {
              void (async () => {
                if ("caches" in window) {
                  const keys = await caches.keys();
                  await Promise.all(
                    keys
                      .filter(
                        (key) => key.startsWith("grace-shell-") || key.startsWith("grace-covers-"),
                      )
                      .map((key) => caches.delete(key)),
                  );
                }
                if ("serviceWorker" in navigator) {
                  const regs = await navigator.serviceWorker.getRegistrations();
                  await Promise.all(regs.map((reg) => reg.unregister()));
                }
                window.location.reload();
              })();
            }}
          >
            <Trash2 />
            Clear app cache
          </button>
        </div>
      </div>
    </div>
  );
}

function TrackQueueActions({ track, close }: { track: Track; close: () => void }) {
  return (
    <>
      <button
        className="menu-item"
        onClick={() => {
          player.playNext(track);
          close();
        }}
      >
        <ListPlus />
        Play next
      </button>
      <button
        className="menu-item"
        onClick={() => {
          player.addToQueue(track);
          close();
        }}
      >
        <ListEnd />
        Add to queue
      </button>
    </>
  );
}

function TrackPinOfflineAction({ state, track }: { state: GracePlayerState; track: Track }) {
  if (isLocalTrackId(track.id)) return null;
  const pinned = state.pinned.has(track.id);
  const pending = state.pinning.has(track.id);
  return (
    <button
      className="menu-item"
      aria-pressed={pinned}
      disabled={pending}
      aria-label={
        pending ? "Downloading " + track.title : pinned ? "Remove offline pin" : "Pin offline"
      }
      onClick={() => void player.togglePin(track)}
    >
      <Download />
      {pending ? "Downloading…" : "Keep offline"}
      <span className="toggle" />
    </button>
  );
}

function TrackFavoriteAction({ state, track }: { state: GracePlayerState; track: Track }) {
  const favorite = state.favoriteIds.has(track.id);
  return (
    <button
      className="menu-item"
      aria-pressed={favorite}
      onClick={() => void player.toggleFavorite(track.id)}
    >
      <Heart fill={favorite ? "currentColor" : "none"} />
      {favorite ? "Remove from favorites" : "Add to favorites"}
    </button>
  );
}

function TrackGroupActions({
  track,
  onGroup,
}: {
  track: Track;
  onGroup: (kind: "album" | "artist", track: Track, artist?: string) => void;
}) {
  return (
    <>
      <button className="menu-item" onClick={() => onGroup("album", track)}>
        <Disc3 />
        View album<span className="value truncate">{track.album}</span>
      </button>
      {trackArtists(track).map((artist) => (
        <button key={artist} className="menu-item" onClick={() => onGroup("artist", track, artist)}>
          <UserRound />
          View artist<span className="value truncate">{artist}</span>
        </button>
      ))}
    </>
  );
}

export function SongActions({
  state,
  track,
  onGroup,
  onMemory,
  onRefetchMetadata,
  close,
  select,
}: {
  state: GracePlayerState;
  track: Track;
  onGroup: (kind: "album" | "artist", track: Track, artist?: string) => void;
  onMemory: (track: Track) => void;
  onRefetchMetadata: (track: Track) => void;
  close: () => void;
  select: (() => void) | undefined;
}) {
  const isLocal = isLocalTrackId(track.id);
  const canRefetchMetadata = !isLocal && state.remoteStatus === "connected";
  const artistDisplay = formatTrackArtist(track);
  return (
    <>
      <div className="device">
        <CoverArt track={track} />
        <span className="meta">
          <strong>{track.title}</strong>
          <small>{artistDisplay}</small>
        </span>
      </div>
      <TrackQueueActions track={track} close={close} />
      <button className="menu-item" onClick={() => onMemory(track)}>
        <BookmarkPlus />
        Save memory
      </button>
      {canRefetchMetadata && (
        <button className="menu-item" onClick={() => onRefetchMetadata(track)}>
          <RefreshCw />
          Refetch song info
        </button>
      )}
      <TrackPinOfflineAction state={state} track={track} />
      {isLocal && (
        <button
          className="menu-item"
          onClick={() => {
            void player.removeLocalTrack(track.id);
            close();
          }}
        >
          <Trash2 />
          Remove from local library
        </button>
      )}
      <TrackFavoriteAction state={state} track={track} />
      <TrackGroupActions track={track} onGroup={onGroup} />
      <Sleep state={state} />
      {select && (
        <button className="menu-item" onClick={select}>
          <ListChecks />
          Select multiple
        </button>
      )}
    </>
  );
}

export function MemoryActions({
  state,
  memory,
  track,
  onGroup,
  onSearch,
  close,
}: {
  state: GracePlayerState;
  memory: MusicMemory;
  track: Track | undefined;
  onGroup: (kind: "album" | "artist", track: Track, artist?: string) => void;
  onSearch: (query: string) => void;
  close: () => void;
}) {
  return (
    <>
      <div className="device">
        <CoverArt track={track} />
        <span className="meta">
          <strong>{memory.recognizedTitle}</strong>
          <small>{memory.recognizedArtist}</small>
        </span>
      </div>
      {track ? (
        <>
          <button
            className="menu-item"
            onClick={() => {
              void player.playFromList([track], 0, "Memories");
              close();
            }}
          >
            <Play />
            Play
          </button>
          <TrackQueueActions track={track} close={close} />
          <TrackPinOfflineAction state={state} track={track} />
          <TrackFavoriteAction state={state} track={track} />
          <TrackGroupActions track={track} onGroup={onGroup} />
        </>
      ) : (
        <button
          className="menu-item"
          onClick={() => {
            onSearch(`${memory.recognizedTitle} ${memory.recognizedArtist}`.trim());
            close();
          }}
        >
          <Search />
          Search for song
        </button>
      )}
      <button
        className="menu-item"
        onClick={() => {
          void player.deleteMemory(memory.id);
          close();
        }}
      >
        <Trash2 />
        Delete memory
      </button>
    </>
  );
}

export function MemoryComposer({ track, close }: { track: Track; close: () => void }) {
  const [place, setPlace] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);

  const submit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    const trimmedPlace = place.trim();
    const trimmedNote = note.trim();
    const saved = await player.saveMemory({
      trackId: track.id,
      recognizedTitle: track.title,
      recognizedArtist: track.artist,
      ...(trimmedPlace.length > 0 ? { placeLabel: trimmedPlace } : {}),
      ...(trimmedNote.length > 0 ? { note: trimmedNote } : {}),
      source: "playback",
    });
    setSaving(false);
    if (saved !== null) close();
  };

  return (
    <form className="memory-form" onSubmit={(e) => void submit(e)}>
      <div className="device">
        <CoverArt track={track} />
        <span className="meta">
          <strong>{track.title}</strong>
          <small>{track.artist}</small>
        </span>
      </div>
      <label className="memory-field">
        <span>Place</span>
        <input
          type="text"
          size={1}
          maxLength={120}
          placeholder="Where were you? (optional)"
          value={place}
          onChange={(e) => setPlace(e.currentTarget.value)}
        />
      </label>
      <label className="memory-field">
        <span>Note</span>
        <textarea
          rows={3}
          maxLength={500}
          placeholder="What stood out? (optional)"
          value={note}
          onChange={(e) => setNote(e.currentTarget.value)}
        />
      </label>
      <div className="memory-actions">
        <button type="button" className="button" onClick={close}>
          Cancel
        </button>
        <button type="submit" className="button glass primary" disabled={saving}>
          {saving ? "Saving..." : "Save memory"}
        </button>
      </div>
    </form>
  );
}
