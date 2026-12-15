import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  encodeMessage,
  createMessageWriter,
  MessageDecoder,
  MAX_OUTBOUND_MESSAGE_BYTES,
  MAX_INBOUND_MESSAGE_BYTES,
} from '../../host/lib/protocol.mjs';
import {
  discoverTool,
  defaultConfigDir,
  resolveConfigPath,
  loadConfig,
  resolveDownloadDir,
  defaultDownloadDir,
  getToolVersion,
  killProcessGroupOrChild,
  searchPath,
  taskkillArgs,
} from '../../host/lib/config.mjs';
import {
  buildProbeArgs,
  buildDownloadArgs,
  parseProgressLine,
  parseFileMarker,
  normalizeVideoInfo,
  isPlaylistInfo,
  normalizeRequestUrl,
  PROGRESS_TEMPLATE,
  OUTPUT_TEMPLATE,
  FORMAT_SELECTOR,
  MAX_TITLE_LENGTH,
  MAX_UPLOADER_LENGTH,
  MAX_SITE_LENGTH,
} from '../../host/lib/ytdlp.mjs';
import {
  ERROR_MESSAGES,
  MAX_ERROR_MESSAGE_LENGTH,
  MAX_ERROR_DETAIL_LENGTH,
  classifyYtdlpFailure,
  isBotCheckText,
  makeError,
} from '../../host/lib/errors.mjs';
import {
  runRequestSafely,
  handlerFailureResponse,
  normalizeRequestId,
  MAX_REQUEST_ID_LENGTH,
} from '../../host/lib/handler.mjs';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(testDir, '..', '..');
const hostPath = path.join(projectRoot, 'host', 'native_host.mjs');
const fakeYtdlp = path.join(projectRoot, 'tests', 'fixtures', 'fake-ytdlp.mjs');
const fakeFfmpeg = path.join(projectRoot, 'tests', 'fixtures', 'fake-ffmpeg.mjs');
const ENDIAN = os.endianness() === 'BE' ? 'BE' : 'LE';

const YOUTUBE_URL = 'https://www.youtube.com/watch?v=jNQXAC9IVRw';
const SAMPLE_VIDEO_JSON = {
  _type: 'video',
  id: 'jNQXAC9IVRw',
  title: 'Me at the zoo',
  uploader: 'jawed',
  duration: 18,
  thumbnail: 'https://i.ytimg.com/vi/jNQXAC9IVRw/hqdefault.jpg',
  extractor_key: 'Youtube',
  extractor: 'youtube',
  webpage_url: YOUTUBE_URL,
  formats: [{ format_id: '18', ext: 'mp4', vcodec: 'avc1', acodec: 'mp4a' }],
  is_live: false,
};

function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function writeExecutable(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
}

function makeCommandWrapper(filePath, fixturePath) {
  writeExecutable(filePath, `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(fixturePath)} "$@"\n`);
  return filePath;
}

function writeGrandchildYtdlp(root) {
  const scriptPath = path.join(root, 'grandchild-ytdlp.mjs');
  const wrapperPath = path.join(root, 'bin', 'grandchild-yt-dlp');
  const source = [
    "import fs from 'node:fs';",
    "import { spawn } from 'node:child_process';",
    'const argv = process.argv.slice(2);',
    'const pidFile = process.env.FAKE_YTDLP_PID_FILE;',
    'const grandchildPidFile = process.env.FAKE_GRANDCHILD_PID_FILE;',
    'function writePid(file, pid) { if (file) fs.writeFileSync(file, String(pid)); }',
    "if (process.env.FAKE_IGNORE_SIGTERM === '1') process.on('SIGTERM', () => {});",
    'function spawnGrandchild() {',
    "  const code = process.env.FAKE_GRANDCHILD_IGNORE_SIGTERM === '1'",
    '    ? "process.on(\'SIGTERM\', () => {}); setInterval(() => {}, 1000);"',
    "    : 'setInterval(() => {}, 1000);';",
    "  const child = spawn(process.execPath, ['-e', code], { stdio: 'ignore', env: process.env });",
    '  writePid(grandchildPidFile, child.pid);',
    '}',
    "if (argv.includes('--version') || argv.includes('--progress-template') || argv.includes('--print')) {",
    '  writePid(pidFile, process.pid);',
    '  spawnGrandchild();',
    "  if (argv.includes('--progress-template') || argv.includes('--print')) {",
    "    process.stdout.write('__YTDLP_PROGRESS__ downloading 10 100 NA 5 10\\n');",
    '  }',
    '  setInterval(() => {}, 1000);',
    '} else {',
    "  console.log('2026.08.19');",
    '  process.exit(0);',
    '}',
  ].join('\n');
  writeExecutable(scriptPath, source);
  return makeCommandWrapper(wrapperPath, scriptPath);
}

