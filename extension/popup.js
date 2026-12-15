// Popup view: stateless renderer over the service worker's state and native port.

import { MSG, PORT_NAME, STATE_MESSAGE } from "./lib/protocol.js";
import { normalizeHttpUrl } from "./lib/url.js";
import { formatDuration, formatSpeed, formatEta, phaseLabel, formatBytes } from "./lib/format.js";
import {
  ERROR_CODES,
  ERROR_MESSAGES,
  HELPER_HEADING,
  emptyStateDetail,
  isHelperAttentionCode,
} from "./lib/errors.js";

const CONTEXT_PAGE = "This page";
const CONTEXT_LINK = "Pasted link";
const ACTIVE_STATES = new Set(["starting", "downloading"]);
const EXTENSION_URL_RE = /^(chrome|moz|edge|safari-web)-extension:/i;
const WEB_URL_RE = /^https?:\/\//i;
const HTTPS_URL_RE = /^https:\/\//i;

const dom = {};
const itemNodes = new Map();

let appState = { downloads: [] };
let currentVideo = null;
let probeToken = 0;
let lastTarget = null;
// Last settled card (found, empty, error or non-web) with the target that produced
// it, so invalid input during a probe can restore it instead of leaving stale state.
let settledView = null;
let popupPort = null;
let linkErrorText = "";
let actionErrorText = "";
let pendingDownloadUrl = null;
let dismissBusyId = null;
let thumbToken = 0;
let thumbCleanup = null;
let pasteTimer = null;

// ---------------------------------------------------------------------------
// Small helpers

function byTestId(id) {
  const element = document.querySelector(`[data-testid="${id}"]`);
  if (!element) throw new Error(`Missing popup hook: ${id}`);
  return element;
}

function cleanText(value, max) {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, max);
}

function isActiveRecord(record) {
  return Boolean(record) && ACTIVE_STATES.has(record.state);
}

function activeRecordFor(url) {
  return (
    appState.downloads.find((record) => record.url === url && isActiveRecord(record)) || null
  );
}

function contextLabelFor(target) {
  return target && target.kind === "link" ? CONTEXT_LINK : CONTEXT_PAGE;
}

function friendlyMessage(code) {
  return ERROR_MESSAGES[code] || ERROR_MESSAGES[ERROR_CODES.PROBE_FAILED];
}

function errorText(error) {
  if (error && typeof error === "object" && typeof error.message === "string" && error.message.trim()) {
    return error.message.trim();
  }
  return ERROR_MESSAGES[ERROR_CODES.DOWNLOAD_FAILED];
}

// ---------------------------------------------------------------------------
// DOM collection and event wiring

function collectDom() {
  dom.statusCard = byTestId("status-card");
  dom.statusHeading = byTestId("status-heading");
  dom.probeContext = byTestId("probe-context");
  dom.statusDetail = document.querySelector('[data-role="status-detail"]');
  dom.videoCard = document.querySelector('[data-role="video-card"]');
  dom.videoTitle = byTestId("video-title");
  dom.videoMeta = byTestId("video-meta");
  dom.videoThumb = byTestId("video-thumb");
  dom.thumbFallback = document.querySelector('[data-role="thumb-fallback"]');
  dom.downloadButton = byTestId("download-button");
  dom.downloadLabel = document.querySelector('[data-role="download-label"]');
  dom.retryButton = byTestId("retry-button");
  dom.pageInsteadButton = byTestId("page-instead-button");
  dom.statusActions = document.querySelector('[data-role="status-actions"]');
  dom.actionError = byTestId("action-error");
  dom.linkForm = document.querySelector('[data-role="link-form"]');
  dom.linkInput = byTestId("link-input");
  dom.linkSubmit = byTestId("link-submit");
  dom.linkError = byTestId("link-error");
  dom.activity = byTestId("activity");
  dom.activityNote = byTestId("activity-note");
  dom.downloadList = document.querySelector('[data-role="download-list"]');
  dom.downloadTemplate = document.getElementById("download-item-template");
}

