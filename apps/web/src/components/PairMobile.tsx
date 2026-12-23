// @effect-diagnostics globalFetch:off globalDate:off -- Pair mobile calls same-origin /api/tokens and /api/auth/pair endpoints and ticks pairing countdown in browser UI.
import { Check, Copy, KeyRound, Smartphone, Trash2 } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { gracePlayerStore as player } from "../audio/GracePlayerStore.ts";
import { createEnvApiClient, fetchWithEnvAuth, webApiClient } from "../audio/webHost.ts";
import { getRemoteServerUrl, resolveEnvApiUrl } from "../audio/webAuth.ts";
import { pairingQr } from "./pairingQr.ts";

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
  readonly qr: ReturnType<typeof pairingQr>;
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

let mobileTokensSnapshot: ReadonlyArray<ApiTokenRecord> = [];
let tokensController: AbortController | null = null;
const tokenListeners = new Set<() => void>();

function setMobileTokens(next: ReadonlyArray<ApiTokenRecord>): void {
  mobileTokensSnapshot = next;
  for (const listener of tokenListeners) {
    listener();
  }
}

function subscribeMobileTokens(listener: () => void): () => void {
  tokenListeners.add(listener);
  return () => {
    tokenListeners.delete(listener);
  };
}

function getMobileTokensSnapshot(): ReadonlyArray<ApiTokenRecord> {
  return mobileTokensSnapshot;
}

function resolvePairingTargetEnvId(): string | undefined {
  const envs = player.getSnapshot().environments;
  const connectedPrimary = envs.find(
    (env) => env.kind === "remote" && env.isPrimary && env.status === "connected",
  );
  if (connectedPrimary) return connectedPrimary.id;
  const anyConnected = envs.find((env) => env.kind === "remote" && env.status === "connected");
  if (anyConnected) return anyConnected.id;
  return envs.find((env) => env.kind === "remote" && env.isPrimary)?.id;
}

export function loadMobileTokens(): void {
  tokensController?.abort();
  const controller = new AbortController();
  tokensController = controller;
  const envId = resolvePairingTargetEnvId();
  void fetchWithEnvAuth(envId, "/api/tokens", { signal: controller.signal })
    .then((res) => (res.ok ? res.json() : null))
    .then((data: { readonly tokens?: ReadonlyArray<ApiTokenRecord> } | null) => {
      if (!controller.signal.aborted && data !== null && Array.isArray(data.tokens)) {
        setMobileTokens(data.tokens);
      }
    })
    .catch(() => {
      // Non-fatal offline.
    });
}