function readPidFile(filePath) {
  try {
    const value = Number(fs.readFileSync(filePath, 'utf8').trim());
    return Number.isInteger(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

function cleanupPids(pids) {
  for (const pid of pids) {
    if (!pid) continue;
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
}

async function waitForPidFile(filePath, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const pid = readPidFile(filePath);
    if (pid) return pid;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for pid file ${filePath}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function setupTestDir(t, scenario = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-host-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const home = path.join(root, 'home');
  const bin = path.join(root, 'bin');
  const downloads = path.join(root, 'downloads');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });

  const scenarioPath = path.join(root, 'scenario.json');
  const statePath = path.join(root, 'state.json');
  const argsLog = path.join(root, 'args.log');
  const pidFile = path.join(root, 'child.pid');

  const writeScenario = (value) => {
    fs.writeFileSync(scenarioPath, JSON.stringify(value, null, 2), 'utf8');
  };
  writeScenario(scenario);

  const ytdlpWrapper = makeCommandWrapper(path.join(bin, 'yt-dlp'), fakeYtdlp);
  const ffmpegWrapper = makeCommandWrapper(path.join(bin, 'ffmpeg'), fakeFfmpeg);

  const baseEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    YTDLP_DOWNLOADER_CONFIG: path.join(root, 'no-such-config.json'),
    PATH: bin,
    YTDLP_BIN: ytdlpWrapper,
    FFMPEG_BIN: ffmpegWrapper,
    YTDLP_DOWNLOAD_DIR: downloads,
    YTDLP_DOWNLOADER_NIX_STORE: path.join(root, 'empty-nix-store'),
    FAKE_YTDLP_SCENARIO: scenarioPath,
    FAKE_YTDLP_STATE_FILE: statePath,
    FAKE_YTDLP_ARGS_LOG: argsLog,
    FAKE_DOWNLOAD_DIR: downloads,
    FAKE_YTDLP_PID_FILE: pidFile,
  };
  delete baseEnv.XDG_DOWNLOAD_DIR;

  return {
    root,
    home,
    bin,
    downloads,
    scenarioPath,
    statePath,
    argsLog,
    pidFile,
    ytdlpWrapper,
    ffmpegWrapper,
    baseEnv,
    writeScenario,
  };
}

function withEnv(baseEnv, overrides = {}, omit = []) {
  const env = { ...baseEnv, ...overrides };
  for (const key of omit) delete env[key];
  return env;
}

function readArgs(logPath) {
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

class HostHarness {
  constructor(env) {
    this.child = spawn(process.execPath, [hostPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
    });
    this.events = [];
    this.waiters = [];
    this.decodeErrors = [];
    this.stderr = '';
    this.rawStdoutLength = 0;
    this.exited = false;
    this.exitInfo = null;
    this.exitPromise = new Promise((resolve) => {
      this.child.once('exit', (code, signal) => {
        this.exited = true;
        this.exitInfo = { code, signal };
        resolve(this.exitInfo);
        for (const waiter of [...this.waiters]) {
          waiter.reject(new Error(`Host exited before ${waiter.label}. stderr=${this.stderr}`));
        }
        this.waiters = [];
      });
    });
    this.child.once('error', (err) => {
      this.spawnError = err;
    });
    this.decoder = new MessageDecoder({
      onMessage: (message) => this.#onEvent(message),
      onError: (err) => {
        this.decodeErrors.push(err);
      },
    });
    this.child.stdout.on('data', (chunk) => {
      this.rawStdoutLength += chunk.length;
      this.decoder.push(chunk);
    });
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk) => {
      this.stderr += chunk;
    });
    this.child.stdin.on('error', () => {});
  }

  #onEvent(message) {
    this.events.push(message);
    for (const waiter of [...this.waiters]) {
      if (waiter.predicate(message)) {
        waiter.resolve(message);
      }
    }
  }

  send(message) {
    this.child.stdin.write(encodeMessage(message));
  }

  sendRaw(buffer) {
    this.child.stdin.write(buffer);
  }

  waitFor(predicate, timeoutMs = 10_000, label = 'event') {
    const existing = this.events.find(predicate);
    if (existing) return Promise.resolve(existing);
    if (this.exited) {
      return Promise.reject(
        new Error(`Host exited before ${label}. events=${JSON.stringify(this.events)} stderr=${this.stderr}`),
      );
    }
    return new Promise((resolve, reject) => {
      const remove = () => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        clearTimeout(timer);
      };
      const waiter = {
        predicate,
        label,
        resolve: (message) => {
          remove();
          resolve(message);
        },
        reject: (err) => {
          remove();
          reject(err);
        },
      };
      const timer = setTimeout(() => {
        remove();
        reject(
          new Error(
            `Timed out waiting for ${label}. events=${JSON.stringify(this.events)} stderr=${this.stderr}`,
          ),
        );
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  closeStdin() {
    this.child.stdin.end();
  }

  async waitExit(timeoutMs = 8000) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Host did not exit within ${timeoutMs}ms. stderr=${this.stderr}`)),
        timeoutMs,
      );
    });
    try {
      return await Promise.race([this.exitPromise, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async stop() {
    if (!this.exited) {
      try {
        this.child.kill('SIGKILL');
      } catch {
        // ignore
      }
      await this.exitPromise.catch(() => {});
    }
  }
}

async function waitForPidGone(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err && err.code === 'ESRCH') return;
    }
    if (Date.now() > deadline) throw new Error(`Process ${pid} is still alive`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

// ---------------------------------------------------------------------------
// Protocol framing
// ---------------------------------------------------------------------------

test('protocol: frames split headers, byte-at-a-time chunks and multiple messages per chunk', () => {
  const first = { id: '1', action: 'probe', url: 'https://example.com/é' };
  const second = { id: '2', action: 'status' };
  const frameOne = encodeMessage(first);
  const frameTwo = encodeMessage(second);

  const expectedLength = Buffer.byteLength(JSON.stringify(first), 'utf8');
  const prefix =
    ENDIAN === 'BE' ? frameOne.readUInt32BE(0) : frameOne.readUInt32LE(0);
  assert.equal(prefix, expectedLength);
  assert.equal(frameOne.subarray(4).toString('utf8'), JSON.stringify(first));

  const received = [];
  const errors = [];
  const decoder = new MessageDecoder({
    onMessage: (message) => received.push(message),
    onError: (err) => errors.push(err),
  });

  // Byte-at-a-time delivery across the 4-byte length header and body.
  for (let index = 0; index < frameOne.length; index += 1) {
    decoder.push(frameOne.subarray(index, index + 1));
  }
  assert.deepEqual(received, [first]);

  // Two messages in one chunk.
  decoder.push(Buffer.concat([frameTwo, encodeMessage({ id: '3', action: 'download', url: YOUTUBE_URL })]));
  assert.deepEqual(received, [first, second, { id: '3', action: 'download', url: YOUTUBE_URL }]);
  assert.deepEqual(errors, []);

  // Split header: 2 bytes, then remainder plus another message.
  const splitReceived = [];
  const splitDecoder = new MessageDecoder({ onMessage: (message) => splitReceived.push(message) });
  splitDecoder.push(frameTwo.subarray(0, 2));
  assert.deepEqual(splitReceived, []);
  splitDecoder.push(Buffer.concat([frameTwo.subarray(2), frameOne]));
  assert.deepEqual(splitReceived, [second, first]);
});

test('protocol: invalid JSON frame reports an error and decoding continues', () => {
  const bad = Buffer.from('{not json', 'utf8');
  const badFrame = Buffer.alloc(4 + bad.length);
  if (ENDIAN === 'BE') badFrame.writeUInt32BE(bad.length, 0);
  else badFrame.writeUInt32LE(bad.length, 0);
  bad.copy(badFrame, 4);

  const received = [];
  const errors = [];
  const decoder = new MessageDecoder({
    onMessage: (message) => received.push(message),
    onError: (err) => errors.push(err),
  });
  decoder.push(Buffer.concat([badFrame, encodeMessage({ id: 'ok', action: 'status' })]));
  assert.equal(errors.length, 1);
  assert.deepEqual(received, [{ id: 'ok', action: 'status' }]);
});

test('protocol: outbound messages are capped at 1 MiB while inbound decoding stays larger', () => {
  assert.equal(MAX_OUTBOUND_MESSAGE_BYTES, 1024 * 1024);
  assert.ok(MAX_INBOUND_MESSAGE_BYTES > MAX_OUTBOUND_MESSAGE_BYTES);

  assert.doesNotThrow(() => encodeMessage({ id: 'small', data: 'a'.repeat(1000) }));
  assert.throws(
    () => encodeMessage({ id: 'big', data: 'a'.repeat(MAX_OUTBOUND_MESSAGE_BYTES) }),
    /too large/i,
  );

  const writes = [];
  const writer = createMessageWriter({ write: (frame) => writes.push(frame) });
  assert.throws(
    () => writer.write({ id: 'big', data: 'a'.repeat(MAX_OUTBOUND_MESSAGE_BYTES) }),
    /too large/i,
  );
  assert.equal(writes.length, 0);
  writer.write({ id: 'ok', data: 'x' });
  assert.equal(writes.length, 1);

  const body = Buffer.from(
    JSON.stringify({ id: 'in', action: 'status', pad: 'a'.repeat(MAX_OUTBOUND_MESSAGE_BYTES + 1024) }),
    'utf8',
  );
  const header = Buffer.alloc(4);
  if (ENDIAN === 'BE') header.writeUInt32BE(body.length, 0);
  else header.writeUInt32LE(body.length, 0);
  const received = [];
  const decoder = new MessageDecoder({ onMessage: (message) => received.push(message) });
  decoder.push(Buffer.concat([header, body]));
  assert.equal(received.length, 1);
  assert.equal(received[0].id, 'in');
});

// ---------------------------------------------------------------------------
// Pure helper tests
// ---------------------------------------------------------------------------

test('ytdlp helpers: exact argument builders', () => {
  assert.deepEqual(buildProbeArgs(YOUTUBE_URL), [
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
    YOUTUBE_URL,
  ]);

  assert.deepEqual(
    buildDownloadArgs({
      ffmpegPath: '/usr/bin/ffmpeg',
      downloadDir: '/tmp/downloads',
      url: YOUTUBE_URL,
    }),
    [
      '--ffmpeg-location',
      '/usr/bin/ffmpeg',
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
      '/tmp/downloads',
      '--newline',
      '--progress',
      '--progress-template',
      PROGRESS_TEMPLATE,
      '--print',
      'after_move:__YTDLP_FILE__:%(filepath)s',
      '--no-simulate',
      '--',
      YOUTUBE_URL,
    ],
  );
  assert.equal(
    PROGRESS_TEMPLATE,
    'download:__YTDLP_PROGRESS__ %(progress.status)s %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s %(progress.speed)s %(progress.eta)s',
  );
});

test('ytdlp helpers: progress parsing and file markers', () => {
  assert.deepEqual(parseProgressLine('__YTDLP_PROGRESS__ downloading 1000 4000 NA 500.5 2.1'), {
    status: 'downloading',
    downloaded: 1000,
    total: 4000,
    percent: 25,
    speed: 500.5,
    eta: 2,
  });
  assert.deepEqual(parseProgressLine('__YTDLP_PROGRESS__ downloading 100 NA NA NA NA'), {
    status: 'downloading',
    downloaded: 100,
    total: null,
    percent: null,
    speed: null,
    eta: null,
  });
  assert.deepEqual(parseProgressLine('__YTDLP_PROGRESS__ downloading 250 NA 1000 125 8'), {
    status: 'downloading',
    downloaded: 250,
    total: 1000,
    percent: 25,
    speed: 125,
    eta: 8,
  });
  assert.deepEqual(parseProgressLine('__YTDLP_PROGRESS__ finished 4000 4000 NA NA NA'), {
    status: 'finished',
    downloaded: 4000,
    total: 4000,
    percent: 100,
    speed: null,
    eta: null,
  });
  assert.equal(parseProgressLine('random line'), null);
  assert.equal(parseProgressLine('__YTDLP_PROGRESS__ error 1 2 3 4 5'), null);

  assert.equal(parseFileMarker('__YTDLP_FILE__:/tmp/a [b].mp4'), '/tmp/a [b].mp4');
  assert.equal(parseFileMarker('[download] 100% done'), null);
});

test('ytdlp helpers: URL normalization and video mapping', () => {
  assert.equal(normalizeRequestUrl(' https://example.com/watch?v=1 '), 'https://example.com/watch?v=1');
  assert.equal(normalizeRequestUrl('ftp://example.com/file'), null);
  assert.equal(normalizeRequestUrl('not a url'), null);
  assert.equal(normalizeRequestUrl(''), null);

  const youtube = normalizeVideoInfo(SAMPLE_VIDEO_JSON, YOUTUBE_URL);
  assert.deepEqual(youtube, {
    url: YOUTUBE_URL,
    title: 'Me at the zoo',
    uploader: 'jawed',
    duration: 18,
    thumbnail: 'https://i.ytimg.com/vi/jNQXAC9IVRw/hqdefault.jpg',
    site: 'YouTube',
    isLive: false,
  });

  const vimeo = normalizeVideoInfo(
    {
      title: 'Clip',
      channel: 'Maker',
      duration: 18.6,
      thumbnail: 'http://insecure.example/thumb.jpg',
      thumbnails: [
        { url: 'http://insecure.example/a.jpg' },
        { url: 'https://secure.example/b.jpg' },
      ],
      extractor_key: 'Vimeo',
      formats: [{}],
    },
    'https://vimeo.com/123',
  );
  assert.equal(vimeo.duration, 19);
  assert.equal(vimeo.thumbnail, 'https://secure.example/b.jpg');
  assert.equal(vimeo.uploader, 'Maker');
  assert.equal(vimeo.site, 'Vimeo');

  const x = normalizeVideoInfo(
    {
      title: 'Post',
      extractor_key: 'Twitter',
      attachments: [],
      formats: [{}],
      live_status: 'is_live',
    },
    'https://x.com/someone/status/1',
  );
  assert.equal(x.site, 'X');
  assert.equal(x.isLive, true);
  assert.equal(x.uploader, '');
  assert.equal(x.thumbnail, null);

  const generic = normalizeVideoInfo(
    { title: 'Other', extractor_key: 'Generic', formats: [{}] },
    'https://media.example.org/v/1',
  );
  assert.equal(generic.site, 'media.example.org');
});

test('ytdlp helpers: isLive is true only for actual live streams', () => {
  const base = { title: 'Stream', extractor_key: 'Youtube', formats: [{}] };
  assert.equal(normalizeVideoInfo({ ...base, is_live: true }, YOUTUBE_URL).isLive, true);
  assert.equal(normalizeVideoInfo({ ...base, live_status: 'is_live' }, YOUTUBE_URL).isLive, true);
  assert.equal(
    normalizeVideoInfo({ ...base, is_live: false, live_status: 'is_live' }, YOUTUBE_URL).isLive,
    true,
  );
  assert.equal(
    normalizeVideoInfo({ ...base, is_live: false, live_status: 'is_upcoming' }, YOUTUBE_URL).isLive,
    false,
  );
  assert.equal(
    normalizeVideoInfo({ ...base, is_live: false, live_status: 'was_live' }, YOUTUBE_URL).isLive,
    false,
  );
  assert.equal(normalizeVideoInfo({ ...base, is_live: false }, YOUTUBE_URL).isLive, false);
  // A non-empty live_status is authoritative even when is_live contradicts it.
  assert.equal(
    normalizeVideoInfo({ ...base, is_live: true, live_status: 'was_live' }, YOUTUBE_URL).isLive,
    false,
  );
  assert.equal(
    normalizeVideoInfo({ ...base, is_live: true, live_status: 'is_upcoming' }, YOUTUBE_URL).isLive,
    false,
  );
  assert.equal(
    normalizeVideoInfo({ ...base, is_live: true, live_status: 'is_live' }, YOUTUBE_URL).isLive,
    true,
  );
  // Absent or empty live_status falls back to is_live.
  assert.equal(normalizeVideoInfo({ ...base, is_live: true, live_status: '' }, YOUTUBE_URL).isLive, true);
  assert.equal(normalizeVideoInfo({ ...base, is_live: true, live_status: null }, YOUTUBE_URL).isLive, true);
});

test('metadata bounds: pathological video fields and stderr stay under the outbound limit', () => {
  const huge = 2 * 1024 * 1024;
  const video = normalizeVideoInfo(
    {
      title: 'T'.repeat(huge),
      uploader: 'U'.repeat(huge),
      thumbnail: `https://example.com/${'a'.repeat(huge)}`,
      extractor_key: 'Generic',
      formats: [{}],
    },
    `https://${'a.'.repeat(400)}com`,
  );
  assert.ok(video.title.length <= MAX_TITLE_LENGTH);
  assert.ok(video.uploader.length <= MAX_UPLOADER_LENGTH);
  assert.ok(video.site.length <= MAX_SITE_LENGTH);
  assert.equal(video.thumbnail, null);
  assert.ok(
    Buffer.byteLength(JSON.stringify({ id: 'p', event: 'probe', ok: true, video }), 'utf8') <
      MAX_OUTBOUND_MESSAGE_BYTES,
  );

  const error = makeError('PROBE_FAILED', 'E'.repeat(huge), 'M'.repeat(huge));
  assert.ok(error.message.length <= MAX_ERROR_MESSAGE_LENGTH);
  assert.ok(error.detail.length <= MAX_ERROR_DETAIL_LENGTH);
  assert.ok(
    Buffer.byteLength(JSON.stringify({ id: 'p', event: 'probe', ok: false, error }), 'utf8') <
      MAX_OUTBOUND_MESSAGE_BYTES,
  );
});

test('ytdlp helpers: playlist detection', () => {
  assert.equal(isPlaylistInfo({ _type: 'playlist', entries: [SAMPLE_VIDEO_JSON] }), true);
  assert.equal(isPlaylistInfo({ _type: 'video', entries: [{ title: 'no formats' }] }), true);
  assert.equal(isPlaylistInfo({ _type: 'video', entries: [{ formats: [{}] }] }), true);
  assert.equal(isPlaylistInfo(SAMPLE_VIDEO_JSON), false);
  assert.equal(isPlaylistInfo({ _type: 'playlist' }), true);
});

test('errors: bot-check detection and failure classification', () => {
  assert.equal(isBotCheckText("ERROR: Sign in to confirm you're not a bot"), true);
  assert.equal(isBotCheckText('Something else failed'), false);

  assert.equal(classifyYtdlpFailure('ERROR: Sign in to confirm your age', { action: 'probe' }).code, 'UNAVAILABLE');
  assert.equal(classifyYtdlpFailure('ERROR: Sign in to confirm your age', { action: 'probe' }).message,
    "This video is age-restricted and can't be downloaded without signing in.");
  assert.equal(classifyYtdlpFailure('ERROR: Private video', { action: 'probe' }).code, 'UNAVAILABLE');
  assert.equal(classifyYtdlpFailure('ERROR: members-only video', { action: 'probe' }).message,
    "This video is members-only and can't be downloaded.");
  assert.equal(classifyYtdlpFailure('ERROR: Video has been removed by the uploader', { action: 'probe' }).message,
    'This video is no longer available.');
  assert.equal(classifyYtdlpFailure('ERROR: Video unavailable', { action: 'probe' }).code, 'UNAVAILABLE');
  assert.equal(classifyYtdlpFailure("ERROR: Sign in to confirm you're not a bot", { action: 'probe' }).code, 'SIGN_IN_REQUIRED');
  assert.equal(classifyYtdlpFailure('ERROR: Unable to download webpage: getaddrinfo ENOTFOUND youtube.com', { action: 'probe' }).code, 'NETWORK');
  assert.equal(classifyYtdlpFailure('ERROR: Unsupported URL: https://example.com', { action: 'probe' }).code, 'NO_VIDEO');
  assert.equal(classifyYtdlpFailure('ERROR: weird failure', { action: 'probe' }).code, 'PROBE_FAILED');
  assert.equal(classifyYtdlpFailure('ERROR: weird failure', { action: 'download' }).code, 'DOWNLOAD_FAILED');
  assert.equal(ERROR_MESSAGES.NO_VIDEO, 'No downloadable video found at this link.');
  assert.equal(ERROR_MESSAGES.PLAYLIST_UNSUPPORTED, "Playlists aren't supported. Open the video you want, then try again.");

  const err = makeError('PROBE_FAILED', '\u001b[31mline one\u001b[0m\r\n\r\nline two');
  assert.equal(err.code, 'PROBE_FAILED');
  assert.equal(err.detail, 'line one\n\nline two');
});

test('handler failures: a rejected request sends a matching failure response', async () => {
  const sent = [];
  const logs = [];
  const handler = async () => {
    throw new Error('boom');
  };
  const options = { send: (message) => sent.push(message), logError: (line) => logs.push(line) };

  await runRequestSafely({ id: 'p', action: 'probe', url: YOUTUBE_URL }, handler, options);
  await runRequestSafely({ id: 'd', action: 'download', url: YOUTUBE_URL }, handler, options);
  await runRequestSafely({ id: 's', action: 'status' }, handler, options);
  await runRequestSafely({ id: 'z', action: 'weird' }, handler, options);

  assert.equal(sent[0].id, 'p');
  assert.equal(sent[0].event, 'probe');
  assert.equal(sent[0].ok, false);
  assert.equal(sent[0].error.code, 'PROBE_FAILED');
  assert.match(sent[0].error.detail, /boom/);

  assert.equal(sent[1].id, 'd');
  assert.equal(sent[1].event, 'done');
  assert.equal(sent[1].ok, false);
  assert.equal(sent[1].error.code, 'DOWNLOAD_FAILED');

  assert.equal(sent[2].id, 's');
  assert.equal(sent[2].event, 'error');
  assert.equal(sent[2].ok, false);
  assert.equal(sent[2].error.code, 'BAD_REQUEST');

  assert.equal(sent[3].id, 'z');
  assert.equal(sent[3].event, 'error');
  assert.equal(sent[3].error.code, 'BAD_REQUEST');
  assert.equal(logs.length, 4);
  for (const line of logs) assert.match(line, /request failed/);

  // Direct mapper covers non-object requests too.
  const fallback = handlerFailureResponse(null, new Error('nope'));
  assert.equal(fallback.id, null);
  assert.equal(fallback.event, 'error');
  assert.equal(fallback.error.code, 'BAD_REQUEST');
});

test('handler failures: an oversized request id is bounded in the failure reply', async () => {
  const hugeId = 'x'.repeat(2 * 1024 * 1024);
  assert.equal(normalizeRequestId('req-12'), 'req-12');
  assert.equal(normalizeRequestId(42), 42);
  assert.equal(normalizeRequestId(0), 0);
  assert.equal(normalizeRequestId('x'.repeat(MAX_REQUEST_ID_LENGTH)), 'x'.repeat(MAX_REQUEST_ID_LENGTH));
  assert.equal(normalizeRequestId('x'.repeat(MAX_REQUEST_ID_LENGTH + 1)), null);
  assert.equal(normalizeRequestId(null), null);
  assert.equal(normalizeRequestId(undefined), null);
  assert.equal(normalizeRequestId(true), null);
  assert.equal(normalizeRequestId({}), null);
  assert.equal(normalizeRequestId(Number.NaN), null);
  assert.equal(normalizeRequestId(Number.POSITIVE_INFINITY), null);

  const direct = handlerFailureResponse({ id: hugeId, action: 'probe' }, new Error('boom'));
  assert.equal(direct.id, null);
  assert.equal(direct.ok, false);
  assert.equal(direct.event, 'probe');
  assert.equal(direct.error.code, 'PROBE_FAILED');
  assert.ok(Buffer.byteLength(JSON.stringify(direct), 'utf8') < 64 * 1024);

  const sent = [];
  const handler = async () => {
    throw new Error('boom');
  };
  await runRequestSafely(
    { id: hugeId, action: 'download', url: YOUTUBE_URL },
    handler,
    { send: (message) => sent.push(message), logError: () => {} },
  );
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, null);
  assert.equal(sent[0].event, 'done');
  assert.equal(sent[0].error.code, 'DOWNLOAD_FAILED');
  assert.ok(Buffer.byteLength(encodeMessage(sent[0])) < 64 * 1024);
});

