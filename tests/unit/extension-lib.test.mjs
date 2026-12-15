// Unit tests for the extension: shared libs, manifest, icons, popup markup.

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as protocol from "../../extension/lib/protocol.js";
import { normalizeHttpUrl, MAX_URL_LENGTH } from "../../extension/lib/url.js";
import * as fmt from "../../extension/lib/format.js";
import * as errors from "../../extension/lib/errors.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TEST_DIR, "..", "..");
const EXT_DIR = path.join(ROOT, "extension");

const read = (...parts) => readFileSync(path.join(ROOT, ...parts), "utf8");
const shared = JSON.parse(read("shared", "constants.json"));
const manifest = JSON.parse(read("extension", "manifest.json"));

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function deriveExtensionId(base64Key) {
  const der = Buffer.from(base64Key, "base64");
  const hash = createHash("sha256").update(der).digest();
  let id = "";
  for (let i = 0; i < 16; i += 1) {
    id += String.fromCharCode(97 + (hash[i] >> 4));
    id += String.fromCharCode(97 + (hash[i] & 0x0f));
  }
  return id;
}

// ---------------------------------------------------------------------------
// Protocol constants

test("protocol constants match shared/constants.json and the contract", () => {
  assert.equal(protocol.HOST_NAME, shared.hostName);
  assert.equal(protocol.HOST_NAME, "com.dani.ytdlp_downloader");
  assert.equal(protocol.PORT_NAME, "popup");
  assert.equal(protocol.STATE_MESSAGE, "state");
  assert.deepEqual(Object.keys(protocol.MSG).sort(), [
    "DISMISS_DOWNLOAD",
    "GET_STATE",
    "PROBE",
    "START_DOWNLOAD",
  ]);
  assert.equal(protocol.MSG.PROBE, "PROBE");
  assert.equal(protocol.MSG.START_DOWNLOAD, "START_DOWNLOAD");
  assert.equal(protocol.MSG.GET_STATE, "GET_STATE");
  assert.equal(protocol.MSG.DISMISS_DOWNLOAD, "DISMISS_DOWNLOAD");
  assert.equal(protocol.PROBE_TIMEOUT_MS, 55000);
  assert.equal(protocol.PROBE_CACHE_TTL_MS, 600000);
  assert.equal(protocol.PROBE_CACHE_MAX, 20);
  assert.equal(protocol.DOWNLOAD_RECORD_MAX, 10);
  assert.deepEqual(protocol.NATIVE_ACTION, { STATUS: "status", PROBE: "probe", DOWNLOAD: "download" });
  assert.ok(Object.isFrozen(protocol.MSG));
});

// ---------------------------------------------------------------------------
// URL normalization

test("normalizeHttpUrl accepts web URLs and bare domains", () => {
  const cases = [
    ["https://www.youtube.com/watch?v=jNQXAC9IVRw", "https://www.youtube.com/watch?v=jNQXAC9IVRw"],
    ["http://example.com", "http://example.com/"],
    ["youtube.com/watch?v=abc", "https://youtube.com/watch?v=abc"],
    ["  example.com  ", "https://example.com/"],
    ["HTTPS://EXAMPLE.COM/Path", "https://example.com/Path"],
    ["vimeo.com/12345?x=1#t=2", "https://vimeo.com/12345?x=1#t=2"],
    ["https://example.com:8443/a", "https://example.com:8443/a"],
    ["http://localhost:3000/video", "http://localhost:3000/video"],
    ["localhost:3000/video", "https://localhost:3000/video"],
    ["example.com:8080/path", "https://example.com:8080/path"],
    ["http://127.0.0.1:8080/x", "http://127.0.0.1:8080/x"],
    ["https://x.com/user/status/123", "https://x.com/user/status/123"],
  ];
  for (const [input, expected] of cases) {
    assert.equal(normalizeHttpUrl(input), expected, `input: ${JSON.stringify(input)}`);
  }
});

test("normalizeHttpUrl rejects non-http schemes, junk and oversize input", () => {
  const bad = [
    "",
    "   ",
    null,
    undefined,
    42,
    {},
    "not a url",
    "hello",
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    "data:text/html,<h1>hi</h1>",
    "file:///etc/passwd",
    "ftp://example.com/file.mp4",
    "chrome://extensions",
    "chrome-extension://ogokjcjhdhmnghjonbnapdajijkhehnp/popup.html",
    "about:blank",
    "mailto:someone@example.com",
    "//example.com/x",
    "https://",
    "http://",
    "https:example.com",
    "https://exa mple.com",
    "https://example..com/watch",
    "https://.example.com/",
    "https://example.com.",
    "https://example.com/\nnext",
  ];
  for (const input of bad) {
    assert.equal(normalizeHttpUrl(input), null, `input: ${JSON.stringify(input)}`);
  }

  assert.equal(MAX_URL_LENGTH, 2048);
  const prefix = "https://example.com/";
  const exact = prefix + "a".repeat(MAX_URL_LENGTH - prefix.length);
  assert.equal(exact.length, MAX_URL_LENGTH);
  assert.equal(normalizeHttpUrl(exact), exact);
  const tooLong = `${exact}a`;
  assert.equal(tooLong.length, MAX_URL_LENGTH + 1);
  assert.equal(normalizeHttpUrl(tooLong), null);
  assert.equal(normalizeHttpUrl(`${prefix}${"a".repeat(2500)}`), null);
});

