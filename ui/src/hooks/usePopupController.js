import { useCallback, useEffect, useRef, useState } from "react";
import { MSG, PORT_NAME, STATE_MESSAGE } from "../../../extension/lib/protocol.js";
import { normalizeHttpUrl } from "../../../extension/lib/url.js";
import {
  ERROR_CODES,
  ERROR_MESSAGES,
  HELPER_HEADING,
  emptyStateDetail,
  isHelperAttentionCode,
} from "../../../extension/lib/errors.js";

export const CONTEXT_PAGE = "This page";
export const CONTEXT_LINK = "Pasted link";

const ACTIVE_STATES = new Set(["starting", "downloading"]);
const EXTENSION_URL_RE = /^(chrome|moz|edge|safari-web)-extension:/i;
const WEB_URL_RE = /^https?:\/\//i;
const HTTPS_URL_RE = /^https:\/\//i;

function cleanText(value, max) {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, max);
}

export function isActiveRecord(record) {
  return Boolean(record) && ACTIVE_STATES.has(record.state);
}

function contextLabelFor(target) {
  return target && target.kind === "link" ? CONTEXT_LINK : CONTEXT_PAGE;
}

function friendlyMessage(code) {
  return ERROR_MESSAGES[code] || ERROR_MESSAGES[ERROR_CODES.PROBE_FAILED];
}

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
  } catch {
    currentTabs = [];
  }
  const current = (currentTabs || []).find((tab) => tab && !isExtensionPageUrl(tab.url));
  if (current) return current;

  let activeTabs = [];
  try {
    activeTabs = await chrome.tabs.query({ active: true });
  } catch {
    activeTabs = [];
  }
  const outside = (activeTabs || []).filter((tab) => tab && !isExtensionPageUrl(tab.url));
  const webOutside = outside.find((tab) => isWebUrl(tab.url));
  if (webOutside) return webOutside;
  if (outside.length > 0) return outside[0];

  let windowTabs = [];
  try {
    windowTabs = await chrome.tabs.query({ currentWindow: true });
  } catch {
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
  } catch {
    return {
      ok: false,
      error: {
        code: ERROR_CODES.HELPER_UNAVAILABLE,
        message: ERROR_MESSAGES[ERROR_CODES.HELPER_UNAVAILABLE],
      },
    };
  }
}

function sanitizeDownloads(next) {
  if (!next || typeof next !== "object" || !Array.isArray(next.downloads)) return [];
  return next.downloads.filter(
    (record) => record && typeof record === "object" && typeof record.id === "string",
  );
}

const INITIAL_CARD = {
  state: "checking",
  busy: true,
  heading: "Checking page…",
  context: CONTEXT_PAGE,
  detail: "",
  video: null,
  retry: false,
  pageInstead: false,
};