test('config: killProcessGroupOrChild falls back to a direct child kill on ESRCH', () => {
  const esrch = Object.assign(new Error('no such process group'), { code: 'ESRCH' });

  // Group kill raises ESRCH: fall through and kill the direct child anyway.
  const fallbackCalls = [];
  const viaChild = killProcessGroupOrChild(
    { kill: (signal) => fallbackCalls.push(['child', signal]) },
    {
      pgid: 424242,
      signal: 'SIGTERM',
      isPosix: true,
      killGroup: (pgid, signal) => {
        fallbackCalls.push(['group', pgid, signal]);
        throw esrch;
      },
    },
  );
  assert.equal(viaChild, 'child');
  assert.deepEqual(fallbackCalls, [['group', 424242, 'SIGTERM'], ['child', 'SIGTERM']]);

  // Group kill succeeds: the direct child is not touched again.
  const groupCalls = [];
  const viaGroup = killProcessGroupOrChild(
    { kill: (signal) => groupCalls.push(['child', signal]) },
    {
      pgid: 55,
      signal: 'SIGKILL',
      isPosix: true,
      killGroup: (pgid, signal) => groupCalls.push(['group', pgid, signal]),
    },
  );
  assert.equal(viaGroup, 'group');
  assert.deepEqual(groupCalls, [['group', 55, 'SIGKILL']]);

  // Both kills fail: report 'none' instead of throwing.
  const viaNone = killProcessGroupOrChild(
    { kill: () => { throw esrch; } },
    { pgid: 9, signal: 'SIGKILL', isPosix: true, killGroup: () => { throw esrch; } },
  );
  assert.equal(viaNone, 'none');

  // No group id (or non-POSIX): direct child kill only.
  const directCalls = [];
  const noPgid = killProcessGroupOrChild(
    { kill: (signal) => directCalls.push(['child', signal]) },
    {
      pgid: null,
      signal: 'SIGKILL',
      isPosix: true,
      killGroup: () => { throw new Error('group kill should not run without a pgid'); },
    },
  );
  assert.equal(noPgid, 'child');
  const nonPosix = killProcessGroupOrChild(
    { kill: (signal) => directCalls.push(['win', signal]) },
    {
      pgid: 123,
      signal: 'SIGKILL',
      isPosix: false,
      killGroup: () => { throw new Error('group kill should not run on win32'); },
    },
  );
  assert.equal(nonPosix, 'child');
  assert.deepEqual(directCalls, [['child', 'SIGKILL'], ['win', 'SIGKILL']]);
});

test('config: getToolVersion timeout group-kills a hanging version child and its descendant', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-version-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scriptPath = path.join(root, 'hang-version.mjs');
  const wrapperPath = path.join(root, 'bin', 'hang-yt-dlp');
  const childPidFile = path.join(root, 'version-child.pid');
  const grandchildPidFile = path.join(root, 'version-grandchild.pid');
  const source = [
    "import fs from 'node:fs';",
    "import { spawn } from 'node:child_process';",
    "fs.writeFileSync(process.env.HANG_CHILD_PID_FILE, String(process.pid));",
    "const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore', env: process.env });",
    "fs.writeFileSync(process.env.HANG_GRANDCHILD_PID_FILE, String(grandchild.pid));",
    'setInterval(() => {}, 1000);',
  ].join('\n');
  writeExecutable(scriptPath, source);
  makeCommandWrapper(wrapperPath, scriptPath);

  const killCalls = [];
  const startedAt = Date.now();
  const version = await getToolVersion('ytdlp', wrapperPath, {
    env: {
      ...process.env,
      HANG_CHILD_PID_FILE: childPidFile,
      HANG_GRANDCHILD_PID_FILE: grandchildPidFile,
    },
    timeoutMs: 1200,
    spawnChild: (command, args, options) => {
      const child = spawn(command, args, { ...options, detached: true });
      child.unref?.();
      return child;
    },
    killChild: (child, signal = 'SIGKILL') => {
      killCalls.push(signal);
      return killProcessGroupOrChild(child, { pgid: child.pid, signal, isPosix: true });
    },
  });
  let childPid = null;
  let grandchildPid = null;
  try {
    childPid = await waitForPidFile(childPidFile);
    grandchildPid = await waitForPidFile(grandchildPidFile);
    assert.equal(version, null);
    assert.ok(killCalls.length >= 1, 'expected the timeout kill to run');
    assert.equal(killCalls[0], 'SIGKILL');
    assert.ok(Date.now() - startedAt < 15_000, 'version query must resolve at the timeout');
    assert.notEqual(childPid, grandchildPid);
    await waitForPidGone(childPid, 3000);
    await waitForPidGone(grandchildPid, 3000);
  } finally {
    cleanupPids([childPid, grandchildPid]);
  }
});