// ---------------------------------------------------------------------------
// Format helpers

test("formatDuration renders m:ss and h:mm:ss", () => {
  assert.equal(fmt.formatDuration(0), "0:00");
  assert.equal(fmt.formatDuration(5), "0:05");
  assert.equal(fmt.formatDuration(59), "0:59");
  assert.equal(fmt.formatDuration(60), "1:00");
  assert.equal(fmt.formatDuration(125), "2:05");
  assert.equal(fmt.formatDuration(3599), "59:59");
  assert.equal(fmt.formatDuration(3600), "1:00:00");
  assert.equal(fmt.formatDuration(3661), "1:01:01");
  assert.equal(fmt.formatDuration(59.6), "1:00");
  assert.equal(fmt.formatDuration(null), null);
  assert.equal(fmt.formatDuration(undefined), null);
  assert.equal(fmt.formatDuration(-1), null);
  assert.equal(fmt.formatDuration(Number.NaN), null);
  assert.equal(fmt.formatDuration("12"), null);
});

test("formatBytes renders human sizes", () => {
  assert.equal(fmt.formatBytes(0), "0 B");
  assert.equal(fmt.formatBytes(512), "512 B");
  assert.equal(fmt.formatBytes(1023), "1023 B");
  assert.equal(fmt.formatBytes(1024), "1 KB");
  assert.equal(fmt.formatBytes(1536), "1.5 KB");
  assert.equal(fmt.formatBytes(1024 * 1024), "1 MB");
  assert.equal(fmt.formatBytes(1234567), "1.2 MB");
  assert.equal(fmt.formatBytes(150 * 1024 * 1024), "150 MB");
  assert.equal(fmt.formatBytes(5 * 1024 * 1024 * 1024), "5 GB");
  assert.equal(fmt.formatBytes(1024 ** 4), "1 TB");
  assert.equal(fmt.formatBytes(null), null);
  assert.equal(fmt.formatBytes(-1), null);
  assert.equal(fmt.formatBytes(Number.NaN), null);
});

test("formatSpeed and formatEta", () => {
  assert.equal(fmt.formatSpeed(1536000), "1.5 MB/s");
  assert.equal(fmt.formatSpeed(500), "500 B/s");
  assert.equal(fmt.formatSpeed(0), null);
  assert.equal(fmt.formatSpeed(null), null);
  assert.equal(fmt.formatSpeed(-10), null);

  assert.equal(fmt.formatEta(0), "0s");
  assert.equal(fmt.formatEta(45), "45s");
  assert.equal(fmt.formatEta(59.4), "59s");
  assert.equal(fmt.formatEta(60), "1:00");
  assert.equal(fmt.formatEta(65), "1:05");
  assert.equal(fmt.formatEta(3600), "1:00:00");
  assert.equal(fmt.formatEta(3661), "1:01:01");
  assert.equal(fmt.formatEta(null), null);
  assert.equal(fmt.formatEta(-5), null);
  assert.equal(fmt.formatEta(Number.POSITIVE_INFINITY), null);
});

test("shortenPath keeps short paths and shortens long ones", () => {
  const short = "/home/dani/Downloads/clip.mp4";
  assert.equal(fmt.shortenPath(short), short);
  assert.equal(fmt.shortenPath(""), "");
  assert.equal(fmt.shortenPath(null), "");

  const long = "/home/dani/Downloads/My Video [abc123].mp4";
  const withBase = fmt.shortenPath(long, 28);
  assert.ok(withBase.startsWith("…/"), withBase);
  assert.ok(withBase.includes("My Video [abc123].mp4"), withBase);
  assert.ok(withBase.length <= 28, withBase);

  const tight = fmt.shortenPath(long, 10);
  assert.equal(tight.length, 10);
  assert.ok(tight.startsWith("…"), tight);
  assert.equal(tight, `…${long.slice(-9)}`);
});

test("phaseLabel maps host phases to short labels", () => {
  assert.equal(fmt.phaseLabel(null, null), "Starting download...");
  assert.equal(fmt.phaseLabel(0, "downloading"), "Starting download...");
  assert.equal(fmt.phaseLabel(undefined, undefined), "Starting download...");
  assert.equal(fmt.phaseLabel(1, "downloading"), "Downloading video");
  assert.equal(fmt.phaseLabel(2, "downloading"), "Downloading audio");
  assert.equal(fmt.phaseLabel(3, "downloading"), "Finishing up");
  assert.equal(fmt.phaseLabel(1, "finished"), "Finishing up");
  assert.equal(fmt.phaseLabel(2, "finished"), "Finishing up");
});