export function usePopupController() {
  const [card, setCard] = useState(INITIAL_CARD);
  const [downloads, setDownloads] = useState([]);
  const [linkValue, setLinkValue] = useState("");
  const [linkError, setLinkError] = useState("");
  const [actionError, setActionError] = useState("");
  const [pendingDownloadUrl, setPendingDownloadUrl] = useState(null);

  const probeTokenRef = useRef(0);
  const cardStateRef = useRef(INITIAL_CARD.state);
  const lastTargetRef = useRef(null);
  const settledViewRef = useRef(null);
  const currentVideoRef = useRef(null);
  const downloadsRef = useRef([]);
  const pendingDownloadUrlRef = useRef(null);
  const dismissBusyIdRef = useRef(null);
  const pasteTimerRef = useRef(null);

  useEffect(() => {
    downloadsRef.current = downloads;
  }, [downloads]);

  useEffect(() => {
    pendingDownloadUrlRef.current = pendingDownloadUrl;
  }, [pendingDownloadUrl]);

  const commitCard = useCallback((nextCard, { remember = false } = {}) => {
    cardStateRef.current = nextCard.state;
    currentVideoRef.current = nextCard.video || null;
    if (remember) {
      settledViewRef.current = {
        card: nextCard,
        target: lastTargetRef.current ? { ...lastTargetRef.current } : null,
      };
    }
    setCard(nextCard);
  }, []);

  const restoreSettledView = useCallback(() => {
    const view = settledViewRef.current;
    if (!view) return false;
    lastTargetRef.current = view.target ? { ...view.target } : null;
    commitCard(view.card, { remember: false });
    return true;
  }, [commitCard]);

  const handleProbeResult = useCallback(
    (result, target) => {
      if (result && result.ok === true && result.video) {
        const video = sanitizeVideo(result.video, target);
        if (video) {
          commitCard(
            {
              state: "found",
              busy: false,
              heading: "Ready to download",
              context: contextLabelFor(target),
              detail: "",
              video,
              retry: false,
              pageInstead: false,
            },
            { remember: true },
          );
          return;
        }
      }

      let error = result && result.error && typeof result.error === "object" ? result.error : null;
      if (!error) {
        error = { code: ERROR_CODES.BAD_RESPONSE, message: ERROR_MESSAGES[ERROR_CODES.BAD_RESPONSE] };
      }
      const code = typeof error.code === "string" && error.code ? error.code : ERROR_CODES.PROBE_FAILED;
      const message =
        typeof error.message === "string" && error.message.trim()
          ? error.message.trim()
          : friendlyMessage(code);

      const isLink = Boolean(target) && target.kind === "link";
      const context = isLink ? CONTEXT_LINK : CONTEXT_PAGE;
      const helperState =
        isHelperAttentionCode(code) ||
        code === ERROR_CODES.TIMEOUT ||
        code === ERROR_CODES.BAD_RESPONSE;

      if (helperState) {
        commitCard(
          {
            state: "error",
            busy: false,
            heading: HELPER_HEADING,
            context,
            detail: message,
            video: null,
            retry: true,
            pageInstead: isLink,
          },
          { remember: true },
        );
        return;
      }

      commitCard(
        {
          state: "empty",
          busy: false,
          heading: isLink ? "No video at this link" : "No video on this page",
          context,
          detail: emptyStateDetail(code, message),
          video: null,
          retry: false,
          pageInstead: isLink,
        },
        { remember: true },
      );
    },
    [commitCard],
  );

  const probeActivePage = useCallback(async () => {
    const token = ++probeTokenRef.current;
    setActionError("");
    const tab = await pickActiveTab();
    if (token !== probeTokenRef.current) return;
    const tabUrl = tab && typeof tab.url === "string" ? tab.url : "";
    const normalized = isWebUrl(tabUrl) ? normalizeHttpUrl(tabUrl) : null;
    if (!normalized) {
      lastTargetRef.current = { kind: "page", url: null };
      commitCard(
        {
          state: "empty",
          busy: false,
          heading: "Not a web page",
          context: CONTEXT_PAGE,
          detail: "Open a video page or paste a link below.",
          video: null,
          retry: false,
          pageInstead: false,
        },
        { remember: true },
      );
      return;
    }

    const target = { kind: "page", url: normalized };
    lastTargetRef.current = target;
    commitCard({
      state: "checking",
      busy: true,
      heading: "Checking page…",
      context: CONTEXT_PAGE,
      detail: "",
      video: null,
      retry: false,
      pageInstead: false,
    });
    const result = await sendProbe(normalized);
    if (token !== probeTokenRef.current) return;
    handleProbeResult(result, target);
  }, [commitCard, handleProbeResult]);

  const invalidatePendingProbe = useCallback(() => {
    probeTokenRef.current += 1;
    if (cardStateRef.current !== "checking") return;
    if (restoreSettledView()) return;
    void probeActivePage();
  }, [probeActivePage, restoreSettledView]);

  const probeLinkValue = useCallback(
    async (rawValue, { explicit = false } = {}) => {
      const text = typeof rawValue === "string" ? rawValue.trim() : "";
      if (!text) {
        setLinkError("");
        if (explicit) await probeActivePage();
        return;
      }
      const url = normalizeHttpUrl(text);
      if (!url) {
        invalidatePendingProbe();
        setLinkError("Enter a full http or https link.");
        return;
      }
      const token = ++probeTokenRef.current;
      setLinkError("");
      setActionError("");
      const target = { kind: "link", url };
      lastTargetRef.current = target;
      commitCard({
        state: "checking",
        busy: true,
        heading: "Checking link…",
        context: CONTEXT_LINK,
        detail: "",
        video: null,
        retry: false,
        pageInstead: false,
      });
      const result = await sendProbe(url);
      if (token !== probeTokenRef.current) return;
      handleProbeResult(result, target);
    },
    [commitCard, handleProbeResult, invalidatePendingProbe, probeActivePage],
  );

  const cancelPasteTimer = useCallback(() => {
    if (pasteTimerRef.current !== null) {
      clearTimeout(pasteTimerRef.current);
      pasteTimerRef.current = null;
    }
  }, []);

  const schedulePasteProbe = useCallback(
    (readValue) => {
      cancelPasteTimer();
      pasteTimerRef.current = setTimeout(() => {
        pasteTimerRef.current = null;
        const value = typeof readValue === "function" ? readValue() : "";
        if (!value || !value.trim()) return;
        setLinkValue(value);
        void probeLinkValue(value, { explicit: false });
      }, 40);
    },
    [cancelPasteTimer, probeLinkValue],
  );

  const handleLinkChange = useCallback((value) => {
    setLinkValue(value);
    setLinkError((prev) => (prev ? "" : prev));
  }, []);

  const handleLinkSubmit = useCallback(
    (value) => {
      cancelPasteTimer();
      setLinkValue(value);
      void probeLinkValue(value, { explicit: true });
    },
    [cancelPasteTimer, probeLinkValue],
  );

  const handleRetry = useCallback(() => {
    const lastTarget = lastTargetRef.current;
    if (lastTarget && lastTarget.kind === "link" && typeof lastTarget.url === "string") {
      void probeLinkValue(lastTarget.url, { explicit: false });
      return;
    }
    void probeActivePage();
  }, [probeActivePage, probeLinkValue]);

  const handlePageInstead = useCallback(() => {
    void probeActivePage();
  }, [probeActivePage]);

  const upsertDownload = useCallback((record) => {
    if (!record || typeof record.id !== "string") return;
    setDownloads((prev) => {
      const index = prev.findIndex((item) => item.id === record.id);
      if (index === -1) return [record, ...prev];
      const next = [...prev];
      next[index] = record;
      return next;
    });
  }, []);

  const handleDownload = useCallback(async () => {
    const video = currentVideoRef.current;
    if (!video) return;
    const url = video.url;
    const title = video.title || video.url;
    const alreadyActive = downloadsRef.current.some(
      (record) => record.url === url && isActiveRecord(record),
    );
    if (alreadyActive || pendingDownloadUrlRef.current === url) return;

    setActionError("");
    pendingDownloadUrlRef.current = url;
    setPendingDownloadUrl(url);

    let response = null;
    try {
      response = await chrome.runtime.sendMessage({
        type: MSG.START_DOWNLOAD,
        url,
        title,
      });
    } catch {
      response = {
        ok: false,
        error: {
          code: ERROR_CODES.HELPER_UNAVAILABLE,
          message: "Couldn't reach the downloader helper. Try again.",
        },
      };
    }

    if (pendingDownloadUrlRef.current === url) {
      pendingDownloadUrlRef.current = null;
      setPendingDownloadUrl(null);
    }

    if (!response || response.ok !== true) {
      const message =
        response &&
        response.error &&
        typeof response.error.message === "string" &&
        response.error.message.trim()
          ? response.error.message.trim()
          : "Could not start the download. Try again.";
      setActionError(message);
    } else if (response.download && typeof response.download === "object") {
      upsertDownload(response.download);
    }
  }, [upsertDownload]);

  const handleDismiss = useCallback(async (id) => {
    if (!id || dismissBusyIdRef.current === id) return;
    dismissBusyIdRef.current = id;
    try {
      const response = await chrome.runtime.sendMessage({ type: MSG.DISMISS_DOWNLOAD, id });
      if (response && response.ok) {
        setDownloads((prev) => prev.filter((record) => record.id !== id));
      }
    } catch {
      // State port will resync on next broadcast.
    } finally {
      if (dismissBusyIdRef.current === id) dismissBusyIdRef.current = null;
    }
  }, []);

  useEffect(() => {
    let port = null;
    try {
      port = chrome.runtime.connect({ name: PORT_NAME });
      port.onMessage.addListener((message) => {
        if (!message || typeof message !== "object" || message.type !== STATE_MESSAGE) return;
        if (message.state) setDownloads(sanitizeDownloads(message.state));
      });
      port.onDisconnect.addListener(() => {
        void chrome.runtime.lastError;
        port = null;
      });
    } catch {
      port = null;
    }

    chrome.runtime
      .sendMessage({ type: MSG.GET_STATE })
      .then((response) => {
        if (response && response.ok === true && response.state) {
          setDownloads(sanitizeDownloads(response.state));
        }
      })
      .catch(() => {
        // Service worker may be starting; the port delivers state when connected.
      });

    void probeActivePage();

    return () => {
      cancelPasteTimer();
      if (port) {
        try {
          port.disconnect();
        } catch {
          // Already closed.
        }
      }
    };
  }, [cancelPasteTimer, probeActivePage]);

  const activeForCurrent = card.video
    ? downloads.find((record) => record.url === card.video.url && isActiveRecord(record)) || null
    : null;

  const downloadDisabled = Boolean(
    card.video && (activeForCurrent || pendingDownloadUrl === card.video.url),
  );
  const downloadLabel = activeForCurrent
    ? activeForCurrent.state === "starting"
      ? "Starting…"
      : "Downloading…"
    : card.video && pendingDownloadUrl === card.video.url
      ? "Starting…"
      : "Download";

  return {
    card,
    downloads,
    linkValue,
    linkError,
    actionError,
    downloadDisabled,
    downloadLabel,
    handleLinkChange,
    handleLinkSubmit,
    schedulePasteProbe,
    handleRetry,
    handlePageInstead,
    handleDownload,
    handleDismiss,
  };
}