function bindEvents() {
  dom.linkForm.addEventListener("submit", (event) => {
    event.preventDefault();
    if (pasteTimer !== null) {
      clearTimeout(pasteTimer);
      pasteTimer = null;
    }
    void probeLinkValue(dom.linkInput.value, { explicit: true });
  });

  dom.linkInput.addEventListener("input", (event) => {
    if (linkErrorText) clearLinkError();
    const inputType = event && typeof event.inputType === "string" ? event.inputType : "";
    if (inputType === "insertFromPaste" || inputType === "insertFromPasteAsQuotation") {
      schedulePasteProbe();
    }
  });

  dom.linkInput.addEventListener("paste", () => {
    schedulePasteProbe();
  });

  dom.retryButton.addEventListener("click", () => {
    if (lastTarget && lastTarget.kind === "link" && typeof lastTarget.url === "string") {
      void probeLinkValue(lastTarget.url, { explicit: false });
      return;
    }
    void probeActivePage();
  });

  dom.pageInsteadButton.addEventListener("click", () => {
    void probeActivePage();
  });

  dom.downloadButton.addEventListener("click", () => {
    void startDownloadForCurrentVideo();
  });
}

// ---------------------------------------------------------------------------
// Status card rendering

function setDetail(text) {
  dom.statusDetail.textContent = text || "";
  dom.statusDetail.hidden = !text;
}

function setCardState(
  stateName,
  { heading, context, detail = "", video = false, retry = false, pageInstead = false, busy = false }
) {
  dom.statusCard.dataset.state = stateName;
  dom.statusCard.setAttribute("aria-busy", busy ? "true" : "false");
  dom.statusHeading.textContent = heading;
  dom.probeContext.textContent = context;
  setDetail(detail);
  dom.videoCard.hidden = !video;
  dom.downloadButton.hidden = !video;
  dom.retryButton.hidden = !retry;
  dom.pageInsteadButton.hidden = !pageInstead;
  dom.statusActions.hidden = !(retry || pageInstead);
  if (!video) {
    currentVideo = null;
    thumbToken += 1;
    clearThumbListeners();
    dom.videoThumb.hidden = true;
    dom.videoThumb.removeAttribute("src");
    dom.thumbFallback.hidden = false;
  }
  syncDownloadButton();
}

function renderChecking(context, heading) {
  actionErrorText = "";
  renderActionError();
  setCardState("checking", { heading, context, busy: true });
}

function rememberSettled(view) {
  settledView = { ...view, target: lastTarget ? { ...lastTarget } : null };
}

function restoreSettledView() {
  const view = settledView;
  if (!view) return false;
  lastTarget = view.target ? { ...view.target } : null;
  if (view.kind === "found") {
    renderFound(view.video, { remember: false });
    return true;
  }
  if (view.kind === "nonweb") {
    renderNonWeb({ remember: false });
    return true;
  }
  setCardState(view.state, view.options);
  return true;
}

function renderFound(video, { remember = true } = {}) {
  currentVideo = video;
  setCardState("found", {
    heading: "Ready to download",
    context: contextLabelFor(lastTarget),
    video: true,
  });
  dom.videoTitle.textContent = video.title || video.url;
  const parts = [];
  if (video.site) parts.push(video.site);
  if (video.uploader) parts.push(video.uploader);
  if (video.isLive) {
    parts.push("Live");
  } else {
    const duration = formatDuration(video.duration);
    if (duration) parts.push(duration);
  }
  dom.videoMeta.textContent = parts.join(" · ");
  dom.videoMeta.hidden = parts.length === 0;
  setThumbnail(video.thumbnail);
  if (remember) rememberSettled({ kind: "found", video });
}

function renderNonWeb({ remember = true } = {}) {
  setCardState("empty", {
    heading: "Not a web page",
    context: CONTEXT_PAGE,
    detail: "Open a video page or paste a link below.",
  });
  if (remember) rememberSettled({ kind: "nonweb" });
}

