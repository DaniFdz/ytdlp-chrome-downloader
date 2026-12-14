// Pure display helpers shared by the popup and unit tests.

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"];

export function formatDuration(seconds) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return null;
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const ss = String(secs).padStart(2, "0");
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, "0")}:${ss}`;
  return `${minutes}:${ss}`;
}

export function formatBytes(bytes) {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const text = value >= 100 ? String(Math.round(value)) : String(Math.round(value * 10) / 10);
  return `${text} ${BYTE_UNITS[unit]}`;
}

export function formatSpeed(bytesPerSecond) {
  if (typeof bytesPerSecond !== "number" || !Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) {
    return null;
  }
  const bytes = formatBytes(bytesPerSecond);
  return bytes ? `${bytes}/s` : null;
}

export function formatEta(seconds) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return null;
  const total = Math.round(seconds);
  if (total < 60) return `${total}s`;
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  return `${minutes}:${String(secs).padStart(2, "0")}`;
}

export function shortenPath(path, maxLength = 44) {
  if (typeof path !== "string") return "";
  const text = path.trim();
  if (!text) return "";
  if (text.length <= maxLength) return text;
  const lastSlash = text.lastIndexOf("/");
  const base = lastSlash >= 0 ? text.slice(lastSlash + 1) : "";
  if (base && base.length + 2 <= maxLength) {
    return lastSlash >= 0 ? `…/${base}` : `…${base}`;
  }
  const keep = Math.max(1, maxLength - 1);
  return `…${text.slice(-keep)}`;
}

export function phaseLabel(phase, phaseStatus) {
  if (phaseStatus === "finished") return "Finishing up";
  if (typeof phase !== "number" || !Number.isFinite(phase) || phase < 1) return "Starting download...";
  if (phase === 1) return "Downloading video";
  if (phase === 2) return "Downloading audio";
  return "Finishing up";
}

export function clampPercent(percent) {
  if (typeof percent !== "number" || !Number.isFinite(percent)) return null;
  return Math.min(100, Math.max(0, Math.round(percent)));
}

export function percentFromParts(downloaded, total) {
  if (typeof downloaded !== "number" || !Number.isFinite(downloaded) || downloaded < 0) return null;
  if (typeof total !== "number" || !Number.isFinite(total) || total <= 0) return null;
  return clampPercent((downloaded / total) * 100);
}

export function resolvePercent(percent, downloaded, total) {
  const direct = clampPercent(percent);
  if (direct !== null) return direct;
  return percentFromParts(downloaded, total);
}

export function formatPercent(percent) {
  const value = clampPercent(percent);
  return value === null ? null : `${value}%`;
}
