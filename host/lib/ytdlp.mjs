// yt-dlp argument builders and output parsers (pure, no spawning).

export const PROBE_TIMEOUT_MS = 25_000;
export const BOT_CHECK_RETRY_DELAY_MS = 600;
export const PROGRESS_THROTTLE_MS = 200;

export const MAX_TITLE_LENGTH = 300;
export const MAX_UPLOADER_LENGTH = 200;
export const MAX_SITE_LENGTH = 100;
export const MAX_THUMBNAIL_URL_LENGTH = 2048;

export const PROGRESS_PREFIX = '__YTDLP_PROGRESS__';
export const FILE_MARKER_PREFIX = '__YTDLP_FILE__:';

export const PROGRESS_TEMPLATE =
  'download:__YTDLP_PROGRESS__ %(progress.status)s %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s %(progress.speed)s %(progress.eta)s';

export const OUTPUT_TEMPLATE = '%(title).150B [%(id)s].%(ext)s';
export const FORMAT_SELECTOR = 'bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b';

/** Validate and normalize a request URL; returns null unless http(s). */
export function normalizeRequestUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return parsed.toString();
}

export function buildProbeArgs(url) {
  return [
    '--dump-single-json',
    '--skip-download',
    '--no-playlist',
    '--playlist-items',
    '1',
    '--no-warnings',
    '--no-update',
    '--socket-timeout',
    '15',
    '--',
    url,
  ];
}

export function buildDownloadArgs({ ffmpegPath, downloadDir, url }) {
  return [
    '--ffmpeg-location',
    ffmpegPath,
    '--no-playlist',
    '--no-warnings',
    '--no-update',
    '--socket-timeout',
    '15',
    '-f',
    FORMAT_SELECTOR,
    '--merge-output-format',
    'mp4/mkv',
    '-o',
    OUTPUT_TEMPLATE,
    '-P',
    downloadDir,
    '--newline',
    '--progress',
    '--progress-template',
    PROGRESS_TEMPLATE,
    '--print',
    'after_move:__YTDLP_FILE__:%(filepath)s',
    '--no-simulate',
    '--',
    url,
  ];
}

function parseOptionalNumber(value) {
  if (value === undefined) return null;
  const text = String(value).trim();
  if (!text || text === 'NA' || text === 'None' || text === 'null' || text === 'nan') return null;
  const number = Number(text);
  return Number.isFinite(number) ? number : null;
}

/** Parse one `__YTDLP_PROGRESS__ ...` template line. */
export function parseProgressLine(line) {
  if (typeof line !== 'string') return null;
  const index = line.indexOf(PROGRESS_PREFIX);
  if (index === -1) return null;
  const rest = line.slice(index + PROGRESS_PREFIX.length).trim();
  if (!rest) return null;
  const parts = rest.split(/\s+/);
  const rawStatus = parts[0];
  let status;
  if (rawStatus === 'downloading') status = 'downloading';
  else if (rawStatus === 'finished') status = 'finished';
  else return null;

  const downloadedRaw = parseOptionalNumber(parts[1]);
  const totalBytes = parseOptionalNumber(parts[2]);
  const totalEstimate = parseOptionalNumber(parts[3]);
  const speed = parseOptionalNumber(parts[4]);
  const etaRaw = parseOptionalNumber(parts[5]);

  let total = totalBytes !== null && totalBytes > 0 ? totalBytes : null;
  if (total === null && totalEstimate !== null && totalEstimate > 0) total = totalEstimate;

  let downloaded = downloadedRaw;
  let percent = null;
  if (status === 'finished') {
    if (downloaded === null && total !== null) downloaded = total;
    percent = 100;
  } else if (downloaded !== null && total !== null && total > 0) {
    percent = Math.max(0, Math.min(100, Math.round((downloaded / total) * 100)));
  }

  const eta = etaRaw === null ? null : Math.max(0, Math.round(etaRaw));
  return { status, downloaded, total, percent, speed, eta };
}

export function parseFileMarker(line) {
  if (typeof line !== 'string') return null;
  const index = line.indexOf(FILE_MARKER_PREFIX);
  if (index === -1) return null;
  const value = line.slice(index + FILE_MARKER_PREFIX.length).trim();
  return value || null;
}

export function hasVideoFormats(info) {
  return Boolean(info && typeof info === 'object' && Array.isArray(info.formats) && info.formats.length > 0);
}