function renderProbeFailure(error, target) {
  const isLink = Boolean(target) && target.kind === "link";
  const context = isLink ? CONTEXT_LINK : CONTEXT_PAGE;
  const code = error && typeof error.code === "string" && error.code ? error.code : ERROR_CODES.PROBE_FAILED;
  const message =
    error && typeof error.message === "string" && error.message.trim()
      ? error.message.trim()
      : friendlyMessage(code);
  const helperState =
    isHelperAttentionCode(code) ||
    code === ERROR_CODES.TIMEOUT ||
    code === ERROR_CODES.BAD_RESPONSE;
  if (helperState) {
    const options = {
      heading: HELPER_HEADING,
      context,
      detail: message,
      retry: true,
      pageInstead: isLink,
    };
    setCardState("error", options);
    rememberSettled({ kind: "card", state: "error", options });
    return;
  }
  const options = {
    heading: isLink
      ? "No video at this link"
      : "No video on this page",
    context,
    detail: emptyStateDetail(code, message),
    pageInstead: isLink,
  };
  setCardState("empty", options);
  rememberSettled({ kind: "card", state: "empty", options });
}

function clearThumbListeners() {
  if (thumbCleanup) {
    thumbCleanup();
    thumbCleanup = null;
  }
}

function setThumbnail(thumbnail) {
  thumbToken += 1;
  const token = thumbToken;
  clearThumbListeners();
  const url =
    typeof thumbnail === "string" && HTTPS_URL_RE.test(thumbnail.trim()) ? thumbnail.trim() : "";
  dom.thumbFallback.hidden = false;
  dom.videoThumb.hidden = true;
  if (!url) {
    dom.videoThumb.removeAttribute("src");
    return;
  }
  dom.videoThumb.referrerPolicy = "no-referrer";
  const onLoad = () => {
    clearThumbListeners();
    if (token !== thumbToken) return;
    dom.videoThumb.hidden = false;
    dom.thumbFallback.hidden = true;
  };
  const onError = () => {
    clearThumbListeners();
    if (token !== thumbToken) return;
    dom.videoThumb.hidden = true;
    dom.thumbFallback.hidden = false;
  };
  dom.videoThumb.addEventListener("load", onLoad, { once: true });
  dom.videoThumb.addEventListener("error", onError, { once: true });
  thumbCleanup = () => {
    dom.videoThumb.removeEventListener("load", onLoad);
    dom.videoThumb.removeEventListener("error", onError);
  };
  dom.videoThumb.src = url;
}

function renderActionError() {
  dom.actionError.textContent = actionErrorText;
  dom.actionError.hidden = !actionErrorText;
}

function showLinkError(message) {
  linkErrorText = message || "";
  dom.linkError.textContent = linkErrorText;
  dom.linkError.hidden = !linkErrorText;
  dom.linkInput.setAttribute("aria-invalid", "true");
}

function clearLinkError() {
  linkErrorText = "";
  dom.linkError.textContent = "";
  dom.linkError.hidden = true;
  dom.linkInput.removeAttribute("aria-invalid");
}

// ---------------------------------------------------------------------------
// Probing

function sanitizeVideo(raw, target) {
  if (!raw || typeof raw !== "object") return null;
  const url =
    normalizeHttpUrl(typeof raw.url === "string" ? raw.url : "") ||
    normalizeHttpUrl(target && target.url) ||
    null;
  if (!url) return null;
  const duration =
    typeof raw.duration === "number" && Number.isFinite(raw.duration) && raw.duration >= 0
      ? Math.round(raw.duration)
      : null;
  const thumbnail =
    typeof raw.thumbnail === "string" && HTTPS_URL_RE.test(raw.thumbnail.trim())
      ? raw.thumbnail.trim()
      : null;
  return {
    url,
    title: cleanText(raw.title, 300) || url,
    uploader: cleanText(raw.uploader, 200),
    duration,
    thumbnail,
    site: cleanText(raw.site, 100),
    isLive: raw.isLive === true,
  };
}

async function sendProbe(url) {
  try {
    const response = await chrome.runtime.sendMessage({ type: MSG.PROBE, url });
    if (!response || typeof response !== "object") {
      return {
        ok: false,
        error: {
          code: ERROR_CODES.BAD_RESPONSE,
          message: ERROR_MESSAGES[ERROR_CODES.BAD_RESPONSE],
        },
      };
    }
    return response;
  } catch (err) {
    return {
      ok: false,
      error: {
        code: ERROR_CODES.HELPER_UNAVAILABLE,
        message: ERROR_MESSAGES[ERROR_CODES.HELPER_UNAVAILABLE],
      },
    };
  }
}