test("percent helpers clamp and fall back to downloaded/total", () => {
  assert.equal(fmt.clampPercent(44), 44);
  assert.equal(fmt.clampPercent(44.6), 45);
  assert.equal(fmt.clampPercent(-3), 0);
  assert.equal(fmt.clampPercent(120), 100);
  assert.equal(fmt.clampPercent(null), null);
  assert.equal(fmt.clampPercent(Number.NaN), null);
  assert.equal(fmt.clampPercent("50"), null);

  assert.equal(fmt.percentFromParts(50, 100), 50);
  assert.equal(fmt.percentFromParts(1, 3), 33);
  assert.equal(fmt.percentFromParts(5, 0), null);
  assert.equal(fmt.percentFromParts(-1, 10), null);
  assert.equal(fmt.percentFromParts(null, 100), null);

  assert.equal(fmt.resolvePercent(44, 10, 100), 44);
  assert.equal(fmt.resolvePercent(null, 1, 4), 25);
  assert.equal(fmt.resolvePercent(undefined, null, null), null);
  assert.equal(fmt.resolvePercent(null, 1, 0), null);

  assert.equal(fmt.formatPercent(45), "45%");
  assert.equal(fmt.formatPercent(120), "100%");
  assert.equal(fmt.formatPercent(null), null);
});

// ---------------------------------------------------------------------------
// Error copy and helper detection

test("error codes and helper error detection", () => {
  assert.equal(errors.ERROR_CODES.HELPER_UNAVAILABLE, "HELPER_UNAVAILABLE");
  assert.equal(errors.ERROR_CODES.INTERRUPTED, "INTERRUPTED");
  assert.equal(errors.ERROR_CODES.TIMEOUT, "TIMEOUT");
  assert.equal(errors.ERROR_CODES.BAD_RESPONSE, "BAD_RESPONSE");
  assert.equal(errors.ERROR_CODES.INVALID_URL, "INVALID_URL");
  assert.equal(errors.ERROR_CODES.YTDLP_NOT_FOUND, "YTDLP_NOT_FOUND");
  assert.equal(errors.ERROR_CODES.FFMPEG_NOT_FOUND, "FFMPEG_NOT_FOUND");

  assert.deepEqual(errors.HELPER_ATTENTION_CODES, [
    "HELPER_UNAVAILABLE",
    "YTDLP_NOT_FOUND",
    "FFMPEG_NOT_FOUND",
  ]);
  assert.equal(errors.isHelperAttentionCode("HELPER_UNAVAILABLE"), true);
  assert.equal(errors.isHelperAttentionCode("YTDLP_NOT_FOUND"), true);
  assert.equal(errors.isHelperAttentionCode("FFMPEG_NOT_FOUND"), true);
  assert.equal(errors.isHelperAttentionCode("NO_VIDEO"), false);
  assert.equal(errors.isHelperAttentionCode("TIMEOUT"), false);
  assert.equal(errors.isHelperUnavailableCode("HELPER_UNAVAILABLE"), true);
  assert.equal(errors.isHelperUnavailableCode("NO_VIDEO"), false);

  assert.equal(errors.HELPER_HEADING, "Downloader helper needs attention");
  assert.match(errors.HELPER_UNAVAILABLE_MESSAGE, /installer/i);
  for (const code of Object.values(errors.ERROR_CODES)) {
    assert.equal(typeof errors.ERROR_MESSAGES[code], "string", code);
    assert.ok(errors.ERROR_MESSAGES[code].length > 0, code);
  }
});

test("emptyStateDetail suppresses the redundant NO_VIDEO detail and keeps other messages", () => {
  // The empty-state headings already say "No downloadable video ...", so NO_VIDEO
  // must not repeat "No downloadable video found at this link." below them.
  assert.equal(errors.emptyStateDetail("NO_VIDEO", errors.ERROR_MESSAGES.NO_VIDEO), "");
  assert.equal(errors.emptyStateDetail("NO_VIDEO", "No downloadable video found at this link."), "");
  assert.equal(errors.emptyStateDetail("UNAVAILABLE", "  This video isn't available.  "), "This video isn't available.");
  assert.equal(errors.emptyStateDetail("PLAYLIST_UNSUPPORTED", "Playlists aren't supported."), "Playlists aren't supported.");
  assert.equal(errors.emptyStateDetail("PROBE_FAILED", "Could not check this link. Try again."), "Could not check this link. Try again.");
  assert.equal(errors.emptyStateDetail("SIGN_IN_REQUIRED", ""), "");
  assert.equal(errors.emptyStateDetail("NETWORK", null), "");
});

