// @effect-diagnostics globalDate:off -- device pairing countdown ticks against browser Date.now().
import {
  appendTierRule,
  ARTWORK_POSITION_OPTIONS,
  describeShuffleTier,
  formatLyricsOffsetMs,
  moveTierRule,
  normalizeRelayConfig,
  removeTierRule,
  SEEKBAR_STYLE_OPTIONS,
  SHUFFLE_MODE_OPTIONS,
  SHUFFLE_ORDER_OPTIONS,
  SHUFFLE_SOURCE_OPTIONS,
  SHUFFLE_WINDOW_OPTIONS,
  summarizeShuffleConfig,
  updateTierRule,
  type RelayConfig,
} from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import { DEFAULT_SHUFFLE_TIERS } from "@grace/domain";
import {
  ArrowDown,
  ArrowUp,
  AudioLines,
  BarChart3,
  BookmarkPlus,
  Check,
  ChevronDown,
  Disc3,
  Download,
  FolderOpen,
  Gauge,
  HardDrive,
  Headphones,
  Heart,
  Image as ImageIcon,
  KeyRound,
  Link2,
  ListChecks,
  ListEnd,
  ListPlus,
  Lock,
  LogOut,
  MessageSquareText,
  Minus,
  Monitor,
  MoonStar,
  Palette,
  Pencil,
  Plus,
  Radio,
  RefreshCw,
  Server,
  Shuffle,
  Signal,
  SlidersHorizontal,
  Smartphone,
  Trash2,
  Upload,
  UserRound,
  Volume2,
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
  type ServerProbeResult,
} from "../audio/GracePlayerStore.ts";
import {
  isLocalTrackId,
  LOCAL_AUDIO_ACCEPT,
  supportsDirectoryPicker,
} from "../audio/LocalLibrary.ts";
import {
  getWebPlayerPrefsSnapshot,
  setWebArtworkStyle,
  setWebSeekbarStyle,
  setWebTapArtworkSideToSeek,
  subscribeWebPlayerPrefs,
} from "../audio/webHost.ts";
import { parsePairingLink } from "../audio/webAuth.ts";
import { initialMode, setAppearance } from "../lib/appearance.ts";
import { formatSampleRate } from "../lib/format.ts";
import { CoverArt } from "./CoverArt.tsx";
import { formatTrackArtist, trackArtists } from "./Library.tsx";
import { Scrubber } from "./ui/Scrubber.tsx";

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

