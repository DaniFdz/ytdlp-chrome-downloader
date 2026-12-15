// Native messaging host for the yt-dlp Downloader Chrome extension.
// Framed JSON over stdin/stdout; stdout is protocol only, diagnostics go to stderr.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

import { createMessageWriter, MessageDecoder } from './lib/protocol.mjs';
import { makeError, classifyYtdlpFailure, isBotCheckText } from './lib/errors.mjs';
import {
  runRequestSafely,
  normalizeRequestId,
  MAX_REQUEST_ID_LENGTH,
} from './lib/handler.mjs';
import {
  HOST_VERSION,
  resolveRuntime,
  getToolVersion,
  killProcessGroupOrChild,
  taskkillArgs,
} from './lib/config.mjs';
import {
  PROBE_TIMEOUT_MS,
  BOT_CHECK_RETRY_DELAY_MS,
  PROGRESS_THROTTLE_MS,
  buildProbeArgs,
  buildDownloadArgs,
  parseProgressLine,
  parseFileMarker,
  normalizeRequestUrl,
  normalizeVideoInfo,
  isPlaylistInfo,
  hasVideoFormats,
} from './lib/ytdlp.mjs';

const MAX_CAPTURE = 2 * 1024 * 1024;
const TIMEOUT_MESSAGE = 'The site took too long to respond. Check your connection and try again.';
const MISSING_FILE_MESSAGE = "The download finished, but the file couldn't be found.";
const OUTSIDE_FOLDER_MESSAGE = "The download finished, but the file wasn't inside the download folder.";
const IS_POSIX = process.platform !== 'win32';
const IS_WINDOWS = process.platform === 'win32';

const writer = createMessageWriter(process.stdout);
const shutdownController = new AbortController();
let shuttingDown = false;
const pendingTimers = new Set();
const activeChildren = new Set();
const activeGroups = new Set();
const childMeta = new Map();

function logError(message) {
  try {
    process.stderr.write(`[native-host] ${message}\n`);
  } catch {
    // ignore broken stderr
  }
}

function send(message) {
  if (shuttingDown) return;
  try {
    writer.write(message);
  } catch (err) {
    logError(`write failed: ${err?.message || err}`);
  }
}

function sendProgress(id, data) {
  send({
    id,
    event: 'progress',
    phase: data.phase,
    status: data.status,
    downloaded: data.downloaded ?? null,
    total: data.total ?? null,
    percent: data.percent ?? null,
    speed: data.speed ?? null,
    eta: data.eta ?? null,
  });
}

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingTimers.delete(timer);
      resolve();
    }, ms);
    pendingTimers.add(timer);
  });
}

function groupExists(pgid) {
  if (!IS_POSIX || !pgid) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function pruneGroups() {
  for (const pgid of [...activeGroups]) {
    if (!groupExists(pgid)) activeGroups.delete(pgid);
  }
}

function spawnTracked(command, args, options) {
  const child = spawn(command, args, { ...options, detached: IS_POSIX });
  const pgid = IS_POSIX && child.pid ? child.pid : null;
  const meta = { aborted: false, timedOut: false, pgid };
  if (pgid) activeGroups.add(pgid);
  childMeta.set(child, meta);
  activeChildren.add(child);
  const cleanup = () => {
    activeChildren.delete(child);
    childMeta.delete(child);
    if (pgid && !groupExists(pgid)) activeGroups.delete(pgid);
  };
  child.once('close', cleanup);
  child.once('error', cleanup);
  return child;
}

// On Windows child.kill stops only the direct process, so terminate the whole
// process tree with taskkill before the normal close/exit handling runs.
function killWindowsProcessTree(pid) {
  const args = taskkillArgs(pid);
  if (!args) return;
  try {
    spawnSync('taskkill', args, { windowsHide: true, stdio: 'ignore' });
  } catch {
    // taskkill unavailable or failed; the direct child kill below still runs.
  }
}

function killTrackedChild(child, signal = 'SIGKILL') {
  const meta = childMeta.get(child);
  if (IS_WINDOWS) killWindowsProcessTree(child.pid);
  // Group kill first, then a direct child kill when the group is gone (ESRCH).
  return killProcessGroupOrChild(child, { pgid: meta?.pgid ?? null, signal, isPosix: IS_POSIX });
}

function killAll(signal) {
  pruneGroups();
  for (const child of [...activeChildren]) killTrackedChild(child, signal);
  if (IS_POSIX) {
    for (const pgid of [...activeGroups]) {
      try {
        process.kill(-pgid, signal);
      } catch {
        // ignore already-dead groups
      }
    }
  }
  for (const meta of childMeta.values()) meta.aborted = true;
}

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const timer of pendingTimers) clearTimeout(timer);
  pendingTimers.clear();
  shutdownController.abort();
  killAll('SIGTERM');
  pruneGroups();
  if (activeChildren.size === 0 && activeGroups.size === 0) {
    process.exit(code);
    return;
  }
  const killTimer = setTimeout(() => {
    killAll('SIGKILL');
  }, 1500);
  const hardTimer = setTimeout(() => {
    killAll('SIGKILL');
    process.exit(code);
  }, 3000);
  const check = setInterval(() => {
    pruneGroups();
    if (activeChildren.size === 0 && activeGroups.size === 0) {
      clearInterval(check);
      clearTimeout(killTimer);
      clearTimeout(hardTimer);
      process.exit(code);
    }
  }, 25);
}