test("error construction and normalization", () => {
  const helper = errors.helperUnavailableError();
  assert.equal(helper.code, "HELPER_UNAVAILABLE");
  assert.equal(helper.message, errors.HELPER_UNAVAILABLE_MESSAGE);
  assert.equal(helper.detail, undefined);

  const withDetail = errors.makeError("NO_VIDEO", "No video here.", "  raw detail text  ");
  assert.deepEqual(withDetail, { code: "NO_VIDEO", message: "No video here.", detail: "raw detail text" });

  const fallbackMessage = errors.normalizeError({ code: "PROBE_FAILED" });
  assert.equal(fallbackMessage.code, "PROBE_FAILED");
  assert.equal(fallbackMessage.message, errors.ERROR_MESSAGES.PROBE_FAILED);

  const plain = errors.normalizeError("boom", "DOWNLOAD_FAILED");
  assert.deepEqual(plain, { code: "DOWNLOAD_FAILED", message: "boom" });

  const nothing = errors.normalizeError(null);
  assert.equal(nothing.code, "PROBE_FAILED");
  assert.equal(nothing.message, errors.ERROR_MESSAGES.PROBE_FAILED);

  const unknownCode = errors.normalizeError({ code: "SOMETHING_NEW" });
  assert.equal(unknownCode.code, "SOMETHING_NEW");
  assert.ok(unknownCode.message.length > 0);

  const longDetail = errors.normalizeError({ code: "NO_VIDEO", message: "m", detail: "d".repeat(900) });
  assert.equal(longDetail.detail.length, 500);
});

test("helperErrorFromLastError maps native port failures to actionable copy", () => {
  const notFound = errors.helperErrorFromLastError("Specified native messaging host not found.");
  assert.equal(notFound.code, "HELPER_UNAVAILABLE");
  assert.match(notFound.message, /installed/i);
  assert.match(notFound.message, /installer/i);
  assert.equal(notFound.detail, "Specified native messaging host not found.");

  const forbidden = errors.helperErrorFromLastError(
    "Access to the specified native messaging host is forbidden."
  );
  assert.equal(forbidden.code, "HELPER_UNAVAILABLE");
  assert.match(forbidden.message, /allowed/i);

  const exited = errors.helperErrorFromLastError("Native host has exited.");
  assert.equal(exited.code, "HELPER_UNAVAILABLE");
  assert.match(exited.message, /stopped/i);

  const unknown = errors.helperErrorFromLastError(undefined);
  assert.equal(unknown.code, "HELPER_UNAVAILABLE");
  assert.equal(unknown.message, errors.HELPER_UNAVAILABLE_MESSAGE);
});

// ---------------------------------------------------------------------------
// Manifest and extension identity

test("manifest is a MV3 module-worker extension that matches the contract", () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, shared.extensionName);
  assert.equal(manifest.name, "yt-dlp Downloader");
  assert.equal(manifest.version, shared.extensionVersion);
  assert.equal(manifest.version, "1.0.0");
  assert.equal(manifest.key, shared.extensionKey);

  assert.deepEqual([...manifest.permissions].sort(), ["nativeMessaging", "storage", "tabs"]);

  assert.equal(manifest.background.service_worker, "background.js");
  assert.equal(manifest.background.type, "module");
  assert.ok(existsSync(path.join(EXT_DIR, "background.js")));

  assert.equal(manifest.action.default_popup, "popup.html");
  assert.ok(existsSync(path.join(EXT_DIR, "popup.html")));
  assert.equal(manifest.action.default_title, "yt-dlp Downloader");

  assert.deepEqual(Object.keys(manifest.icons).sort(), ["128", "16", "32", "48"]);
  assert.deepEqual(manifest.action.default_icon, manifest.icons);
  for (const [size, rel] of Object.entries(manifest.icons)) {
    assert.equal(rel, `icons/icon${size}.png`);
    assert.ok(existsSync(path.join(EXT_DIR, rel)), rel);
  }

  assert.equal(
    manifest.content_security_policy.extension_pages,
    "script-src 'self'; object-src 'self'; img-src 'self' data: https:"
  );
  assert.equal(manifest.content_scripts, undefined);
  assert.equal(manifest.web_accessible_resources, undefined);
});

test("pinned manifest key derives the shared extension ID", () => {
  const extensionId = deriveExtensionId(manifest.key);
  assert.match(extensionId, /^[a-p]{32}$/);
  assert.equal(extensionId, shared.extensionId);
  assert.equal(extensionId, "ogokjcjhdhmnghjonbnapdajijkhehnp");
  assert.equal(deriveExtensionId(shared.extensionKey), shared.extensionId);
  // The native host manifest allows exactly this origin.
  assert.equal(`chrome-extension://${extensionId}/`, `chrome-extension://${shared.extensionId}/`);
});

// ---------------------------------------------------------------------------
// Icons