function handleProbeResult(result, target) {
  if (result && result.ok === true && result.video) {
    const video = sanitizeVideo(result.video, target);
    if (video) {
      renderFound(video);
      return;
    }
  }
  let error = result && result.error && typeof result.error === "object" ? result.error : null;
  if (!error) {
    error = { code: ERROR_CODES.BAD_RESPONSE, message: ERROR_MESSAGES[ERROR_CODES.BAD_RESPONSE] };
  }
  if (typeof error.code !== "string" || !error.code) {
    error = { ...error, code: ERROR_CODES.PROBE_FAILED };
  }
  if (typeof error.message !== "string" || !error.message.trim()) {
    error = { ...error, message: friendlyMessage(error.code) };
  }
  renderProbeFailure(error, target);
}

function isExtensionPageUrl(url) {
  return typeof url === "string" && EXTENSION_URL_RE.test(url);
}

function isWebUrl(url) {
  return typeof url === "string" && WEB_URL_RE.test(url);
}

async function pickActiveTab() {
  let currentTabs = [];
  try {
    currentTabs = await chrome.tabs.query({ active: true, currentWindow: true });
  } catch (err) {
    currentTabs = [];
  }
  const current = (currentTabs || []).find((tab) => tab && !isExtensionPageUrl(tab.url));
  if (current) return current;

  // Popup opened as an extension tab: exclude extension pages, prefer http(s).
  let activeTabs = [];
  try {
    activeTabs = await chrome.tabs.query({ active: true });
  } catch (err) {
    activeTabs = [];
  }
  const outside = (activeTabs || []).filter((tab) => tab && !isExtensionPageUrl(tab.url));
  const webOutside = outside.find((tab) => isWebUrl(tab.url));
  if (webOutside) return webOutside;
  if (outside.length > 0) return outside[0];

  // Last resort: a non-extension tab in this window, newest used first.
  let windowTabs = [];
  try {
    windowTabs = await chrome.tabs.query({ currentWindow: true });
  } catch (err) {
    windowTabs = [];
  }
  const candidates = (windowTabs || []).filter((tab) => tab && !isExtensionPageUrl(tab.url));
  const web = candidates
    .filter((tab) => isWebUrl(tab.url))
    .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  if (web.length > 0) return web[0];
  if (candidates.length > 0) return candidates[0];
  return null;
}

async function probeActivePage() {
  const token = ++probeToken;
  actionErrorText = "";
  renderActionError();
  const tab = await pickActiveTab();
  if (token !== probeToken) return;
  const tabUrl = tab && typeof tab.url === "string" ? tab.url : "";
  const normalized = isWebUrl(tabUrl) ? normalizeHttpUrl(tabUrl) : null;
  if (!normalized) {
    lastTarget = { kind: "page", url: null };
    renderNonWeb();
    return;
  }
  const target = { kind: "page", url: normalized };
  lastTarget = target;
  renderChecking(CONTEXT_PAGE, "Checking page…");
  const result = await sendProbe(normalized);
  if (token !== probeToken) return;
  handleProbeResult(result, target);
}

function invalidatePendingProbe() {
  // Bump the token so a probe still in flight cannot overwrite newer input.
  probeToken += 1;
  if (dom.statusCard.dataset.state !== "checking") return;
  if (restoreSettledView()) return;
  // Nothing settled yet: probe the active page so the card never stays on "Checking".
  void probeActivePage();
}

async function probeLinkValue(rawValue, { explicit = false } = {}) {
  const text = typeof rawValue === "string" ? rawValue.trim() : "";
  if (!text) {
    clearLinkError();
    if (explicit) await probeActivePage();
    return;
  }
  const url = normalizeHttpUrl(text);
  if (!url) {
    invalidatePendingProbe();
    showLinkError("Enter a full http or https link.");
    return;
  }
  const token = ++probeToken;
  clearLinkError();
  actionErrorText = "";
  renderActionError();
  const target = { kind: "link", url };
  lastTarget = target;
  renderChecking(CONTEXT_LINK, "Checking link…");
  const result = await sendProbe(url);
  if (token !== probeToken) return;
  handleProbeResult(result, target);
}

function schedulePasteProbe() {
  if (pasteTimer !== null) clearTimeout(pasteTimer);
  pasteTimer = setTimeout(() => {
    pasteTimer = null;
    const value = dom.linkInput.value;
    if (!value.trim()) return;
    void probeLinkValue(value, { explicit: false });
  }, 40);
}

