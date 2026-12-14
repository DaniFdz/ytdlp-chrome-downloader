// Shared protocol constants for the popup, service worker and native host bridge.

export const HOST_NAME = "com.dani.ytdlp_downloader";

export const PORT_NAME = "popup";

export const MSG = Object.freeze({
  PROBE: "PROBE",
  START_DOWNLOAD: "START_DOWNLOAD",
  GET_STATE: "GET_STATE",
  DISMISS_DOWNLOAD: "DISMISS_DOWNLOAD",
});

// Message type the service worker sends over the popup port.
export const STATE_MESSAGE = "state";

// Native request actions defined by the host contract.
export const NATIVE_ACTION = Object.freeze({
  STATUS: "status",
  PROBE: "probe",
  DOWNLOAD: "download",
});

// Service worker guard for a single probe round trip.
export const PROBE_TIMEOUT_MS = 55000;

// Probe result cache policy.
export const PROBE_CACHE_TTL_MS = 10 * 60 * 1000;
export const PROBE_CACHE_MAX = 20;

// Download record retention.
export const DOWNLOAD_RECORD_MAX = 10;

export const ACTIVE_DOWNLOAD_STATES = Object.freeze(["starting", "downloading"]);