test('config: defaults, config loading, download dir and stale path fallback', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-config-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });

  const linuxEnv = { HOME: home, XDG_CONFIG_HOME: path.join(root, 'xdg') };
  assert.equal(defaultConfigDir(linuxEnv, 'linux'), path.join(root, 'xdg', 'ytdlp-chrome-downloader'));
  assert.equal(
    defaultConfigDir({ HOME: home }, 'darwin'),
    path.join(home, 'Library', 'Application Support', 'ytdlp-chrome-downloader'),
  );
  assert.equal(
    defaultConfigDir({ HOME: home }, 'linux'),
    path.join(home, '.config', 'ytdlp-chrome-downloader'),
  );

  const explicitConfig = path.join(root, 'custom.json');
  assert.equal(
    resolveConfigPath({ HOME: home, XDG_CONFIG_HOME: path.join(root, 'xdg'), YTDLP_DOWNLOADER_CONFIG: explicitConfig }, 'linux'),
    explicitConfig,
  );
  assert.deepEqual(loadConfig({ HOME: home, YTDLP_DOWNLOADER_CONFIG: path.join(root, 'missing.json') }, 'linux').config, {});

  fs.writeFileSync(explicitConfig, '{bad json', 'utf8');
  assert.deepEqual(loadConfig({ HOME: home, YTDLP_DOWNLOADER_CONFIG: explicitConfig }, 'linux').config, {});

  fs.writeFileSync(
    explicitConfig,
    JSON.stringify({ ytdlpPath: '/a/yt-dlp', ffmpegPath: '/b/ffmpeg', downloadDir: '/c/dl', extra: 1 }),
    'utf8',
  );
  assert.deepEqual(loadConfig({ HOME: home, YTDLP_DOWNLOADER_CONFIG: explicitConfig }, 'linux').config, {
    ytdlpPath: '/a/yt-dlp',
    ffmpegPath: '/b/ffmpeg',
    downloadDir: '/c/dl',
  });

  assert.equal(
    resolveDownloadDir({ env: { HOME: home, YTDLP_DOWNLOAD_DIR: path.join(root, 'env-dl') }, config: { downloadDir: '/cfg/dl' } }),
    path.join(root, 'env-dl'),
  );
  assert.equal(
    resolveDownloadDir({ env: { HOME: home }, config: { downloadDir: '/cfg/dl' } }),
    '/cfg/dl',
  );
  assert.equal(resolveDownloadDir({ env: { HOME: home }, config: {} }), path.join(home, 'Downloads'));

  const xdgConfig = path.join(home, '.config');
  fs.mkdirSync(xdgConfig, { recursive: true });
  fs.writeFileSync(path.join(xdgConfig, 'user-dirs.dirs'), 'XDG_DOWNLOAD_DIR="$HOME/MyVideos"\n', 'utf8');
  assert.equal(defaultDownloadDir({ HOME: home, XDG_CONFIG_HOME: xdgConfig }), path.join(home, 'MyVideos'));
  assert.equal(
    defaultDownloadDir({ HOME: home, XDG_CONFIG_HOME: xdgConfig, XDG_DOWNLOAD_DIR: path.join(root, 'xdg-dl') }),
    path.join(root, 'xdg-dl'),
  );

  // Discovery: env > config > PATH, stale config falls back to PATH.
  const bin = path.join(root, 'bin');
  const pathYtdlp = makeCommandWrapper(path.join(bin, 'yt-dlp'), fakeYtdlp);
  const pathFfmpeg = makeCommandWrapper(path.join(bin, 'ffmpeg'), fakeFfmpeg);
  const cfgYtdlp = makeCommandWrapper(path.join(root, 'cfg-yt-dlp'), fakeYtdlp);
  const envFfmpeg = makeCommandWrapper(path.join(root, 'env-ffmpeg'), fakeFfmpeg);

  const env = { HOME: home, PATH: bin, YTDLP_BIN: cfgYtdlp, FFMPEG_BIN: envFfmpeg };
  assert.equal(
    discoverTool('ytdlp', { env, platform: 'linux', config: { ytdlpPath: path.join(root, 'missing') } }),
    cfgYtdlp,
  );
  assert.equal(discoverTool('ffmpeg', { env, platform: 'linux', config: {} }), envFfmpeg);

  assert.equal(
    discoverTool('ytdlp', {
      env: { HOME: home, PATH: bin },
      platform: 'linux',
      config: { ytdlpPath: path.join(root, 'stale-ytdlp') },
    }),
    pathYtdlp,
  );
  assert.equal(
    discoverTool('ffmpeg', {
      env: { HOME: home, PATH: bin, YTDLP_DOWNLOADER_NIX_STORE: path.join(root, 'empty-nix') },
      platform: 'linux',
      config: { ffmpegPath: path.join(root, 'stale-ffmpeg') },
    }),
    pathFfmpeg,
  );
  assert.equal(
    discoverTool('ytdlp', {
      env: { HOME: home, PATH: path.join(root, 'empty-bin') },
      platform: 'linux',
      config: { ytdlpPath: path.join(root, 'stale-ytdlp') },
    }),
    null,
  );
});

test('config: NixOS ffmpeg discovery skips headless builds', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-nix-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = path.join(root, 'store');
  const emptyBin = path.join(root, 'empty-bin');
  fs.mkdirSync(emptyBin, { recursive: true });
  const headless = makeCommandWrapper(
    path.join(store, 'aaaaaaaa-ffmpeg-headless-9.0.1-bin', 'bin', 'ffmpeg'),
    fakeFfmpeg,
  );
  const good = makeCommandWrapper(path.join(store, 'bbbbbbbb-ffmpeg-9.0.1-bin', 'bin', 'ffmpeg'), fakeFfmpeg);

  const env = {
    HOME: path.join(root, 'home'),
    PATH: emptyBin,
    YTDLP_DOWNLOADER_NIX_STORE: store,
  };
  fs.mkdirSync(env.HOME, { recursive: true });
  assert.equal(discoverTool('ffmpeg', { env, platform: 'linux', config: {} }), good);
  assert.ok(headless !== good);

  const onlyHeadlessStore = path.join(root, 'headless-only-store');
  makeCommandWrapper(path.join(onlyHeadlessStore, 'cccccccc-ffmpeg-headless-9.0.1-bin', 'bin', 'ffmpeg'), fakeFfmpeg);
  assert.equal(
    discoverTool('ffmpeg', {
      env: { ...env, YTDLP_DOWNLOADER_NIX_STORE: onlyHeadlessStore },
      platform: 'linux',
      config: {},
    }),
    null,
  );
});

test('config win32: APPDATA config dir, USERPROFILE download dir, XDG ignored', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-win32-config-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'Users', 'dani');
  const appData = path.join(home, 'AppData', 'Roaming');
  const xdg = path.join(root, 'xdg');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(xdg, { recursive: true });

  // Windows config dir: %APPDATA%\ytdlp-chrome-downloader, or home\AppData\Roaming.
  assert.equal(
    defaultConfigDir({ APPDATA: appData, USERPROFILE: home }, 'win32'),
    path.join(appData, 'ytdlp-chrome-downloader'),
  );
  assert.equal(
    defaultConfigDir({ USERPROFILE: home }, 'win32'),
    path.join(home, 'AppData', 'Roaming', 'ytdlp-chrome-downloader'),
  );
  // XDG_CONFIG_HOME is ignored on Windows.
  assert.equal(
    defaultConfigDir({ USERPROFILE: home, XDG_CONFIG_HOME: xdg }, 'win32'),
    path.join(home, 'AppData', 'Roaming', 'ytdlp-chrome-downloader'),
  );
  assert.equal(
    resolveConfigPath({ APPDATA: appData, USERPROFILE: home }, 'win32'),
    path.join(appData, 'ytdlp-chrome-downloader', 'config.json'),
  );
  assert.equal(
    resolveConfigPath({ APPDATA: appData, USERPROFILE: home, YTDLP_DOWNLOADER_CONFIG: path.join(root, 'c.json') }, 'win32'),
    path.join(root, 'c.json'),
  );

  // Linux and macOS config dirs are unchanged.
  assert.equal(defaultConfigDir({ HOME: home, XDG_CONFIG_HOME: xdg }, 'linux'), path.join(xdg, 'ytdlp-chrome-downloader'));
  assert.equal(defaultConfigDir({ HOME: home }, 'linux'), path.join(home, '.config', 'ytdlp-chrome-downloader'));
  assert.equal(
    defaultConfigDir({ HOME: home }, 'darwin'),
    path.join(home, 'Library', 'Application Support', 'ytdlp-chrome-downloader'),
  );

  // Windows default download dir is %USERPROFILE%\Downloads; XDG is ignored.
  assert.equal(defaultDownloadDir({ USERPROFILE: home }, 'win32'), path.join(home, 'Downloads'));
  assert.equal(
    defaultDownloadDir({ USERPROFILE: home, HOME: path.join(root, 'other-home') }, 'win32'),
    path.join(home, 'Downloads'),
  );
  const xdgConfig = path.join(home, '.config');
  fs.mkdirSync(xdgConfig, { recursive: true });
  fs.writeFileSync(path.join(xdgConfig, 'user-dirs.dirs'), 'XDG_DOWNLOAD_DIR="$HOME/Videos"\n', 'utf8');
  assert.equal(
    defaultDownloadDir(
      {
        USERPROFILE: home,
        HOME: home,
        XDG_CONFIG_HOME: xdgConfig,
        XDG_DOWNLOAD_DIR: path.join(root, 'xdg-dl'),
      },
      'win32',
    ),
    path.join(home, 'Downloads'),
  );
  // The same env on Linux still uses XDG folders.
  assert.equal(defaultDownloadDir({ HOME: home, XDG_CONFIG_HOME: xdgConfig }, 'linux'), path.join(home, 'Videos'));
  assert.equal(
    defaultDownloadDir({ HOME: home, XDG_CONFIG_HOME: xdgConfig, XDG_DOWNLOAD_DIR: path.join(root, 'xdg-dl') }, 'linux'),
    path.join(root, 'xdg-dl'),
  );

  // Precedence stays env > config > platform default.
  assert.equal(
    resolveDownloadDir({
      env: { USERPROFILE: home, YTDLP_DOWNLOAD_DIR: path.join(root, 'env-dl') },
      platform: 'win32',
      config: { downloadDir: path.join(root, 'cfg-dl') },
    }),
    path.join(root, 'env-dl'),
  );
  assert.equal(
    resolveDownloadDir({ env: { USERPROFILE: home }, platform: 'win32', config: { downloadDir: path.join(root, 'cfg-dl') } }),
    path.join(root, 'cfg-dl'),
  );
  assert.equal(
    resolveDownloadDir({ env: { USERPROFILE: home }, platform: 'win32', config: {} }),
    path.join(home, 'Downloads'),
  );
});

test('config win32: PATH lookup honors PATHEXT and never resolves .cmd or .bat', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-win32-path-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const binExe = path.join(root, 'bin-exe');
  const binShims = path.join(root, 'bin-shims');
  const exeYtdlp = path.join(binExe, 'yt-dlp.exe');
  writeExecutable(exeYtdlp, 'MZ fake');
  writeExecutable(path.join(binShims, 'ffmpeg.cmd'), '@echo off');
  writeExecutable(path.join(binShims, 'ffmpeg.bat'), '@echo off');
  writeExecutable(path.join(binShims, 'yt-dlp.cmd'), '@echo off');

  const env = { PATH: [binShims, binExe].join(path.delimiter), PATHEXT: '.EXE;.CMD;.BAT;.COM' };
  assert.equal(searchPath('yt-dlp', env, 'win32'), path.resolve(exeYtdlp));
  assert.equal(searchPath('ffmpeg', env, 'win32'), null);
  // Default PATHEXT applies when the environment has none.
  assert.equal(searchPath('yt-dlp', { PATH: binExe }, 'win32'), path.resolve(exeYtdlp));
  // An explicit .cmd name is refused, an explicit .exe name is accepted.
  assert.equal(searchPath('yt-dlp.cmd', { PATH: binShims }, 'win32'), null);
  assert.equal(searchPath('yt-dlp.exe', { PATH: binExe }, 'win32'), path.resolve(exeYtdlp));

  // A custom PATHEXT is honored: .com is spawn-safe and preferred.
  const comYtdlp = path.join(binShims, 'yt-dlp.com');
  writeExecutable(comYtdlp, 'MZ fake');
  assert.equal(searchPath('yt-dlp', { PATH: binShims, PATHEXT: '.COM;.CMD' }, 'win32'), path.resolve(comYtdlp));
  assert.equal(searchPath('yt-dlp', { PATH: binShims }, 'win32'), path.resolve(comYtdlp));

  // POSIX lookup is unchanged: no extension guessing.
  assert.equal(searchPath('yt-dlp', { PATH: binExe }, 'linux'), null);
  const bareYtdlp = path.join(binShims, 'yt-dlp');
  writeExecutable(bareYtdlp, '#!/bin/sh\nexit 0\n');
  assert.equal(searchPath('yt-dlp', { PATH: binShims }, 'linux'), path.resolve(bareYtdlp));
});

