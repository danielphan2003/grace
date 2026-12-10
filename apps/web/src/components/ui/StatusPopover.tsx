import { Popover } from "@base-ui/react/popover";
import { HardDrive, Radio, RefreshCw } from "lucide-react";

import type { GracePlayerState } from "../../audio/GracePlayerStore.ts";
import { cn } from "../../lib/cn.ts";
import { formatBytes } from "../../lib/format.ts";
import { Button } from "./Button.tsx";

export interface StatusPopoverProps {
  readonly state: GracePlayerState;
  readonly onTriggerScan: () => void;
}

export function StatusPopover({ state, onTriggerScan }: StatusPopoverProps) {
  const isLive = state.wsStatus === "live";
  const isConnecting = state.wsStatus === "connecting";

  const statusText = isLive ? "Live" : isConnecting ? "Connecting" : "Offline";
  const fullStatusText = isLive ? "Live sync" : isConnecting ? "Connecting" : "Offline cache";
  const storageLabel = state.cacheStorageMode === "opfs" ? "On this device" : "Session memory";

  return (
    <Popover.Root>
      <Popover.Trigger
        aria-label={`Library and sync status: ${fullStatusText}`}
        className={cn(
          "relative inline-flex h-10 md:h-9 items-center gap-2 rounded-full border border-white/[0.1] bg-surface/90 px-3 text-xs font-medium text-ink-secondary transition-colors",
          "cursor-pointer hover:border-white/[0.18] hover:bg-elevated hover:text-ink data-[popup-open]:border-amber-accent/40 data-[popup-open]:text-ink",
          "pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 pointer-coarse:after:content-['']",
        )}
      >
        <span
          aria-hidden="true"
          className={cn(
            "h-2 w-2 rounded-full",
            isLive
              ? "bg-live shadow-[0_0_8px_rgba(68,207,142,0.75)]"
              : isConnecting
                ? "bg-amber-accent animate-pulse"
                : "bg-ink-muted",
          )}
        />
        <span>{statusText}</span>
        {state.cachedTrackCount > 0 ? (
          <span className="hidden text-ink-muted sm:inline">· {state.cachedTrackCount} cached</span>
        ) : null}
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Positioner align="end" sideOffset={10} className="z-50">
          <Popover.Popup className="grace-glass-surface relative w-76 rounded-2xl border border-white/[0.14] p-4 text-sm text-ink outline-none">
            <span
              aria-hidden="true"
              className="pointer-events-none absolute -top-[6px] right-6 h-3 w-3 rotate-45 border-l border-t border-white/[0.14] bg-elevated"
            />

            <div className="mb-3 flex items-center justify-between">
              <span className="font-serif text-base font-medium text-ink">Library &amp; Cache</span>
              <span
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-2xs font-medium",
                  isLive
                    ? "bg-live/15 text-live"
                    : isConnecting
                      ? "bg-amber-accent/15 text-amber-accent"
                      : "bg-white/[0.08] text-ink-secondary",
                )}
              >
                <Radio className="h-3 w-3" />
                {fullStatusText}
              </span>
            </div>

            <dl className="m-0 divide-y divide-white/[0.07] text-xs">
              <div className="flex items-center justify-between py-2.5">
                <dt className="inline-flex items-center gap-1.5 text-ink-secondary">
                  <HardDrive className="h-3.5 w-3.5 text-ink-muted" />
                  Offline cache
                </dt>
                <dd className="m-0 font-medium tabular-nums text-ink">
                  {state.cachedTrackCount} cached ({formatBytes(state.cachedBytes)})
                </dd>
              </div>

              <div className="flex items-center justify-between py-2.5">
                <dt className="text-ink-secondary">Storage</dt>
                <dd className="m-0 text-ink-muted">{storageLabel}</dd>
              </div>

              {state.stats !== null ? (
                <div className="flex items-center justify-between py-2.5">
                  <dt className="text-ink-secondary">Library</dt>
                  <dd className="m-0 tabular-nums text-ink">
                    {state.stats.trackCount} tracks · {state.stats.albumCount} albums
                  </dd>
                </div>
              ) : null}
            </dl>

            {state.statusMessage !== null ? (
              <p className="mt-2 text-xs leading-relaxed text-ink-secondary" role="status">
                {state.statusMessage}
              </p>
            ) : null}

            <div className="mt-3">
              <Button
                variant="secondary"
                size="md"
                className="h-11 w-full"
                disabled={state.isScanning}
                onClick={onTriggerScan}
              >
                <RefreshCw className={cn("h-3.5 w-3.5", state.isScanning && "animate-spin")} />
                {state.isScanning ? "Scanning library..." : "Scan library"}
              </Button>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
