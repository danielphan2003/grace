// @effect-diagnostics globalFetch:off globalDate:off -- Settings dialog calls same-origin /api/tokens and /api/auth/pair endpoints and ticks pairing countdown in browser UI.
import { Dialog } from "@base-ui/react/dialog";
import {
  Check,
  Copy,
  Disc3,
  HardDrive,
  Info,
  KeyRound,
  MicVocal,
  Minus,
  Monitor,
  Moon,
  Palette,
  Plus,
  Radio,
  RefreshCw,
  Repeat,
  Repeat1,
  RotateCcw,
  Search,
  Settings,
  Shuffle,
  SlidersHorizontal,
  Smartphone,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";

import type { GracePlayerState, LyricsDisplayPrefs } from "../audio/GracePlayerStore.ts";
import type { ReplayGainMode } from "../audio/WebAudioEngine.ts";
import {
  type AppearanceMode,
  appearanceStore,
  BUILT_IN_THEMES,
  resolveAppearance,
} from "../lib/appearance.ts";
import { cn } from "../lib/cn.ts";
import { formatBytes, formatSampleRate } from "../lib/format.ts";

export type SettingsTab =
  | "general"
  | "appearance"
  | "audio"
  | "lyrics"
  | "playback"
  | "sync"
  | "about";

export interface SettingsDialogProps {
  readonly open: boolean;
  readonly activeTab: SettingsTab;
  readonly state: GracePlayerState;
  readonly onSelectTab: (tab: SettingsTab) => void;
  readonly onClose: () => void;
  readonly onTriggerScan: () => void;
  readonly onClearCache: () => void;
  readonly onSetReplayGainMode: (mode: ReplayGainMode) => void;
  readonly onSetPlaybackRate: (rate: number) => void;
  readonly onUpdateLyricsPrefs: (patch: Partial<LyricsDisplayPrefs>) => void;
  readonly onAdjustLyricsOffset: (deltaMs: number) => void;
  readonly onToggleShuffle: () => void;
  readonly onCycleRepeat: () => void;
  readonly onSetSleepTimer: (setting: number | "end-of-track" | null) => void;
}

const SPEED_OPTIONS: ReadonlyArray<number> = [0.75, 1, 1.25, 1.5, 2];

interface ToggleSwitchProps {
  readonly checked: boolean;
  readonly label: string;
  readonly onToggle: () => void;
}

function ToggleSwitch({ checked, label, onToggle }: ToggleSwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={onToggle}
      style={checked ? { backgroundColor: "var(--grace-theme-accent)" } : undefined}
      className={cn(
        "relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border-0 p-0.5 transition-colors duration-150",
        checked ? "" : "bg-edge-strong",
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "h-5 w-5 rounded-full bg-white shadow-sm transition-transform duration-150",
          checked ? "translate-x-5" : "translate-x-0",
        )}
      />
    </button>
  );
}

interface SettingRowProps {
  readonly title: string;
  readonly description?: string | undefined;
  readonly children: React.ReactNode;
}