test('config win32: WinGet, Scoop and Chocolatey locations, no Nix fallback, precedence', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-win32-tools-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'Users', 'dani');
  const emptyHome = path.join(root, 'empty-home');
  const localAppData = path.join(home, 'AppData', 'Local');
  const emptyLocalAppData = path.join(root, 'empty-local');
  const programData = path.join(root, 'ProgramData');
  const emptyProgramData = path.join(root, 'empty-programdata');
  const emptyBin = path.join(root, 'empty-bin');
  for (const dir of [home, emptyHome, emptyLocalAppData, emptyProgramData, emptyBin]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const nixStore = path.join(root, 'nix-store');
  const nixFfmpeg = makeCommandWrapper(path.join(nixStore, 'bbbbbbbb-ffmpeg-9.0.1-bin', 'bin', 'ffmpeg'), fakeFfmpeg);

  const wingetYtdlp = path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'yt-dlp.exe');
  writeExecutable(wingetYtdlp, 'MZ fake');
  const scoopFfmpeg = path.join(home, 'scoop', 'shims', 'ffmpeg.exe');
  writeExecutable(scoopFfmpeg, 'MZ fake');

  const baseEnv = {
    USERPROFILE: home,
    LOCALAPPDATA: localAppData,
    ProgramData: programData,
    PATH: emptyBin,
    YTDLP_DOWNLOADER_NIX_STORE: nixStore,
  };
  assert.equal(discoverTool('ytdlp', { env: baseEnv, platform: 'win32', config: {} }), path.resolve(wingetYtdlp));
  assert.equal(discoverTool('ffmpeg', { env: baseEnv, platform: 'win32', config: {} }), path.resolve(scoopFfmpeg));

  // The Nix store fallback never runs on win32, but still runs on Linux.
  const emptyWinEnv = {
    ...baseEnv,
    USERPROFILE: emptyHome,
    LOCALAPPDATA: emptyLocalAppData,
    ProgramData: emptyProgramData,
  };
  assert.equal(discoverTool('ffmpeg', { env: emptyWinEnv, platform: 'win32', config: {} }), null);
  assert.equal(
    discoverTool('ffmpeg', { env: { ...emptyWinEnv, HOME: emptyHome }, platform: 'linux', config: {} }),
    nixFfmpeg,
  );

  // Chocolatey bin is another fallback.
  const chocoYtdlp = path.join(programData, 'chocolatey', 'bin', 'yt-dlp.exe');
  writeExecutable(chocoYtdlp, 'MZ fake');
  assert.equal(
    discoverTool('ytdlp', { env: { ...emptyWinEnv, ProgramData: programData }, platform: 'win32', config: {} }),
    path.resolve(chocoYtdlp),
  );

  // Env override beats config, config beats PATH, PATH beats common locations.
  const envYtdlp = path.join(root, 'custom', 'yt-dlp.exe');
  writeExecutable(envYtdlp, 'MZ fake');
  assert.equal(
    discoverTool('ytdlp', {
      env: { ...baseEnv, YTDLP_BIN: envYtdlp },
      platform: 'win32',
      config: { ytdlpPath: path.join(root, 'cfg', 'yt-dlp.exe') },
    }),
    path.resolve(envYtdlp),
  );
  const cfgFfmpeg = path.join(root, 'cfg', 'ffmpeg.exe');
  writeExecutable(cfgFfmpeg, 'MZ fake');
  assert.equal(
    discoverTool('ffmpeg', { env: baseEnv, platform: 'win32', config: { ffmpegPath: cfgFfmpeg } }),
    path.resolve(cfgFfmpeg),
  );
  const pathBin = path.join(root, 'path-bin');
  const pathYtdlp = path.join(pathBin, 'yt-dlp.exe');
  writeExecutable(pathYtdlp, 'MZ fake');
  assert.equal(
    discoverTool('ytdlp', { env: { ...baseEnv, PATH: pathBin }, platform: 'win32', config: {} }),
    path.resolve(pathYtdlp),
  );
});

test('config: taskkillArgs builds Windows process tree kill arguments', () => {
  assert.deepEqual(taskkillArgs(4321), ['/PID', '4321', '/T', '/F']);
  assert.deepEqual(taskkillArgs('99'), ['/PID', '99', '/T', '/F']);
  assert.equal(taskkillArgs(0), null);
  assert.equal(taskkillArgs(-5), null);
  assert.equal(taskkillArgs(1.5), null);
  assert.equal(taskkillArgs(null), null);
  assert.equal(taskkillArgs(undefined), null);
  assert.equal(taskkillArgs('abc'), null);
});

// ---------------------------------------------------------------------------
// Host process tests
// ---------------------------------------------------------------------------

test('status: reports host, tools, versions and download directory', async (t) => {
  const env = setupTestDir(t, { version: '2026.08.19' });
  const host = new HostHarness(env.baseEnv);
  t.after(() => host.stop());

  host.send({ id: 's1', action: 'status' });
  const event = await host.waitFor((m) => m.id === 's1' && m.event === 'status', 10_000, 'status');
  assert.equal(event.ok, true);
  assert.equal(event.status.hostVersion, '1.0.0');
  assert.equal(event.status.node, process.version);
  assert.equal(event.status.platform, process.platform);
  assert.deepEqual(event.status.ytdlp, {
    found: true,
    path: env.ytdlpWrapper,
    version: '2026.08.19',
  });
  assert.deepEqual(event.status.ffmpeg, {
    found: true,
    path: env.ffmpegWrapper,
    version: '9.0.1',
  });
  assert.equal(event.status.downloadDir, env.downloads);
  assert.deepEqual(host.decodeErrors, []);
});

test('probe: maps video info and spawns yt-dlp with the contract args', async (t) => {
  const env = setupTestDir(t, {
    version: '2026.08.19',
    probe: { stdout: SAMPLE_VIDEO_JSON, exitCode: 0 },
  });
  const host = new HostHarness(env.baseEnv);
  t.after(() => host.stop());

  host.send({ id: 'p1', action: 'probe', url: YOUTUBE_URL });
  const event = await host.waitFor((m) => m.id === 'p1' && m.event === 'probe', 10_000, 'probe');
  assert.equal(event.ok, true);
  assert.deepEqual(event.video, {
    url: YOUTUBE_URL,
    title: 'Me at the zoo',
    uploader: 'jawed',
    duration: 18,
    thumbnail: 'https://i.ytimg.com/vi/jNQXAC9IVRw/hqdefault.jpg',
    site: 'YouTube',
    isLive: false,
  });

  const probeArgs = readArgs(env.argsLog).filter((argv) => argv.includes('--dump-single-json'));
  assert.equal(probeArgs.length, 1);
  assert.deepEqual(probeArgs[0], buildProbeArgs(YOUTUBE_URL));
});

test('probe: rejects playlists with PLAYLIST_UNSUPPORTED', async (t) => {
  const env = setupTestDir(t, {
    version: '2026.08.19',
    probe: {
      stdout: {
        _type: 'playlist',
        title: 'Mix',
        entries: [SAMPLE_VIDEO_JSON],
      },
      exitCode: 0,
    },
  });
  const host = new HostHarness(env.baseEnv);
  t.after(() => host.stop());

  host.send({ id: 'pl1', action: 'probe', url: 'https://www.youtube.com/playlist?list=PL123' });
  const first = await host.waitFor((m) => m.id === 'pl1' && m.event === 'probe', 10_000, 'playlist probe');
  assert.equal(first.ok, false);
  assert.equal(first.error.code, 'PLAYLIST_UNSUPPORTED');
  assert.equal(
    first.error.message,
    "Playlists aren't supported. Open the video you want, then try again.",
  );

  env.writeScenario({
    version: '2026.08.19',
    probe: {
      stdout: { _type: 'video', title: 'Container', entries: [{ title: 'no formats here' }] },
      exitCode: 0,
    },
  });
  host.send({ id: 'pl2', action: 'probe', url: 'https://www.youtube.com/playlist?list=PL456' });
  const second = await host.waitFor((m) => m.id === 'pl2' && m.event === 'probe', 10_000, 'entries probe');
  assert.equal(second.ok, false);
  assert.equal(second.error.code, 'PLAYLIST_UNSUPPORTED');
});

test('probe: maps no-video, unavailable, network, sign-in and probe failures', async (t) => {
  const env = setupTestDir(t, { version: '2026.08.19', probe: { stdout: SAMPLE_VIDEO_JSON } });
  const host = new HostHarness(env.baseEnv);
  t.after(() => host.stop());

  const cases = [
    {
      name: 'unsupported url',
      probe: { exitCode: 1, stderr: 'ERROR: Unsupported URL: https://example.com/page' },
      code: 'NO_VIDEO',
      message: 'No downloadable video found at this link.',
    },
    {
      name: 'no formats',
      probe: { exitCode: 0, stdout: { _type: 'video', title: 'x', formats: [] } },
      code: 'NO_VIDEO',
      message: 'No downloadable video found at this link.',
    },
    {
      name: 'private',
      probe: {
        exitCode: 1,
        stderr: "ERROR: [youtube] abc: Private video. Sign in if you've been granted access to this video",
      },
      code: 'UNAVAILABLE',
      message: "This video is private and can't be downloaded.",
    },
    {
      name: 'age-restricted',
      probe: {
        exitCode: 1,
        stderr: 'ERROR: [youtube] abc: Sign in to confirm your age. This video may be inappropriate for some users.',
      },
      code: 'UNAVAILABLE',
      message: "This video is age-restricted and can't be downloaded without signing in.",
    },
    {
      name: 'members-only',
      probe: {
        exitCode: 1,
        stderr: 'ERROR: [youtube] abc: Join this channel to get access to members-only content',
      },
      code: 'UNAVAILABLE',
      message: "This video is members-only and can't be downloaded.",
    },
    {
      name: 'removed',
      probe: {
        exitCode: 1,
        stderr: 'ERROR: [youtube] abc: Video has been removed by the uploader',
      },
      code: 'UNAVAILABLE',
      message: 'This video is no longer available.',
    },
    {
      name: 'network',
      probe: {
        exitCode: 1,
        stderr: 'ERROR: Unable to download webpage: <urlopen error [Errno -3] Temporary failure in name resolution>',
      },
      code: 'NETWORK',
      message: "Couldn't reach the video site. Check your connection and try again.",
    },
    {
      name: 'other',
      probe: { exitCode: 1, stderr: 'ERROR: something odd happened' },
      code: 'PROBE_FAILED',
      message: "Couldn't read this link. Try again.",
    },
  ];

  let index = 0;
  for (const testCase of cases) {
    index += 1;
    const id = `err${index}`;
    env.writeScenario({ version: '2026.08.19', probe: testCase.probe });
    host.send({ id, action: 'probe', url: 'https://example.com/video' });
    const event = await host.waitFor((m) => m.id === id && m.event === 'probe', 10_000, testCase.name);
    assert.equal(event.ok, false, testCase.name);
    assert.equal(event.error.code, testCase.code, testCase.name);
    assert.equal(event.error.message, testCase.message, testCase.name);
    if (testCase.probe.stderr) {
      assert.equal(typeof event.error.detail, 'string', testCase.name);
    }
  }
});

