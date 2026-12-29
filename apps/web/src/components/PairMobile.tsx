// @effect-diagnostics globalFetch:off globalDate:off -- Pair mobile calls /api/tokens and /api/auth/pair endpoints and ticks pairing countdown in browser UI.
import { Check, Copy, Smartphone, Trash2 } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { gracePlayerStore as player } from "../audio/GracePlayerStore.ts";
import { createEnvApiClient, fetchWithEnvAuth, webApiClient } from "../audio/webHost.ts";
import { getRemoteServerUrl, resolveEnvApiUrl } from "../audio/webAuth.ts";
import { formatCountdown } from "../lib/countdown.ts";
import { copyToClipboard } from "../lib/longPress.ts";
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

interface PairedDeviceRecord {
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

const formatDeviceDate = (ms: number): string =>
  new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(ms);

let mobileTokensSnapshot: ReadonlyArray<PairedDeviceRecord> = [];
let tokensController: AbortController | null = null;
const tokenListeners = new Set<() => void>();

function setMobileTokens(next: ReadonlyArray<PairedDeviceRecord>): void {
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

function getMobileTokensSnapshot(): ReadonlyArray<PairedDeviceRecord> {
  return mobileTokensSnapshot;
}

function resolvePairingTargetEnvId(): string | undefined {
  const envs = player.getSnapshot().environments;
  const connectedPrimary = envs.find(
    (env) => env.kind !== "local" && env.isPrimary && env.status === "connected",
  );
  if (connectedPrimary) return connectedPrimary.id;
  const anyConnected = envs.find((env) => env.kind !== "local" && env.status === "connected");
  if (anyConnected) return anyConnected.id;
  return envs.find((env) => env.kind !== "local" && env.isPrimary)?.id;
}

export function loadMobileTokens(): void {
  tokensController?.abort();
  const controller = new AbortController();
  tokensController = controller;
  const envId = resolvePairingTargetEnvId();
  void fetchWithEnvAuth(envId, "/api/tokens", { signal: controller.signal })
    .then((res) => (res.ok ? res.json() : null))
    .then((data: { readonly tokens?: ReadonlyArray<PairedDeviceRecord> } | null) => {
      if (!controller.signal.aborted && data !== null && Array.isArray(data.tokens)) {
        setMobileTokens(data.tokens);
      }
    })
    .catch(() => {
      // Non-fatal offline.
    });
}

export function PairMobile() {
  const devices = useSyncExternalStore(subscribeMobileTokens, getMobileTokensSnapshot);
  const [copiedPair, setCopiedPair] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const copiedCodeTimer = useRef<number | null>(null);
  const [pairState, setPairState] = useState<PairCodeState | null>(null);
  const [pairNowMs, setPairNowMs] = useState(() => Date.now());
  const [pairingBusy, setPairingBusy] = useState(false);
  const [deviceCodeInput, setDeviceCodeInput] = useState("");
  const [approveBusy, setApproveBusy] = useState(false);
  const [approvedNotice, setApprovedNotice] = useState<string | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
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

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- clear copied-code reset timer on unmount.
  useEffect(
    () => () => {
      if (copiedCodeTimer.current !== null) window.clearTimeout(copiedCodeTimer.current);
    },
    [],
  );

  const copyPairCode = (code: string) => {
    copyToClipboard(code);
    setCopiedCode(true);
    if (copiedCodeTimer.current !== null) window.clearTimeout(copiedCodeTimer.current);
    copiedCodeTimer.current = window.setTimeout(() => {
      copiedCodeTimer.current = null;
      setCopiedCode(false);
    }, 2_000);
  };

  const copyPairLink = (value: string) => {
    if (!navigator.clipboard) {
      setError("Clipboard unavailable. Select and copy the link manually.");
      return;
    }
    void navigator.clipboard
      .writeText(value)
      .then(() => setCopiedPair(true))
      .catch(() => setError("Select and copy the link manually."));
  };

  const handleCreatePairCode = async () => {
    setPairingBusy(true);
    setError(null);
    setCopiedPair(false);
    setCopiedCode(false);
    if (copiedCodeTimer.current !== null) {
      window.clearTimeout(copiedCodeTimer.current);
      copiedCodeTimer.current = null;
    }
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
      loadMobileTokens();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not approve code.");
    } finally {
      setApproveBusy(false);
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
        setError(`Could not revoke device (${res.status})`);
      }
    } catch {
      setError("Could not revoke device.");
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
          ? "Scan the QR code or copy the pairing link."
          : "Create a code for a new device, or approve a code from another device."}
      </p>

      <div className="pair-card">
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
            <button
              type="button"
              className="pair-code-inline pair-code-copy"
              dir="ltr"
              aria-label={`Copy pairing code ${pairState.code}`}
              onClick={() => copyPairCode(pairState.code)}
            >
              <span>{pairState.code}</span>
              <span className="pair-code-copy-icon" aria-hidden="true">
                {copiedCode ? <Check /> : <Copy />}
                {copiedCode ? "Copied" : "Copy"}
              </span>
            </button>
            <small>Expires in {formatCountdown(pairRemainingMs)}</small>
            <button
              type="button"
              className="settings-button primary"
              onClick={() => copyPairLink(pairState.pairUri)}
            >
              {copiedPair ? <Check /> : <Copy />}
              {copiedPair ? "Copied link" : "Copy pairing link"}
            </button>
            <details className="pair-link">
              <summary>Show pairing link</summary>
              <code className="pair-code">{pairState.pairUri}</code>
            </details>
          </div>
        ) : (
          <div className="pair-block">
            {pairExpired && <p role="status">Code expired</p>}
            <button
              type="button"
              className="settings-button primary"
              disabled={pairingBusy}
              onClick={() => void handleCreatePairCode()}
            >
              {pairingBusy
                ? "Creating link…"
                : pairExpired
                  ? "Get a new code"
                  : "Create pairing code"}
            </button>
          </div>
        )}

        <div className="pair-block pair-approve-block">
          <div className="pair-inline">
            <input
              type="text"
              aria-label="Device pairing code"
              value={deviceCodeInput}
              onChange={(event) => setDeviceCodeInput(event.target.value.toUpperCase())}
              placeholder="Approve code (e.g. A7K-92M)"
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
      </div>

      {error !== null ? (
        <div className="pair-danger-text" role="alert">
          {error}
        </div>
      ) : null}

      <details className="pair-list pair-card">
        <summary>Connected devices ({devices.length})</summary>
        {devices.length === 0 ? (
          <div className="pair-empty">No paired devices yet.</div>
        ) : (
          devices.map((item) => {
            const isConfirming = confirmRevokeId === item.id;
            const dateMeta =
              item.lastUsedAtMs !== null
                ? `Added ${formatDeviceDate(item.createdAtMs)} · Last used ${formatDeviceDate(item.lastUsedAtMs)}`
                : `Added ${formatDeviceDate(item.createdAtMs)} · Never used`;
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