function missingToolError(runtime) {
  if (!runtime.ytdlpPath) return makeError('YTDLP_NOT_FOUND');
  if (!runtime.ffmpegPath) return makeError('FFMPEG_NOT_FOUND');
  return null;
}

function displayPathFor(filePath, env = process.env) {
  const home = env.HOME || env.USERPROFILE;
  if (home && (filePath === home || filePath.startsWith(home + path.sep))) {
    return `~${filePath.slice(home.length)}`;
  }
  return filePath;
}

function spawnCapture(command, args, { timeoutMs }) {
  return new Promise((resolve) => {
    let child;
    let meta;
    const stdoutChunks = [];
    let stdoutLength = 0;
    let stderrText = '';
    let settled = false;
    let timer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        pendingTimers.delete(timer);
      }
      resolve(result);
    };

    try {
      child = spawnTracked(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
      meta = childMeta.get(child);
    } catch (err) {
      finish({ aborted: false, timedOut: false, code: null, signal: null, stdout: '', stderr: '', spawnError: err });
      return;
    }

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (stdoutLength >= MAX_CAPTURE) return;
      const piece = chunk.slice(0, MAX_CAPTURE - stdoutLength);
      stdoutChunks.push(piece);
      stdoutLength += piece.length;
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (stderrText.length < MAX_CAPTURE) stderrText += chunk;
    });
    child.on('error', (err) => {
      finish({
        aborted: meta.aborted,
        timedOut: meta.timedOut,
        code: null,
        signal: null,
        stdout: stdoutChunks.join(''),
        stderr: stderrText,
        spawnError: err,
      });
    });
    child.on('close', (code, signal) => {
      finish({
        aborted: meta.aborted,
        timedOut: meta.timedOut,
        code,
        signal,
        stdout: stdoutChunks.join(''),
        stderr: stderrText,
        spawnError: null,
      });
    });

    timer = setTimeout(() => {
      pendingTimers.delete(timer);
      meta.timedOut = true;
      killTrackedChild(child, 'SIGKILL');
    }, timeoutMs);
    pendingTimers.add(timer);
  });
}

function parseProbeJson(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    // fall through to line scan
  }
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      return JSON.parse(lines[index]);
    } catch {
      // keep trying earlier lines
    }
  }
  return null;
}

async function probeAttempt(ytdlpPath, url) {
  const result = await spawnCapture(ytdlpPath, buildProbeArgs(url), { timeoutMs: PROBE_TIMEOUT_MS });
  if (result.aborted) return { kind: 'aborted' };
  if (result.spawnError) {
    const code = result.spawnError.code === 'ENOENT' ? 'YTDLP_NOT_FOUND' : 'PROBE_FAILED';
    return { kind: 'error', error: makeError(code, String(result.spawnError.message || result.spawnError)) };
  }
  if (result.timedOut) {
    return { kind: 'error', error: makeError('NETWORK', `Probe timed out after ${PROBE_TIMEOUT_MS} ms`, TIMEOUT_MESSAGE) };
  }
  const combined = `${result.stderr}\n${result.stdout}`.trim();
  const info = parseProbeJson(result.stdout);
  if (info !== null && typeof info === 'object') {
    if (Array.isArray(info)) {
      return { kind: 'error', error: makeError('PLAYLIST_UNSUPPORTED') };
    }
    if (isPlaylistInfo(info)) {
      return { kind: 'error', error: makeError('PLAYLIST_UNSUPPORTED') };
    }
    if (!hasVideoFormats(info)) {
      return { kind: 'error', error: makeError('NO_VIDEO') };
    }
    return { kind: 'ok', video: normalizeVideoInfo(info, url) };
  }
  if (isBotCheckText(combined)) return { kind: 'bot-check', detail: combined };
  if (result.code === 0) {
    return { kind: 'error', error: makeError('PROBE_FAILED', combined) };
  }
  return { kind: 'error', error: classifyYtdlpFailure(combined, { action: 'probe' }) };
}