test('probe: retries a transient bot check once, then succeeds', async (t) => {
  const env = setupTestDir(t, {
    version: '2026.08.19',
    probe: [
      { exitCode: 1, stderr: "ERROR: [youtube] abc: Sign in to confirm you're not a bot" },
      { exitCode: 0, stdout: SAMPLE_VIDEO_JSON },
    ],
  });
  const host = new HostHarness(env.baseEnv);
  t.after(() => host.stop());

  const started = Date.now();
  host.send({ id: 'retry1', action: 'probe', url: YOUTUBE_URL });
  const event = await host.waitFor((m) => m.id === 'retry1' && m.event === 'probe', 10_000, 'retried probe');
  const elapsed = Date.now() - started;
  assert.equal(event.ok, true);
  assert.equal(event.video.title, 'Me at the zoo');
  assert.ok(elapsed >= 550, `expected bot-check retry delay, elapsed ${elapsed}ms`);
  const probeArgs = readArgs(env.argsLog).filter((argv) => argv.includes('--dump-single-json'));
  assert.equal(probeArgs.length, 2);
});

test('probe: retry exhausted maps to SIGN_IN_REQUIRED with only two attempts', async (t) => {
  const env = setupTestDir(t, {
    version: '2026.08.19',
    probe: [
      { exitCode: 1, stderr: "ERROR: [youtube] abc: Sign in to confirm you're not a bot" },
      { exitCode: 1, stderr: "ERROR: [youtube] abc: Sign in to confirm you're not a bot" },
      { exitCode: 0, stdout: SAMPLE_VIDEO_JSON },
    ],
  });
  const host = new HostHarness(env.baseEnv);
  t.after(() => host.stop());

  host.send({ id: 'retry2', action: 'probe', url: YOUTUBE_URL });
  const event = await host.waitFor((m) => m.id === 'retry2' && m.event === 'probe', 10_000, 'exhausted probe');
  assert.equal(event.ok, false);
  assert.equal(event.error.code, 'SIGN_IN_REQUIRED');
  const probeArgs = readArgs(env.argsLog).filter((argv) => argv.includes('--dump-single-json'));
  assert.equal(probeArgs.length, 2);
});

test('tools: missing yt-dlp and ffmpeg fail before spawning yt-dlp', async (t) => {
  const env = setupTestDir(t, { version: '2026.08.19', probe: { stdout: SAMPLE_VIDEO_JSON } });
  const emptyBin = path.join(env.root, 'empty-bin');
  fs.mkdirSync(emptyBin, { recursive: true });

  // Missing yt-dlp.
  const noYtdlp = withEnv(
    env.baseEnv,
    {
      PATH: emptyBin,
      FFMPEG_BIN: env.ffmpegWrapper,
      YTDLP_BIN: path.join(env.root, 'missing-yt-dlp'),
    },
  );
  const hostA = new HostHarness(noYtdlp);
  t.after(() => hostA.stop());
  hostA.send({ id: 'p-missing-ytdlp', action: 'probe', url: YOUTUBE_URL });
  const probeA = await hostA.waitFor((m) => m.id === 'p-missing-ytdlp' && m.event === 'probe');
  assert.equal(probeA.ok, false);
  assert.equal(probeA.error.code, 'YTDLP_NOT_FOUND');
  hostA.send({ id: 'd-missing-ytdlp', action: 'download', url: YOUTUBE_URL });
  const doneA = await hostA.waitFor((m) => m.id === 'd-missing-ytdlp' && m.event === 'done');
  assert.equal(doneA.ok, false);
  assert.equal(doneA.error.code, 'YTDLP_NOT_FOUND');
  assert.deepEqual(readArgs(env.argsLog), []);
  await hostA.stop();

  // Missing ffmpeg.
  const noFfmpeg = withEnv(env.baseEnv, {
    PATH: emptyBin,
    YTDLP_BIN: env.ytdlpWrapper,
    FFMPEG_BIN: path.join(env.root, 'missing-ffmpeg'),
  });
  const hostB = new HostHarness(noFfmpeg);
  t.after(() => hostB.stop());
  hostB.send({ id: 'p-missing-ffmpeg', action: 'probe', url: YOUTUBE_URL });
  const probeB = await hostB.waitFor((m) => m.id === 'p-missing-ffmpeg' && m.event === 'probe');
  assert.equal(probeB.ok, false);
  assert.equal(probeB.error.code, 'FFMPEG_NOT_FOUND');
  hostB.send({ id: 'd-missing-ffmpeg', action: 'download', url: YOUTUBE_URL });
  const doneB = await hostB.waitFor((m) => m.id === 'd-missing-ffmpeg' && m.event === 'done');
  assert.equal(doneB.ok, false);
  assert.equal(doneB.error.code, 'FFMPEG_NOT_FOUND');
  assert.deepEqual(readArgs(env.argsLog), []);
});

test('config precedence in host: env > config > discovery, stale config falls back', async (t) => {
  const env = setupTestDir(t, { version: '2026.08.19' });
  const configPath = path.join(env.root, 'config.json');
  const cfgYtdlp = makeCommandWrapper(path.join(env.root, 'cfg-yt-dlp'), fakeYtdlp);
  const cfgFfmpeg = makeCommandWrapper(path.join(env.root, 'cfg-ffmpeg'), fakeFfmpeg);
  const envYtdlp = makeCommandWrapper(path.join(env.root, 'env-yt-dlp'), fakeYtdlp);
  const envFfmpeg = makeCommandWrapper(path.join(env.root, 'env-ffmpeg'), fakeFfmpeg);
  const cfgDownloads = path.join(env.root, 'cfg-downloads');
  const envDownloads = path.join(env.root, 'env-downloads');

  fs.writeFileSync(
    configPath,
    JSON.stringify({ ytdlpPath: cfgYtdlp, ffmpegPath: cfgFfmpeg, downloadDir: cfgDownloads }),
    'utf8',
  );

  // Env overrides win over config.
  const hostEnv = new HostHarness(
    withEnv(env.baseEnv, {
      YTDLP_DOWNLOADER_CONFIG: configPath,
      YTDLP_BIN: envYtdlp,
      FFMPEG_BIN: envFfmpeg,
      YTDLP_DOWNLOAD_DIR: envDownloads,
    }),
  );
  t.after(() => hostEnv.stop());
  hostEnv.send({ id: 'cfg-env', action: 'status' });
  const statusEnv = await hostEnv.waitFor((m) => m.id === 'cfg-env' && m.event === 'status');
  assert.equal(statusEnv.status.ytdlp.path, envYtdlp);
  assert.equal(statusEnv.status.ffmpeg.path, envFfmpeg);
  assert.equal(statusEnv.status.downloadDir, envDownloads);
  await hostEnv.stop();

  // Config used when env overrides are absent.
  const hostCfg = new HostHarness(
    withEnv(env.baseEnv, { YTDLP_DOWNLOADER_CONFIG: configPath }, ['YTDLP_BIN', 'FFMPEG_BIN', 'YTDLP_DOWNLOAD_DIR']),
  );
  t.after(() => hostCfg.stop());
  hostCfg.send({ id: 'cfg-file', action: 'status' });
  const statusCfg = await hostCfg.waitFor((m) => m.id === 'cfg-file' && m.event === 'status');
  assert.equal(statusCfg.status.ytdlp.path, cfgYtdlp);
  assert.equal(statusCfg.status.ffmpeg.path, cfgFfmpeg);
  assert.equal(statusCfg.status.downloadDir, cfgDownloads);
  await hostCfg.stop();

  // Stale configured paths fall back to PATH discovery; downloadDir stays from config.
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      ytdlpPath: path.join(env.root, 'stale-yt-dlp'),
      ffmpegPath: path.join(env.root, 'stale-ffmpeg'),
      downloadDir: cfgDownloads,
    }),
    'utf8',
  );
  const hostStale = new HostHarness(
    withEnv(env.baseEnv, { YTDLP_DOWNLOADER_CONFIG: configPath }, ['YTDLP_BIN', 'FFMPEG_BIN', 'YTDLP_DOWNLOAD_DIR']),
  );
  t.after(() => hostStale.stop());
  hostStale.send({ id: 'cfg-stale', action: 'status' });
  const statusStale = await hostStale.waitFor((m) => m.id === 'cfg-stale' && m.event === 'status');
  assert.equal(statusStale.status.ytdlp.path, env.ytdlpWrapper);
  assert.equal(statusStale.status.ffmpeg.path, env.ffmpegWrapper);
  assert.equal(statusStale.status.downloadDir, cfgDownloads);
  await hostStale.stop();

  // Default config location under XDG_CONFIG_HOME when YTDLP_DOWNLOADER_CONFIG is unset.
  const xdgConfigDir = path.join(env.home, '.config', 'ytdlp-chrome-downloader');
  fs.mkdirSync(xdgConfigDir, { recursive: true });
  fs.writeFileSync(
    path.join(xdgConfigDir, 'config.json'),
    JSON.stringify({ ytdlpPath: cfgYtdlp, ffmpegPath: cfgFfmpeg, downloadDir: cfgDownloads }),
    'utf8',
  );
  const emptyBin = path.join(env.root, 'empty-bin');
  fs.mkdirSync(emptyBin, { recursive: true });
  const hostDefault = new HostHarness(
    withEnv(
      env.baseEnv,
      { PATH: emptyBin },
      ['YTDLP_BIN', 'FFMPEG_BIN', 'YTDLP_DOWNLOAD_DIR', 'YTDLP_DOWNLOADER_CONFIG'],
    ),
  );
  t.after(() => hostDefault.stop());
  hostDefault.send({ id: 'cfg-xdg', action: 'status' });
  const statusDefault = await hostDefault.waitFor((m) => m.id === 'cfg-xdg' && m.event === 'status');
  assert.equal(statusDefault.status.ytdlp.path, cfgYtdlp);
  assert.equal(statusDefault.status.ffmpeg.path, cfgFfmpeg);
  assert.equal(statusDefault.status.downloadDir, cfgDownloads);
  await hostDefault.stop();
});