export function PairMobile() {
  const tokens = useSyncExternalStore(subscribeMobileTokens, getMobileTokensSnapshot);
  const [label, setLabel] = useState("Android phone");
  const [freshToken, setFreshToken] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<"server" | "pair" | "token" | null>(null);
  const [pairState, setPairState] = useState<PairCodeState | null>(null);
  const [pairNowMs, setPairNowMs] = useState(() => Date.now());
  const [pairingBusy, setPairingBusy] = useState(false);
  const [deviceCodeInput, setDeviceCodeInput] = useState("");
  const [approveBusy, setApproveBusy] = useState(false);
  const [approvedNotice, setApprovedNotice] = useState<string | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const targetEnvId = resolvePairingTargetEnvId();
  const targetApi = targetEnvId ? createEnvApiClient(targetEnvId) : webApiClient;
  const serverUrl =
    (targetEnvId ? resolveEnvApiUrl(targetEnvId, "") : getRemoteServerUrl()) ||
    (typeof window !== "undefined" ? window.location.origin : "");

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
      const created = await targetApi.createPairingCode();
      const pairUri =
        created.pairUri.length > 0
          ? created.pairUri
          : `grace://pair?server=${encodeURIComponent(serverUrl)}&code=${encodeURIComponent(created.code)}`;
      setPairNowMs(Date.now());
      setPairState({
        code: created.code,
        expiresAtMs: created.expiresAtMs,
        pairUri,
        qr: pairingQr(pairUri),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Server unreachable.");
    } finally {
      setPairingBusy(false);
    }
  };

  const handleApproveDeviceCode = async () => {
    const trimmed = deviceCodeInput.trim();
    if (!trimmed) return;
    setApproveBusy(true);
    setError(null);
    setApprovedNotice(null);
    try {
      const approved = await targetApi.approveDeviceCode(trimmed);
      setDeviceCodeInput("");
      setApprovedNotice(`Approved ${approved.label || "device"}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not approve code.");
    } finally {
      setApproveBusy(false);
    }
  };

  const handleGenerate = async () => {
    setBusy(true);
    setError(null);
    setCopiedKey(null);
    try {
      const res = await fetchWithEnvAuth(targetEnvId, "/api/tokens", {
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
      setMobileTokens([
        {
          id: created.id,
          label: created.label,
          createdAtMs: created.createdAtMs,
          lastUsedAtMs: null,
        },
        ...mobileTokensSnapshot,
      ]);
    } catch {
      setError("Server unreachable.");
    } finally {
      setBusy(false);
    }
  };

  const handleRevoke = async (id: string) => {
    try {
      const res = await fetchWithEnvAuth(targetEnvId, `/api/tokens/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      if (res.ok) {
        setMobileTokens(mobileTokensSnapshot.filter((item) => item.id !== id));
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
    <section className="pair">
      {(!pairState || pairExpired) && (
        <span className="glass symbol">
          <Smartphone />
        </span>
      )}
      <h2>Connect a device</h2>
      <p>
        {pairState && !pairExpired
          ? pairState.qr
            ? "Scan with your new device or enter this short code in Grace."
            : "Enter this short code on your new device or copy the link."
          : "Enter a 6-character code shown on a new device, or create a pairing code below."}
      </p>
      <div className="pair-block">
        <div className="pair-inline">
          <input
            type="text"
            aria-label="Device pairing code"
            value={deviceCodeInput}
            onChange={(event) => setDeviceCodeInput(event.target.value.toUpperCase())}
            placeholder="Code from device (e.g. A7K-92M)"
            className="pair-input"
            maxLength={10}
          />
          <button
            type="button"
            className="pair-pill"
            disabled={approveBusy || deviceCodeInput.trim().length < 6}
            onClick={() => void handleApproveDeviceCode()}
          >
            <Check />
            <span>{approveBusy ? "Approving..." : "Approve"}</span>
          </button>
        </div>
        {approvedNotice !== null ? <small role="status">{approvedNotice}</small> : null}
      </div>
      {pairState && !pairExpired ? (
        <div className="pair-block">
          {pairState.qr && (
            <svg
              className="pair-qr"
              role="img"
              aria-label="Pairing QR code"
              viewBox={pairState.qr.viewBox}
              shapeRendering="crispEdges"
            >
              <path d={pairState.qr.path} />
            </svg>
          )}
          <strong className="pair-code-inline" dir="ltr">
            {pairState.code}
          </strong>
          <small>Expires in {formatCountdown(pairRemainingMs)}</small>
          <button
            className="button glass primary"
            onClick={() => copyValue("pair", pairState.pairUri)}
          >
            {copiedKey === "pair" ? <Check /> : <Copy />}
            {copiedKey === "pair" ? "Copied" : "Copy link"}
          </button>
          <details className="pair-link">
            <summary>Show pairing link</summary>
            <code className="pair-code">{pairState.pairUri}</code>
          </details>
        </div>
      ) : (
        <>
          {pairExpired && <p role="status">Code expired</p>}
          <button
            className="button glass primary"
            disabled={pairingBusy}
            onClick={() => void handleCreatePairCode()}
          >
            {pairingBusy
              ? "Creating link…"
              : pairExpired
                ? "Get a new code"
                : "Create pairing link"}
          </button>
        </>
      )}
      {error !== null ? (
        <div className="pair-danger-text" role="alert">
          {error}
        </div>
      ) : null}

      <details className="pair-list">
        <summary>Manual setup and devices</summary>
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
          title="Generate mobile token"
          description="Create a token you can revoke later."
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
      </details>
    </section>
  );
}