function readPngHeader(buffer) {
  assert.ok(buffer.length > 33, "png too short");
  assert.ok(buffer.subarray(0, 8).equals(PNG_SIGNATURE), "png signature");
  assert.equal(buffer.subarray(12, 16).toString("ascii"), "IHDR");
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
    bitDepth: buffer[24],
    colorType: buffer[25],
  };
}

function decodeGeneratedPng(buffer) {
  // Decodes only what make-icons.mjs writes: 8-bit RGBA, filter type 0.
  const { width, height } = readPngHeader(buffer);
  const idatParts = [];
  let offset = 8;
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString("ascii");
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === "IDAT") idatParts.push(data);
    offset += 12 + length;
    if (type === "IEND") break;
  }
  assert.ok(idatParts.length > 0, "IDAT present");
  const raw = inflateSync(Buffer.concat(idatParts));
  const stride = width * 4;
  assert.equal(raw.length, (stride + 1) * height);
  return {
    width,
    height,
    pixel(x, y) {
      const rowStart = y * (stride + 1);
      assert.equal(raw[rowStart], 0, "filter type 0");
      const start = rowStart + 1 + x * 4;
      return [raw[start], raw[start + 1], raw[start + 2], raw[start + 3]];
    },
  };
}

test("icon PNGs exist with the right signature and dimensions", () => {
  for (const size of [16, 32, 48, 128]) {
    const file = path.join(EXT_DIR, "icons", `icon${size}.png`);
    assert.ok(existsSync(file), file);
    const buffer = readFileSync(file);
    const header = readPngHeader(buffer);
    assert.equal(header.width, size);
    assert.equal(header.height, size);
    assert.equal(header.bitDepth, 8);
    assert.equal(header.colorType, 6);
    assert.ok(buffer.includes(Buffer.from("IEND", "ascii")));
  }
});

test("icon artwork has a transparent corner, a cobalt tile, a white arrow and a white tray", () => {
  const icon = decodeGeneratedPng(readFileSync(path.join(EXT_DIR, "icons", "icon128.png")));
  const corner = icon.pixel(0, 0);
  assert.equal(corner[3], 0, "corner is transparent");

  // Center of the arrow head is crisp cool white.
  const center = icon.pixel(64, 58);
  assert.ok(center[0] > 235 && center[1] > 235 && center[2] > 235, `center ${center}`);
  assert.equal(center[3], 255);

  // Baseline tray bar is the same crisp white.
  const tray = icon.pixel(64, 102);
  assert.ok(tray[0] > 235 && tray[1] > 235 && tray[2] > 235, `tray ${tray}`);
  assert.equal(tray[3], 255);

  // Left interior of the tile is an opaque, saturated cobalt (blue-dominant).
  const leftTile = icon.pixel(18, 64);
  assert.equal(leftTile[3], 255, `alpha ${leftTile[3]}`);
  assert.ok(
    leftTile[2] > 180 && leftTile[2] > leftTile[0] * 2 && leftTile[2] > leftTile[1] * 1.5,
    `cobalt tile ${leftTile}`
  );
});

