// @effect-diagnostics globalDate:off -- device pairing countdown ticks against browser Date.now().
import {
  ARTWORK_POSITION_OPTIONS,
  formatLyricsOffsetMs,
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
  type RelayConfig,
} from "@grace/client-runtime";
import type {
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
  Radio,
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
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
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
import { initialMode, setAppearance } from "../lib/appearance.ts";
import { formatSampleRate } from "../lib/format.ts";
import { CoverArt } from "./CoverArt.tsx";
import { formatTrackArtist, trackArtists } from "./Library.tsx";
import { ShazamImport } from "./ShazamImport.tsx";
import { YoutubeMusicImportModal } from "./YoutubeMusicImportModal.tsx";
import { Scrubber } from "./ui/Scrubber.tsx";

type SettingsView =
  | "shazam"
  | "ytmusic"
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

function ProvidersView({ onBack }: { onBack: () => void }) {
  const [settings, setSettings] = useState<ProviderSettingsResponse | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Record<string, string>>>({});
  const [error, setError] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [savedId, setSavedId] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- loads server-side provider settings and environment values when the view opens
  useEffect(() => {
    let cancelled = false;
    void player
      .getProviderSettings()
      .then((next) => {
        if (cancelled) return;
        setSettings(next);
        setDrafts(providerDraftsFromSettings(next));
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
      setRevision((value) => value + 1);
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
      <div className="settings-group">
        <small className="setting-hint">
          Configure server-side provider environment variables. Sensitive values are redacted after
          saving and apply immediately.
        </small>
        {error !== null && <small className="setting-hint">{error}</small>}
        {settings === null ? (
          <small className="setting-hint">Loading providers...</small>
        ) : (
          settings.providers.map((provider) => (
            <div key={provider.id} className="settings-control-block">
              <div className="settings-control-head">
                <span>{provider.name}</span>
                <strong>{provider.health.state}</strong>
              </div>
              <small className="setting-hint">{provider.description}</small>
              {provider.environment.map((variable) => (
                <label
                  key={`${provider.id}:${variable.name}:${revision}`}
                  className="env-input-row"
                >
                  <span>{variable.label}</span>
                  <input
                    type={variable.sensitive ? "password" : "text"}
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    autoComplete="off"
                    aria-label={`${provider.name} ${variable.name}`}
                    defaultValue={drafts[provider.id]?.[variable.name] ?? ""}
                    placeholder={
                      variable.sensitive
                        ? variable.configured
                          ? `Saved value from ${variable.source === "server" ? "server env" : "storage"}. Leave blank to keep.`
                          : "Not configured"
                        : variable.configured
                          ? `Current value from ${variable.source === "server" ? "server env" : "storage"}`
                          : "Not configured"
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
                  <small className="setting-hint">
                    {variable.name} - {variable.description}
                  </small>
                </label>
              ))}
              {provider.environment.length > 0 && (
                <button
                  type="button"
                  className="menu-item"
                  disabled={savingId !== null}
                  onClick={() => void saveProvider(provider)}
                >
                  {savingId === provider.id ? "Saving..." : "Save"}
                </button>
              )}
              {savedId === provider.id && (
                <small className="setting-hint">
                  Saved. New provider values apply immediately.
                </small>
              )}
            </div>
          ))
        )}
      </div>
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
      aria-pressed={checked}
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

function Sleep({ state }: { state: GracePlayerState }) {
  const timer =
    state.sleepTimerMode === "end-of-track"
      ? "End of song"
      : state.sleepDeadlineMs
        ? new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format(state.sleepDeadlineMs)
        : "Off";
  return (
    <Setting icon={MoonStar} name="Sleep" value={timer}>
      <button
        aria-pressed={state.sleepTimerMode === "off"}
        onClick={() => player.clearSleepTimer()}
      >
        Off
      </button>
      {[15, 30, 45, 60].map((m) => (
        <button
          key={m}
          aria-pressed={state.sleepTimerMinutes === m}
          onClick={() => player.setSleepTimer(m)}
        >
          {m}m
        </button>
      ))}
      <button
        aria-pressed={state.sleepTimerMode === "end-of-track"}
        onClick={() => player.setSleepTimer("end-of-track")}
      >
        End of song
      </button>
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

const closestLyricsSizePx = (fontSizePx: number): number => {
  let best: number = LYRICS_SIZE_OPTIONS[1].px;
  let bestDelta = Math.abs(fontSizePx - best);
  for (const option of LYRICS_SIZE_OPTIONS) {
    const delta = Math.abs(fontSizePx - option.px);
    if (delta < bestDelta) {
      best = option.px;
      bestDelta = delta;
    }
  }
  return best;
};

const lyricsSizeLabel = (fontSizePx: number): string => {
  const matched = closestLyricsSizePx(fontSizePx);
  return LYRICS_SIZE_OPTIONS.find((option) => option.px === matched)?.label ?? "Standard";
};

const formatCountdown = (remainingMs: number): string => {
  if (remainingMs <= 0) return "Expired";
  const totalSec = Math.ceil(remainingMs / 1_000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
};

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
  if (caps.features.sonicRadio) tags.push("Radio");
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
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const prevRemoteCountRef = useRef(remoteEnvs.length);

  const pairingSession = state.pairingSession;

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- tick pairing countdown timer while a device pairing code is active
  useEffect(() => {
    if (pairingSession === null) return;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [pairingSession]);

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
        {remoteEnvs.map((env) => {
          const capTags = capabilityTagsFor(env.capabilities);
          const isSyncing = syncingIds.has(env.id);
          const isRenaming = renamingId === env.id;
          const isDesktop = env.kind === "desktop";
          const metadataOrigin =
            env.isRelayed && env.relayUrl
              ? ` · via ${formatRelayHost(env.relayUrl)}`
              : env.serverUrl
                ? ` · ${env.serverUrl}`
                : "";
          return (
            <div className="env-card" key={env.id}>
              <div className="env-card-head">
                <span className="env-icon">{isDesktop ? <Monitor /> : <Server />}</span>
                <span className="meta">
                  <span className="env-card-title-row">
                    <strong className="truncate">{env.name}</strong>
                    <span className="env-card-badges">
                      {isDesktop && <span className="env-kind-pill">Desktop</span>}
                      {env.isRelayed && (
                        <span className="env-relay-pill">
                          <Lock />
                          E2EE Relay
                        </span>
                      )}
                      <span className={`env-status-pill status-${env.status}`}>
                        {STATUS_LABELS[env.status]}
                      </span>
                    </span>
                  </span>
                  <small className="truncate">
                    {env.trackCount} {env.trackCount === 1 ? "song" : "songs"}
                    {metadataOrigin}
                  </small>
                </span>
              </div>

              {env.error && (
                <small className="env-error" role="alert">
                  {env.error}
                </small>
              )}

              {capTags.length > 0 && (
                <div className="env-caps" aria-label="Server capabilities">
                  {capTags.map((tag) => (
                    <span className="env-cap-tag" key={tag}>
                      {tag}
                    </span>
                  ))}
                </div>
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
                  <button
                    type="submit"
                    className="button glass primary"
                    disabled={!renameDraft.trim()}
                  >
                    Save
                  </button>
                  <button
                    type="button"
                    className="button glass"
                    onClick={() => setRenamingId(null)}
                  >
                    Cancel
                  </button>
                </form>
              ) : (
                <div className="choices">
                  <button
                    type="button"
                    disabled={isSyncing}
                    onClick={() => void handleSyncEnv(env.id)}
                  >
                    <RefreshCw />
                    {isSyncing ? "Syncing…" : "Sync"}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setRenamingId(env.id);
                      setRenameDraft(env.name);
                    }}
                  >
                    <Pencil />
                    Rename
                  </button>
                  <button type="button" onClick={() => player.removeEnvironment(env.id)}>
                    <LogOut />
                    {remoteEnvs.length === 1 ? "Disconnect" : "Remove"}
                  </button>
                </div>
              )}
            </div>
          );
        })}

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

        {showAddForm && (
          <form className="env-card env-connect-form" onSubmit={(e) => void handleConnect(e)}>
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
                <strong className="pair-code-inline" dir="ltr">
                  {pairingSession.code}
                </strong>
                <small>Expires in {formatCountdown(pairingRemainingMs)}</small>
                <div className="choices">
                  <button type="button" onClick={() => player.cancelPairingCode()}>
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <>
                <button
                  type="submit"
                  className="button glass primary env-submit-btn"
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

        <div className="env-card">
          <div className="env-card-head">
            <span className="env-icon">
              <HardDrive />
            </span>
            <span className="meta">
              <strong>On-device library</strong>
              <small>
                {state.localTrackCount} {state.localTrackCount === 1 ? "song" : "songs"} stored in
                this browser
              </small>
            </span>
          </div>
          <div className="choices">
            <button type="button" onClick={() => fileInputRef.current?.click()}>
              <Upload />
              Import files
            </button>
            <button
              type="button"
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
            onChange={(e) => {
              const files = e.currentTarget.files;
              if (files && files.length > 0) {
                void player.importLocalFiles(files);
              }
              e.currentTarget.value = "";
            }}
          />
          <input
            ref={folderInputRef}
            type="file"
            multiple
            hidden
            {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
            onChange={(e) => {
              const files = e.currentTarget.files;
              if (files && files.length > 0) {
                void player.importLocalFiles(files);
              }
              e.currentTarget.value = "";
            }}
          />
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
  const activeSleepMinutes =
    state.sleepTimerMode === "end-of-track"
      ? -1
      : state.sleepTimerMode === "countdown"
        ? (state.sleepTimerMinutes ?? 0)
        : 0;
  const sleepStatus =
    state.sleepTimerMode === "end-of-track"
      ? "End of song"
      : state.sleepDeadlineMs
        ? `Until ${new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format(state.sleepDeadlineMs)}`
        : "Off";

  return (
    <div className="settings-subview">
      <SubViewHeader title="Playback" onBack={onBack} />

      <div className="settings-group">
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
          <div className="choices settings-pills">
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
          <div className="choices settings-pills settings-indent">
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
        )}

        {(state.remoteCapabilities.library || state.pinned.size > 0) && (
          <div className="settings-control-block">
            <div className="settings-control-head">
              <span>Streaming quality</span>
              <strong>{state.cellularLossless ? "Lossless" : "Auto"}</strong>
            </div>
            <div className="choices settings-pills">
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
            <small className="setting-hint">
              Auto streams Opus 160 kbps on metered connections to save data.
            </small>
          </div>
        )}

        <div className="settings-control-block">
          <div className="settings-control-head">
            <span>Sleep timer</span>
            <strong>{sleepStatus}</strong>
          </div>
          <div className="choices settings-pills">
            {SLEEP_OPTIONS.map((option) => (
              <button
                key={option.minutes}
                type="button"
                aria-pressed={activeSleepMinutes === option.minutes}
                onClick={() => {
                  if (option.minutes === 0) {
                    player.clearSleepTimer();
                  } else if (option.minutes === -1) {
                    player.setSleepTimer("end-of-track");
                  } else {
                    player.setSleepTimer(option.minutes);
                  }
                }}
              >
                {option.label}
              </button>
            ))}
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

      <div className="settings-group">
        <div className="settings-control-block">
          <div className="settings-control-head">
            <span>Artwork position</span>
            <strong>
              {ARTWORK_POSITION_OPTIONS.find((o) => o.style === playerPrefs.artworkStyle)?.label ??
                "Normal"}
            </strong>
          </div>
          <div className="choices settings-pills">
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
            <small className="setting-hint">
              Auto chooses Normal or Immersive consistently per album.
            </small>
          )}
        </div>

        <div className="settings-control-block">
          <div className="settings-control-head">
            <span>Seekbar style</span>
            <strong>
              {SEEKBAR_STYLE_OPTIONS.find((o) => o.style === playerPrefs.seekbarStyle)?.label ??
                "Waveform"}
            </strong>
          </div>
          <div className="choices settings-pills">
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

        <SwitchRow
          label="Tap artwork sides to seek"
          subtitle="Tap left or right edges of album art to skip 10s"
          checked={playerPrefs.tapArtworkSideToSeek}
          onChange={(next) => setWebTapArtworkSideToSeek(next)}
        />
      </div>
    </div>
  );
}

function IntelligenceView({ state, onBack }: { state: GracePlayerState; onBack: () => void }) {
  const activePreset = resolveShufflePreset(state.shuffleConfig, state.mlSettings);
  const mlStatus = player.getMlStatus();

  return (
    <div className="settings-subview">
      <SubViewHeader title="Intelligence" onBack={onBack} />

      <div className="settings-group">
        <div className="settings-control-block">
          <div className="settings-control-head">
            <span>Shuffle mode</span>
            <strong>{shufflePresetLabel(activePreset)}</strong>
          </div>
          <div className="choices settings-pills">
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
          <small className="setting-hint">
            {summarizeShufflePreset(activePreset)} · Hold or right-click Shuffle for a pure random
            shuffle once.
          </small>
        </div>

        <div className="settings-divider" />

        <SwitchRow
          label="Context suggestions"
          subtitle="Suggest songs for right now and rerank sonic radio offline"
          checked={state.mlSettings.smartSuggestions}
          onChange={(next) => player.setMlSettings({ smartSuggestions: next })}
        />
        <SwitchRow
          label="Auto-skip high-risk tracks"
          subtitle={`Skip auto-queued tracks above ${Math.round(state.mlSettings.autoSkipThreshold * 100)}% predicted skip chance`}
          checked={state.mlSettings.autoSkipHighRisk}
          onChange={(next) => player.setMlSettings({ autoSkipHighRisk: next })}
        />

        <div className="settings-divider" />

        <div className="settings-control-block">
          <div className="settings-control-head">
            <span>Federated privacy</span>
            <strong>
              {state.mlSettings.federatedPrivacyMode === "local_only"
                ? "Local only"
                : state.mlSettings.federatedPrivacyMode === "dp_strict"
                  ? "DP Strict"
                  : "DP Balanced"}
            </strong>
          </div>
          <div className="choices settings-pills">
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
          <div className="choices settings-pills">
            {state.mlSettings.federatedPrivacyMode !== "local_only" && (
              <button type="button" onClick={() => void player.syncFederatedMl()}>
                Sync weights
              </button>
            )}
            <button type="button" onClick={() => player.resetLocalMlData()}>
              Reset local ML
            </button>
          </div>
          <small className="setting-hint">
            Models train 100% offline on this device. Raw plays never leave the app; federated mode
            exchanges only clipped DP weight deltas (round {mlStatus.federatedRound},{" "}
            {mlStatus.localEventCount} local samples).
          </small>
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

      <div className="settings-group">
        <SwitchRow
          label="Word-by-word syllables"
          subtitle="Highlight syllables as they are sung when available"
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

        <div className="settings-divider" />

        <div className="settings-control-block">
          <div className="settings-control-head">
            <span>Text size</span>
            <strong>{lyricsSizeLabel(prefs.fontSizePx)}</strong>
          </div>
          <div className="choices settings-pills">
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
          <div className="choices settings-pills">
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

        <div className="settings-control-block">
          <div className="settings-control-head">
            <span>Timing offset</span>
            <strong>{formatLyricsOffsetMs(lyricsOffsetMs)}</strong>
          </div>
          <div className="choices settings-pills">
            <button
              type="button"
              aria-label="Shift lyrics earlier 100 ms"
              disabled={lyricsOffsetMs <= LYRICS_OFFSET_MIN_MS}
              onClick={() => player.adjustLyricsOffset(-LYRICS_OFFSET_STEP_MS)}
            >
              -100 ms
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
              aria-label="Shift lyrics later 100 ms"
              disabled={lyricsOffsetMs >= LYRICS_OFFSET_MAX_MS}
              onClick={() => player.adjustLyricsOffset(LYRICS_OFFSET_STEP_MS)}
            >
              +100 ms
            </button>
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
  const playerPrefs = useSyncExternalStore(subscribeWebPlayerPrefs, getWebPlayerPrefsSnapshot);

  const target = player.getImportTarget();
  if (view === "shazam" && target) {
    return (
      <div className="settings">
        <SubViewHeader title="Import from Shazam" onBack={() => setView("main")} />
        <ShazamImport
          key={target.id}
          api={target.api}
          serverName={state.environments.find((env) => env.id === target.id)?.name ?? "Grace"}
        />
      </div>
    );
  }
  if (view === "ytmusic" && target) {
    return (
      <div className="settings">
        <SubViewHeader title="Import from YouTube Music" onBack={() => setView("main")} />
        <YoutubeMusicImportModal
          key={target.id}
          api={target.api}
          serverName={state.environments.find((env) => env.id === target.id)?.name ?? "Grace"}
          onComplete={async () => {
            await Promise.all([
              player.refreshFavorites(target.id),
              player.syncEnvironment(target.id),
              player.hydrateMlPriors(),
            ]);
          }}
        />
      </div>
    );
  }
  if (view === "environments") {
    return (
      <div className="settings">
        <EnvironmentsView state={state} onBack={() => setView("main")} />
      </div>
    );
  }
  if (view === "providers") {
    return (
      <div className="settings">
        <ProvidersView onBack={() => setView("main")} />
      </div>
    );
  }
  if (view === "playback") {
    return (
      <div className="settings">
        <PlaybackView state={state} onBack={() => setView("main")} />
      </div>
    );
  }
  if (view === "nowPlaying") {
    return (
      <div className="settings">
        <NowPlayingView onBack={() => setView("main")} />
      </div>
    );
  }
  if (view === "intelligence") {
    return (
      <div className="settings">
        <IntelligenceView state={state} onBack={() => setView("main")} />
      </div>
    );
  }
  if (view === "lyrics") {
    return (
      <div className="settings">
        <LyricsView state={state} onBack={() => setView("main")} />
      </div>
    );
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

  const artworkLabel =
    ARTWORK_POSITION_OPTIONS.find((option) => option.style === playerPrefs.artworkStyle)?.label ??
    "Normal";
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

  const activePolicy =
    OFFLINE_POLICIES.find((p) => p.id === state.offlinePolicy) ?? OFFLINE_POLICIES[3]!;

  const quality = track
    ? [
        track.codec.toUpperCase(),
        track.bitDepth && track.bitDepth + "-bit",
        formatSampleRate(track.sampleRateHz),
      ]
        .filter(Boolean)
        .join(" · ")
    : null;

  const hasExtraActions =
    state.remoteCapabilities.library ||
    state.pinned.size > 0 ||
    state.remoteCapabilities.stats ||
    state.remoteCapabilities.devicePairing ||
    state.remoteCapabilities.scan;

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
          Recognition providers
          <span className="value">
            <ChevronRight />
          </span>
        </button>
      )}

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
        onClick={() => setView("intelligence")}
      >
        <Sparkles />
        Intelligence
        <span className="value">
          <span className="truncate">{intelligenceSummary}</span>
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

      <Setting icon={Palette} name="Appearance" value={capitalize(mode)}>
        {(["system", "light", "dark"] as const).map((value) => (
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
      </Setting>

      {hasExtraActions && <div className="settings-divider" />}
      {target && state.remoteCapabilities.library && (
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
      {target && state.remoteCapabilities.memories && (
        <button
          type="button"
          className="menu-item settings-nav-row"
          onClick={() => setView("shazam")}
        >
          <Upload /> Import from Shazam{" "}
          <span className="value">
            <ChevronRight />
          </span>
        </button>
      )}
      {target && target.playlists.length > 0 && (
        <Setting
          icon={ListChecks}
          name="Imported playlists"
          value={String(target.playlists.length)}
        >
          {target.playlists.map((list) => (
            <button
              key={list.name}
              type="button"
              onClick={() => {
                const tracks = new Map(state.tracks.map((track) => [track.id, track]));
                const ordered = list.trackIds.flatMap((id) => tracks.get(id) ?? []);
                void player.playFromList(ordered, 0, list.name);
              }}
            >
              Play {list.name} ({list.trackIds.length})
            </button>
          ))}
        </Setting>
      )}

      {(state.remoteCapabilities.library || state.pinned.size > 0) && (
        <button type="button" className="menu-item" onClick={onOfflinePolicy}>
          <Download />
          Offline downloads
          <span className="value truncate">
            {state.offlineProgress.active && state.offlineProgress.total > 0
              ? `${state.offlineProgress.completed} / ${state.offlineProgress.total}`
              : activePolicy.label}
          </span>
        </button>
      )}
      {state.remoteCapabilities.stats && (
        <button type="button" className="menu-item" onClick={onStats}>
          <BarChart3 />
          Listening stats
        </button>
      )}
      {state.remoteCapabilities.devicePairing && (
        <button type="button" className="menu-item" onClick={pair}>
          <Smartphone />
          Connect a device
        </button>
      )}
      {state.remoteCapabilities.scan && (
        <button
          type="button"
          className="menu-item"
          disabled={state.isScanning}
          onClick={() => void player.triggerScan()}
        >
          <RefreshCw />
          {state.isScanning ? "Scanning…" : "Scan music folder"}
        </button>
      )}
    </div>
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
  const pinned = state.pinned.has(track.id);
  const pending = state.pinning.has(track.id);
  const favorite = state.favoriteIds.has(track.id);
  const artists = trackArtists(track);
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
      {!isLocal && state.remoteCapabilities.sonicRadio && (
        <button
          className="menu-item"
          onClick={() => {
            void player.startSonicRadio(track);
            close();
          }}
        >
          <Radio />
          Start sonic radio
        </button>
      )}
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
      {!isLocal && (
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
      )}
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
      <button
        className="menu-item"
        aria-pressed={favorite}
        onClick={() => void player.toggleFavorite(track.id)}
      >
        <Heart fill={favorite ? "currentColor" : "none"} />
        {favorite ? "Remove from favorites" : "Add to favorites"}
      </button>
      <button className="menu-item" onClick={() => onGroup("album", track)}>
        <Disc3 />
        View album<span className="value truncate">{track.album}</span>
      </button>
      {artists.map((artist) => (
        <button key={artist} className="menu-item" onClick={() => onGroup("artist", track, artist)}>
          <UserRound />
          View artist<span className="value truncate">{artist}</span>
        </button>
      ))}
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
  const isLocal = track !== undefined && isLocalTrackId(track.id);
  const pinned = track !== undefined && state.pinned.has(track.id);
  const pending = track !== undefined && state.pinning.has(track.id);
  const favorite = track !== undefined && state.favoriteIds.has(track.id);
  const artists = track ? trackArtists(track) : [];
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
          {!isLocal && state.remoteCapabilities.sonicRadio && (
            <button
              className="menu-item"
              onClick={() => {
                void player.startSonicRadio(track);
                close();
              }}
            >
              <Radio />
              Start sonic radio
            </button>
          )}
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
          {!isLocal && (
            <button
              className="menu-item"
              aria-pressed={pinned}
              disabled={pending}
              aria-label={
                pending
                  ? "Downloading " + track.title
                  : pinned
                    ? "Remove offline pin"
                    : "Pin offline"
              }
              onClick={() => void player.togglePin(track)}
            >
              <Download />
              {pending ? "Downloading…" : "Keep offline"}
              <span className="toggle" />
            </button>
          )}
          <button
            className="menu-item"
            aria-pressed={favorite}
            onClick={() => void player.toggleFavorite(track.id)}
          >
            <Heart fill={favorite ? "currentColor" : "none"} />
            {favorite ? "Remove from favorites" : "Add to favorites"}
          </button>
          <button className="menu-item" onClick={() => onGroup("album", track)}>
            <Disc3 />
            View album<span className="value truncate">{track.album}</span>
          </button>
          {artists.map((artist) => (
            <button
              key={artist}
              className="menu-item"
              onClick={() => onGroup("artist", track, artist)}
            >
              <UserRound />
              View artist<span className="value truncate">{artist}</span>
            </button>
          ))}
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