/** Playlist result: `_type === "playlist"` or entries without video formats. */
export function isPlaylistInfo(info) {
  if (!info || typeof info !== 'object') return false;
  if (Array.isArray(info)) return info.length > 0;
  if (info._type === 'playlist' || info._type === 'multi_video') return true;
  if (Array.isArray(info.entries) && info.entries.length > 0) {
    const entries = info.entries.filter((entry) => entry && typeof entry === 'object');
    if (entries.length === 0) return true;
    if (entries.some((entry) => !hasVideoFormats(entry))) return true;
    return !hasVideoFormats(info);
  }
  return false;
}

function boundText(value, maxLength) {
  const text = String(value);
  if (text.length <= maxLength) return text;
  if (maxLength <= 1) return text.slice(0, Math.max(0, maxLength));
  return `${text.slice(0, maxLength - 1)}…`;
}

function pickThumbnail(info) {
  const isHttps = (value) => {
    if (typeof value !== 'string' || !value.trim()) return false;
    if (value.length > MAX_THUMBNAIL_URL_LENGTH) return false;
    try {
      return new URL(value).protocol === 'https:';
    } catch {
      return false;
    }
  };
  // yt-dlp's `thumbnail` is the chosen working thumbnail; newer entries in
  // `thumbnails` can be higher-resolution URLs that do not exist (e.g. a 404
  // maxresdefault for an old video), so prefer `thumbnail` when it is https.
  if (isHttps(info.thumbnail)) return info.thumbnail;
  if (Array.isArray(info.thumbnails)) {
    for (let index = info.thumbnails.length - 1; index >= 0; index -= 1) {
      const candidate = info.thumbnails[index];
      if (candidate && isHttps(candidate.url)) return candidate.url;
    }
  }
  return null;
}

function siteFromHostname(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.replace(/^www\./i, '');
    return host || 'Web';
  } catch {
    return 'Web';
  }
}

function detectSite(info, inputUrl) {
  const keys = [info.extractor_key, info.extractor, info.ie_key]
    .filter((value) => typeof value === 'string')
    .map((value) => value.toLowerCase());
  const joined = keys.join(' ');
  const rules = [
    [/youtube/, 'YouTube'],
    [/vimeo/, 'Vimeo'],
    [/twitter/, 'X'],
    [/instagram/, 'Instagram'],
    [/tiktok/, 'TikTok'],
    [/reddit/, 'Reddit'],
    [/facebook/, 'Facebook'],
    [/twitch/, 'Twitch'],
    [/soundcloud/, 'SoundCloud'],
    [/dailymotion/, 'Dailymotion'],
    [/bilibili/, 'Bilibili'],
    [/pinterest/, 'Pinterest'],
    [/linkedin/, 'LinkedIn'],
    [/tumblr/, 'Tumblr'],
    [/streamable/, 'Streamable'],
  ];
  for (const [pattern, label] of rules) {
    if (pattern.test(joined)) return label;
  }
  const sourceUrl = [info.webpage_url, info.original_url, inputUrl].find((value) => typeof value === 'string' && value);
  return siteFromHostname(sourceUrl || inputUrl);
}

/** Map yt-dlp info JSON to the protocol `video` shape. */
export function normalizeVideoInfo(info, inputUrl) {
  const url = typeof inputUrl === 'string' ? inputUrl.trim() : '';
  const rawTitle = typeof info.title === 'string' && info.title.trim() ? info.title.trim() : 'Untitled video';
  const title = boundText(rawTitle, MAX_TITLE_LENGTH);
  let uploader = '';
  for (const key of ['uploader', 'channel', 'creator', 'artist']) {
    if (typeof info[key] === 'string' && info[key].trim()) {
      uploader = boundText(info[key].trim(), MAX_UPLOADER_LENGTH);
      break;
    }
  }
  let duration = null;
  if (typeof info.duration === 'number' && Number.isFinite(info.duration) && info.duration >= 0) {
    duration = Math.round(info.duration);
  }
  const thumbnail = pickThumbnail(info);
  const site = boundText(detectSite(info, url), MAX_SITE_LENGTH);
  // A non-empty live_status is authoritative; is_live is only a fallback for
  // payloads that omit it, so a contradictory is_live cannot mark a replay or
  // an upcoming premiere as live.
  const liveStatus = typeof info.live_status === 'string' ? info.live_status.trim() : '';
  const isLive = liveStatus ? liveStatus === 'is_live' : info.is_live === true;
  return { url, title, uploader, duration, thumbnail, site, isLive };
}
