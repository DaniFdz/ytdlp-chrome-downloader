// Error codes, user-facing messages and yt-dlp failure classification.

export const ERROR_MESSAGES = {
  YTDLP_NOT_FOUND: "yt-dlp wasn't found. Install yt-dlp, then run the installer again.",
  FFMPEG_NOT_FOUND: "ffmpeg wasn't found. Install ffmpeg, then run the installer again.",
  PLAYLIST_UNSUPPORTED: "Playlists aren't supported. Open the video you want, then try again.",
  NO_VIDEO: 'No downloadable video found at this link.',
  UNAVAILABLE: "This video isn't available.",
  SIGN_IN_REQUIRED: "This site needs you to sign in before it can be downloaded. Sign-in isn't supported yet.",
  NETWORK: "Couldn't reach the video site. Check your connection and try again.",
  PROBE_FAILED: "Couldn't read this link. Try again.",
  DOWNLOAD_FAILED: 'The download failed. Try again.',
  INVALID_URL: 'Enter a valid http or https video link.',
  BAD_REQUEST: "The request couldn't be understood.",
  UNKNOWN_ACTION: "That action isn't supported.",
  UNKNOWN: 'Something went wrong. Try again.',
};

const SPECIFIC_UNAVAILABLE = [
  {
    re: /private video|video is private|has been made private/i,
    message: "This video is private and can't be downloaded.",
  },
  {
    re: /members[- ]only|join this channel|channel membership/i,
    message: "This video is members-only and can't be downloaded.",
  },
  {
    re: /age[- ]restricted|confirm your age|age restricted|inappropriate for some users/i,
    message: "This video is age-restricted and can't be downloaded without signing in.",
  },
  {
    re: /removed by the uploader|has been removed|video has been deleted|account associated with this video has been terminated|no longer available/i,
    message: "This video is no longer available.",
  },
];

/** Clean raw tool output for the optional error detail field. */
export function cleanDetail(text, maxLength = 1500) {
  if (text === undefined || text === null) return '';
  let cleaned = String(text)
    // Strip ANSI escape sequences.
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (cleaned.length > maxLength) cleaned = `${cleaned.slice(0, maxLength - 1)}…`;
  return cleaned;
}

export const MAX_ERROR_MESSAGE_LENGTH = 400;
export const MAX_ERROR_DETAIL_LENGTH = 1500;

export function makeError(code, detail, messageOverride) {
  let message = messageOverride || ERROR_MESSAGES[code] || ERROR_MESSAGES.UNKNOWN;
  message = String(message);
  if (message.length > MAX_ERROR_MESSAGE_LENGTH) {
    message = `${message.slice(0, MAX_ERROR_MESSAGE_LENGTH - 1)}…`;
  }
  const error = { code, message };
  const cleaned = cleanDetail(detail, MAX_ERROR_DETAIL_LENGTH);
  if (cleaned) error.detail = cleaned;
  return error;
}

/** True for YouTube's transient "confirm you're not a bot" output. */
export function isBotCheckText(text) {
  const value = String(text || '');
  return /confirm (?:that )?you(?:'|’)?re not a bot|not a bot/i.test(value);
}

/**
 * Map yt-dlp stderr/stdout text to a friendly error object.
 * Bot-check text after its single retry maps to SIGN_IN_REQUIRED.
 */
export function classifyYtdlpFailure(text, { action = 'probe' } = {}) {
  const raw = String(text || '');
  const detail = raw;

  if (isBotCheckText(raw)) {
    return makeError('SIGN_IN_REQUIRED', detail);
  }

  if (/playlists? (?:aren't|are not|isn't|is not) supported|use --no-playlist|this playlist/i.test(raw)) {
    return makeError('PLAYLIST_UNSUPPORTED', detail);
  }

  for (const entry of SPECIFIC_UNAVAILABLE) {
    if (entry.re.test(raw)) {
      return makeError('UNAVAILABLE', detail, entry.message);
    }
  }

  if (/video unavailable|this video is unavailable|this video is not available|requested video is unavailable|content isn't available|not available in your country|blocked it in your country|has been blocked/i.test(raw)) {
    return makeError('UNAVAILABLE', detail, ERROR_MESSAGES.UNAVAILABLE);
  }

  if (/sign in|login required|log in to|requirements? (?:login|authentication)|authentication required|use --cookies/i.test(raw)) {
    return makeError('SIGN_IN_REQUIRED', detail);
  }

  if (/unable to download webpage|unable to download video data|getaddrinfo|enotfound|eai_again|etimedout|timed out|timeout|connection (?:refused|reset|aborted|timed out)|failed to resolve|name or service not known|temporary failure in name resolution|no route to host|network (?:is )?unreachable|remote end closed|ssl:|certificate/i.test(raw)) {
    return makeError('NETWORK', detail);
  }

  if (/unsupported url|is not a valid url|no video formats found|requested format is not available|no downloadable video|there is no video/i.test(raw)) {
    return makeError('NO_VIDEO', detail);
  }

  return makeError(action === 'download' ? 'DOWNLOAD_FAILED' : 'PROBE_FAILED', detail);
}
