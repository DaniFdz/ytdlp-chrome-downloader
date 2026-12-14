// Service worker: single owner of probe cache, download records and the native port.

import {
  HOST_NAME,
  MSG,
  PORT_NAME,
  STATE_MESSAGE,
  NATIVE_ACTION,
  PROBE_TIMEOUT_MS,
  PROBE_CACHE_TTL_MS,
  PROBE_CACHE_MAX,
  DOWNLOAD_RECORD_MAX,
} from "./lib/protocol.js";
import { normalizeHttpUrl } from "./lib/url.js";
import {
  ERROR_CODES,
  ERROR_MESSAGES,
  helperErrorFromLastError,
  normalizeError,
} from "./lib/errors.js";
import { clampPercent, resolvePercent } from "./lib/format.js";

const STORAGE_KEY_DOWNLOADS = "downloads";
const STORAGE_KEY_PROBE_CACHE = "probeCache";

const ACTIVE_STATES = new Set(["starting", "downloading"]);
const RECORD_STATES = new Set(["starting", "downloading", "done", "error"]);

const TITLE_MAX = 300;
const ID_MAX = 120;
const PATH_MAX = 1024;
const TEXT_MAX = 500;
const ERROR_CODE_MAX = 80;

let downloads = [];
const probeCache = new Map();
const inFlightProbes = new Map();
const pendingProbes = new Map();
const pendingDownloads = new Map();
const popupPorts = new Set();

let nativePort = null;
let requestSeq = 0;
let downloadSeq = 0;

// ---------------------------------------------------------------------------
// Small pure helpers

function isActiveRecord(record) {
  return Boolean(record) && ACTIVE_STATES.has(record.state);
}

function cleanText(value, max) {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, max);
}

function cleanPath(value, max = PATH_MAX) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, max);
}

function finiteNonNegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function baseName(filePath) {
  if (typeof filePath !== "string") return "";
  const index = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  return index >= 0 ? filePath.slice(index + 1) : filePath;
}

function hostnameOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./i, "");
  } catch {
    return "";
  }
}

function nextRequestId() {
  requestSeq += 1;
  return `req-${requestSeq}`;
}

function newDownloadId() {
  downloadSeq += 1;
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `dl-${crypto.randomUUID()}`;
  }
  return `dl-${Date.now().toString(36)}-${downloadSeq.toString(36)}`;
}

function cloneRecord(record) {
  const copy = { ...record };
  copy.error = record.error ? { ...record.error } : null;
  return copy;
}

function normalizeHttpsUrl(raw) {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!text || text.length > 2048) return null;
  if (/\s/.test(text)) return null;
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== "https:") return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function sanitizeVideo(raw, fallbackUrl) {
  if (!raw || typeof raw !== "object") return null;
  const url = normalizeHttpUrl(typeof raw.url === "string" ? raw.url : "") || normalizeHttpUrl(fallbackUrl);
  if (!url) return null;
  const duration = finiteNonNegative(raw.duration);
  return {
    url,
    title: cleanText(raw.title, TITLE_MAX) || url,
    uploader: cleanText(raw.uploader, 200),
    duration: duration === null ? null : Math.round(duration),
    thumbnail: normalizeHttpsUrl(raw.thumbnail),
    site: cleanText(raw.site, 100) || hostnameOf(url),
    isLive: raw.isLive === true,
  };
}

// ---------------------------------------------------------------------------
// State persistence: one serialized write chain so progress writes never reorder

let writeChain = Promise.resolve();
const dirtyKeys = new Set();