test('download: progress phases, throttling, completion and final done fields', async (t) => {
  const env = setupTestDir(t, {
    version: '2026.08.19',
    download: {
      lines: [
        '__YTDLP_PROGRESS__ downloading 1000 4000 NA 500.5 2.1',
        '__YTDLP_PROGRESS__ finished 4000 4000 NA NA NA',
        '__YTDLP_PROGRESS__ downloading 250 1000 NA 125 8',
        '__YTDLP_PROGRESS__ finished 1000 1000 NA NA NA',
      ],
      file: { name: 'My Video [abc].mp4', content: '0123456789' },
    },
  });
  const downloadDir = path.join(env.home, 'Downloads');
  const hostEnv = withEnv(env.baseEnv, {
    YTDLP_DOWNLOAD_DIR: downloadDir,
    FAKE_DOWNLOAD_DIR: downloadDir,
  });
  const host = new HostHarness(hostEnv);
  t.after(() => host.stop());

  host.send({ id: 'dl1', action: 'download', url: YOUTUBE_URL });
  const done = await host.waitFor((m) => m.id === 'dl1' && m.event === 'done', 10_000, 'download done');
  assert.equal(done.ok, true);

  assert.equal(fs.statSync(downloadDir).isDirectory(), true);
  const expectedPath = path.join(downloadDir, 'My Video [abc].mp4');
  assert.equal(done.filePath, expectedPath);
  assert.equal(done.fileName, 'My Video [abc].mp4');
  assert.equal(done.displayPath, '~/Downloads/My Video [abc].mp4');
  assert.equal(done.fileSize, 10);

  const events = host.events.filter((event) => event.id === 'dl1');
  assert.equal(events[events.length - 1].event, 'done');
  const progress = events.filter((event) => event.event === 'progress');
  assert.ok(progress.length >= 4, `expected multiple progress events, got ${progress.length}`);

  for (const event of progress) {
    assert.ok(Number.isInteger(event.phase) && event.phase >= 1);
    assert.ok(event.status === 'downloading' || event.status === 'finished');
    for (const key of ['downloaded', 'total', 'percent', 'speed', 'eta']) {
      assert.ok(
        event[key] === null || typeof event[key] === 'number',
        `${key} should be number or null, got ${JSON.stringify(event[key])}`,
      );
    }
    if (event.percent !== null) {
      assert.equal(Number.isInteger(event.percent), true);
      assert.ok(event.percent >= 0 && event.percent <= 100);
    }
  }

  const phase1Downloading = progress.find((event) => event.phase === 1 && event.status === 'downloading');
  assert.deepEqual(
    {
      downloaded: phase1Downloading.downloaded,
      total: phase1Downloading.total,
      percent: phase1Downloading.percent,
      speed: phase1Downloading.speed,
      eta: phase1Downloading.eta,
    },
    { downloaded: 1000, total: 4000, percent: 25, speed: 500.5, eta: 2 },
  );
  const phase1Finished = progress.find((event) => event.phase === 1 && event.status === 'finished');
  assert.equal(phase1Finished.percent, 100);
  assert.equal(phase1Finished.downloaded, 4000);

  const phase2 = progress.filter((event) => event.phase === 2);
  assert.ok(phase2.length >= 2, 'expected phase 2 progress events');
  const phase2Downloading = phase2.find((event) => event.status === 'downloading');
  assert.equal(phase2Downloading.downloaded, 250);
  assert.equal(phase2Downloading.total, 1000);
  assert.equal(phase2Downloading.percent, 25);
  assert.equal(phase2Downloading.eta, 8);
  const phase2Finished = phase2.find((event) => event.status === 'finished');
  assert.equal(phase2Finished.percent, 100);

  // Completion progress carries the final file size.
  const lastProgress = progress[progress.length - 1];
  assert.equal(lastProgress.status, 'finished');
  assert.equal(lastProgress.downloaded, 10);
  assert.equal(lastProgress.total, 10);
  assert.equal(lastProgress.percent, 100);
  assert.equal(lastProgress.speed, null);
  assert.equal(lastProgress.eta, null);

  const downloadArgs = readArgs(env.argsLog).filter((argv) => argv.includes('--print'));
  assert.equal(downloadArgs.length, 1);
  assert.deepEqual(
    downloadArgs[0],
    buildDownloadArgs({
      ffmpegPath: env.ffmpegWrapper,
      downloadDir,
      url: YOUTUBE_URL,
    }),
  );
  assert.deepEqual(host.decodeErrors, []);
});

test('download: throttles rapid progress updates to at most one per 200 ms', async (t) => {
  const lines = [];
  for (let index = 1; index <= 15; index += 1) {
    lines.push(`__YTDLP_PROGRESS__ downloading ${index * 10} 500 NA 100 5`);
  }
  const env = setupTestDir(t, {
    version: '2026.08.19',
    download: {
      lines,
      file: { name: 'rapid.mp4', content: 'abc' },
    },
  });
  const host = new HostHarness(env.baseEnv);
  t.after(() => host.stop());

  host.send({ id: 'throttle1', action: 'download', url: YOUTUBE_URL });
  const done = await host.waitFor((m) => m.id === 'throttle1' && m.event === 'done', 10_000, 'throttled download');
  assert.equal(done.ok, true);
  const downloading = host.events.filter(
    (event) => event.id === 'throttle1' && event.event === 'progress' && event.status === 'downloading',
  );
  assert.ok(downloading.length >= 1, 'expected at least one downloading progress event');
  assert.ok(downloading.length <= 2, `expected throttled events, got ${downloading.length}`);
  assert.ok(downloading.length < lines.length);
});

test('download: failures map errors, verify marker stat and retry bot checks only without progress', async (t) => {
  const env = setupTestDir(t, { version: '2026.08.19', download: { exitCode: 0 } });
  const host = new HostHarness(env.baseEnv);
  t.after(() => host.stop());

  // Unavailable failure.
  env.writeScenario({
    version: '2026.08.19',
    download: { exitCode: 1, stderr: 'ERROR: [youtube] x: Video unavailable' },
  });
  host.send({ id: 'dfail1', action: 'download', url: YOUTUBE_URL });
  const fail1 = await host.waitFor((m) => m.id === 'dfail1' && m.event === 'done', 10_000, 'unavailable download');
  assert.equal(fail1.ok, false);
  assert.equal(fail1.error.code, 'UNAVAILABLE');
  assert.equal(fail1.error.message, "This video isn't available.");

  // Exit 0 but no file marker.
  env.writeScenario({
    version: '2026.08.19',
    download: {
      lines: ['__YTDLP_PROGRESS__ downloading 1 1 NA NA NA'],
      file: { name: 'nomarker.mp4', content: 'ab' },
      marker: false,
      exitCode: 0,
    },
  });
  host.send({ id: 'dfail2', action: 'download', url: YOUTUBE_URL });
  const fail2 = await host.waitFor((m) => m.id === 'dfail2' && m.event === 'done', 10_000, 'no marker download');
  assert.equal(fail2.ok, false);
  assert.equal(fail2.error.code, 'DOWNLOAD_FAILED');
  assert.equal(fail2.error.message, "The download finished, but the file couldn't be found.");

  // Marker points at a missing file.
  env.writeScenario({
    version: '2026.08.19',
    download: {
      exitCode: 0,
      markerPath: path.join(env.root, 'does-not-exist.mp4'),
    },
  });
  host.send({ id: 'dfail3', action: 'download', url: YOUTUBE_URL });
  const fail3 = await host.waitFor((m) => m.id === 'dfail3' && m.event === 'done', 10_000, 'missing file download');
  assert.equal(fail3.ok, false);
  assert.equal(fail3.error.code, 'DOWNLOAD_FAILED');
  assert.equal(fail3.error.message, "The download finished, but the file couldn't be found.");

  // Bot-check download without progress retries once and succeeds.
  fs.rmSync(env.statePath, { force: true });
  env.writeScenario({
    version: '2026.08.19',
    download: [
      { exitCode: 1, stderr: "ERROR: [youtube] abc: Sign in to confirm you're not a bot" },
      { exitCode: 0, file: { name: 'retry-ok.mp4', content: 'hello' } },
    ],
  });
  const beforeRetry = readArgs(env.argsLog).filter((argv) => argv.includes('--print')).length;
  host.send({ id: 'dretry', action: 'download', url: YOUTUBE_URL });
  const retried = await host.waitFor((m) => m.id === 'dretry' && m.event === 'done', 10_000, 'retried download');
  assert.equal(retried.ok, true);
  assert.equal(retried.fileName, 'retry-ok.mp4');
  const afterRetry = readArgs(env.argsLog).filter((argv) => argv.includes('--print')).length;
  assert.equal(afterRetry - beforeRetry, 2);

  // Bot-check after progress is NOT retried.
  fs.rmSync(env.statePath, { force: true });
  env.writeScenario({
    version: '2026.08.19',
    download: [
      {
        lines: ['__YTDLP_PROGRESS__ downloading 10 100 NA 5 10'],
        exitCode: 1,
        stderr: "ERROR: [youtube] abc: Sign in to confirm you're not a bot",
      },
      { exitCode: 0, file: { name: 'should-not-run.mp4', content: 'x' } },
    ],
  });
  const beforeNoRetry = readArgs(env.argsLog).filter((argv) => argv.includes('--print')).length;
  host.send({ id: 'dnoretry', action: 'download', url: YOUTUBE_URL });
  const noRetry = await host.waitFor((m) => m.id === 'dnoretry' && m.event === 'done', 10_000, 'no-retry download');
  assert.equal(noRetry.ok, false);
  assert.equal(noRetry.error.code, 'SIGN_IN_REQUIRED');
  const afterNoRetry = readArgs(env.argsLog).filter((argv) => argv.includes('--print')).length;
  assert.equal(afterNoRetry - beforeNoRetry, 1);
});

test('download: exhausted bot check retries once then reports SIGN_IN_REQUIRED', async (t) => {
  const botCheck = "ERROR: [youtube] abc: Sign in to confirm you're not a bot";
  const env = setupTestDir(t, {
    version: '2026.08.19',
    download: [
      { exitCode: 1, stderr: botCheck },
      { exitCode: 1, stderr: botCheck },
      { exitCode: 0, file: { name: 'third.mp4', content: 'x' } },
    ],
  });
  const host = new HostHarness(env.baseEnv);
  t.after(() => host.stop());

  const before = readArgs(env.argsLog).filter((argv) => argv.includes('--print')).length;
  host.send({ id: 'dbot', action: 'download', url: YOUTUBE_URL });
  const done = await host.waitFor(
    (m) => m.id === 'dbot' && m.event === 'done',
    10_000,
    'exhausted download bot check',
  );
  assert.equal(done.ok, false);
  assert.equal(done.error.code, 'SIGN_IN_REQUIRED');
  assert.equal(done.error.message, ERROR_MESSAGES.SIGN_IN_REQUIRED);
  assert.match(done.error.detail, /not a bot/i);
  const after = readArgs(env.argsLog).filter((argv) => argv.includes('--print')).length;
  assert.equal(after - before, 2);
  assert.equal(fs.existsSync(path.join(env.downloads, 'third.mp4')), false);
});

test('download: rejects marker files outside the download folder and symlink escapes', async (t) => {
  const env = setupTestDir(t, { version: '2026.08.19' });
  const host = new HostHarness(env.baseEnv);
  t.after(() => host.stop());

  fs.mkdirSync(env.downloads, { recursive: true });
  const outside = path.join(env.root, 'outside.mp4');
  fs.writeFileSync(outside, 'secret', 'utf8');
  const outsideMessage = "The download finished, but the file wasn't inside the download folder.";

  env.writeScenario({ version: '2026.08.19', download: { exitCode: 0, markerPath: outside } });
  host.send({ id: 'out1', action: 'download', url: YOUTUBE_URL });
  const first = await host.waitFor((m) => m.id === 'out1' && m.event === 'done', 10_000, 'outside marker');
  assert.equal(first.ok, false);
  assert.equal(first.error.code, 'DOWNLOAD_FAILED');
  assert.equal(first.error.message, outsideMessage);

  const link = path.join(env.downloads, 'escape.mp4');
  fs.symlinkSync(outside, link);
  env.writeScenario({ version: '2026.08.19', download: { exitCode: 0, markerPath: link } });
  host.send({ id: 'out2', action: 'download', url: YOUTUBE_URL });
  const second = await host.waitFor((m) => m.id === 'out2' && m.event === 'done', 10_000, 'symlink escape');
  assert.equal(second.ok, false);
  assert.equal(second.error.code, 'DOWNLOAD_FAILED');
  assert.equal(second.error.message, outsideMessage);
});