async function handleProbe(id, rawUrl) {
  const runtime = resolveRuntime();
  const missing = missingToolError(runtime);
  if (missing) {
    send({ id, event: 'probe', ok: false, error: missing });
    return;
  }
  const url = normalizeRequestUrl(rawUrl);
  if (!url) {
    send({ id, event: 'probe', ok: false, error: makeError('INVALID_URL') });
    return;
  }
  let result = await probeAttempt(runtime.ytdlpPath, url);
  if (result.kind === 'bot-check') {
    await delay(BOT_CHECK_RETRY_DELAY_MS);
    if (shuttingDown) return;
    result = await probeAttempt(runtime.ytdlpPath, url);
  }
  if (shuttingDown || result.kind === 'aborted') return;
  if (result.kind === 'ok') {
    send({ id, event: 'probe', ok: true, video: result.video });
  } else if (result.kind === 'bot-check') {
    send({ id, event: 'probe', ok: false, error: makeError('SIGN_IN_REQUIRED', result.detail) });
  } else {
    const error = result.error || classifyYtdlpFailure('', { action: 'probe' });
    send({ id, event: 'probe', ok: false, error });
  }
}

async function downloadAttempt(id, runtime, url) {
  const args = buildDownloadArgs({
    ffmpegPath: runtime.ffmpegPath,
    downloadDir: runtime.downloadDir,
    url,
  });
  const progressState = {
    phase: 1,
    lastPhaseStatus: null,
    lastEmit: 0,
    anyProgress: false,
    markerPath: null,
  };

  const emitProgress = (progress, force) => {
    if (shuttingDown) return;
    const now = Date.now();
    if (!force && progressState.anyProgress && now - progressState.lastEmit < PROGRESS_THROTTLE_MS) {
      return;
    }
    progressState.anyProgress = true;
    progressState.lastEmit = now;
    sendProgress(id, {
      phase: progressState.phase,
      status: progress.status,
      downloaded: progress.downloaded,
      total: progress.total,
      percent: progress.percent,
      speed: progress.speed,
      eta: progress.eta,
    });
  };

  const handleLine = (line) => {
    if (!line) return;
    const progress = parseProgressLine(line);
    if (progress) {
      if (progress.status === 'downloading') {
        if (progressState.lastPhaseStatus === 'finished') {
          progressState.phase += 1;
          progressState.lastPhaseStatus = 'downloading';
          emitProgress(progress, true);
        } else {
          progressState.lastPhaseStatus = 'downloading';
          emitProgress(progress, false);
        }
      } else if (progress.status === 'finished') {
        if (progressState.lastPhaseStatus !== 'finished') {
          progressState.lastPhaseStatus = 'finished';
          emitProgress(progress, true);
        }
      }
      return;
    }
    const marker = parseFileMarker(line);
    if (marker) progressState.markerPath = marker;
  };

  const result = await new Promise((resolve) => {
    let child;
    let meta;
    let settled = false;
    let stderr = '';
    let stdoutRemainder = '';
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    try {
      child = spawnTracked(runtime.ytdlpPath, args, { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
      meta = childMeta.get(child);
    } catch (err) {
      finish({ spawnError: err, aborted: false, code: null, signal: null, stderr: '', state: progressState });
      return;
    }

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutRemainder += chunk;
      let match;
      while ((match = /\r\n|\n|\r/.exec(stdoutRemainder))) {
        const line = stdoutRemainder.slice(0, match.index);
        stdoutRemainder = stdoutRemainder.slice(match.index + match[0].length);
        handleLine(line);
      }
      if (stdoutRemainder.length > MAX_CAPTURE) {
        handleLine(stdoutRemainder);
        stdoutRemainder = '';
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (stderr.length < MAX_CAPTURE) stderr += chunk;
    });
    child.on('error', (err) => {
      finish({ spawnError: err, aborted: meta.aborted, code: null, signal: null, stderr, state: progressState });
    });
    child.on('close', (code, signal) => {
      if (stdoutRemainder) {
        handleLine(stdoutRemainder);
        stdoutRemainder = '';
      }
      finish({ spawnError: null, aborted: meta.aborted, code, signal, stderr, state: progressState });
    });
  });

  if (result.aborted || shuttingDown) return { kind: 'aborted' };
  if (result.spawnError) {
    const code = result.spawnError.code === 'ENOENT' ? 'YTDLP_NOT_FOUND' : 'DOWNLOAD_FAILED';
    return { kind: 'error', error: makeError(code, String(result.spawnError.message || result.spawnError)) };
  }

  if (result.code === 0) {
    if (!progressState.markerPath) {
      return { kind: 'error', error: makeError('DOWNLOAD_FAILED', result.stderr, MISSING_FILE_MESSAGE) };
    }
    const rawMarker = progressState.markerPath;
    const filePath = path.isAbsolute(rawMarker)
      ? path.resolve(rawMarker)
      : path.resolve(runtime.downloadDir, rawMarker);
    let stat = null;
    try {
      stat = await fs.promises.stat(filePath);
    } catch {
      stat = null;
    }
    if (!stat || !stat.isFile()) {
      return {
        kind: 'error',
        error: makeError('DOWNLOAD_FAILED', `Missing output file: ${filePath}`, MISSING_FILE_MESSAGE),
      };
    }
    let realDownloadDir = path.resolve(runtime.downloadDir);
    let realFile = null;
    try {
      realDownloadDir = await fs.promises.realpath(runtime.downloadDir);
    } catch {
      // keep the resolved configured path
    }
    try {
      realFile = await fs.promises.realpath(filePath);
    } catch {
      realFile = null;
    }
    if (!realFile) {
      return {
        kind: 'error',
        error: makeError('DOWNLOAD_FAILED', `Missing output file: ${filePath}`, MISSING_FILE_MESSAGE),
      };
    }
    const relative = path.relative(realDownloadDir, realFile);
    if (
      !relative ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      return {
        kind: 'error',
        error: makeError(
          'DOWNLOAD_FAILED',
          `Output file is outside the download folder: ${realFile}`,
          OUTSIDE_FOLDER_MESSAGE,
        ),
      };
    }
    return {
      kind: 'ok',
      filePath,
      fileName: path.basename(filePath),
      displayPath: displayPathFor(filePath),
      fileSize: stat.size,
      phase: progressState.phase,
      anyProgress: progressState.anyProgress,
    };
  }

  if (isBotCheckText(result.stderr) && !progressState.anyProgress) {
    return {
      kind: 'bot-check',
      phase: progressState.phase,
      detail: result.stderr,
      anyProgress: false,
    };
  }
  return { kind: 'error', error: classifyYtdlpFailure(result.stderr, { action: 'download' }) };
}

async function handleDownload(id, rawUrl) {
  const runtime = resolveRuntime();
  const missing = missingToolError(runtime);
  if (missing) {
    send({ id, event: 'done', ok: false, error: missing });
    return;
  }
  const url = normalizeRequestUrl(rawUrl);
  if (!url) {
    send({ id, event: 'done', ok: false, error: makeError('INVALID_URL') });
    return;
  }
  try {
    await fs.promises.mkdir(runtime.downloadDir, { recursive: true });
  } catch (err) {
    send({
      id,
      event: 'done',
      ok: false,
      error: makeError(
        'DOWNLOAD_FAILED',
        String(err?.message || err),
        `Couldn't create the download folder ${runtime.downloadDir}.`,
      ),
    });
    return;
  }

  let result = await downloadAttempt(id, runtime, url);
  if (result.kind === 'bot-check' && !result.anyProgress) {
    await delay(BOT_CHECK_RETRY_DELAY_MS);
    if (shuttingDown) return;
    result = await downloadAttempt(id, runtime, url);
  }
  if (shuttingDown || result.kind === 'aborted') return;
  if (result.kind === 'ok') {
    sendProgress(id, {
      phase: result.phase,
      status: 'finished',
      downloaded: result.fileSize,
      total: result.fileSize,
      percent: 100,
      speed: null,
      eta: null,
    });
    send({
      id,
      event: 'done',
      ok: true,
      filePath: result.filePath,
      fileName: result.fileName,
      displayPath: result.displayPath,
      fileSize: result.fileSize,
    });
  } else if (result.kind === 'bot-check') {
    send({ id, event: 'done', ok: false, error: makeError('SIGN_IN_REQUIRED', result.detail) });
  } else {
    send({ id, event: 'done', ok: false, error: result.error || makeError('DOWNLOAD_FAILED') });
  }
}

async function handleStatus(id) {
  const runtime = resolveRuntime();
  const killChild = (child, signal = 'SIGKILL') => killTrackedChild(child, signal);
  const [ytdlpVersion, ffmpegVersion] = await Promise.all([
    runtime.ytdlpPath
      ? getToolVersion('ytdlp', runtime.ytdlpPath, {
          env: process.env,
          timeoutMs: 6000,
          spawnChild: spawnTracked,
          killChild,
          signal: shutdownController.signal,
        })
      : null,
    runtime.ffmpegPath
      ? getToolVersion('ffmpeg', runtime.ffmpegPath, {
          env: process.env,
          timeoutMs: 6000,
          spawnChild: spawnTracked,
          killChild,
          signal: shutdownController.signal,
        })
      : null,
  ]);
  if (shuttingDown) return;
  send({
    id,
    event: 'status',
    ok: true,
    status: {
      hostVersion: HOST_VERSION,
      node: process.version,
      platform: process.platform,
      ytdlp: {
        found: Boolean(runtime.ytdlpPath),
        path: runtime.ytdlpPath || null,
        version: ytdlpVersion || null,
      },
      ffmpeg: {
        found: Boolean(runtime.ffmpegPath),
        path: runtime.ffmpegPath || null,
        version: ffmpegVersion || null,
      },
      downloadDir: runtime.downloadDir,
    },
  });
}

async function handleMessage(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    send({ id: null, event: 'error', ok: false, error: makeError('BAD_REQUEST') });
    return;
  }
  const id = normalizeRequestId(message.id);
  if (id === null && message.id !== undefined && message.id !== null) {
    const detail =
      typeof message.id === 'string'
        ? `Request id is too long (${message.id.length} chars, limit ${MAX_REQUEST_ID_LENGTH})`
        : 'Request id must be a string or a finite number';
    send({ id: null, event: 'error', ok: false, error: makeError('BAD_REQUEST', detail) });
    return;
  }
  switch (message.action) {
    case 'status':
      await handleStatus(id);
      break;
    case 'probe':
      await handleProbe(id, message.url);
      break;
    case 'download':
      await handleDownload(id, message.url);
      break;
    default:
      send({
        id,
        event: 'error',
        ok: false,
        error: makeError(
          'UNKNOWN_ACTION',
          message.action === undefined ? 'Missing action' : `Unknown action: ${String(message.action)}`,
        ),
      });
  }
}

const decoder = new MessageDecoder({
  onMessage: (message) => {
    runRequestSafely(message, handleMessage, { send, logError });
  },
  onError: (err, raw) => {
    logError(`invalid message: ${err?.message || err}`);
    send({
      id: null,
      event: 'error',
      ok: false,
      error: makeError('BAD_REQUEST', raw ? `Invalid JSON: ${String(raw).slice(0, 200)}` : String(err?.message || err)),
    });
  },
});

process.stdin.on('data', (chunk) => decoder.push(chunk));
process.stdin.on('end', () => shutdown(0));
process.stdin.on('close', () => shutdown(0));
process.stdin.on('error', () => shutdown(0));
process.stdout.on('error', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));
process.on('SIGHUP', () => shutdown(0));
process.on('uncaughtException', (err) => {
  logError(`fatal: ${err?.stack || err}`);
  shutdown(1);
});
process.on('unhandledRejection', (err) => {
  logError(`unhandled rejection: ${err?.stack || err}`);
});
process.stdin.resume();