const label = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);
function ShuffleSetting({ state }: { state: GracePlayerState }) {
  const { shuffleConfig } = state;
  const tiers = shuffleConfig.tiers.length > 0 ? shuffleConfig.tiers : DEFAULT_SHUFFLE_TIERS;
  const modeLabel =
    SHUFFLE_MODE_OPTIONS.find((option) => option.mode === shuffleConfig.mode)?.label ?? "Classic";
  const setTiers = (nextTiers: typeof tiers) =>
    player.updateShuffleConfig({ ...shuffleConfig, tiers: nextTiers });

  return (
    <Setting icon={Shuffle} name="Shuffle" value={modeLabel}>
      <div className="shuffle-config">
        <div className="choices">
          {SHUFFLE_MODE_OPTIONS.map((option) => (
            <button
              key={option.mode}
              aria-pressed={shuffleConfig.mode === option.mode}
              onClick={() => player.updateShuffleConfig({ ...shuffleConfig, mode: option.mode })}
            >
              {option.label}
            </button>
          ))}
        </div>
        <small className="setting-hint">{summarizeShuffleConfig(shuffleConfig)}</small>
        {shuffleConfig.mode === "tiered" && (
          <div className="shuffle-tiers">
            {tiers.map((tier, idx) => (
              <div key={tier.id} className="shuffle-tier-card">
                <div className="shuffle-tier-head">
                  <span className="meta">
                    <strong>Tier {idx + 1}</strong>
                    <small>{describeShuffleTier(tier)}</small>
                  </span>
                  <div className="shuffle-tier-actions">
                    <button
                      type="button"
                      className="icon"
                      aria-label={`Move tier ${idx + 1} up`}
                      disabled={idx === 0}
                      onClick={() => setTiers(moveTierRule(tiers, idx, -1))}
                    >
                      <ArrowUp />
                    </button>
                    <button
                      type="button"
                      className="icon"
                      aria-label={`Move tier ${idx + 1} down`}
                      disabled={idx === tiers.length - 1}
                      onClick={() => setTiers(moveTierRule(tiers, idx, 1))}
                    >
                      <ArrowDown />
                    </button>
                    <button
                      type="button"
                      className="icon"
                      aria-label={`Remove tier ${idx + 1}`}
                      disabled={tiers.length <= 1}
                      onClick={() => setTiers(removeTierRule(tiers, idx))}
                    >
                      <Trash2 />
                    </button>
                  </div>
                </div>
                <div className="choices">
                  {SHUFFLE_SOURCE_OPTIONS.map((option) => (
                    <button
                      key={option.source}
                      aria-pressed={tier.source === option.source}
                      onClick={() =>
                        setTiers(updateTierRule(tiers, idx, { source: option.source }))
                      }
                    >
                      {option.label}
                    </button>
                  ))}
                  {SHUFFLE_ORDER_OPTIONS.map((option) => (
                    <button
                      key={option.order}
                      aria-pressed={tier.order === option.order}
                      onClick={() => setTiers(updateTierRule(tiers, idx, { order: option.order }))}
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
                {tier.source === "favorites" && (
                  <div className="choices">
                    {SHUFFLE_WINDOW_OPTIONS.map((option) => (
                      <button
                        key={option.shortLabel}
                        aria-label={`Tier ${idx + 1} window: ${option.label}`}
                        aria-pressed={tier.withinWeeks === option.weeks}
                        onClick={() =>
                          setTiers(updateTierRule(tiers, idx, { withinWeeks: option.weeks }))
                        }
                      >
                        {option.shortLabel}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ))}
            <div className="choices">
              <button type="button" onClick={() => setTiers(appendTierRule(tiers))}>
                Add tier
              </button>
              <button type="button" onClick={() => setTiers(DEFAULT_SHUFFLE_TIERS)}>
                Reset defaults
              </button>
            </div>
          </div>
        )}
      </div>
    </Setting>
  );
}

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
  if (caps.features.liveSync) tags.push("Live sync");
  if (caps.features.acquisition) tags.push("Acquisition");
  if (caps.features.sonicRadio) tags.push("Sonic radio");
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

function EnvironmentsSection({
  state,
  initialOpen,
}: {
  state: GracePlayerState;
  initialOpen: boolean;
}) {
  const remoteEnvs = state.environments.filter((env) => env.kind !== "local");
  const [open, setOpen] = useState(initialOpen || remoteEnvs.length === 0);
  const [showAddForm, setShowAddForm] = useState(remoteEnvs.length === 0);
  const [serverUrlInput, setServerUrlInput] = useState(() => {
    if (state.remoteServerUrl) return state.remoteServerUrl;
    if (typeof window !== "undefined" && window.location?.origin?.startsWith("http")) {
      return window.location.origin;
    }
    return "";
  });
  const [tokenInput, setTokenInput] = useState("");
  const [codeInput, setCodeInput] = useState("");
  const [linkInput, setLinkInput] = useState("");
  const [showRelayFields, setShowRelayFields] = useState(false);
  const [relayUrlInput, setRelayUrlInput] = useState("");
  const [nodeIdInput, setNodeIdInput] = useState("");
  const [e2eeKeyInput, setE2eeKeyInput] = useState("");
  const [connectForm, setConnectForm] = useState<null | "link" | "code" | "token">(null);
  const [probe, setProbe] = useState<ServerProbeResult | null>(null);
  const [busyAction, setBusyAction] = useState<null | "probe" | "pair" | "link" | "code" | "token">(
    null,
  );
  const [envError, setEnvError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [syncingIds, setSyncingIds] = useState<ReadonlySet<EnvironmentId>>(() => new Set());
  const [renamingId, setRenamingId] = useState<EnvironmentId | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const prevRemoteCountRef = useRef(remoteEnvs.length);

  const pairingSession = state.pairingSession;
  const autoProbedUrlRef = useRef<string | null>(null);
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- tick pairing countdown timer while a device pairing code is active
  useEffect(() => {
    if (pairingSession === null) return;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [pairingSession]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- collapse or reveal add-environment form when remote environment count changes
  useEffect(() => {
    const prev = prevRemoteCountRef.current;
    prevRemoteCountRef.current = remoteEnvs.length;
    if (remoteEnvs.length === 0) {
      setShowAddForm(true);
    } else if (remoteEnvs.length > prev) {
      setShowAddForm(false);
    }
  }, [remoteEnvs.length]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- discover server name and capabilities once when opening Add Environment form
  useEffect(() => {
    if (!open || !showAddForm || remoteEnvs.length > 0) return;
    const candidate = serverUrlInput.trim();
    if (
      !candidate ||
      candidate.includes("grace-relay.local") ||
      autoProbedUrlRef.current === candidate
    )
      return;
    autoProbedUrlRef.current = candidate;
    let cancelled = false;
    void player
      .probeRemoteServer(candidate)
      .then((result) => {
        if (!cancelled && result.reachable) {
          setProbe(result);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [open, showAddForm, remoteEnvs.length, serverUrlInput]);

  const connectedRemoteCount = remoteEnvs.filter((env) => env.status === "connected").length;
  const envValue =
    remoteEnvs.length === 0
      ? `${state.localTrackCount} local`
      : remoteEnvs.length === 1
        ? remoteEnvs[0]!.name
        : `${connectedRemoteCount}/${remoteEnvs.length} servers`;

  const buildRelayFromInputs = (): RelayConfig | undefined => {
    const relayUrl = relayUrlInput.trim();
    const nodeId = nodeIdInput.trim();
    const e2eeKey = e2eeKeyInput.trim();
    if (!relayUrl && !nodeId && !e2eeKey) return undefined;
    if (!relayUrl || !nodeId || !e2eeKey) {
      throw new Error("Enter Relay URL, Node ID, and E2EE Key (or clear all relay fields).");
    }
    const normalized = normalizeRelayConfig({ relayUrl, nodeId, e2eeKey });
    if (normalized === undefined) {
      throw new Error("Invalid E2EE relay configuration.");
    }
    return normalized;
  };

  const resetFormAfterConnect = () => {
    setCodeInput("");
    setLinkInput("");
    setTokenInput("");
    setRelayUrlInput("");
    setNodeIdInput("");
    setE2eeKeyInput("");
    setShowRelayFields(false);
    setConnectForm(null);
    setShowAddForm(false);
  };

  const connectFromPairingLink = async (rawLink: string) => {
    setBusyAction("link");
    setEnvError(null);
    try {
      await player.connectWithPairingLink(rawLink);
      resetFormAfterConnect();
    } catch (err) {
      setEnvError(err instanceof Error ? err.message : "Could not connect with pairing link.");
    } finally {
      setBusyAction(null);
    }
  };

  const tryApplyPastedPairingLink = (rawValue: string): boolean => {
    const parsed = parsePairingLink(rawValue);
    if (parsed === null) return false;
    setServerUrlInput(parsed.serverUrl);
    setCodeInput(parsed.code);
    if (parsed.relay !== undefined) {
      setRelayUrlInput(parsed.relay.relayUrl);
      setNodeIdInput(parsed.relay.nodeId);
      setE2eeKeyInput(parsed.relay.e2eeKey);
      setShowRelayFields(true);
    }
    void connectFromPairingLink(rawValue);
    return true;
  };

  const handleProbe = async (): Promise<ServerProbeResult | null> => {
    setBusyAction("probe");
    setEnvError(null);
    try {
      const relay = buildRelayFromInputs();
      const result = await player.probeRemoteServer(serverUrlInput, relay);
      setProbe(result);
      if (!result.reachable) {
        setEnvError("Could not reach a Grace server at that URL.");
      }
      return result;
    } catch (err) {
      setEnvError(err instanceof Error ? err.message : "Invalid server URL.");
      return null;
    } finally {
      setBusyAction(null);
    }
  };

  const handlePairCode = async () => {
    setBusyAction("pair");
    setEnvError(null);
    try {
      const relay = buildRelayFromInputs();
      setNowMs(Date.now());
      await player.connectWithPairingCode(serverUrlInput, relay);
    } catch (err) {
      setEnvError(err instanceof Error ? err.message : "Could not start pairing.");
    } finally {
      setBusyAction(null);
    }
  };

  const handleLinkConnect = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    await connectFromPairingLink(linkInput);
  };

  const handleCodeConnect = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setBusyAction("code");
    setEnvError(null);
    try {
      const parsed = parsePairingLink(codeInput);
      if (parsed !== null) {
        await player.connectWithPairCode(parsed.serverUrl, parsed.code, parsed.relay);
      } else {
        const relay = buildRelayFromInputs();
        await player.connectWithPairCode(serverUrlInput, codeInput, relay);
      }
      resetFormAfterConnect();
    } catch (err) {
      setEnvError(err instanceof Error ? err.message : "Invalid or expired pairing code.");
    } finally {
      setBusyAction(null);
    }
  };

  const handleTokenConnect = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setBusyAction("token");
    setEnvError(null);
    try {
      const relay = buildRelayFromInputs();
      await player.connectWithToken(serverUrlInput, tokenInput, relay);
      resetFormAfterConnect();
    } catch (err) {
      setEnvError(err instanceof Error ? err.message : "Token rejected.");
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
    <div className="env-section">
      <button className="menu-item" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Server />
        Environments
        <span className="value">
          <span className="truncate">{envValue}</span>
          <ChevronDown />
        </span>
      </button>
      {open && (
        <div className="env-body">
          <div className="env-card">
            <div className="env-card-head">
              <span className="env-icon">
                <HardDrive />
              </span>
              <span className="meta">
                <strong>Local library</strong>
                <small>
                  {state.localTrackCount} {state.localTrackCount === 1 ? "song" : "songs"} stored on
                  this device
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

          {remoteEnvs.map((env) => {
            const capTags = capabilityTagsFor(env.capabilities);
            const isSyncing = syncingIds.has(env.id);
            const isRenaming = renamingId === env.id;
            const isDesktop = (env.kind as string) === "desktop";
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
              Add environment
            </button>
          )}

          {showAddForm && (
            <div className="env-card">
              <div className="env-card-head">
                <span className="env-icon">
                  <Server />
                </span>
                <span className="meta">
                  <strong>
                    {remoteEnvs.length === 0 ? "Remote server" : "Connect another server"}
                  </strong>
                  <small>
                    {remoteEnvs.length === 0
                      ? "Not connected"
                      : "Combine libraries and features across Grace servers"}
                  </small>
                </span>
              </div>

              <div className="env-connect-form">
                <div className="env-url-row">
                  <input
                    type="text"
                    inputMode="url"
                    aria-label="Grace server URL"
                    placeholder="https://grace.example.com or pairing link"
                    value={serverUrlInput}
                    onChange={(e) => {
                      const next = e.target.value;
                      setServerUrlInput(next);
                      setProbe(null);
                      setEnvError(null);
                      try {
                        tryApplyPastedPairingLink(next);
                      } catch (err) {
                        setEnvError(err instanceof Error ? err.message : "Invalid pairing link.");
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="button glass"
                    disabled={busyAction !== null}
                    onClick={() => void handleProbe()}
                  >
                    {busyAction === "probe" ? "Checking…" : "Check"}
                  </button>
                </div>

                {probe && probe.reachable && (
                  <small className="setting-hint">Server ready: {probe.name}</small>
                )}

                <button
                  type="button"
                  className="env-relay-toggle"
                  aria-expanded={showRelayFields}
                  onClick={() => setShowRelayFields((prev) => !prev)}
                >
                  <Lock />
                  <span>E2EE Relay (optional)</span>
                  <ChevronDown />
                </button>

                {showRelayFields && (
                  <div className="env-relay-fields">
                    <input
                      type="url"
                      aria-label="Relay URL"
                      placeholder="Relay URL (e.g. https://grace.c-137.me)"
                      value={relayUrlInput}
                      onChange={(e) => {
                        setRelayUrlInput(e.target.value);
                        setEnvError(null);
                      }}
                    />
                    <input
                      type="text"
                      aria-label="Node ID"
                      placeholder="Node ID (e.g. node_desktop)"
                      value={nodeIdInput}
                      onChange={(e) => {
                        setNodeIdInput(e.target.value);
                        setEnvError(null);
                      }}
                    />
                    <input
                      type="password"
                      aria-label="E2EE Key"
                      placeholder="E2EE Key (base64url)"
                      value={e2eeKeyInput}
                      onChange={(e) => {
                        setE2eeKeyInput(e.target.value);
                        setEnvError(null);
                      }}
                    />
                  </div>
                )}

                {pairingSession !== null ? (
                  <div className="env-pairing-box">
                    <small>
                      Approve this code on an existing Grace device or via{" "}
                      <code>grace-server approve</code>:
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
                  <div className="choices">
                    <button
                      type="button"
                      aria-pressed={connectForm === "link"}
                      onClick={() => {
                        setConnectForm(connectForm === "link" ? null : "link");
                        setEnvError(null);
                      }}
                    >
                      <Link2 />
                      Paste pairing link
                    </button>
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => void handlePairCode()}
                    >
                      <Smartphone />
                      {busyAction === "pair" ? "Requesting…" : "Pair with code"}
                    </button>
                    <button
                      type="button"
                      aria-pressed={connectForm === "code"}
                      onClick={() => {
                        setConnectForm(connectForm === "code" ? null : "code");
                        setEnvError(null);
                      }}
                    >
                      Enter code
                    </button>
                    <button
                      type="button"
                      aria-pressed={connectForm === "token"}
                      onClick={() => {
                        setConnectForm(connectForm === "token" ? null : "token");
                        setEnvError(null);
                      }}
                    >
                      <KeyRound />
                      Connect with token
                    </button>
                  </div>
                )}

                {connectForm === "link" && pairingSession === null && (
                  <form className="env-token-form" onSubmit={(e) => void handleLinkConnect(e)}>
                    <input
                      type="text"
                      aria-label="Pairing link"
                      placeholder="Paste https://.../#pair=... or grace://pair?..."
                      value={linkInput}
                      onChange={(e) => {
                        setLinkInput(e.target.value);
                        setEnvError(null);
                      }}
                    />
                    <button
                      type="submit"
                      className="button glass primary"
                      disabled={busyAction !== null || !linkInput.trim()}
                    >
                      {busyAction === "link" ? "Linking…" : "Link"}
                    </button>
                  </form>
                )}

                {connectForm === "code" && pairingSession === null && (
                  <form className="env-token-form" onSubmit={(e) => void handleCodeConnect(e)}>
                    <input
                      type="text"
                      aria-label="Pairing code"
                      placeholder="Pairing code (e.g. ABC-DEF) or link"
                      value={codeInput}
                      onChange={(e) => {
                        const next = e.target.value;
                        setCodeInput(next);
                        setEnvError(null);
                        try {
                          tryApplyPastedPairingLink(next);
                        } catch (err) {
                          setEnvError(err instanceof Error ? err.message : "Invalid pairing link.");
                        }
                      }}
                    />
                    <button
                      type="submit"
                      className="button glass primary"
                      disabled={busyAction !== null || !codeInput.trim()}
                    >
                      {busyAction === "code" ? "Pairing…" : "Pair"}
                    </button>
                  </form>
                )}

                {connectForm === "token" && pairingSession === null && (
                  <form className="env-token-form" onSubmit={(e) => void handleTokenConnect(e)}>
                    <input
                      type="password"
                      aria-label="Bearer token"
                      placeholder="Paste bearer token (grc_...)"
                      value={tokenInput}
                      onChange={(e) => setTokenInput(e.target.value)}
                    />
                    <button
                      type="submit"
                      className="button glass primary"
                      disabled={busyAction !== null || !tokenInput.trim()}
                    >
                      {busyAction === "token" ? "Connecting…" : "Connect"}
                    </button>
                  </form>
                )}

                {envError && (
                  <small className="env-error" role="alert">
                    {envError}
                  </small>
                )}
              </div>
            </div>
          )}
        </div>
      )}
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
  const [mode, select] = useState(initialMode);
  const playerPrefs = useSyncExternalStore(subscribeWebPlayerPrefs, getWebPlayerPrefsSnapshot);
  const { audio, lyricsPrefs: prefs, currentTrack: track } = state;
  const activePolicy =
    OFFLINE_POLICIES.find((p) => p.id === state.offlinePolicy) ?? OFFLINE_POLICIES[3]!;
  const artworkLabel =
    ARTWORK_POSITION_OPTIONS.find((option) => option.style === playerPrefs.artworkStyle)?.label ??
    "Normal";
  const seekbarLabel =
    SEEKBAR_STYLE_OPTIONS.find((option) => option.style === playerPrefs.seekbarStyle)?.label ??
    "Waveform";
  const volume = Math.round(audio.volume * 100) + "%";
  const rate = audio.playbackRate;
  const quality = track
    ? [
        track.codec.toUpperCase(),
        track.bitDepth && track.bitDepth + "-bit",
        formatSampleRate(track.sampleRateHz),
      ]
        .filter(Boolean)
        .join(" · ")
    : "Playback settings";
  return (
    <div className="settings">
      <div className="device">
        <span className="output">
          <Headphones />
        </span>
        <span className="meta">
          <strong>System audio</strong>
          <small>{quality}</small>
        </span>
      </div>
      <EnvironmentsSection state={state} initialOpen={focusEnvironments} />
      <div className="menu-item">
        <Gauge />
        Speed
        <div className="stepper">
          <button
            className="icon"
            aria-label="Slow down"
            disabled={rate <= 0.5}
            onClick={() => player.setPlaybackRate(rate - 0.25)}
          >
            <Minus />
          </button>
          <span aria-live="polite">{rate}×</span>
          <button
            className="icon"
            aria-label="Speed up"
            disabled={rate >= 2}
            onClick={() => player.setPlaybackRate(rate + 0.25)}
          >
            <Plus />
          </button>
        </div>
      </div>
      <Setting icon={AudioLines} name="ReplayGain" value={label(audio.replayGainMode)}>
        {(["off", "track", "album"] as const).map((value) => (
          <button
            key={value}
            aria-label={"ReplayGain: " + value}
            aria-pressed={audio.replayGainMode === value}
            onClick={() => player.setReplayGainMode(value)}
          >
            {label(value)}
          </button>
        ))}
        <small>{audio.appliedGainDb.toFixed(1)} dB</small>
      </Setting>
      <Sleep state={state} />
      <ShuffleSetting state={state} />
      <Setting icon={ImageIcon} name="Artwork" value={artworkLabel}>
        {ARTWORK_POSITION_OPTIONS.map((option) => (
          <button
            key={option.style}
            aria-pressed={playerPrefs.artworkStyle === option.style}
            onClick={() => setWebArtworkStyle(option.style)}
          >
            {option.label}
          </button>
        ))}
        <button
          aria-pressed={playerPrefs.tapArtworkSideToSeek}
          onClick={() => setWebTapArtworkSideToSeek(!playerPrefs.tapArtworkSideToSeek)}
        >
          Tap sides to seek
        </button>
      </Setting>
      <Setting icon={SlidersHorizontal} name="Seekbar" value={seekbarLabel}>
        {SEEKBAR_STYLE_OPTIONS.map((option) => (
          <button
            key={option.style}
            aria-pressed={playerPrefs.seekbarStyle === option.style}
            onClick={() => setWebSeekbarStyle(option.style)}
          >
            {option.label}
          </button>
        ))}
      </Setting>
      <Setting icon={Volume2} name="Volume" value={volume}>
        <Scrubber
          label="Volume"
          value={audio.volume}
          valueText={volume}
          max={1}
          step={0.01}
          alwaysShowThumb
          onChange={(v) => player.setVolume(v)}
        />
      </Setting>
      {(state.remoteCapabilities.library || state.pinned.size > 0) && (
        <>
          <Setting
            icon={Signal}
            name="Cellular"
            value={state.cellularLossless ? "Lossless" : "Opus 160"}
          >
            <button
              aria-pressed={!state.cellularLossless}
              onClick={() => player.setCellularLossless(false)}
            >
              Opus 160
            </button>
            <button
              aria-pressed={state.cellularLossless}
              onClick={() => player.setCellularLossless(true)}
            >
              Lossless
            </button>
          </Setting>
          <button className="menu-item" onClick={onOfflinePolicy}>
            <Download />
            Offline downloads
            <span className="value truncate">
              {state.offlineProgress.active && state.offlineProgress.total > 0
                ? `${state.offlineProgress.completed} / ${state.offlineProgress.total}`
                : activePolicy.label}
            </span>
          </button>
        </>
      )}
      <Setting icon={MessageSquareText} name="Lyrics" value={prefs.fontSizePx + " px"}>
        <button
          aria-pressed={prefs.showBackgroundVoices}
          onClick={() =>
            player.updateLyricsPrefs({ showBackgroundVoices: !prefs.showBackgroundVoices })
          }
        >
          Background voices
        </button>
        <button
          aria-pressed={prefs.centerText}
          onClick={() => player.updateLyricsPrefs({ centerText: !prefs.centerText })}
        >
          Center text
        </button>
        <button
          aria-pressed={prefs.syllableSync}
          onClick={() => player.updateLyricsPrefs({ syllableSync: !prefs.syllableSync })}
        >
          Syllable sync
        </button>
        <button
          aria-label="Smaller lyrics text"
          disabled={prefs.fontSizePx <= 20}
          onClick={() =>
            player.updateLyricsPrefs({ fontSizePx: Math.max(20, prefs.fontSizePx - 2) })
          }
        >
          Smaller
        </button>
        <button
          aria-label="Larger lyrics text"
          disabled={prefs.fontSizePx >= 36}
          onClick={() =>
            player.updateLyricsPrefs({ fontSizePx: Math.min(36, prefs.fontSizePx + 2) })
          }
        >
          Larger
        </button>
        <div className="choices">
          <button
            aria-label="Shift lyrics earlier 100 ms"
            onClick={() => player.adjustLyricsOffset(-100)}
          >
            −100 ms
          </button>
          <button
            aria-label={"Reset lyrics timing offset, currently " + state.lyricsOffsetMs + " ms"}
            onClick={() => player.adjustLyricsOffset(0)}
          >
            {formatLyricsOffsetMs(state.lyricsOffsetMs)}
          </button>
          <button
            aria-label="Shift lyrics later 100 ms"
            onClick={() => player.adjustLyricsOffset(100)}
          >
            +100 ms
          </button>
        </div>
      </Setting>
      <Setting icon={Palette} name="Appearance" value={label(mode)}>
        {(["system", "light", "dark"] as const).map((value) => (
          <button
            key={value}
            aria-pressed={value === mode}
            onClick={() => {
              setAppearance(value);
              select(value);
            }}
          >
            {label(value)}
          </button>
        ))}
      </Setting>
      {state.remoteCapabilities.scan && (
        <button
          className="menu-item"
          disabled={state.isScanning}
          onClick={() => void player.triggerScan()}
        >
          <RefreshCw />
          {state.isScanning ? "Scanning…" : "Scan music folder"}
        </button>
      )}
      {state.remoteCapabilities.stats && (
        <button className="menu-item" onClick={onStats}>
          <BarChart3 />
          Listening stats
        </button>
      )}
      {state.remoteCapabilities.devicePairing && (
        <button className="menu-item" onClick={pair}>
          <Smartphone />
          Device approval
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
  close,
  select,
}: {
  state: GracePlayerState;
  track: Track;
  onGroup: (kind: "album" | "artist", track: Track, artist?: string) => void;
  onMemory: (track: Track) => void;
  close: () => void;
  select: (() => void) | undefined;
}) {
  const isLocal = isLocalTrackId(track.id);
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
