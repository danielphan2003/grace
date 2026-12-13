// @effect-diagnostics globalFetch:off globalDate:off -- Pair mobile calls same-origin /api/tokens and /api/auth/pair endpoints and ticks pairing countdown in browser UI.
import { Check, Copy, KeyRound, Smartphone, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { cn } from "../lib/cn.ts";
interface SettingRowProps {
  readonly title: string;
  readonly description?: string | undefined;
  readonly children: React.ReactNode;
}

function SettingRow({ title, description, children }: SettingRowProps) {
  return (
    <div className="flex flex-col justify-between gap-3 px-4 py-3.5 @lg:flex-row @lg:items-center">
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

export function PairMobile() {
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

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- loads revocable mobile API tokens from the Grace server when the Pair mobile section mounts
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
    if (!navigator.clipboard) {
      setError("Clipboard unavailable. Select and copy the text manually.");
      return;
    }
    void navigator.clipboard
      .writeText(value)
      .then(() => setCopiedKey(key))
      .catch(() => setError("Select and copy the text manually."));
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
      <h3 className="m-0 mb-2.5 text-[13px] font-semibold text-ink">Pair mobile</h3>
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
              className="inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-lg border border-edge-strong bg-surface px-3 text-sm font-medium text-ink transition-colors hover:bg-hover"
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
            className="inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-lg border border-edge-strong bg-surface px-3.5 text-sm font-medium text-ink transition-colors hover:bg-hover disabled:opacity-50"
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
                className="inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-lg border border-edge-strong bg-surface px-3 text-sm font-medium text-ink transition-colors hover:bg-hover disabled:opacity-50"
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
              className="min-h-11 w-40 rounded-lg border border-edge bg-surface px-3 text-sm text-ink outline-none focus:border-accent"
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleGenerate()}
              className="inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-lg border border-edge-strong bg-surface px-3.5 text-sm font-medium text-ink transition-colors hover:bg-hover disabled:opacity-50"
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
                className="inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-lg border border-edge-strong bg-surface px-3 text-sm font-medium text-ink transition-colors hover:bg-hover"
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
                      className="inline-flex min-h-11 cursor-pointer items-center rounded-lg border border-red-500/40 bg-red-500/15 px-3 text-sm font-semibold text-red-500 transition-colors hover:bg-red-500/25"
                    >
                      Confirm revoke
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmRevokeId(null)}
                      className="inline-flex min-h-11 cursor-pointer items-center rounded-lg border border-edge bg-surface px-3 text-sm font-medium text-ink-secondary transition-colors hover:bg-hover hover:text-ink"
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    aria-label={`Revoke ${item.label}`}
                    onClick={() => setConfirmRevokeId(item.id)}
                    className="inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-lg border border-edge bg-surface px-3 text-sm font-medium text-ink-secondary transition-colors hover:bg-hover hover:text-ink"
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