// ---------------------------------------------------------------------------
// Downloads

function syncDownloadButton() {
  const button = dom.downloadButton;
  const label = dom.downloadLabel || button;
  if (!currentVideo || dom.videoCard.hidden) {
    button.disabled = false;
    label.textContent = "Download";
    return;
  }
  const active = activeRecordFor(currentVideo.url);
  if (active) {
    button.disabled = true;
    label.textContent = active.state === "starting" ? "Starting…" : "Downloading…";
  } else if (pendingDownloadUrl === currentVideo.url) {
    button.disabled = true;
    label.textContent = "Starting…";
  } else {
    button.disabled = false;
    label.textContent = "Download";
  }
}

async function startDownloadForCurrentVideo() {
  if (!currentVideo) return;
  const url = currentVideo.url;
  const title = currentVideo.title || currentVideo.url;
  if (activeRecordFor(url) || pendingDownloadUrl === url) return;
  actionErrorText = "";
  renderActionError();
  pendingDownloadUrl = url;
  syncDownloadButton();

  let response = null;
  try {
    response = await chrome.runtime.sendMessage({
      type: MSG.START_DOWNLOAD,
      url,
      title,
    });
  } catch (err) {
    response = {
      ok: false,
      error: {
        code: ERROR_CODES.HELPER_UNAVAILABLE,
        message: "Couldn't reach the downloader helper. Try again.",
      },
    };
  }
  if (pendingDownloadUrl === url) pendingDownloadUrl = null;

  if (!response || response.ok !== true) {
    const message =
      response && response.error && typeof response.error.message === "string" && response.error.message.trim()
        ? response.error.message.trim()
        : "Could not start the download. Try again.";
    actionErrorText = message;
    renderActionError();
  } else if (response.download && typeof response.download === "object") {
    upsertDownload(response.download);
  }
  syncDownloadButton();
}

function upsertDownload(record) {
  if (!record || typeof record.id !== "string") return;
  const index = appState.downloads.findIndex((item) => item.id === record.id);
  if (index === -1) {
    appState.downloads = [record, ...appState.downloads];
  } else {
    const next = [...appState.downloads];
    next[index] = record;
    appState.downloads = next;
  }
  renderActivity();
  syncDownloadButton();
}

async function dismissDownload(id) {
  if (!id || dismissBusyId === id) return;
  dismissBusyId = id;
  try {
    const response = await chrome.runtime.sendMessage({ type: MSG.DISMISS_DOWNLOAD, id });
    if (response && response.ok) {
      appState.downloads = appState.downloads.filter((record) => record.id !== id);
      renderActivity();
      syncDownloadButton();
    }
  } catch (err) {
    // The state port will resync on the next state broadcast.
  } finally {
    if (dismissBusyId === id) dismissBusyId = null;
  }
}

// ---------------------------------------------------------------------------
// Activity rendering

function createDownloadItem() {
  const fragment = dom.downloadTemplate.content.cloneNode(true);
  const item = fragment.querySelector('[data-testid="download-item"]');
  const dismiss = fragment.querySelector('[data-testid="download-dismiss"]');
  dismiss.addEventListener("click", () => {
    const id = item.dataset.downloadId;
    if (id) void dismissDownload(id);
  });
  return item;
}

