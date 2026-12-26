// oxlint-disable-next-line grace/no-global-process-runtime -- CLI commands read the host OS platform once to dispatch systemd vs launchd service operations.
export const hostPlatform: NodeJS.Platform = process.platform;