test("make-icons generator is dependency free", () => {
  const source = read("scripts", "make-icons.mjs");
  assert.ok(source.includes('from "node:zlib"'));
  assert.ok(!/from "(?!node:)/.test(source), "only node: builtins may be imported");
  assert.ok(!/require\(/.test(source));
});

// ---------------------------------------------------------------------------
// Popup markup, React UI source and built extension assets

const popupHtml = read("extension", "popup.html");
const uiStylesCss = read("ui", "src", "styles.css");
const uiControllerJs = read("ui", "src", "hooks", "usePopupController.js");
const uiColorSchemeJs = read("ui", "src", "hooks", "useColorScheme.js");
const uiAppJs = read("ui", "src", "App.jsx");
const uiStatusJs = read("ui", "src", "components", "StatusSection.jsx");
const uiLinkBarJs = read("ui", "src", "components", "LinkBar.jsx");
const uiDownloadsJs = read("ui", "src", "components", "DownloadsSection.jsx");
const uiThumbJs = read("ui", "src", "components", "VideoThumbnail.jsx");
const uiIconsJs = read("ui", "src", "components", "Icons.jsx");
const uiMainJs = read("ui", "src", "main.jsx");

const UI_SOURCES = {
  "ui/src/main.jsx": uiMainJs,
  "ui/src/App.jsx": uiAppJs,
  "ui/src/hooks/useColorScheme.js": uiColorSchemeJs,
  "ui/src/hooks/usePopupController.js": uiControllerJs,
  "ui/src/components/StatusSection.jsx": uiStatusJs,
  "ui/src/components/LinkBar.jsx": uiLinkBarJs,
  "ui/src/components/DownloadsSection.jsx": uiDownloadsJs,
  "ui/src/components/VideoThumbnail.jsx": uiThumbJs,
  "ui/src/components/Icons.jsx": uiIconsJs,
};
const combinedUiSource = Object.values(UI_SOURCES).join("\n");

test("built popup.html loads local bundled assets with no inline scripts, styles or handlers", () => {
  const scriptTags = [...popupHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.ok(scriptTags.length >= 1, "has a script tag");
  for (const [, attrs, body] of scriptTags) {
    const srcMatch = attrs.match(/\bsrc="(\.\/assets\/[^"]+\.js)"/);
    assert.ok(srcMatch, `script loads local ./assets/*.js bundle (${attrs})`);
    assert.ok(existsSync(path.join(EXT_DIR, srcMatch[1])), `built script exists: ${srcMatch[1]}`);
    assert.match(attrs, /\btype="module"/, "module script");
    assert.equal(body.trim(), "", "script tag has no inline body");
  }
  const styleTags = [...popupHtml.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*>/gi)];
  assert.ok(styleTags.length >= 1, "has a stylesheet link");
  for (const [tag] of styleTags) {
    const hrefMatch = tag.match(/\bhref="(\.\/assets\/[^"]+\.css)"/);
    assert.ok(hrefMatch, `stylesheet loads local ./assets/*.css bundle (${tag})`);
    assert.ok(existsSync(path.join(EXT_DIR, hrefMatch[1])), `built stylesheet exists: ${hrefMatch[1]}`);
  }
  assert.ok(!/<script\b[^>]*\bsrc="(https?:)?\/\//i.test(popupHtml), "no remote scripts");
  assert.ok(!/<link\b[^>]*\bhref="(https?:)?\/\//i.test(popupHtml), "no remote stylesheets");
  assert.ok(!/\son[a-z]+\s*=\s*["']/i.test(popupHtml), "no inline event handlers");
  assert.ok(!/javascript:/i.test(popupHtml), "no javascript: URLs");
  assert.ok(!/<style\b/i.test(popupHtml), "no inline style blocks");
  assert.ok(!/\sstyle\s*=\s*["']/i.test(popupHtml), "no inline style attributes");
  assert.ok(!/<iframe\b/i.test(popupHtml), "no iframes");
  assert.match(popupHtml, /<meta charset="utf-8">/);
  assert.match(popupHtml, /<title>yt-dlp Downloader<\/title>/);
  assert.match(popupHtml, /<div id="root"><\/div>/);
});

test("built extension/assets bundles are MV3 CSP safe with no eval or remote imports", () => {
  const assetsDir = path.join(EXT_DIR, "assets");
  assert.ok(existsSync(assetsDir), "extension/assets exists");
  const files = readdirSync(assetsDir);
  const jsFiles = files.filter((f) => f.endsWith(".js"));
  const cssFiles = files.filter((f) => f.endsWith(".css"));
  assert.ok(jsFiles.length >= 1, "built JS bundle exists");
  assert.ok(cssFiles.length >= 1, "built CSS bundle exists");

  for (const file of jsFiles) {
    const bundle = readFileSync(path.join(assetsDir, file), "utf8");
    assert.ok(!/\beval\s*\(/.test(bundle), `${file} must not call eval`);
    assert.ok(!/\bnew\s+Function\b/.test(bundle), `${file} must not call new Function`);
    assert.ok(!/https?:\/\/[^\s"']*\.js\b/.test(bundle), `${file} must not reference remote scripts`);
  }
  for (const file of cssFiles) {
    const bundle = readFileSync(path.join(assetsDir, file), "utf8");
    assert.ok(!/@import\s+url\(\s*["']?https?:/i.test(bundle), `${file} must not import remote CSS`);
    assert.ok(!/fonts\.googleapis|fonts\.gstatic/i.test(bundle), `${file} must not load remote fonts`);
  }
});

test("popup React UI exposes every required data-testid hook and HeroUI v3 components", () => {
  const hooks = [
    "status-card",
    "status-heading",
    "probe-context",
    "retry-button",
    "video-title",
    "video-meta",
    "video-thumb",
    "download-button",
    "action-error",
    "link-input",
    "link-submit",
    "link-error",
    "activity",
    "activity-note",
    "download-item",
    "download-title",
    "download-progress",
    "download-status",
    "download-path",
    "download-error",
    "download-dismiss",
    "page-instead-button",
  ];
  for (const hook of hooks) {
    assert.ok(
      combinedUiSource.includes(`data-testid="${hook}"`),
      `UI source is missing data-testid="${hook}"`
    );
  }

  // HeroUI v3 components are used meaningfully across status, link bar, and downloads.
  assert.match(uiStatusJs, /from "@heroui\/react"/);
  assert.match(uiLinkBarJs, /from "@heroui\/react"/);
  assert.match(uiDownloadsJs, /from "@heroui\/react"/);
  for (const comp of ["Card", "Alert", "Button", "Chip", "Spinner"]) {
    assert.ok(uiStatusJs.includes(comp), `StatusSection uses HeroUI ${comp}`);
  }
  for (const comp of ["TextField", "InputGroup", "Button"]) {
    assert.ok(uiLinkBarJs.includes(comp), `LinkBar uses HeroUI ${comp}`);
  }
  for (const comp of ["Card", "ProgressBar", "CloseButton", "Separator", "Tooltip"]) {
    assert.ok(uiDownloadsJs.includes(comp), `DownloadsSection uses HeroUI ${comp}`);
  }

  // Contract attributes and semantics.
  assert.match(uiControllerJs, /state:\s*"checking"/);
  assert.match(uiStatusJs, /data-testid="status-card"[\s\S]*data-state=/);
  assert.match(uiDownloadsJs, /data-testid="download-item"[\s\S]*data-state=\{record\.state\}[\s\S]*data-download-id=\{record\.id\}/);
  assert.match(uiDownloadsJs, /<ProgressBar[\s\S]*data-testid="download-progress"[\s\S]*maxValue=\{100\}/);
  assert.match(uiStatusJs, /data-testid="action-error"[\s\S]*role="alert"/);
  assert.match(uiLinkBarJs, /data-testid="link-error"[\s\S]*role="alert"/);
  assert.match(uiThumbJs, /data-testid="video-thumb"[\s\S]*referrerPolicy="no-referrer"/);
});

test("StatusSection announces heading, context and detail from one live region per rendered branch", () => {
  const liveMatches = [...uiStatusJs.matchAll(/className="status-live[^"]*"\s+role="status"\s+aria-live="polite"/g)];
  // StatusSection has two mutually exclusive return branches (error Alert vs Card),
  // each with exactly one role="status" aria-live="polite" wrapper.
  assert.equal(liveMatches.length, 2, "one live region per mutually exclusive branch");
  const statusRoles = uiStatusJs.match(/role="status"/g) || [];
  assert.equal(statusRoles.length, 2, "no duplicate nested status roles");

  for (const branch of uiStatusJs.split('if (card.state === "error")')) {
    if (!branch.includes('role="status"')) continue;
    const liveIdx = branch.indexOf('role="status"');
    const headingIdx = branch.indexOf('data-testid="status-heading"');
    const contextIdx = branch.indexOf("<ContextChip");
    const detailIdx = branch.indexOf('data-role="status-detail"');
    const actionsIdx = branch.indexOf('data-role="status-actions"');
    assert.ok(headingIdx > liveIdx, "heading sits inside live wrapper");
    assert.ok(contextIdx > liveIdx, "context chip sits inside live wrapper");
    assert.ok(detailIdx > contextIdx, "detail follows context inside live wrapper");
    assert.ok(actionsIdx > detailIdx, "actions follow live wrapper");
  }
});

test("ui/src/styles.css imports Tailwind v4 + HeroUI v3 and keeps compact layout, theming, focus and motion rules", () => {
  assert.match(uiStylesCss, /@import\s+"tailwindcss";/);
  assert.match(uiStylesCss, /@import\s+"@heroui\/styles";/);
  assert.match(uiStylesCss, /width:\s*380px/);
  assert.match(uiStylesCss, /max-height:\s*596px/);
  assert.match(uiStylesCss, /overflow-y:\s*auto/);
  assert.match(uiStylesCss, /@media \(prefers-color-scheme: dark\)/);
  assert.match(uiStylesCss, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(uiStylesCss, /:focus-visible/);
  assert.match(uiStylesCss, /\.status-live\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column/);
  assert.ok(!/@import\s+url\(\s*["']?https?:/i.test(uiStylesCss), "no remote CSS imports");
  assert.ok(!/fonts\.googleapis|fonts\.gstatic/i.test(uiStylesCss), "no remote fonts");
});

test("popup React source and service worker scripts avoid HTML injection sinks and inline code", () => {
  const scripts = {
    "background.js": read("extension", "background.js"),
    "lib/protocol.js": read("extension", "lib", "protocol.js"),
    "lib/url.js": read("extension", "lib", "url.js"),
    "lib/format.js": read("extension", "lib", "format.js"),
    "lib/errors.js": read("extension", "lib", "errors.js"),
    ...UI_SOURCES,
  };
  for (const [name, source] of Object.entries(scripts)) {
    assert.ok(!/\binnerHTML\b/.test(source), `${name} uses innerHTML`);
    assert.ok(!/\bouterHTML\b/.test(source), `${name} uses outerHTML`);
    assert.ok(!/\bdangerouslySetInnerHTML\b/.test(source), `${name} uses dangerouslySetInnerHTML`);
    assert.ok(!/\binsertAdjacentHTML\b/.test(source), `${name} uses insertAdjacentHTML`);
    assert.ok(!/\bdocument\.write\b/.test(source), `${name} uses document.write`);
    assert.ok(!/\beval\s*\(/.test(source), `${name} uses eval`);
    assert.ok(!/\bnew\s+Function\b/.test(source), `${name} uses new Function`);
    assert.ok(!/https?:\/\/[^\s"']*\.js\b/.test(source), `${name} loads remote scripts`);
  }
});

test("service worker owns the native port, storage.session and popup state port", () => {
  const source = read("extension", "background.js");
  assert.match(source, /connectNative\(HOST_NAME\)/);
  assert.match(source, /import\s*\{[^}]*HOST_NAME[^}]*\}\s*from\s*"\.\/lib\/protocol\.js"/);
  assert.match(source, /import\s*\{[^}]*PORT_NAME[^}]*\}\s*from\s*"\.\/lib\/protocol\.js"/);
  assert.match(source, /chrome\.storage\.session\.get/);
  assert.match(source, /chrome\.storage\.session\.set/);
  assert.match(source, /port\.name === PORT_NAME/);
  assert.match(source, /chrome\.runtime\.onConnect\.addListener/);
  assert.match(source, /chrome\.runtime\.onMessage\.addListener/);
  assert.match(source, /sender\.id !== chrome\.runtime\.id/);
  // The popup port requires an exact sender id: an undefined sender must not pass.
  assert.match(source, /senderId === chrome\.runtime\.id/);
  assert.ok(!/senderId === undefined/.test(source), "onConnect must not accept an undefined sender id");
  assert.match(source, /PROBE_TIMEOUT_MS/);
  assert.match(source, /ERROR_CODES\.INTERRUPTED/);
  assert.match(source, /helperErrorFromLastError/);
  // Serialized write chain: a single promise chain schedules every persist.
  assert.match(source, /writeChain\s*=\s*writeChain\.then/);
  // Every popup message type is handled.
  for (const name of ["PROBE", "START_DOWNLOAD", "GET_STATE", "DISMISS_DOWNLOAD"]) {
    assert.ok(source.includes(`MSG.${name}`), `background handles ${name}`);
  }
});

test("popup controller wires the contract messages and guards stale probes", () => {
  for (const name of ["PROBE", "START_DOWNLOAD", "GET_STATE", "DISMISS_DOWNLOAD"]) {
    assert.ok(uiControllerJs.includes(`MSG.${name}`), `popup sends ${name}`);
  }
  assert.match(uiControllerJs, /chrome\.runtime\.connect\(\s*\{\s*name:\s*PORT_NAME\s*\}\s*\)/);
  assert.match(uiControllerJs, /chrome\.tabs\.query\(\s*\{\s*active:\s*true,\s*currentWindow:\s*true\s*\}\s*\)/);
  assert.match(uiControllerJs, /probeTokenRef/);
  assert.match(uiThumbJs, /referrerPolicy="no-referrer"/);
  assert.match(uiLinkBarJs, /onPaste=\{handlePaste\}/);
  assert.match(uiLinkBarJs, /preventDefault\(\)/);
});

test("popup controller hides the NO_VIDEO detail, keeps the page-instead action and invalidates stale probes", () => {
  // NO_VIDEO detail suppression goes through the tested pure helper.
  assert.match(uiControllerJs, /import\s*\{[\s\S]*\bemptyStateDetail\b[\s\S]*\}\s*from\s*"\.\.\/\.\.\/\.\.\/extension\/lib\/errors\.js"/);
  assert.match(uiControllerJs, /detail:\s*emptyStateDetail\(\s*code,\s*message\s*\)/);
  // Link empty states keep the "Check this page instead" action and page headings stay distinct.
  assert.match(uiControllerJs, /heading:\s*isLink\s*\?\s*"No video at this link"\s*:\s*"No video on this page"/);
  assert.match(uiControllerJs, /pageInstead:\s*isLink/);

  // Invalid input bumps the probe token before showing the inline link error.
  const invalidation = uiControllerJs.match(/const invalidatePendingProbe = useCallback\(\(\) => \{([\s\S]*?)\n  \},/);
  assert.ok(invalidation, "invalidatePendingProbe helper present");
  assert.match(invalidation[1], /probeTokenRef\.current\s*\+=\s*1/);
  assert.match(invalidation[1], /cardStateRef\.current !== "checking"/);
  assert.match(invalidation[1], /restoreSettledView\(\)/);
  assert.match(invalidation[1], /probeActivePage\(\)/);

  const probeFn = uiControllerJs.match(/const probeLinkValue = useCallback\([\s\S]*?\n  \},/);
  assert.ok(probeFn, "probeLinkValue helper present");
  const invalidBranchStart = probeFn[0].indexOf("if (!url) {");
  assert.ok(invalidBranchStart >= 0, "normalize failure branch present");
  const invalidBranch = probeFn[0].slice(invalidBranchStart, probeFn[0].indexOf('setLinkError("Enter') + 1);
  assert.match(invalidBranch, /invalidatePendingProbe\(\)/);
  assert.ok(
    probeFn[0].indexOf("invalidatePendingProbe()") < probeFn[0].indexOf('setLinkError("Enter'),
    "the pending probe is invalidated before the inline link error is shown"
  );
});