function updateDownloadItem(item, record) {
  item.dataset.state = record.state;
  item.dataset.downloadId = record.id;

  const titleElement = item.querySelector('[data-testid="download-title"]');
  const progressElement = item.querySelector('[data-testid="download-progress"]');
  const statusElement = item.querySelector('[data-testid="download-status"]');
  const pathElement = item.querySelector('[data-testid="download-path"]');
  const errorElement = item.querySelector('[data-testid="download-error"]');
  const dismissElement = item.querySelector('[data-testid="download-dismiss"]');

  titleElement.textContent = record.title || record.url || "Download";

  if (isActiveRecord(record)) {
    item.setAttribute("aria-busy", "true");
    const percent =
      typeof record.percent === "number" && Number.isFinite(record.percent)
        ? Math.min(100, Math.max(0, Math.round(record.percent)))
        : null;
    progressElement.hidden = false;
    if (percent !== null) {
      progressElement.value = percent;
      progressElement.setAttribute("aria-valuenow", String(percent));
      progressElement.setAttribute("aria-valuetext", `${percent}%`);
    } else {
      progressElement.removeAttribute("value");
      progressElement.removeAttribute("aria-valuenow");
      progressElement.setAttribute("aria-valuetext", "Starting download");
    }

    const parts = [
      record.state === "starting" ? "Starting download..." : phaseLabel(record.phase, record.phaseStatus),
    ];
    if (percent !== null) parts.push(`${percent}%`);
    const speed = formatSpeed(record.speed);
    if (speed) parts.push(speed);
    const eta = formatEta(record.eta);
    if (eta) parts.push(`ETA ${eta}`);
    statusElement.hidden = false;
    statusElement.textContent = parts.join(" · ");

    pathElement.hidden = true;
    pathElement.textContent = "";
    errorElement.hidden = true;
    errorElement.textContent = "";
    dismissElement.hidden = true;
    return;
  }

  item.setAttribute("aria-busy", "false");
  progressElement.hidden = true;
  progressElement.removeAttribute("value");
  progressElement.removeAttribute("aria-valuenow");
  progressElement.removeAttribute("aria-valuetext");
  dismissElement.hidden = false;

  if (record.state === "done") {
    const size = formatBytes(record.fileSize);
    statusElement.hidden = false;
    statusElement.textContent = size ? `Done · ${size}` : "Done";
    const displayPath = record.displayPath || record.filePath || record.fileName || "";
    pathElement.hidden = false;
    pathElement.textContent = displayPath ? `Saved to ${displayPath}` : "Saved";
    errorElement.hidden = true;
    errorElement.textContent = "";
    return;
  }

  statusElement.hidden = true;
  statusElement.textContent = "";
  pathElement.hidden = true;
  pathElement.textContent = "";
  errorElement.hidden = false;
  errorElement.textContent = errorText(record.error);
}

function renderActivity() {
  const records = Array.isArray(appState.downloads) ? appState.downloads : [];
  const active = records.filter(isActiveRecord);
  const inactive = records.filter((record) => !isActiveRecord(record));
  const shown = [...active, ...inactive.slice(0, 2)];

  if (shown.length === 0) {
    dom.activity.hidden = true;
    dom.activityNote.hidden = true;
    for (const [id, node] of [...itemNodes]) {
      node.remove();
      itemNodes.delete(id);
    }
    return;
  }

  dom.activity.hidden = false;
  dom.activityNote.hidden = active.length === 0;

  const visibleIds = new Set();
  for (const record of shown) {
    visibleIds.add(record.id);
    let node = itemNodes.get(record.id);
    if (!node) {
      node = createDownloadItem();
      itemNodes.set(record.id, node);
    }
    updateDownloadItem(node, record);
    dom.downloadList.appendChild(node);
  }
  for (const [id, node] of [...itemNodes]) {
    if (visibleIds.has(id)) continue;
    node.remove();
    itemNodes.delete(id);
  }
}

// ---------------------------------------------------------------------------
// State channel and init

function setState(next) {
  const downloads =
    next && typeof next === "object" && Array.isArray(next.downloads)
      ? next.downloads.filter((record) => record && typeof record === "object" && typeof record.id === "string")
      : [];
  appState = { downloads };
  renderActivity();
  syncDownloadButton();
}

async function fetchState() {
  try {
    const response = await chrome.runtime.sendMessage({ type: MSG.GET_STATE });
    if (response && response.ok === true && response.state) setState(response.state);
  } catch (err) {
    // Service worker may be starting; the port delivers state when it connects.
  }
}

function connectStatePort() {
  try {
    popupPort = chrome.runtime.connect({ name: PORT_NAME });
  } catch (err) {
    popupPort = null;
    return;
  }
  popupPort.onMessage.addListener((message) => {
    if (!message || typeof message !== "object" || message.type !== STATE_MESSAGE) return;
    if (message.state) setState(message.state);
  });
  popupPort.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    popupPort = null;
    // Port disconnect is ignored; probe responses still keep the card current.
  });
}

function init() {
  collectDom();
  bindEvents();
  renderActivity();
  renderActionError();
  connectStatePort();
  void fetchState();
  void probeActivePage();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init, { once: true });
} else {
  init();
}
