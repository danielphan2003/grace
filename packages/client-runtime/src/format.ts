export const formatDuration = (ms: number): string => {
  const totalSeconds = Math.max(0, Math.floor(ms / 1_000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
};

export const formatBytes = (bytes: number): string => {
  if (bytes <= 0) return "0 MB";
  const mb = bytes / (1024 * 1024);
  if (mb < 0.1) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${mb.toFixed(1)} MB`;
};

export const formatSampleRate = (sampleRateHz?: number): string | null => {
  if (sampleRateHz === undefined || sampleRateHz <= 0) return null;
  const khz = Math.round(sampleRateHz / 100) / 10;
  return `${khz} kHz`;
};