test('requests: malformed JSON, unknown actions and invalid URLs stay protocol-only', async (t) => {
  const env = setupTestDir(t, { version: '2026.08.19' });
  const host = new HostHarness(env.baseEnv);
  t.after(() => host.stop());

  const badJson = Buffer.from('{not json', 'utf8');
  const frame = Buffer.alloc(4 + badJson.length);
  if (ENDIAN === 'BE') frame.writeUInt32BE(badJson.length, 0);
  else frame.writeUInt32LE(badJson.length, 0);
  badJson.copy(frame, 4);
  host.sendRaw(frame);
  const bad = await host.waitFor((m) => m.event === 'error' && m.id === null, 10_000, 'bad json error');
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'BAD_REQUEST');

  host.send({ id: 'u1', action: 'bogus' });
  const unknown = await host.waitFor((m) => m.id === 'u1' && m.event === 'error', 10_000, 'unknown action');
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'UNKNOWN_ACTION');

  host.send({ id: 'p1', action: 'probe', url: 'ftp://example.com/video' });
  const invalidProbe = await host.waitFor((m) => m.id === 'p1' && m.event === 'probe', 10_000, 'invalid probe url');
  assert.equal(invalidProbe.ok, false);
  assert.equal(invalidProbe.error.code, 'INVALID_URL');

  host.send({ id: 'd1', action: 'download', url: 'not a url' });
  const invalidDownload = await host.waitFor((m) => m.id === 'd1' && m.event === 'done', 10_000, 'invalid download url');
  assert.equal(invalidDownload.ok, false);
  assert.equal(invalidDownload.error.code, 'INVALID_URL');

  host.send({ id: 's1', action: 'status' });
  const status = await host.waitFor((m) => m.id === 's1' && m.event === 'status', 10_000, 'status after errors');
  assert.equal(status.ok, true);
  assert.deepEqual(host.decodeErrors, []);
  assert.equal(host.decoder.buffer.length, 0);
});

test('requests: a multi-megabyte request id is rejected without echoing it', async (t) => {
  const env = setupTestDir(t, { version: '2026.08.19' });
  const host = new HostHarness(env.baseEnv);
  t.after(() => host.stop());

  const hugeId = 'x'.repeat(2 * 1024 * 1024);
  // The outbound encoder caps frames at 1 MiB, so write the oversized inbound frame by hand.
  const body = Buffer.from(JSON.stringify({ id: hugeId, action: 'status' }), 'utf8');
  const header = Buffer.alloc(4);
  if (ENDIAN === 'BE') header.writeUInt32BE(body.length, 0);
  else header.writeUInt32LE(body.length, 0);
  const before = host.rawStdoutLength;
  host.sendRaw(Buffer.concat([header, body]));
  const reply = await host.waitFor(
    (m) => m.event === 'error' && m.id === null && m.ok === false && m.error?.code === 'BAD_REQUEST',
    10_000,
    'oversized id rejection',
  );
  const rawReplyBytes = host.rawStdoutLength - before;
  assert.equal(reply.id, null);
  assert.match(reply.error.detail, /request id/i);
  assert.ok(rawReplyBytes > 0, 'expected a reply frame');
  assert.ok(rawReplyBytes < 64 * 1024, `reply frame was ${rawReplyBytes} bytes, expected far below 1 MiB`);

  // Normal short string and finite numeric ids are still echoed unchanged.
  host.send({ id: 'ok-short', action: 'status' });
  const shortStatus = await host.waitFor(
    (m) => m.id === 'ok-short' && m.event === 'status',
    10_000,
    'short id status',
  );
  assert.equal(shortStatus.ok, true);
  host.send({ id: 7, action: 'status' });
  const numericStatus = await host.waitFor(
    (m) => m.id === 7 && m.event === 'status',
    10_000,
    'numeric id status',
  );
  assert.equal(numericStatus.ok, true);
  assert.deepEqual(host.decodeErrors, []);
});

test('lifecycle: closing stdin kills the running child and host exits', async (t) => {
  const env = setupTestDir(t, {
    version: '2026.08.19',
    download: {
      lines: ['__YTDLP_PROGRESS__ downloading 10 100 NA 5 10'],
      sleepMs: 60_000,
    },
  });
  const host = new HostHarness(env.baseEnv);
  t.after(() => host.stop());

  host.send({ id: 'kill1', action: 'download', url: YOUTUBE_URL });
  await host.waitFor((m) => m.id === 'kill1' && m.event === 'progress', 10_000, 'running download progress');
  const pid = Number(fs.readFileSync(env.pidFile, 'utf8'));
  assert.ok(pid > 0, 'expected a child pid');
  assert.doesNotThrow(() => process.kill(pid, 0));

  host.closeStdin();
  const exit = await host.waitExit(5000);
  assert.equal(exit.code, 0);
  await waitForPidGone(pid, 2000);
  assert.equal(
    host.events.some((event) => event.id === 'kill1' && event.event === 'done'),
    false,
  );
});

test('lifecycle: SIGTERM to the host kills the running child and exits', async (t) => {
  const env = setupTestDir(t, {
    version: '2026.08.19',
    download: {
      lines: ['__YTDLP_PROGRESS__ downloading 10 100 NA 5 10'],
      sleepMs: 60_000,
    },
  });
  const host = new HostHarness(env.baseEnv);
  t.after(() => host.stop());

  host.send({ id: 'term1', action: 'download', url: YOUTUBE_URL });
  await host.waitFor((m) => m.id === 'term1' && m.event === 'progress', 10_000, 'running download progress');
  const pid = Number(fs.readFileSync(env.pidFile, 'utf8'));
  host.child.kill('SIGTERM');
  const exit = await host.waitExit(5000);
  assert.equal(exit.code, 0);
  await waitForPidGone(pid, 2000);
});

test('lifecycle: host escalates to SIGKILL after 1.5 s when the child ignores SIGTERM', async (t) => {
  const env = setupTestDir(t, {
    version: '2026.08.19',
    download: {
      lines: ['__YTDLP_PROGRESS__ downloading 10 100 NA 5 10'],
      sleepMs: 60_000,
      ignoreSigterm: true,
    },
  });
  const host = new HostHarness(env.baseEnv);
  t.after(() => host.stop());

  host.send({ id: 'kill2', action: 'download', url: YOUTUBE_URL });
  await host.waitFor((m) => m.id === 'kill2' && m.event === 'progress', 10_000, 'running download progress');
  const pid = Number(fs.readFileSync(env.pidFile, 'utf8'));
  host.closeStdin();
  const exit = await host.waitExit(6000);
  assert.equal(exit.code, 0);
  await waitForPidGone(pid, 2000);
});

test('lifecycle: closing stdin kills yt-dlp descendants in its process group', async (t) => {
  const env = setupTestDir(t, { version: '2026.08.19' });
  const customYtdlp = writeGrandchildYtdlp(env.root);
  const grandchildPidFile = path.join(env.root, 'grandchild.pid');
  const hostEnv = withEnv(env.baseEnv, {
    YTDLP_BIN: customYtdlp,
    FAKE_GRANDCHILD_PID_FILE: grandchildPidFile,
  });
  const host = new HostHarness(hostEnv);
  t.after(() => host.stop());
  t.after(() => cleanupPids([readPidFile(env.pidFile), readPidFile(grandchildPidFile)]));

  host.send({ id: 'gc1', action: 'download', url: YOUTUBE_URL });
  await host.waitFor((m) => m.id === 'gc1' && m.event === 'progress', 10_000, 'grandchild download progress');
  const childPid = await waitForPidFile(env.pidFile);
  const grandchildPid = await waitForPidFile(grandchildPidFile);
  assert.notEqual(childPid, grandchildPid);
  assert.doesNotThrow(() => process.kill(childPid, 0));
  assert.doesNotThrow(() => process.kill(grandchildPid, 0));

  host.closeStdin();
  const exit = await host.waitExit(5000);
  assert.equal(exit.code, 0);
  await waitForPidGone(childPid, 2000);
  await waitForPidGone(grandchildPid, 2000);
});

test('lifecycle: SIGTERM also stops a hanging version check child and its descendant', async (t) => {
  const env = setupTestDir(t, { version: '2026.08.19' });
  const customYtdlp = writeGrandchildYtdlp(env.root);
  const grandchildPidFile = path.join(env.root, 'grandchild.pid');
  const hostEnv = withEnv(env.baseEnv, {
    YTDLP_BIN: customYtdlp,
    FAKE_GRANDCHILD_PID_FILE: grandchildPidFile,
  });
  const host = new HostHarness(hostEnv);
  t.after(() => host.stop());
  t.after(() => cleanupPids([readPidFile(env.pidFile), readPidFile(grandchildPidFile)]));

  host.send({ id: 'st1', action: 'status' });
  const childPid = await waitForPidFile(env.pidFile);
  const grandchildPid = await waitForPidFile(grandchildPidFile);
  assert.doesNotThrow(() => process.kill(childPid, 0));
  assert.doesNotThrow(() => process.kill(grandchildPid, 0));

  host.child.kill('SIGTERM');
  const exit = await host.waitExit(5000);
  assert.equal(exit.code, 0);
  await waitForPidGone(childPid, 2000);
  await waitForPidGone(grandchildPid, 2000);
});

test('lifecycle: escalates to SIGKILL for a grandchild that survives its parent and SIGTERM', async (t) => {
  const env = setupTestDir(t, { version: '2026.08.19' });
  const customYtdlp = writeGrandchildYtdlp(env.root);
  const grandchildPidFile = path.join(env.root, 'grandchild.pid');
  const hostEnv = withEnv(env.baseEnv, {
    YTDLP_BIN: customYtdlp,
    FAKE_GRANDCHILD_PID_FILE: grandchildPidFile,
    FAKE_GRANDCHILD_IGNORE_SIGTERM: '1',
  });
  const host = new HostHarness(hostEnv);
  t.after(() => host.stop());
  t.after(() => cleanupPids([readPidFile(env.pidFile), readPidFile(grandchildPidFile)]));

  host.send({ id: 'gc2', action: 'download', url: YOUTUBE_URL });
  await host.waitFor((m) => m.id === 'gc2' && m.event === 'progress', 10_000, 'escalation download progress');
  const childPid = await waitForPidFile(env.pidFile);
  const grandchildPid = await waitForPidFile(grandchildPidFile);
  assert.doesNotThrow(() => process.kill(childPid, 0));
  assert.doesNotThrow(() => process.kill(grandchildPid, 0));
  // Give the grandchild time to install its SIGTERM handler.
  await new Promise((resolve) => setTimeout(resolve, 300));

  const started = Date.now();
  host.closeStdin();
  const exit = await host.waitExit(6000);
  const elapsed = Date.now() - started;
  assert.equal(exit.code, 0);
  assert.ok(elapsed >= 1200, `expected SIGKILL escalation delay, elapsed ${elapsed}ms`);
  await waitForPidGone(childPid, 2000);
  await waitForPidGone(grandchildPid, 2000);
});
