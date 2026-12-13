// @effect-diagnostics globalFetch:off globalDate:off -- Pair mobile calls same-origin /api/tokens and /api/auth/pair endpoints and ticks pairing countdown in browser UI.
import { Check, Copy, KeyRound, Smartphone, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";

interface SettingRowProps {
  readonly title: string;
  readonly description?: string | undefined;
  readonly children: React.ReactNode;
}

function SettingRow({ title, description, children }: SettingRowProps) {
  return (
    <div className="pair-row">
      <div className="pair-meta">
        <div className="pair-title">{title}</div>
        {description !== undefined ? <div className="pair-desc">{description}</div> : null}
      </div>
      <div className="pair-control">{children}</div>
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
      <h2>Pair mobile</h2>
      <div className="pair-list">
        <SettingRow
          title="Server URL"
          description="Copy this origin URL when setting up Grace on your phone."
        >
          <div className="pair-inline">
            <code className="pair-code">{serverUrl}</code>
            <button
              type="button"
              className="pair-pill"
              onClick={() => copyValue("server", serverUrl)}
            >
              {copiedKey === "server" ? <Check className="mint" /> : <Copy />}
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
            className="pair-pill"
            disabled={pairingBusy}
            onClick={() => void handleCreatePairCode()}
          >
            <Smartphone />
            <span>
              {pairingBusy ? "Generating..." : pairState !== null ? "New pair link" : "Pair device"}
            </span>
          </button>
        </SettingRow>

        {pairState !== null ? (
          <div className="pair-block">
            <div className="pair-block-head">
              <span className="quiet">
                Pair code: <strong className="pair-code-inline">{pairState.code}</strong>
              </span>
              <span className={pairExpired ? "pair-danger-text" : "quiet"}>
                {pairExpired ? "Expired" : `Expires in ${formatCountdown(pairRemainingMs)}`}
              </span>
            </div>
            <div className="pair-inline">
              <code className="pair-code pair-code-grow">{pairState.pairUri}</code>
              <button
                type="button"
                className="pair-pill"
                disabled={pairExpired}
                onClick={() => copyValue("pair", pairState.pairUri)}
              >
                {copiedKey === "pair" ? <Check className="mint" /> : <Copy />}
                <span>{copiedKey === "pair" ? "Copied" : "Copy link"}</span>
              </button>
            </div>
          </div>
        ) : null}

        <SettingRow
          title="Generate mobile token"
          description="Create a revocable Bearer token for manual setup."
        >
          <div className="pair-inline">
            <input
              type="text"
              aria-label="Device label"
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              placeholder="Device label"
              className="pair-input"
            />
            <button
              type="button"
              className="pair-pill"
              disabled={busy}
              onClick={() => void handleGenerate()}
            >
              <KeyRound />
              <span>{busy ? "Creating..." : "Create token"}</span>
            </button>
          </div>
        </SettingRow>

        {freshToken !== null ? (
          <div className="pair-block">
            <p className="pair-desc">
              Copy this token into the Grace Android app now. It is shown only once.
            </p>
            <div className="pair-inline">
              <code className="pair-code pair-code-grow">{freshToken}</code>
              <button
                type="button"
                className="pair-pill"
                onClick={() => copyValue("token", freshToken)}
              >
                {copiedKey === "token" ? <Check className="mint" /> : <Copy />}
                <span>{copiedKey === "token" ? "Copied" : "Copy"}</span>
              </button>
            </div>
          </div>
        ) : null}

        {error !== null ? (
          <div className="pair-danger-text" role="alert">
            {error}
          </div>
        ) : null}

        {tokens.length === 0 ? (
          <div className="pair-empty">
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
                  <div className="pair-inline">
                    <button
                      type="button"
                      className="pair-pill danger"
                      onClick={() => void handleRevoke(item.id)}
                    >
                      Confirm revoke
                    </button>
                    <button
                      type="button"
                      className="pair-pill"
                      onClick={() => setConfirmRevokeId(null)}
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="pair-pill"
                    aria-label={`Revoke ${item.label}`}
                    onClick={() => setConfirmRevokeId(item.id)}
                  >
                    <Trash2 />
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