function schedulePersist(...keys) {
  for (const key of keys) dirtyKeys.add(key);
  writeChain = writeChain.then(async () => {
    if (dirtyKeys.size === 0) return;
    const keysToWrite = [...dirtyKeys];
    dirtyKeys.clear();
    const payload = {};
    if (keysToWrite.includes(STORAGE_KEY_DOWNLOADS)) {
      payload[STORAGE_KEY_DOWNLOADS] = downloads.map(cloneRecord);
    }
    if (keysToWrite.includes(STORAGE_KEY_PROBE_CACHE)) {
      payload[STORAGE_KEY_PROBE_CACHE] = [...probeCache.entries()].map(([url, entry]) => ({
        url,
        at: entry.at,
        video: entry.video,
      }));
    }
    try {
      await chrome.storage.session.set(payload);
    } catch (err) {
      // Best effort: state stays in memory for this worker lifetime.
    }
  });
  return writeChain;
}

function trimDownloads(list = downloads) {
  const sorted = [...list].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const active = sorted.filter(isActiveRecord);
  const inactive = sorted.filter((record) => !isActiveRecord(record));
  const room = Math.max(0, DOWNLOAD_RECORD_MAX - active.length);
  return [...active, ...inactive.slice(0, room)].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

function sanitizeStoredRecord(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = cleanText(raw.id, ID_MAX);
  const url = normalizeHttpUrl(raw.url);
  if (!id || !url) return null;
  const state = RECORD_STATES.has(raw.state) ? raw.state : "error";
  const percent = clampPercent(raw.percent);
  const phase = Number.isInteger(raw.phase) && raw.phase >= 1 ? raw.phase : null;
  const phaseStatus =
    raw.phaseStatus === "downloading" || raw.phaseStatus === "finished" ? raw.phaseStatus : null;
  const createdAt = finiteNonNegative(raw.createdAt) || Date.now();
  const updatedAt = finiteNonNegative(raw.updatedAt) || createdAt;
  const error = raw.error ? normalizeError(raw.error, ERROR_CODES.INTERRUPTED) : null;
  return {
    id,
    url,
    title: cleanText(raw.title, TITLE_MAX) || url,
    state,
    percent,
    phase,
    phaseStatus,
    downloaded: finiteNonNegative(raw.downloaded),
    total: finiteNonNegative(raw.total),
    speed: finiteNonNegative(raw.speed),
    eta: finiteNonNegative(raw.eta),
    filePath: cleanPath(raw.filePath) || null,
    fileName: cleanPath(raw.fileName, TITLE_MAX) || null,
    displayPath: cleanPath(raw.displayPath) || null,
    fileSize: finiteNonNegative(raw.fileSize),
    error: state === "error" ? error : null,
    createdAt,
    updatedAt,
  };
}

function currentState() {
  return { downloads: downloads.map(cloneRecord) };
}

function broadcastState() {
  const payload = { type: STATE_MESSAGE, state: currentState() };
  for (const port of [...popupPorts]) {
    try {
      port.postMessage(payload);
    } catch (err) {
      popupPorts.delete(port);
    }
  }
}

// ---------------------------------------------------------------------------
// Hydration of storage.session on worker startup

async function hydrateState() {
  let stored = null;
  try {
    stored = await chrome.storage.session.get([STORAGE_KEY_DOWNLOADS, STORAGE_KEY_PROBE_CACHE]);
  } catch (err) {
    return;
  }
  if (!stored || typeof stored !== "object") return;
  const now = Date.now();

  const rawCache = stored[STORAGE_KEY_PROBE_CACHE];
  if (Array.isArray(rawCache)) {
    for (const entry of rawCache) {
      if (probeCache.size >= PROBE_CACHE_MAX) break;
      if (!entry || typeof entry !== "object") continue;
      const url = normalizeHttpUrl(entry.url);
      const at = finiteNonNegative(entry.at);
      if (!url || at === null || now - at > PROBE_CACHE_TTL_MS) continue;
      const video = sanitizeVideo(entry.video, url);
      if (!video) continue;
      if (!probeCache.has(url)) probeCache.set(url, { at, video });
    }
  }

  const rawDownloads = stored[STORAGE_KEY_DOWNLOADS];
  if (Array.isArray(rawDownloads) && downloads.length === 0) {
    const loaded = [];
    for (const raw of rawDownloads) {
      const record = sanitizeStoredRecord(raw);
      if (!record) continue;
      if (isActiveRecord(record)) {
        // The worker was restarted while a download was still active.
        record.state = "error";
        record.error = {
          code: ERROR_CODES.INTERRUPTED,
          message: ERROR_MESSAGES[ERROR_CODES.INTERRUPTED],
        };
        record.speed = null;
        record.eta = null;
        record.updatedAt = now;
      }
      loaded.push(record);
    }
    downloads = trimDownloads(loaded);
    schedulePersist(STORAGE_KEY_DOWNLOADS);
  }
}

const ready = hydrateState();

// ---------------------------------------------------------------------------
// Probe cache

function getCachedProbe(url) {
  const entry = probeCache.get(url);
  if (!entry) return null;
  if (Date.now() - entry.at > PROBE_CACHE_TTL_MS) {
    probeCache.delete(url);
    schedulePersist(STORAGE_KEY_PROBE_CACHE);
    return null;
  }
  return entry.video;
}

function setCachedProbe(url, video) {
  if (probeCache.has(url)) probeCache.delete(url);
  const now = Date.now();
  probeCache.set(url, { at: now, video });
  for (const [key, entry] of [...probeCache.entries()]) {
    if (now - entry.at > PROBE_CACHE_TTL_MS) probeCache.delete(key);
  }
  while (probeCache.size > PROBE_CACHE_MAX) {
    const oldest = probeCache.keys().next();
    if (oldest.done) break;
    probeCache.delete(oldest.value);
  }
  schedulePersist(STORAGE_KEY_PROBE_CACHE);
}

// ---------------------------------------------------------------------------
// Native port ownership

function ensureNativePort() {
  if (nativePort) return nativePort;
  let port;
  try {
    port = chrome.runtime.connectNative(HOST_NAME);
  } catch (err) {
    return null;
  }
  nativePort = port;
  port.onMessage.addListener((message) => onNativeMessage(port, message));
  port.onDisconnect.addListener(() => onNativeDisconnect(port));
  return port;
}

function stopNativePort() {
  const port = nativePort;
  nativePort = null;
  if (!port) return;
  try {
    port.disconnect();
  } catch (err) {
    // Already disconnected.
  }
}

function releaseNativePortIfIdle() {
  if (!nativePort) return;
  if (inFlightProbes.size > 0 || pendingProbes.size > 0) return;
  if (downloads.some(isActiveRecord) || pendingDownloads.size > 0) return;
  stopNativePort();
}

function postToNative(port, payload) {
  if (!port) return false;
  try {
    port.postMessage(payload);
    return true;
  } catch (err) {
    return false;
  }
}

function failAllPending(baseError) {
  const error = normalizeError(baseError, ERROR_CODES.HELPER_UNAVAILABLE);
  for (const task of [...pendingProbes.values()]) {
    settleProbeTask(task, { ok: false, error: { ...error } }, false);
  }
  let changed = false;
  for (const record of downloads) {
    if (!isActiveRecord(record)) continue;
    record.state = "error";
    record.error = { ...error };
    record.speed = null;
    record.eta = null;
    record.updatedAt = Date.now();
    changed = true;
  }
  pendingDownloads.clear();
  if (changed) {
    schedulePersist(STORAGE_KEY_DOWNLOADS);
    broadcastState();
  }
}

function failHelper(rawMessage) {
  const error = helperErrorFromLastError(rawMessage);
  stopNativePort();
  failAllPending(error);
  return error;
}

function onNativeDisconnect(port) {
  // Read lastError here so Chrome does not log an unchecked runtime error.
  const lastError = chrome.runtime.lastError;
  if (port !== nativePort) return;
  nativePort = null;
  const rawMessage = lastError && typeof lastError.message === "string" ? lastError.message : "";
  failAllPending(helperErrorFromLastError(rawMessage));
}

function onNativeMessage(port, message) {
  if (port !== nativePort) return;
  if (!message || typeof message !== "object") return;
  const id = typeof message.id === "string" ? message.id : "";
  if (!id) return;
  const event = typeof message.event === "string" ? message.event : "";
  if (event === "probe") {
    handleProbeEvent(id, message);
  } else if (event === "progress") {
    handleProgressEvent(id, message);
  } else if (event === "done") {
    handleDoneEvent(id, message);
  } else if (event === "error") {
    handleErrorEvent(id, message);
  }
  // "status" and unknown events are ignored.
}

// ---------------------------------------------------------------------------
// Probes

function settleProbeTask(task, result, cacheSuccess = false) {
  if (!task || task.settled) return;
  task.settled = true;
  if (task.timer !== null) {
    clearTimeout(task.timer);
    task.timer = null;
  }
  pendingProbes.delete(task.reqId);
  const inFlight = inFlightProbes.get(task.url);
  if (inFlight && inFlight.task === task) inFlightProbes.delete(task.url);
  if (cacheSuccess && result && result.ok === true && result.video) {
    setCachedProbe(task.url, result.video);
  }
  try {
    task.resolve(result);
  } catch (err) {
    // Listener failures must not break the worker.
  }
  releaseNativePortIfIdle();
}

function handleProbeEvent(reqId, message) {
  const task = pendingProbes.get(reqId);
  if (!task) return;
  if (message.ok === true) {
    const video = sanitizeVideo(message.video, task.url);
    if (!video) {
      settleProbeTask(task, {
        ok: false,
        error: {
          code: ERROR_CODES.BAD_RESPONSE,
          message: ERROR_MESSAGES[ERROR_CODES.BAD_RESPONSE],
        },
      });
      return;
    }
    settleProbeTask(task, { ok: true, video }, true);
    return;
  }
  settleProbeTask(task, {
    ok: false,
    error: normalizeError(message.error, ERROR_CODES.PROBE_FAILED),
  });
}

function probeUrl(url) {
  const cached = getCachedProbe(url);
  if (cached) return Promise.resolve({ ok: true, video: cached });
  const existing = inFlightProbes.get(url);
  if (existing) return existing.promise;

  let resolveTask;
  const promise = new Promise((resolve) => {
    resolveTask = resolve;
  });
  const task = {
    url,
    reqId: nextRequestId(),
    timer: null,
    settled: false,
    resolve: resolveTask,
  };
  inFlightProbes.set(url, { task, promise });
  pendingProbes.set(task.reqId, task);
  task.timer = setTimeout(() => {
    settleProbeTask(task, {
      ok: false,
      error: { code: ERROR_CODES.TIMEOUT, message: ERROR_MESSAGES[ERROR_CODES.TIMEOUT] },
    });
  }, PROBE_TIMEOUT_MS);

  const port = ensureNativePort();
  const sent = postToNative(port, { id: task.reqId, action: NATIVE_ACTION.PROBE, url });
  if (!sent) {
    const error = failHelper("Could not reach the downloader helper.");
    if (!task.settled) settleProbeTask(task, { ok: false, error: { ...error } });
  }
  return promise;
}

async function handleProbeMessage(message) {
  const url = normalizeHttpUrl(message.url);
  if (!url) {
    return {
      ok: false,
      error: { code: ERROR_CODES.INVALID_URL, message: ERROR_MESSAGES[ERROR_CODES.INVALID_URL] },
    };
  }
  return probeUrl(url);
}

// ---------------------------------------------------------------------------
// Downloads

function makeDownloadRecord(url, title) {
  const now = Date.now();
  return {
    id: newDownloadId(),
    url,
    title: title || url,
    state: "starting",
    percent: null,
    phase: null,
    phaseStatus: null,
    downloaded: null,
    total: null,
    speed: null,
    eta: null,
    filePath: null,
    fileName: null,
    displayPath: null,
    fileSize: null,
    error: null,
    createdAt: now,
    updatedAt: now,
  };
}

function setDownloadError(record, error) {
  record.state = "error";
  record.error = normalizeError(error, ERROR_CODES.DOWNLOAD_FAILED);
  record.speed = null;
  record.eta = null;
  record.updatedAt = Date.now();
}

function handleProgressEvent(reqId, message) {
  const downloadId = pendingDownloads.get(reqId);
  if (!downloadId) return;
  const record = downloads.find((item) => item.id === downloadId);
  if (!record || !isActiveRecord(record)) return;

  const phase =
    typeof message.phase === "number" &&
    Number.isFinite(message.phase) &&
    message.phase >= 1
      ? Math.round(message.phase)
      : record.phase || 1;
  const phaseStatus = message.status === "finished" ? "finished" : "downloading";
  const downloaded = finiteNonNegative(message.downloaded);
  const total = finiteNonNegative(message.total);
  const speed = finiteNonNegative(message.speed);
  const eta = finiteNonNegative(message.eta);
  const percent = resolvePercent(message.percent, downloaded, total);

  record.state = "downloading";
  record.phase = phase;
  record.phaseStatus = phaseStatus;
  record.percent = percent;
  record.downloaded = downloaded;
  record.total = total;
  record.speed = speed;
  record.eta = eta;
  record.updatedAt = Date.now();

  schedulePersist(STORAGE_KEY_DOWNLOADS);
  broadcastState();
}

function handleDoneEvent(reqId, message) {
  const downloadId = pendingDownloads.get(reqId);
  if (!downloadId) return;
  pendingDownloads.delete(reqId);
  const record = downloads.find((item) => item.id === downloadId);
  if (!record) {
    releaseNativePortIfIdle();
    return;
  }

  if (message.ok === true) {
    const filePath = cleanPath(message.filePath);
    if (!filePath) {
      setDownloadError(record, {
        code: ERROR_CODES.BAD_RESPONSE,
        message: "The downloader helper didn't report where the file was saved.",
      });
    } else {
      record.state = "done";
      record.percent = 100;
      record.phaseStatus = "finished";
      record.speed = null;
      record.eta = null;
      record.error = null;
      record.filePath = filePath;
      record.fileName = cleanPath(message.fileName, TITLE_MAX) || baseName(filePath);
      record.displayPath = cleanPath(message.displayPath) || filePath;
      record.fileSize = finiteNonNegative(message.fileSize);
      record.updatedAt = Date.now();
    }
  } else {
    setDownloadError(record, normalizeError(message.error, ERROR_CODES.DOWNLOAD_FAILED));
  }

  schedulePersist(STORAGE_KEY_DOWNLOADS);
  broadcastState();
  releaseNativePortIfIdle();
}

function handleErrorEvent(reqId, message) {
  if (pendingProbes.has(reqId)) {
    const task = pendingProbes.get(reqId);
    settleProbeTask(task, {
      ok: false,
      error: normalizeError(message.error, ERROR_CODES.PROBE_FAILED),
    });
    return;
  }
  const downloadId = pendingDownloads.get(reqId);
  if (!downloadId) return;
  pendingDownloads.delete(reqId);
  const record = downloads.find((item) => item.id === downloadId);
  if (record && isActiveRecord(record)) {
    setDownloadError(record, normalizeError(message.error, ERROR_CODES.DOWNLOAD_FAILED));
    schedulePersist(STORAGE_KEY_DOWNLOADS);
    broadcastState();
  }
  releaseNativePortIfIdle();
}

async function startDownload(rawUrl, rawTitle) {
  const url = normalizeHttpUrl(rawUrl);
  if (!url) {
    return {
      ok: false,
      error: { code: ERROR_CODES.INVALID_URL, message: ERROR_MESSAGES[ERROR_CODES.INVALID_URL] },
    };
  }
  const title = cleanText(rawTitle, TITLE_MAX) || url;

  const existing = downloads.find((record) => record.url === url && isActiveRecord(record));
  if (existing) {
    return { ok: true, download: cloneRecord(existing), existing: true };
  }

  const record = makeDownloadRecord(url, title);
  downloads.unshift(record);
  downloads = trimDownloads(downloads);
  schedulePersist(STORAGE_KEY_DOWNLOADS);
  broadcastState();

  const reqId = nextRequestId();
  pendingDownloads.set(reqId, record.id);
  const port = ensureNativePort();
  const sent = postToNative(port, { id: reqId, action: NATIVE_ACTION.DOWNLOAD, url });
  if (!sent) {
    const error = failHelper("Could not reach the downloader helper.");
    return { ok: false, error: { ...error } };
  }
  return { ok: true, download: cloneRecord(record) };
}

async function dismissDownload(rawId) {
  if (typeof rawId !== "string" || !rawId || rawId.length > ID_MAX) {
    return { ok: false, error: normalizeError(null, ERROR_CODES.BAD_RESPONSE) };
  }
  const index = downloads.findIndex((record) => record.id === rawId);
  if (index === -1) return { ok: true };
  if (isActiveRecord(downloads[index])) {
    return {
      ok: false,
      error: { code: ERROR_CODES.DOWNLOAD_ACTIVE, message: ERROR_MESSAGES[ERROR_CODES.DOWNLOAD_ACTIVE] },
    };
  }
  downloads.splice(index, 1);
  schedulePersist(STORAGE_KEY_DOWNLOADS);
  broadcastState();
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Extension messaging and popup state port

async function handleMessage(message) {
  switch (message.type) {
    case MSG.GET_STATE:
      return { ok: true, state: currentState() };
    case MSG.PROBE:
      return handleProbeMessage(message);
    case MSG.START_DOWNLOAD:
      return startDownload(message.url, message.title);
    case MSG.DISMISS_DOWNLOAD:
      return dismissDownload(message.id);
    default:
      return { ok: false, error: normalizeError(null, ERROR_CODES.BAD_RESPONSE) };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  if (!message || typeof message !== "object") return false;
  const type = message.type;
  if (
    type !== MSG.PROBE &&
    type !== MSG.START_DOWNLOAD &&
    type !== MSG.GET_STATE &&
    type !== MSG.DISMISS_DOWNLOAD
  ) {
    return false;
  }
  (async () => {
    try {
      await ready;
      sendResponse(await handleMessage(message));
    } catch (err) {
      const code = typeof err?.code === "string" && err.code ? err.code.slice(0, ERROR_CODE_MAX) : ERROR_CODES.BAD_RESPONSE;
      sendResponse({ ok: false, error: normalizeError({ code, message: typeof err?.message === "string" ? err.message.slice(0, TEXT_MAX) : "" }, ERROR_CODES.BAD_RESPONSE) });
    }
  })();
  return true;
});

chrome.runtime.onConnect.addListener((port) => {
  try {
    const senderId = port && port.sender && port.sender.id;
    const allowed =
      Boolean(port) &&
      port.name === PORT_NAME &&
      senderId === chrome.runtime.id;
    if (!allowed) {
      try {
        port.disconnect();
      } catch (err) {
        // Nothing to disconnect.
      }
      return;
    }
  } catch (err) {
    try {
      port.disconnect();
    } catch (disconnectErr) {
      // Nothing to disconnect.
    }
    return;
  }

  popupPorts.add(port);
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    popupPorts.delete(port);
  });
  ready.then(() => {
    if (!popupPorts.has(port)) return;
    try {
      port.postMessage({ type: STATE_MESSAGE, state: currentState() });
    } catch (err) {
      popupPorts.delete(port);
    }
  });
});
