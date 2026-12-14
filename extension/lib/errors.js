// Error codes, helper-error detection and user-facing copy for the extension.

export const ERROR_CODES = Object.freeze({
  INVALID_URL: "INVALID_URL",
  HELPER_UNAVAILABLE: "HELPER_UNAVAILABLE",
  INTERRUPTED: "INTERRUPTED",
  TIMEOUT: "TIMEOUT",
  BAD_RESPONSE: "BAD_RESPONSE",
  YTDLP_NOT_FOUND: "YTDLP_NOT_FOUND",
  FFMPEG_NOT_FOUND: "FFMPEG_NOT_FOUND",
  NO_VIDEO: "NO_VIDEO",
  PLAYLIST_UNSUPPORTED: "PLAYLIST_UNSUPPORTED",
  UNAVAILABLE: "UNAVAILABLE",
  SIGN_IN_REQUIRED: "SIGN_IN_REQUIRED",
  NETWORK: "NETWORK",
  PROBE_FAILED: "PROBE_FAILED",
  DOWNLOAD_FAILED: "DOWNLOAD_FAILED",
  DOWNLOAD_ACTIVE: "DOWNLOAD_ACTIVE",
});

// Host helper codes that render as "Downloader helper needs attention".
export const HELPER_ATTENTION_CODES = Object.freeze([
  ERROR_CODES.HELPER_UNAVAILABLE,
  ERROR_CODES.YTDLP_NOT_FOUND,
  ERROR_CODES.FFMPEG_NOT_FOUND,
]);

export const HELPER_HEADING = "Downloader helper needs attention";

export const HELPER_UNAVAILABLE_MESSAGE =
  "Downloader helper isn't available. Run the installer, then try again.";

export const ERROR_MESSAGES = Object.freeze({
  [ERROR_CODES.INVALID_URL]: "That doesn't look like a web link.",
  [ERROR_CODES.HELPER_UNAVAILABLE]: HELPER_UNAVAILABLE_MESSAGE,
  [ERROR_CODES.INTERRUPTED]: "The download was interrupted before it finished. Try again.",
  [ERROR_CODES.TIMEOUT]: "The downloader helper took too long to respond. Try again.",
  [ERROR_CODES.BAD_RESPONSE]: "The downloader helper sent an unexpected response. Try again.",
  [ERROR_CODES.YTDLP_NOT_FOUND]: "yt-dlp was not found. Run the installer, then try again.",
  [ERROR_CODES.FFMPEG_NOT_FOUND]: "ffmpeg was not found. Run the installer, then try again.",
  [ERROR_CODES.NO_VIDEO]: "No downloadable video found at this link.",
  [ERROR_CODES.PLAYLIST_UNSUPPORTED]:
    "Playlists aren't supported. Open the video you want, then try again.",
  [ERROR_CODES.UNAVAILABLE]: "This video isn't available.",
  [ERROR_CODES.SIGN_IN_REQUIRED]: "This video needs a sign-in, which isn't supported yet.",
  [ERROR_CODES.NETWORK]: "Network problem talking to the video site. Try again.",
  [ERROR_CODES.PROBE_FAILED]: "Could not check this link. Try again.",
  [ERROR_CODES.DOWNLOAD_FAILED]: "The download failed. Try again.",
  [ERROR_CODES.DOWNLOAD_ACTIVE]: "That download is still running.",
});

const HELPER_UNAVAILABLE_COPY = Object.freeze({
  code: ERROR_CODES.HELPER_UNAVAILABLE,
  message: HELPER_UNAVAILABLE_MESSAGE,
});

const LAST_ERROR_RULES = [
  {
    test: /not found|not installed|no such|missing/i,
    message: "Downloader helper isn't installed. Run the installer, then try again.",
  },
  {
    test: /forbidden|access to the specified native messaging host|not allowed/i,
    message: "Downloader helper isn't allowed for this extension. Run the installer, then try again.",
  },
  {
    test: /exited|crash|terminated|disconnected|communicating/i,
    message: "Downloader helper stopped unexpectedly. Try again.",
  },
];

export function makeError(code, message, detail) {
  const resolvedCode = typeof code === "string" && code ? code : ERROR_CODES.PROBE_FAILED;
  const resolvedMessage =
    typeof message === "string" && message.trim()
      ? message.trim()
      : ERROR_MESSAGES[resolvedCode] || ERROR_MESSAGES[ERROR_CODES.PROBE_FAILED];
  const error = { code: resolvedCode, message: resolvedMessage };
  if (typeof detail === "string" && detail.trim()) error.detail = detail.trim().slice(0, 500);
  return error;
}

export function isHelperAttentionCode(code) {
  return HELPER_ATTENTION_CODES.includes(code);
}

// The empty-state heading already says there is no downloadable video, so
// NO_VIDEO suppresses the detail line instead of repeating it under the heading.
export function emptyStateDetail(code, message) {
  if (code === ERROR_CODES.NO_VIDEO) return "";
  return typeof message === "string" ? message.trim() : "";
}

export function isHelperUnavailableCode(code) {
  return code === ERROR_CODES.HELPER_UNAVAILABLE;
}

export function helperUnavailableError(message = HELPER_UNAVAILABLE_MESSAGE, detail) {
  return makeError(ERROR_CODES.HELPER_UNAVAILABLE, message, detail);
}

// Always returns a usable { code, message, detail? } error shape.
export function normalizeError(error, fallbackCode = ERROR_CODES.PROBE_FAILED) {
  const fallback = typeof fallbackCode === "string" && fallbackCode ? fallbackCode : ERROR_CODES.PROBE_FAILED;
  if (error && typeof error === "object") {
    const code = typeof error.code === "string" && error.code ? error.code.slice(0, 80) : fallback;
    const rawMessage = typeof error.message === "string" ? error.message.trim().slice(0, 400) : "";
    const message = rawMessage || ERROR_MESSAGES[code] || ERROR_MESSAGES[fallback] || "Something went wrong.";
    const out = { code, message };
    if (typeof error.detail === "string" && error.detail.trim()) out.detail = error.detail.trim().slice(0, 500);
    return out;
  }
  if (typeof error === "string" && error.trim()) {
    return { code: fallback, message: error.trim().slice(0, 400) };
  }
  return { code: fallback, message: ERROR_MESSAGES[fallback] || "Something went wrong." };
}

// Maps a chrome.runtime.lastError message from the native port to actionable copy.
export function helperErrorFromLastError(rawMessage) {
  const detail = typeof rawMessage === "string" ? rawMessage.trim().slice(0, 500) : "";
  for (const rule of LAST_ERROR_RULES) {
    if (rule.test.test(detail)) {
      return makeError(ERROR_CODES.HELPER_UNAVAILABLE, rule.message, detail || undefined);
    }
  }
  return makeError(ERROR_CODES.HELPER_UNAVAILABLE, HELPER_UNAVAILABLE_MESSAGE, detail || undefined);
}
