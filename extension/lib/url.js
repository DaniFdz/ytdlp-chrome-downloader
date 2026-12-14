// URL normalization for pasted links and page URLs. Only http(s), never throws.

export const MAX_URL_LENGTH = 2048;

const HTTP_PREFIX_RE = /^https?:\/\//i;
const ANY_SCHEME_PREFIX_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const SCHEME_COLON_RE = /^([a-z][a-z0-9+.-]*):([\s\S]*)$/i;
const HOST_LIKE_RE = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)$/i;
const CONTROL_OR_SPACE_RE = /[\s\u0000-\u001f\u007f]/;

export function normalizeHttpUrl(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) return null;
  if (CONTROL_OR_SPACE_RE.test(trimmed)) return null;

  let candidate;
  if (HTTP_PREFIX_RE.test(trimmed)) {
    candidate = trimmed;
  } else if (ANY_SCHEME_PREFIX_RE.test(trimmed)) {
    // Other schemes such as ftp://, file://, chrome:// or extension pages.
    return null;
  } else {
    const schemeMatch = SCHEME_COLON_RE.exec(trimmed);
    if (schemeMatch) {
      // "mailto:", "javascript:", "data:", "about:" and "https:host" are refused.
      // A bare host with a numeric port ("example.com:8080/x") gets https://.
      const scheme = schemeMatch[1];
      const rest = schemeMatch[2];
      const hostLike =
        scheme.toLowerCase() === "localhost" || (scheme.includes(".") && HOST_LIKE_RE.test(scheme));
      if (!hostLike || !/^\d+([/?#]|$)/.test(rest)) return null;
    }
    if (trimmed.startsWith("//")) return null;
    candidate = `https://${trimmed}`;
  }

  let url;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;

  const host = url.hostname;
  if (!host) return null;
  const isLocalhost = host.toLowerCase() === "localhost";
  const isIpLiteral = host.startsWith("[");
  if (!isLocalhost && !isIpLiteral && !host.includes(".")) return null;
  if (host.startsWith(".") || host.endsWith(".") || host.includes("..")) return null;

  const href = url.href;
  if (href.length > MAX_URL_LENGTH) return null;
  return href;
}