function SettingRow({ title, description, children }: SettingRowProps) {
  return (
    <div className="flex flex-col justify-between gap-3 px-4 py-3.5 sm:flex-row sm:items-center">
      <div className="min-w-0">
        <div className="text-[13px] font-medium text-ink">{title}</div>
        {description !== undefined ? (
          <div className="mt-0.5 text-xs leading-relaxed text-ink-muted">{description}</div>
        ) : null}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

const NAV_GROUPS: ReadonlyArray<{
  readonly heading?: string;
  readonly items: ReadonlyArray<{
    readonly id: SettingsTab;
    readonly label: string;
    readonly icon: typeof Settings;
    readonly keywords: string;
  }>;
}> = [
  {
    items: [
      {
        id: "general",
        label: "General",
        icon: Settings,
        keywords: "general scan library shortcuts",
      },
      {
        id: "appearance",
        label: "Appearance",
        icon: Palette,
        keywords: "appearance theme dark light system typography font size smoothing color",
      },
      {
        id: "audio",
        label: "Audio & DSP",
        icon: SlidersHorizontal,
        keywords: "audio dsp replaygain loudness speed rate flac codec",
      },
      {
        id: "lyrics",
        label: "Lyrics",
        icon: MicVocal,
        keywords: "lyrics karaoke romanization translation font offset sync",
      },
      {
        id: "playback",
        label: "Playback",
        icon: Disc3,
        keywords: "playback shuffle repeat sleep timer queue",
      },
    ],
  },
  {
    heading: "Library",
    items: [
      {
        id: "sync",
        label: "Sync & cache",
        icon: HardDrive,
        keywords: "sync offline cache opfs storage server",
      },
      {
        id: "about",
        label: "About",
        icon: Info,
        keywords: "about version opensubsonic grace",
      },
    ],
  },
];

const TAB_LABELS: Record<SettingsTab, string> = {
  general: "General",
  appearance: "Appearance",
  audio: "Audio & DSP",
  lyrics: "Lyrics",
  playback: "Playback",
  sync: "Sync & cache",
  about: "About",
};

const MODE_OPTIONS: ReadonlyArray<{
  readonly id: AppearanceMode;
  readonly label: string;
  readonly icon: typeof Monitor;
}> = [
  { id: "system", label: "System", icon: Monitor },
  { id: "light", label: "Light", icon: Sun },
  { id: "dark", label: "Dark", icon: Moon },
];

interface ApiTokenRecord {
  readonly id: string;
  readonly label: string;
  readonly createdAtMs: number;
  readonly lastUsedAtMs: number | null;
}

interface PairCodeState {
  readonly code: string;
  readonly expiresAtMs: number;
  readonly pairUri: string;
}

const formatTokenDate = (ms: number): string =>
  new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(ms);

const formatCountdown = (remainingMs: number): string => {
  if (remainingMs <= 0) return "Expired";
  const totalSec = Math.ceil(remainingMs / 1_000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
};

function MobileTokensSection() {
  const [tokens, setTokens] = useState<ReadonlyArray<ApiTokenRecord>>([]);
  const [label, setLabel] = useState("Android phone");
  const [freshToken, setFreshToken] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<"server" | "pair" | "token" | null>(null);
  const [pairState, setPairState] = useState<PairCodeState | null>(null);
  const [pairNowMs, setPairNowMs] = useState(() => Date.now());
  const [pairingBusy, setPairingBusy] = useState(false);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const serverUrl = typeof window !== "undefined" ? window.location.origin : "";

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- loads revocable mobile API tokens from the Grace server when the Sync & cache panel mounts
  useEffect(() => {
    let active = true;
    void fetch("/api/tokens")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { readonly tokens?: ReadonlyArray<ApiTokenRecord> } | null) => {
        if (active && data !== null && Array.isArray(data.tokens)) {
          setTokens(data.tokens);
        }
      })
      .catch(() => {
        // Non-fatal offline.
      });
    return () => {
      active = false;
    };
  }, []);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- synchronize the pairing deadline with browser visibility.
  useEffect(() => {
    if (!pairState) return;
    let timer: number | undefined;
    const refresh = () => {
      window.clearTimeout(timer);
      if (document.hidden) return;
      const now = Date.now();
      setPairNowMs(now);
      if (now < pairState.expiresAtMs)
        timer = window.setTimeout(refresh, Math.min(1000, pairState.expiresAtMs - now));
    };
    refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => {
      document.removeEventListener("visibilitychange", refresh);
      window.clearTimeout(timer);
    };
  }, [pairState]);

  const copyValue = (key: "server" | "pair" | "token", value: string) => {
    void navigator.clipboard.writeText(value).then(() => setCopiedKey(key));
  };

  const handleCreatePairCode = async () => {
    setPairingBusy(true);
    setError(null);
    setCopiedKey(null);
    try {
      const res = await fetch("/api/auth/pair", { method: "POST" });
      if (!res.ok) {
        setError(`Could not generate pairing link (${res.status})`);
        return;
      }
      const created = (await res.json()) as {
        readonly code: string;
        readonly expiresAtMs: number;
        readonly pairUri?: string;
      };
      const pairUri =
        typeof created.pairUri === "string" && created.pairUri.length > 0
          ? created.pairUri
          : `grace://pair?server=${encodeURIComponent(serverUrl)}&code=${encodeURIComponent(created.code)}`;
      setPairNowMs(Date.now());
      setPairState({
        code: created.code,
        expiresAtMs: created.expiresAtMs,
        pairUri,
      });
    } catch {
      setError("Server unreachable.");
    } finally {
      setPairingBusy(false);
    }
  };

  const handleGenerate = async () => {
    setBusy(true);
    setError(null);
    setCopiedKey(null);
    try {
      const res = await fetch("/api/tokens", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: label.trim() || "Mobile device" }),
      });
      if (!res.ok) {
        setError(`Could not create token (${res.status})`);
        return;
      }
      const created = (await res.json()) as {
        readonly token: string;
        readonly id: string;
        readonly label: string;
        readonly createdAtMs: number;
      };
      setFreshToken(created.token);
      setTokens((prev) => [
        {
          id: created.id,
          label: created.label,
          createdAtMs: created.createdAtMs,
          lastUsedAtMs: null,
        },
        ...prev,
      ]);
    } catch {
      setError("Server unreachable.");
    } finally {
      setBusy(false);
    }
  };

  const handleRevoke = async (id: string) => {
    try {
      const res = await fetch(`/api/tokens/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (res.ok) {
        setTokens((prev) => prev.filter((item) => item.id !== id));
        setConfirmRevokeId(null);
      } else {
        setError(`Could not revoke token (${res.status})`);
      }
    } catch {
      setError("Could not revoke token.");
    }
  };

  const pairRemainingMs = pairState !== null ? Math.max(0, pairState.expiresAtMs - pairNowMs) : 0;
  const pairExpired = pairState !== null && pairRemainingMs <= 0;

  return (
    <section>
      <h3 className="m-0 mb-2.5 text-[13px] font-semibold text-ink">Mobile app access</h3>
      <div className="divide-y divide-edge rounded-xl border border-edge bg-card">
        <SettingRow
          title="Server URL"
          description="Copy this origin URL when setting up Grace on your phone."
        >
          <div className="flex items-center gap-2">
            <code className="max-w-[200px] truncate rounded-lg border border-edge bg-surface px-2.5 py-1.5 font-mono text-xs text-ink">
              {serverUrl}
            </code>
            <button
              type="button"
              onClick={() => copyValue("server", serverUrl)}
              className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-edge-strong bg-surface px-2.5 text-xs font-medium text-ink transition-colors hover:bg-hover"
            >
              {copiedKey === "server" ? (
                <Check className="h-3.5 w-3.5 text-live" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              <span>{copiedKey === "server" ? "Copied" : "Copy"}</span>
            </button>
          </div>
        </SettingRow>

        <SettingRow
          title="One-tap mobile pairing"
          description="Generate a short-lived pairing link for the Grace Android app."
        >
          <button
            type="button"
            disabled={pairingBusy}
            onClick={() => void handleCreatePairCode()}
            className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-lg border border-edge-strong bg-surface px-3 text-xs font-medium text-ink transition-colors hover:bg-hover disabled:opacity-50"
          >
            <Smartphone className="h-3.5 w-3.5" />
            <span>
              {pairingBusy ? "Generating..." : pairState !== null ? "New pair link" : "Pair device"}
            </span>
          </button>
        </SettingRow>

        {pairState !== null ? (
          <div className="space-y-2.5 px-4 py-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-ink-secondary">
                Pair code:{" "}
                <strong className="font-mono tracking-wider text-ink">{pairState.code}</strong>
              </span>
              <span
                className={cn(
                  "font-medium tabular-nums",
                  pairExpired ? "text-red-500" : "text-ink-muted",
                )}
              >
                {pairExpired ? "Expired" : `Expires in ${formatCountdown(pairRemainingMs)}`}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <code className="flex-1 truncate rounded-lg border border-edge bg-surface px-2.5 py-2 font-mono text-xs text-ink">
                {pairState.pairUri}
              </code>
              <button
                type="button"
                disabled={pairExpired}
                onClick={() => copyValue("pair", pairState.pairUri)}
                className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-edge-strong bg-surface px-2.5 text-xs font-medium text-ink transition-colors hover:bg-hover disabled:opacity-50"
              >
                {copiedKey === "pair" ? (
                  <Check className="h-3.5 w-3.5 text-live" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                <span>{copiedKey === "pair" ? "Copied" : "Copy link"}</span>
              </button>
            </div>
          </div>
        ) : null}

        <SettingRow
          title="Generate mobile token"
          description="Create a revocable Bearer token for manual setup."
        >
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              placeholder="Device label"
              className="h-9 w-36 rounded-lg border border-edge bg-surface px-2.5 text-xs text-ink outline-none focus:border-accent"
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleGenerate()}
              className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-lg border border-edge-strong bg-surface px-3 text-xs font-medium text-ink transition-colors hover:bg-hover disabled:opacity-50"
            >
              <KeyRound className="h-3.5 w-3.5" />
              <span>{busy ? "Creating..." : "Create token"}</span>
            </button>
          </div>
        </SettingRow>

        {freshToken !== null ? (
          <div className="space-y-2 px-4 py-3.5">
            <p className="m-0 text-xs text-ink-secondary">
              Copy this token into the Grace Android app now. It is shown only once.
            </p>
            <div className="flex items-center gap-2">
              <code className="flex-1 truncate rounded-lg border border-edge bg-surface px-2.5 py-2 font-mono text-xs text-ink">
                {freshToken}
              </code>
              <button
                type="button"
                onClick={() => copyValue("token", freshToken)}
                className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-edge-strong bg-surface px-2.5 text-xs font-medium text-ink transition-colors hover:bg-hover"
              >
                {copiedKey === "token" ? (
                  <Check className="h-3.5 w-3.5 text-live" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                <span>{copiedKey === "token" ? "Copied" : "Copy"}</span>
              </button>
            </div>
          </div>
        ) : null}

        {error !== null ? <div className="px-4 py-2.5 text-xs text-red-500">{error}</div> : null}

        {tokens.length === 0 ? (
          <div className="px-4 py-4 text-xs text-ink-muted">
            No mobile tokens created yet. Pair your phone or create a token above.
          </div>
        ) : (
          tokens.map((item) => {
            const isConfirming = confirmRevokeId === item.id;
            const dateMeta =
              item.lastUsedAtMs !== null
                ? `Created ${formatTokenDate(item.createdAtMs)}, Last used ${formatTokenDate(item.lastUsedAtMs)}`
                : `Created ${formatTokenDate(item.createdAtMs)}, Never used`;
            return (
              <SettingRow key={item.id} title={item.label} description={dateMeta}>
                {isConfirming ? (
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void handleRevoke(item.id)}
                      className="inline-flex h-8 cursor-pointer items-center rounded-lg border border-red-500/40 bg-red-500/15 px-2.5 text-xs font-semibold text-red-500 transition-colors hover:bg-red-500/25"
                    >
                      Confirm revoke
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmRevokeId(null)}
                      className="inline-flex h-8 cursor-pointer items-center rounded-lg border border-edge bg-surface px-2.5 text-xs font-medium text-ink-secondary transition-colors hover:bg-hover hover:text-ink"
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    aria-label={`Revoke ${item.label}`}
                    onClick={() => setConfirmRevokeId(item.id)}
                    className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-edge bg-surface px-2.5 text-xs font-medium text-ink-secondary transition-colors hover:bg-hover hover:text-ink"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>Revoke</span>
                  </button>
                )}
              </SettingRow>
            );
          })
        )}
      </div>
    </section>
  );
}

export function SettingsDialog({
  open,
  activeTab,
  state,
  onSelectTab,
  onClose,
  onTriggerScan,
  onClearCache,
  onSetReplayGainMode,
  onSetPlaybackRate,
  onUpdateLyricsPrefs,
  onAdjustLyricsOffset,
  onToggleShuffle,
  onCycleRepeat,
  onSetSleepTimer,
}: SettingsDialogProps) {
  const appearance = useSyncExternalStore(appearanceStore.subscribe, appearanceStore.getSnapshot);
  const resolvedAppearance = resolveAppearance(appearance.mode);
  const [filter, setFilter] = useState("");
  const isApplePlatform =
    typeof navigator !== "undefined" &&
    /Mac|iPhone|iPad|iPod/iu.test(navigator.platform || navigator.userAgent);

  const normalizedFilter = filter.trim().toLowerCase();
  const isLive = state.wsStatus === "live";
  const storageLabel =
    state.cacheStorageMode === "opfs" ? "OPFS (on this device)" : "Session memory";
  const currentTrack = state.currentTrack;
  const sampleRate = formatSampleRate(currentTrack?.sampleRateHz);

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          setFilter("");
          onClose();
        }
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="dialog-backdrop fixed inset-0 z-50 transition-opacity duration-200 data-ending-style:opacity-0 data-starting-style:opacity-0" />
        <Dialog.Popup className="dialog-glass fixed inset-0 z-50 flex h-dvh w-full flex-col overflow-hidden text-ink outline-none transition-[opacity,scale,translate] duration-200 ease-out data-ending-style:opacity-0 data-starting-style:opacity-0 max-md:data-ending-style:translate-y-4 max-md:data-starting-style:translate-y-4 md:inset-auto md:top-1/2 md:left-1/2 md:h-[min(640px,86dvh)] md:w-[min(920px,94vw)] md:-translate-x-1/2 md:-translate-y-1/2 md:flex-row md:rounded-xl md:border md:border-edge-strong md:data-ending-style:scale-[0.98] md:data-starting-style:scale-[0.98]">
          <aside className="flex shrink-0 flex-col border-b border-edge bg-sidebar/85 md:w-[224px] md:border-r md:border-b-0">
            <div className="hidden p-3 md:block">
              <label className="relative flex items-center" aria-label="Search settings">
                <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-ink-muted" />
                <input
                  type="text"
                  value={filter}
                  onChange={(event) => setFilter(event.target.value)}
                  placeholder="Search"
                  className="h-8 w-full rounded-lg border border-edge bg-surface pl-8 pr-3 text-xs text-ink placeholder:text-ink-muted focus:border-edge-strong focus:outline-none"
                />
              </label>
            </div>

            <nav
              aria-label="Settings sections"
              className="grace-no-scrollbar flex gap-1 overflow-x-auto px-3 py-2 md:flex-1 md:flex-col md:overflow-y-auto md:px-2.5 md:pt-0 md:pb-3"
            >
              {NAV_GROUPS.map((group, groupIdx) => {
                const visibleItems =
                  normalizedFilter.length === 0
                    ? group.items
                    : group.items.filter(
                        (item) =>
                          item.label.toLowerCase().includes(normalizedFilter) ||
                          item.keywords.includes(normalizedFilter),
                      );
                if (visibleItems.length === 0) return null;

                return (
                  <div key={groupIdx} className="flex shrink-0 gap-1 md:flex-col md:gap-0.5">
                    {group.heading !== undefined ? (
                      <div className="hidden px-2.5 pt-3 pb-1 text-[11px] font-medium text-ink-muted md:block">
                        {group.heading}
                      </div>
                    ) : null}
                    {visibleItems.map((item) => {
                      const Icon = item.icon;
                      const active = activeTab === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => onSelectTab(item.id)}
                          className={cn(
                            "flex h-9 shrink-0 cursor-pointer items-center gap-2.5 rounded-lg border-0 px-2.5 text-left text-[13px] transition-colors",
                            active
                              ? "bg-active font-medium text-ink"
                              : "bg-transparent text-ink-secondary hover:bg-hover hover:text-ink",
                          )}
                        >
                          <Icon
                            className={cn(
                              "h-4 w-4 shrink-0",
                              active ? "text-accent" : "text-ink-muted",
                            )}
                          />
                          <span>{item.label}</span>
                        </button>
                      );
                    })}
                  </div>
                );
              })}
            </nav>
          </aside>

          {/* Right Settings Content Pane */}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-canvas/85">
            <div className="flex h-12 shrink-0 items-center justify-between border-b border-edge px-5 md:px-6">
              <Dialog.Title className="m-0 flex items-center gap-2 text-[13px] font-medium text-ink-muted">
                <span>Settings</span>
                <span aria-hidden="true">/</span>
                <span className="text-ink">{TAB_LABELS[activeTab]}</span>
              </Dialog.Title>

              <div className="flex items-center gap-1.5">
                {activeTab === "appearance" ? (
                  <button
                    type="button"
                    onClick={() => appearanceStore.reset()}
                    className="hidden h-7 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent px-2 text-xs text-ink-muted transition-colors hover:bg-hover hover:text-ink sm:inline-flex"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span>Restore device defaults</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  aria-label="Close library settings"
                  onClick={onClose}
                  className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg border-0 bg-transparent text-ink-secondary transition-colors hover:bg-hover hover:text-ink"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-5 py-6 md:px-8">
              <div className="mx-auto max-w-[600px] space-y-6">
                {activeTab === "general" ? (
                  <>
                    <section>
                      <h3 className="m-0 mb-2.5 text-[13px] font-semibold text-ink">Library</h3>
                      <div className="divide-y divide-edge rounded-xl border border-edge bg-card">
                        <SettingRow
                          title="Music folder scan"
                          description={
                            state.stats !== null
                              ? `${state.stats.trackCount} songs across ${state.stats.albumCount} albums indexed.`
                              : "Index lossless FLAC files, embedded covers, and word-synced lyrics."
                          }
                        >
                          <button
                            type="button"
                            disabled={state.isScanning}
                            onClick={onTriggerScan}
                            className="inline-flex h-9 cursor-pointer items-center gap-2 rounded-lg border border-edge-strong bg-surface px-3.5 text-xs font-medium text-ink transition-colors hover:bg-hover disabled:opacity-50"
                          >
                            <RefreshCw
                              className={cn("h-3.5 w-3.5", state.isScanning && "animate-spin")}
                            />
                            <span>{state.isScanning ? "Scanning..." : "Scan music folder"}</span>
                          </button>
                        </SettingRow>

                        <SettingRow
                          title="Offline cache"
                          description={`Stored in ${storageLabel}. Tracks cache automatically as you play.`}
                        >
                          <span className="text-xs font-medium tabular-nums text-ink">
                            {state.cachedTrackCount} cached ({formatBytes(state.cachedBytes)})
                          </span>
                        </SettingRow>

                        <SettingRow
                          title="Live sync"
                          description="Real-time WebSocket updates for library scans and cross-device queue state."
                        >
                          <span
                            className={cn(
                              "inline-flex items-center gap-1.5 text-xs font-medium",
                              isLive ? "text-live" : "text-ink-muted",
                            )}
                          >
                            <Radio className="h-3.5 w-3.5" />
                            {isLive ? "Live sync" : "Offline"}
                          </span>
                        </SettingRow>
                      </div>
                    </section>

                    <section>
                      <h3 className="m-0 mb-2.5 text-[13px] font-semibold text-ink">
                        Keyboard shortcuts
                      </h3>
                      <div className="divide-y divide-edge rounded-xl border border-edge bg-card">
                        <SettingRow title="Command palette & search">
                          <kbd className="rounded-md border border-edge bg-surface px-2 py-1 text-[11px] font-medium text-ink-secondary">
                            {isApplePlatform ? "⌘ K" : "Ctrl K"}
                          </kbd>
                        </SettingRow>
                        <SettingRow title="Play or pause">
                          <kbd className="rounded-md border border-edge bg-surface px-2 py-1 text-[11px] font-medium text-ink-secondary">
                            Space
                          </kbd>
                        </SettingRow>
                        <SettingRow title="Open settings">
                          <kbd className="rounded-md border border-edge bg-surface px-2 py-1 text-[11px] font-medium text-ink-secondary">
                            {isApplePlatform ? "⌘ ," : "Ctrl ,"}
                          </kbd>
                        </SettingRow>
                      </div>
                    </section>
                  </>
                ) : null}

                {activeTab === "appearance" ? (
                  <>
                    <section>
                      <h3 className="m-0 mb-2.5 text-[13px] font-semibold text-ink">
                        Colors & themes
                      </h3>
                      <div className="divide-y divide-edge rounded-xl border border-edge bg-card">
                        <SettingRow
                          title="Appearance mode"
                          description="Follow your system dark/light preference or force one mode. Now Playing always keeps its dark stage."
                        >
                          <div className="inline-flex rounded-lg border border-edge bg-surface p-0.5">
                            {MODE_OPTIONS.map((opt) => {
                              const Icon = opt.icon;
                              const active = appearance.mode === opt.id;
                              return (
                                <button
                                  key={opt.id}
                                  type="button"
                                  onClick={() => appearanceStore.update({ mode: opt.id })}
                                  className={cn(
                                    "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border-0 px-2.5 text-xs font-medium transition-colors",
                                    active
                                      ? "bg-elevated text-ink shadow-xs"
                                      : "bg-transparent text-ink-muted hover:text-ink",
                                  )}
                                >
                                  <Icon className="h-3.5 w-3.5" />
                                  <span>{opt.label}</span>
                                </button>
                              );
                            })}
                          </div>
                        </SettingRow>

                        <div className="px-4 py-3.5">
                          <div className="mb-2.5 flex items-center justify-between">
                            <span className="text-[13px] font-medium text-ink">Theme palette</span>
                            <span className="text-xs text-ink-muted">
                              Reused from T3 Code built-in themes
                            </span>
                          </div>
                          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                            {BUILT_IN_THEMES.map((preset) => {
                              const active = appearance.themeId === preset.id;
                              const swatch =
                                resolvedAppearance === "dark" ? preset.dark : preset.light;
                              return (
                                <button
                                  key={preset.id}
                                  type="button"
                                  onClick={() => appearanceStore.update({ themeId: preset.id })}
                                  className={cn(
                                    "flex cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors",
                                    active
                                      ? "border-accent bg-active text-ink"
                                      : "border-edge bg-surface/50 text-ink-secondary hover:border-edge-strong hover:text-ink",
                                  )}
                                >
                                  <span
                                    aria-hidden="true"
                                    className="flex h-6 w-6 shrink-0 overflow-hidden rounded-md border border-edge-strong"
                                  >
                                    <span
                                      className="h-full w-1/2"
                                      style={{ backgroundColor: swatch.canvas }}
                                    />
                                    <span
                                      className="h-full w-1/2"
                                      style={{ backgroundColor: swatch.accent }}
                                    />
                                  </span>
                                  <span className="truncate text-xs font-medium">
                                    {preset.label}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        </div>

                        <SettingRow
                          title="Contrast boost"
                          description="Strengthen muted text and hairline borders on low-contrast displays."
                        >
                          <div className="flex items-center gap-2.5">
                            <input
                              type="range"
                              min={0}
                              max={100}
                              step={10}
                              aria-label="Contrast boost"
                              value={appearance.contrastBoost}
                              onChange={(e) =>
                                appearanceStore.update({ contrastBoost: Number(e.target.value) })
                              }
                              className="w-28 accent-[var(--grace-theme-accent)]"
                            />
                            <span className="w-9 text-right text-xs font-medium tabular-nums text-ink">
                              {appearance.contrastBoost}%
                            </span>
                          </div>
                        </SettingRow>
                      </div>
                    </section>

                    <section>
                      <h3 className="m-0 mb-2.5 text-[13px] font-semibold text-ink">Typography</h3>
                      <div className="divide-y divide-edge rounded-xl border border-edge bg-card">
                        <SettingRow
                          title="Interface font size"
                          description="Scales the root interface size (13px to 18px) just like T3 Code."
                        >
                          <div className="inline-flex items-center gap-1 rounded-lg border border-edge bg-surface p-0.5">
                            <button
                              type="button"
                              aria-label="Decrease interface font size"
                              onClick={() =>
                                appearanceStore.update({
                                  interfaceFontSize: appearance.interfaceFontSize - 1,
                                })
                              }
                              className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-ink-secondary hover:bg-hover hover:text-ink"
                            >
                              <Minus className="h-3.5 w-3.5" />
                            </button>
                            <span className="min-w-[44px] text-center text-xs font-medium tabular-nums text-ink">
                              {appearance.interfaceFontSize}px
                            </span>
                            <button
                              type="button"
                              aria-label="Increase interface font size"
                              onClick={() =>
                                appearanceStore.update({
                                  interfaceFontSize: appearance.interfaceFontSize + 1,
                                })
                              }
                              className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-ink-secondary hover:bg-hover hover:text-ink"
                            >
                              <Plus className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </SettingRow>

                        <SettingRow
                          title="Interface font"
                          description="Optional custom sans-serif font stack prepended ahead of the T3 Code system stack."
                        >
                          <input
                            type="text"
                            value={appearance.sansFont}
                            onChange={(e) => appearanceStore.update({ sansFont: e.target.value })}
                            placeholder="System default"
                            aria-label="Custom interface font"
                            className="h-8 w-44 rounded-lg border border-edge bg-surface px-2.5 text-xs text-ink placeholder:text-ink-muted focus:border-edge-strong focus:outline-none"
                          />
                        </SettingRow>

                        <SettingRow
                          title="Font smoothing"
                          description="Use antialiased font rendering for crisper text on high-DPI displays."
                        >
                          <ToggleSwitch
                            checked={appearance.fontSmoothing}
                            label="Font smoothing"
                            onToggle={() =>
                              appearanceStore.update({
                                fontSmoothing: !appearance.fontSmoothing,
                              })
                            }
                          />
                        </SettingRow>
                      </div>
                    </section>
                  </>
                ) : null}

                {activeTab === "audio" ? (
                  <>
                    <section>
                      <h3 className="m-0 mb-2.5 text-[13px] font-semibold text-ink">Loudness</h3>
                      <div className="divide-y divide-edge rounded-xl border border-edge bg-card">
                        <SettingRow
                          title="ReplayGain 2.0"
                          description="Normalize playback to -18 LUFS using embedded FLAC tags."
                        >
                          <div className="inline-flex rounded-lg border border-edge bg-surface p-0.5">
                            {(["track", "album", "off"] as const).map((mode) => {
                              const active = state.audio.replayGainMode === mode;
                              return (
                                <button
                                  key={mode}
                                  type="button"
                                  aria-label={`ReplayGain: ${mode}`}
                                  onClick={() => onSetReplayGainMode(mode)}
                                  className={cn(
                                    "h-7 cursor-pointer rounded-md border-0 px-3 text-xs font-medium capitalize transition-colors",
                                    active
                                      ? "bg-elevated text-ink shadow-xs"
                                      : "bg-transparent text-ink-muted hover:text-ink",
                                  )}
                                >
                                  {mode}
                                </button>
                              );
                            })}
                          </div>
                        </SettingRow>

                        <SettingRow
                          title="Playback speed"
                          description="Adjust tempo without changing your queue."
                        >
                          <div className="inline-flex rounded-lg border border-edge bg-surface p-0.5">
                            {SPEED_OPTIONS.map((rate) => {
                              const active = Math.abs(state.audio.playbackRate - rate) < 0.01;
                              return (
                                <button
                                  key={rate}
                                  type="button"
                                  onClick={() => onSetPlaybackRate(rate)}
                                  className={cn(
                                    "h-7 cursor-pointer rounded-md border-0 px-2.5 text-xs font-medium tabular-nums transition-colors",
                                    active
                                      ? "bg-elevated text-ink shadow-xs"
                                      : "bg-transparent text-ink-muted hover:text-ink",
                                  )}
                                >
                                  {rate}x
                                </button>
                              );
                            })}
                          </div>
                        </SettingRow>
                      </div>
                    </section>

                    {currentTrack !== null ? (
                      <section>
                        <h3 className="m-0 mb-2.5 text-[13px] font-semibold text-ink">
                          Active stream
                        </h3>
                        <div className="divide-y divide-edge rounded-xl border border-edge bg-card">
                          <SettingRow title="Source format">
                            <span className="text-xs font-medium tabular-nums text-ink">
                              {currentTrack.codec.toUpperCase()}
                              {sampleRate !== null ? `, ${sampleRate}` : ""}
                            </span>
                          </SettingRow>
                          <SettingRow title="Cache state">
                            <span className="text-xs font-medium text-ink">
                              {state.cachedTrackIds.has(currentTrack.id)
                                ? "Cached on device"
                                : "Streaming"}
                            </span>
                          </SettingRow>
                        </div>
                      </section>
                    ) : null}
                  </>
                ) : null}

                {activeTab === "lyrics" ? (
                  <section>
                    <h3 className="m-0 mb-2.5 text-[13px] font-semibold text-ink">
                      Karaoke lyrics
                    </h3>
                    <div className="divide-y divide-edge rounded-xl border border-edge bg-card">
                      <SettingRow
                        title="Show romanization"
                        description="Display romaji, romaja, or pinyin directly under CJK lines."
                      >
                        <ToggleSwitch
                          checked={state.lyricsPrefs.showRomanization}
                          label="Show romanization"
                          onToggle={() =>
                            onUpdateLyricsPrefs({
                              showRomanization: !state.lyricsPrefs.showRomanization,
                            })
                          }
                        />
                      </SettingRow>

                      <SettingRow
                        title="Show translation"
                        description="Display italic translated lines beneath each lyric."
                      >
                        <ToggleSwitch
                          checked={state.lyricsPrefs.showTranslation}
                          label="Show translation"
                          onToggle={() =>
                            onUpdateLyricsPrefs({
                              showTranslation: !state.lyricsPrefs.showTranslation,
                            })
                          }
                        />
                      </SettingRow>

                      <SettingRow
                        title="Center-align lyrics"
                        description="Center lyric lines instead of left-aligning them."
                      >
                        <ToggleSwitch
                          checked={state.lyricsPrefs.centerText}
                          label="Center-align lyrics"
                          onToggle={() =>
                            onUpdateLyricsPrefs({
                              centerText: !state.lyricsPrefs.centerText,
                            })
                          }
                        />
                      </SettingRow>

                      <SettingRow
                        title="Lyric text size"
                        description="Adjust active line scale for desktop and mobile."
                      >
                        <div className="inline-flex items-center gap-1 rounded-lg border border-edge bg-surface p-0.5">
                          <button
                            type="button"
                            aria-label="Decrease lyric font size"
                            onClick={() =>
                              onUpdateLyricsPrefs({
                                fontSizePx: Math.max(18, state.lyricsPrefs.fontSizePx - 2),
                              })
                            }
                            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-ink-secondary hover:bg-hover hover:text-ink"
                          >
                            <Minus className="h-3.5 w-3.5" />
                          </button>
                          <span className="min-w-[44px] text-center text-xs font-medium tabular-nums text-ink">
                            {state.lyricsPrefs.fontSizePx}px
                          </span>
                          <button
                            type="button"
                            aria-label="Increase lyric font size"
                            onClick={() =>
                              onUpdateLyricsPrefs({
                                fontSizePx: Math.min(36, state.lyricsPrefs.fontSizePx + 2),
                              })
                            }
                            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-ink-secondary hover:bg-hover hover:text-ink"
                          >
                            <Plus className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </SettingRow>

                      <SettingRow
                        title="Live sync offset"
                        description="Shift synced lyrics earlier or later in 100 ms steps."
                      >
                        <div className="inline-flex items-center gap-1 rounded-lg border border-edge bg-surface p-0.5">
                          <button
                            type="button"
                            aria-label="Delay lyrics by 100 ms"
                            onClick={() => onAdjustLyricsOffset(-100)}
                            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-ink-secondary hover:bg-hover hover:text-ink"
                          >
                            <Minus className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            aria-label="Reset lyrics offset"
                            onClick={() => onAdjustLyricsOffset(0)}
                            className="min-w-[54px] cursor-pointer border-0 bg-transparent text-center text-xs font-medium tabular-nums text-ink"
                          >
                            {state.lyricsOffsetMs > 0
                              ? `+${state.lyricsOffsetMs}`
                              : state.lyricsOffsetMs}{" "}
                            ms
                          </button>
                          <button
                            type="button"
                            aria-label="Advance lyrics by 100 ms"
                            onClick={() => onAdjustLyricsOffset(100)}
                            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-ink-secondary hover:bg-hover hover:text-ink"
                          >
                            <Plus className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </SettingRow>
                    </div>
                  </section>
                ) : null}

                {activeTab === "playback" ? (
                  <section>
                    <h3 className="m-0 mb-2.5 text-[13px] font-semibold text-ink">Queue & timer</h3>
                    <div className="divide-y divide-edge rounded-xl border border-edge bg-card">
                      <SettingRow
                        title="Shuffle queue"
                        description="Randomize upcoming tracks while keeping the original order reversible."
                      >
                        <button
                          type="button"
                          onClick={onToggleShuffle}
                          className={cn(
                            "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition-colors",
                            state.shuffle
                              ? "border-accent/40 bg-active text-accent"
                              : "border-edge bg-surface text-ink-secondary hover:text-ink",
                          )}
                        >
                          <Shuffle className="h-3.5 w-3.5" />
                          <span>{state.shuffle ? "On" : "Off"}</span>
                        </button>
                      </SettingRow>

                      <SettingRow
                        title="Repeat mode"
                        description="Cycle between off, repeat queue, and repeat current song."
                      >
                        <button
                          type="button"
                          onClick={onCycleRepeat}
                          className={cn(
                            "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border px-3 text-xs font-medium capitalize transition-colors",
                            state.repeatMode !== "off"
                              ? "border-accent/40 bg-active text-accent"
                              : "border-edge bg-surface text-ink-secondary hover:text-ink",
                          )}
                        >
                          {state.repeatMode === "one" ? (
                            <Repeat1 className="h-3.5 w-3.5" />
                          ) : (
                            <Repeat className="h-3.5 w-3.5" />
                          )}
                          <span>{state.repeatMode}</span>
                        </button>
                      </SettingRow>

                      <SettingRow
                        title="Sleep timer"
                        description="Automatically pause playback after a duration or at the end of the current song."
                      >
                        <div className="flex flex-wrap gap-1">
                          {(
                            [
                              { label: "Off", value: null },
                              { label: "15m", value: 15 },
                              { label: "30m", value: 30 },
                              { label: "End", value: "end-of-track" },
                            ] as const
                          ).map((opt) => (
                            <button
                              key={opt.label}
                              type="button"
                              onClick={() => onSetSleepTimer(opt.value)}
                              className="h-8 cursor-pointer rounded-lg border border-edge bg-surface px-2.5 text-xs font-medium text-ink-secondary hover:bg-hover hover:text-ink"
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                      </SettingRow>
                    </div>
                  </section>
                ) : null}

                {activeTab === "sync" ? (
                  <>
                    <section>
                      <h3 className="m-0 mb-2.5 text-[13px] font-semibold text-ink">
                        Server & offline storage
                      </h3>
                      <div className="divide-y divide-edge rounded-xl border border-edge bg-card">
                        <SettingRow title="Connection">
                          <span
                            className={cn(
                              "text-xs font-medium",
                              isLive ? "text-live" : "text-ink-muted",
                            )}
                          >
                            {isLive ? "Connected (Live sync)" : "Offline cache mode"}
                          </span>
                        </SettingRow>
                        <SettingRow title="Cached songs">
                          <div className="flex items-center gap-3">
                            <span className="text-xs font-medium tabular-nums text-ink">
                              {state.cachedTrackCount} cached ({formatBytes(state.cachedBytes)})
                            </span>
                            <button
                              type="button"
                              disabled={state.cachedTrackCount === 0 && state.cachedBytes === 0}
                              onClick={onClearCache}
                              className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-edge-strong bg-surface px-2.5 text-xs font-medium text-ink transition-colors hover:bg-hover disabled:cursor-default disabled:opacity-45"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                              <span>Clear cache</span>
                            </button>
                          </div>
                        </SettingRow>
                        <SettingRow title="Storage backend">
                          <span className="text-xs text-ink-secondary">{storageLabel}</span>
                        </SettingRow>
                        <SettingRow
                          title="Rescan library"
                          description="Walk your server music directory for new or modified FLAC tracks."
                        >
                          <button
                            type="button"
                            disabled={state.isScanning}
                            onClick={onTriggerScan}
                            className="inline-flex h-9 cursor-pointer items-center gap-2 rounded-lg border border-edge-strong bg-surface px-3.5 text-xs font-medium text-ink hover:bg-hover disabled:opacity-50"
                          >
                            <RefreshCw
                              className={cn("h-3.5 w-3.5", state.isScanning && "animate-spin")}
                            />
                            <span>{state.isScanning ? "Scanning..." : "Scan now"}</span>
                          </button>
                        </SettingRow>
                      </div>
                    </section>
                    <MobileTokensSection />
                  </>
                ) : null}

                {activeTab === "about" ? (
                  <section>
                    <h3 className="m-0 mb-2.5 text-[13px] font-semibold text-ink">Grace</h3>
                    <div className="divide-y divide-edge rounded-xl border border-edge bg-card">
                      <SettingRow
                        title="Self-hosted music platform"
                        description="Lossless FLAC streaming, word-synced CJK karaoke lyrics, OPFS offline caching, and OpenSubsonic /rest compatibility."
                      >
                        <span className="text-xs font-medium tabular-nums text-ink-muted">
                          v0.1.0
                        </span>
                      </SettingRow>
                    </div>
                  </section>
                ) : null}
              </div>
            </div>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
