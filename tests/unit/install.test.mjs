import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  InstallerError,
  USAGE,
  computeExtensionId,
  parseArgs,
  install,
  uninstall,
  resolveBrowserDirs,
  registryAddArgs,
  registryDeleteArgs,
  windowsRegistryKeys,
} from '../../scripts/lib/install-lib.mjs';
import { encodeMessage, MessageDecoder } from '../../host/lib/protocol.mjs';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const realProjectRoot = path.resolve(testDir, '..', '..');
const constants = JSON.parse(
  fs.readFileSync(path.join(realProjectRoot, 'shared', 'constants.json'), 'utf8'),
);
const CLI_PATH = path.join(realProjectRoot, 'scripts', 'install.mjs');

function writeExecutable(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
}

function makeFakeTool(filePath, { ytdlp = false } = {}) {
  const script = ytdlp
    ? [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then echo "2026.08.19"; exit 0; fi',
        'exit 1',
        '',
      ].join('\n')
    : [
        '#!/bin/sh',
        'if [ "$1" = "-version" ]; then echo "ffmpeg version 9.0.1 Copyright"; exit 0; fi',
        'exit 1',
        '',
      ].join('\n');
  writeExecutable(filePath, script);
  return filePath;
}

function makeTempProject(t, { manifestKey = constants.extensionKey, omitManifest = false, projectName = 'project' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-install-project-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectRoot = path.join(root, projectName);
  fs.mkdirSync(path.join(projectRoot, 'extension'), { recursive: true });
  if (!omitManifest) {
    fs.writeFileSync(
      path.join(projectRoot, 'extension', 'manifest.json'),
      `${JSON.stringify(
        {
          manifest_version: 3,
          name: constants.extensionName,
          version: constants.extensionVersion,
          key: manifestKey,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
  }
  fs.cpSync(path.join(realProjectRoot, 'host'), path.join(projectRoot, 'host'), { recursive: true });
  return { root, projectRoot };
}

function makeInstallContext(t, { project = {} } = {}) {
  const temp = makeTempProject(t, project);
  const home = path.join(temp.root, 'home');
  const xdg = path.join(temp.root, 'xdg');
  const downloads = path.join(temp.root, 'downloads');
  const configDir = path.join(temp.root, 'config');
  const browserOne = path.join(temp.root, 'browsers', 'google-chrome');
  const browserTwo = path.join(temp.root, 'browsers', 'chromium');
  const emptyNix = path.join(temp.root, 'empty-nix-store');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(xdg, { recursive: true });
  fs.mkdirSync(downloads, { recursive: true });
  fs.mkdirSync(browserOne, { recursive: true });
  fs.mkdirSync(browserTwo, { recursive: true });

  const toolsDir = path.join(temp.root, 'tools');
  const ytdlp = makeFakeTool(path.join(toolsDir, 'yt-dlp'), { ytdlp: true });
  const ffmpeg = makeFakeTool(path.join(toolsDir, 'ffmpeg'));

  const env = {
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    PATH: '',
    YTDLP_DOWNLOADER_NIX_STORE: emptyNix,
  };

  return {
    ...temp,
    home,
    xdg,
    downloads,
    configDir,
    browserOne,
    browserTwo,
    emptyNix,
    toolsDir,
    ytdlp,
    ffmpeg,
    env,
  };
}

function buildOptions(ctx, overrides = {}) {
  const logs = [];
  const options = {
    projectRoot: ctx.projectRoot,
    ytdlp: ctx.ytdlp,
    ffmpeg: ctx.ffmpeg,
    downloadDir: ctx.downloads,
    configDir: ctx.configDir,
    browserDirs: [ctx.browserOne, ctx.browserTwo],
    env: ctx.env,
    platform: 'linux',
    nodePath: process.execPath,
    dryRun: false,
    uninstall: false,
    log: (line) => logs.push(line),
    ...overrides,
  };
  return { options, logs };
}

function manifestPathFor(browserDir) {
  return path.join(browserDir, 'NativeMessagingHosts', `${constants.hostName}.json`);
}

function listDir(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).map((entry) => entry.name).sort();
}

function readFileIfExists(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function runLauncherStatus(launcherPath, env, { timeoutMs = 8000, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(launcherPath, [], { stdio: ['pipe', 'pipe', 'pipe'], env, cwd });
    const messages = [];
    let stderr = '';
    const decoder = new MessageDecoder({
      onMessage: (message) => {
        messages.push(message);
        if (message.event === 'status') child.stdin.end();
      },
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`launcher timed out. stderr=${stderr}`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => decoder.push(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, messages, stderr });
    });
    child.stdin.on('error', () => {});
    child.stdin.write(encodeMessage({ id: 'launcher-status', action: 'status' }));
  });
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test('computeExtensionId matches shared/constants.json and the manifest key algorithm', () => {
  const id = computeExtensionId(constants.extensionKey);
  assert.equal(id, constants.extensionId);
  assert.match(id, /^[a-p]{32}$/);

  const der = Buffer.from(constants.extensionKey, 'base64');
  const digest = createHash('sha256').update(der).digest();
  let expected = '';
  for (let byteIndex = 0; byteIndex < 16; byteIndex += 1) {
    expected += String.fromCharCode(97 + (digest[byteIndex] >> 4));
    expected += String.fromCharCode(97 + (digest[byteIndex] & 0x0f));
  }
  assert.equal(id, expected);

  assert.throws(() => computeExtensionId(''), InstallerError);
  assert.throws(() => computeExtensionId('not base64!!!'), InstallerError);
});

test('parseArgs: handles contract flags, repeats, unknown flags and missing values', () => {
  assert.deepEqual(parseArgs([]), {
    dryRun: false,
    uninstall: false,
    help: false,
    ytdlp: null,
    ffmpeg: null,
    downloadDir: null,
    configDir: null,
    browserDirs: [],
  });

  assert.deepEqual(
    parseArgs([
      '--dry-run',
      '--ytdlp',
      '/x/yt-dlp',
      '--ffmpeg=/y/ffmpeg',
      '--download-dir',
      '/d',
      '--config-dir=/c',
      '--browser-dir',
      '/b1',
      '--browser-dir=/b2',
      '--uninstall',
    ]),
    {
      dryRun: true,
      uninstall: true,
      help: false,
      ytdlp: '/x/yt-dlp',
      ffmpeg: '/y/ffmpeg',
      downloadDir: '/d',
      configDir: '/c',
      browserDirs: ['/b1', '/b2'],
    },
  );
  assert.equal(parseArgs(['--help']).help, true);
  assert.equal(parseArgs(['-h']).help, true);
  assert.ok(USAGE.includes('--uninstall'));
  assert.throws(() => parseArgs(['--nope']), InstallerError);
  assert.throws(() => parseArgs(['--ytdlp']), InstallerError);
  assert.throws(() => parseArgs(['--browser-dir']), InstallerError);
});

test('resolveBrowserDirs: explicit dirs win, real browser paths are found, fallback warns', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ytdlp-browser-dirs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const xdg = path.join(root, 'xdg');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(xdg, { recursive: true });
  const env = { HOME: home, XDG_CONFIG_HOME: xdg };

  assert.deepEqual(resolveBrowserDirs({ browserDirs: ['/tmp/a', '/tmp/a', '/tmp/b'], env, platform: 'linux' }), [
    '/tmp/a',
    '/tmp/b',
  ]);

  const warnings = [];
  assert.deepEqual(
    resolveBrowserDirs({ env, platform: 'linux', warn: (line) => warnings.push(line) }),
    [path.join(xdg, 'google-chrome')],
  );
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes(path.join(xdg, 'google-chrome')));
  assert.ok(warnings[0].includes('--browser-dir'));

  for (const dir of [
    'google-chrome-beta',
    'chromium',
    'BraveSoftware/Brave-Browser',
    'BraveSoftware/Brave-Browser-Beta',
    'microsoft-edge-dev',
    'vivaldi-snapshot',
    'opera-developer',
  ]) {
    fs.mkdirSync(path.join(xdg, dir), { recursive: true });
  }
  const foundWarnings = [];
  assert.deepEqual(
    resolveBrowserDirs({ env, platform: 'linux', warn: (line) => foundWarnings.push(line) }),
    [
      path.join(xdg, 'google-chrome-beta'),
      path.join(xdg, 'chromium'),
      path.join(xdg, 'BraveSoftware', 'Brave-Browser'),
      path.join(xdg, 'BraveSoftware', 'Brave-Browser-Beta'),
      path.join(xdg, 'microsoft-edge-dev'),
      path.join(xdg, 'vivaldi-snapshot'),
      path.join(xdg, 'opera-developer'),
    ],
  );
  assert.deepEqual(foundWarnings, []);

  const appSupport = path.join(home, 'Library', 'Application Support');
  fs.mkdirSync(path.join(appSupport, 'Google', 'Chrome Beta'), { recursive: true });
  fs.mkdirSync(path.join(appSupport, 'BraveSoftware', 'Brave-Browser'), { recursive: true });
  assert.deepEqual(resolveBrowserDirs({ env, platform: 'darwin' }), [
    path.join(appSupport, 'Google', 'Chrome Beta'),
    path.join(appSupport, 'BraveSoftware', 'Brave-Browser'),
  ]);
});

// ---------------------------------------------------------------------------
// Install / uninstall
// ---------------------------------------------------------------------------

test('install --dry-run detects tools and writes nothing', async (t) => {
  const ctx = makeInstallContext(t);
  const { options, logs } = buildOptions(ctx, { dryRun: true });
  const result = await install(options);

  assert.equal(result.dryRun, true);
  assert.equal(result.extensionId, constants.extensionId);
  assert.equal(result.ytdlpPath, ctx.ytdlp);
  assert.equal(result.ffmpegPath, ctx.ffmpeg);
  assert.equal(result.downloadDir, ctx.downloads);
  assert.equal(result.actions.length, 4);
  assert.equal(fs.existsSync(ctx.configDir), false);
  assert.equal(fs.existsSync(path.join(ctx.browserOne, 'NativeMessagingHosts')), false);
  assert.equal(fs.existsSync(path.join(ctx.browserTwo, 'NativeMessagingHosts')), false);
  assert.ok(logs.some((line) => line.includes('[dry-run]') && line.includes(path.join(ctx.configDir, 'config.json'))));
  assert.ok(logs.some((line) => line.includes('[dry-run]') && line.includes(path.join(ctx.configDir, 'run-host.sh'))));
  assert.ok(logs.some((line) => line.includes(ctx.ytdlp)));
  assert.ok(logs.some((line) => line.includes(ctx.ffmpeg)));
});

test('install writes config, executable launcher and native manifests', async (t) => {
  const ctx = makeInstallContext(t);
  const { options, logs } = buildOptions(ctx);
  const result = await install(options);

  assert.equal(result.dryRun, false);
  assert.equal(result.extensionId, constants.extensionId);

  const configPath = path.join(ctx.configDir, 'config.json');
  const launcherPath = path.join(ctx.configDir, 'run-host.sh');
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')), {
    ytdlpPath: ctx.ytdlp,
    ffmpegPath: ctx.ffmpeg,
    downloadDir: ctx.downloads,
  });

  const launcher = fs.readFileSync(launcherPath, 'utf8');
  assert.ok(launcher.startsWith('#!/bin/sh\n'));
  assert.ok(launcher.includes(process.execPath), 'launcher must contain absolute node path');
  assert.ok(
    launcher.includes(path.join(ctx.projectRoot, 'host', 'native_host.mjs')),
    'launcher must contain absolute host path',
  );
  assert.ok(launcher.includes('if [ -z "${YTDLP_DOWNLOADER_CONFIG:-}" ]; then'));
  assert.ok(launcher.includes(`export YTDLP_DOWNLOADER_CONFIG='${configPath}'`));
  assert.equal(fs.statSync(launcherPath).mode & 0o777, 0o755);

  for (const browserDir of [ctx.browserOne, ctx.browserTwo]) {
    const manifestPath = manifestPathFor(browserDir);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.name, constants.hostName);
    assert.equal(manifest.type, 'stdio');
    assert.equal(manifest.path, launcherPath);
    assert.equal(typeof manifest.description, 'string');
    assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${constants.extensionId}/`]);
  }

  assert.ok(logs.includes(`Wrote ${configPath}`));
  assert.ok(logs.includes(`Wrote ${launcherPath}`));
  assert.ok(logs.includes(`Wrote ${manifestPathFor(ctx.browserOne)}`));
  assert.ok(logs.includes(`Wrote ${manifestPathFor(ctx.browserTwo)}`));

  // The generated launcher actually starts the host and answers status.
  const launcherEnv = {
    ...ctx.env,
    PATH: '',
    YTDLP_DOWNLOADER_CONFIG: configPath,
    YTDLP_BIN: ctx.ytdlp,
    FFMPEG_BIN: ctx.ffmpeg,
    YTDLP_DOWNLOAD_DIR: ctx.downloads,
  };
  const run = await runLauncherStatus(launcherPath, launcherEnv);
  assert.equal(run.code, 0, `launcher failed: ${run.stderr}`);
  const status = run.messages.find((message) => message.event === 'status');
  assert.ok(status, `expected a status event, got ${JSON.stringify(run.messages)}`);
  assert.equal(status.ok, true);
  assert.equal(status.status.ytdlp.path, ctx.ytdlp);
  assert.equal(status.status.ffmpeg.path, ctx.ffmpeg);
  assert.equal(status.status.downloadDir, ctx.downloads);
});

test('launcher pins a custom config dir when launched by Chrome, explicit env override wins', async (t) => {
  const ctx = makeInstallContext(t);
  const customConfigDir = path.join(ctx.root, "custom config's dir");
  const customDownloads = path.join(ctx.root, 'custom downloads');
  const { options } = buildOptions(ctx, {
    configDir: customConfigDir,
    downloadDir: customDownloads,
    browserDirs: [ctx.browserOne],
  });
  await install(options);

  const configPath = path.join(customConfigDir, 'config.json');
  const launcherPath = path.join(customConfigDir, 'run-host.sh');
  assert.ok(fs.existsSync(configPath));
  const unrelatedCwd = path.join(ctx.root, 'unrelated-cwd');
  fs.mkdirSync(unrelatedCwd, { recursive: true });

  const launcherEnv = {
    ...ctx.env,
    PATH: '',
    YTDLP_BIN: ctx.ytdlp,
    FFMPEG_BIN: ctx.ffmpeg,
  };
  delete launcherEnv.YTDLP_DOWNLOADER_CONFIG;
  delete launcherEnv.YTDLP_DOWNLOAD_DIR;
  delete launcherEnv.XDG_DOWNLOAD_DIR;

  const run = await runLauncherStatus(launcherPath, launcherEnv, { cwd: unrelatedCwd });
  assert.equal(run.code, 0, `launcher failed: ${run.stderr}`);
  const status = run.messages.find((message) => message.event === 'status');
  assert.ok(status, `expected a status event, got ${JSON.stringify(run.messages)}`);
  assert.equal(status.ok, true);
  assert.equal(status.status.downloadDir, customDownloads);
  assert.equal(status.status.ytdlp.path, ctx.ytdlp);
  assert.equal(status.status.ffmpeg.path, ctx.ffmpeg);

  // An explicit YTDLP_DOWNLOADER_CONFIG in the environment is preserved.
  const otherDownloads = path.join(ctx.root, 'other-downloads');
  const otherConfigPath = path.join(ctx.root, 'other-config.json');
  fs.writeFileSync(
    otherConfigPath,
    JSON.stringify({ ytdlpPath: ctx.ytdlp, ffmpegPath: ctx.ffmpeg, downloadDir: otherDownloads }),
    'utf8',
  );
  const overrideRun = await runLauncherStatus(
    launcherPath,
    { ...launcherEnv, YTDLP_DOWNLOADER_CONFIG: otherConfigPath },
    { cwd: unrelatedCwd },
  );
  assert.equal(overrideRun.code, 0, `override launcher failed: ${overrideRun.stderr}`);
  const overrideStatus = overrideRun.messages.find((message) => message.event === 'status');
  assert.ok(overrideStatus, `expected a status event, got ${JSON.stringify(overrideRun.messages)}`);
  assert.equal(overrideStatus.status.downloadDir, otherDownloads);
});

test('install auto-detects existing browser dirs and defaults to google-chrome', async (t) => {
  const ctx = makeInstallContext(t);
  fs.mkdirSync(path.join(ctx.xdg, 'chromium'), { recursive: true });
  fs.mkdirSync(path.join(ctx.xdg, 'BraveSoftware', 'Brave-Browser'), { recursive: true });

  const { options } = buildOptions(ctx, { browserDirs: [] });
  const result = await install(options);
  assert.deepEqual(result.browserDirs, [
    path.join(ctx.xdg, 'chromium'),
    path.join(ctx.xdg, 'BraveSoftware', 'Brave-Browser'),
  ]);
  assert.ok(fs.existsSync(manifestPathFor(path.join(ctx.xdg, 'chromium'))));
  assert.ok(fs.existsSync(manifestPathFor(path.join(ctx.xdg, 'BraveSoftware', 'Brave-Browser'))));
  assert.equal(fs.existsSync(path.join(ctx.xdg, 'google-chrome')), false);

  const ctxDefault = makeInstallContext(t);
  const xdgDownloads = path.join(ctxDefault.root, 'xdg-downloads');
  const envWithDownloads = { ...ctxDefault.env, XDG_DOWNLOAD_DIR: xdgDownloads };
  const { options: defaultOptions, logs: defaultLogs } = buildOptions(ctxDefault, {
    browserDirs: [],
    downloadDir: null,
    env: envWithDownloads,
  });
  const defaultResult = await install(defaultOptions);
  assert.deepEqual(defaultResult.browserDirs, [path.join(ctxDefault.xdg, 'google-chrome')]);
  assert.ok(fs.existsSync(manifestPathFor(path.join(ctxDefault.xdg, 'google-chrome'))));
  assert.ok(
    defaultLogs.some(
      (line) => line.includes('Warning:') && line.includes(path.join(ctxDefault.xdg, 'google-chrome')),
    ),
  );
  assert.ok(defaultLogs.some((line) => line.includes('--browser-dir')));
  assert.equal(defaultResult.downloadDir, xdgDownloads);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(ctxDefault.configDir, 'config.json'), 'utf8')),
    {
      ytdlpPath: ctxDefault.ytdlp,
      ffmpegPath: ctxDefault.ffmpeg,
      downloadDir: xdgDownloads,
    },
  );
});

test('install detects tools from env, PATH and Nix store; explicit flags win', async (t) => {
  const ctx = makeInstallContext(t);
  const binDir = path.join(ctx.root, 'path-bin');
  const pathYtdlp = makeFakeTool(path.join(binDir, 'yt-dlp'), { ytdlp: true });
  const pathFfmpeg = makeFakeTool(path.join(binDir, 'ffmpeg'));

  // PATH discovery when no explicit flags or env overrides are set.
  {
    const { options } = buildOptions(ctx, {
      ytdlp: null,
      ffmpeg: null,
      browserDirs: [ctx.browserOne],
      env: { ...ctx.env, PATH: binDir },
      configDir: path.join(ctx.root, 'config-path'),
    });
    const result = await install(options);
    assert.equal(result.ytdlpPath, pathYtdlp);
    assert.equal(result.ffmpegPath, pathFfmpeg);
  }

  // Env overrides beat PATH.
  const envYtdlp = makeFakeTool(path.join(ctx.root, 'env-tools', 'yt-dlp'), { ytdlp: true });
  const envFfmpeg = makeFakeTool(path.join(ctx.root, 'env-tools', 'ffmpeg'));
  {
    const { options } = buildOptions(ctx, {
      ytdlp: null,
      ffmpeg: null,
      browserDirs: [ctx.browserOne],
      env: {
        ...ctx.env,
        PATH: binDir,
        YTDLP_BIN: envYtdlp,
        FFMPEG_BIN: envFfmpeg,
      },
      configDir: path.join(ctx.root, 'config-env'),
    });
    const result = await install(options);
    assert.equal(result.ytdlpPath, envYtdlp);
    assert.equal(result.ffmpegPath, envFfmpeg);
  }

  // Explicit flags beat env overrides.
  {
    const { options } = buildOptions(ctx, {
      browserDirs: [ctx.browserOne],
      env: {
        ...ctx.env,
        PATH: binDir,
        YTDLP_BIN: envYtdlp,
        FFMPEG_BIN: envFfmpeg,
      },
      configDir: path.join(ctx.root, 'config-explicit'),
    });
    const result = await install(options);
    assert.equal(result.ytdlpPath, ctx.ytdlp);
    assert.equal(result.ffmpegPath, ctx.ffmpeg);
  }

  // NixOS fallback for ffmpeg skips headless builds.
  const store = path.join(ctx.root, 'nix-store');
  makeFakeTool(path.join(store, 'aaaa-ffmpeg-headless-9.0.1-bin', 'bin', 'ffmpeg'));
  const goodFfmpeg = makeFakeTool(path.join(store, 'bbbb-ffmpeg-9.0.1-bin', 'bin', 'ffmpeg'));
  {
    const { options } = buildOptions(ctx, {
      ytdlp: ctx.ytdlp,
      ffmpeg: null,
      browserDirs: [ctx.browserOne],
      env: { ...ctx.env, PATH: '', YTDLP_DOWNLOADER_NIX_STORE: store },
      configDir: path.join(ctx.root, 'config-nix'),
    });
    const result = await install(options);
    assert.equal(result.ffmpegPath, goodFfmpeg);
  }
});

test('install reinstall is idempotent with stable files, modes and directory contents', async (t) => {
  const ctx = makeInstallContext(t);
  const snapshot = () => ({
    config: readFileIfExists(path.join(ctx.configDir, 'config.json')),
    launcher: readFileIfExists(path.join(ctx.configDir, 'run-host.sh')),
    launcherMode: fs.statSync(path.join(ctx.configDir, 'run-host.sh')).mode & 0o777,
    manifestOne: readFileIfExists(manifestPathFor(ctx.browserOne)),
    manifestTwo: readFileIfExists(manifestPathFor(ctx.browserTwo)),
    configDirEntries: listDir(ctx.configDir),
    browserOneEntries: listDir(path.join(ctx.browserOne, 'NativeMessagingHosts')),
    browserTwoEntries: listDir(path.join(ctx.browserTwo, 'NativeMessagingHosts')),
  });

  const first = buildOptions(ctx);
  await install(first.options);
  const afterFirst = snapshot();
  assert.deepEqual(afterFirst.configDirEntries, ['config.json', 'run-host.sh']);
  assert.deepEqual(afterFirst.browserOneEntries, [`${constants.hostName}.json`]);

  const second = buildOptions(ctx);
  await install(second.options);
  const afterSecond = snapshot();
  assert.deepEqual(afterSecond, afterFirst);
  assert.equal(afterSecond.launcherMode, 0o755);
  assert.ok(second.logs.includes(`Wrote ${path.join(ctx.configDir, 'config.json')}`));
});

test('uninstall removes only generated files, supports dry-run and is repeatable', async (t) => {
  const ctx = makeInstallContext(t);
  const { options } = buildOptions(ctx);
  await install(options);

  const configPath = path.join(ctx.configDir, 'config.json');
  const launcherPath = path.join(ctx.configDir, 'run-host.sh');
  const manifestOne = manifestPathFor(ctx.browserOne);
  const manifestTwo = manifestPathFor(ctx.browserTwo);
  const generated = [configPath, launcherPath, manifestOne, manifestTwo];

  // Unrelated files that must survive.
  const configNote = path.join(ctx.configDir, 'notes.txt');
  fs.writeFileSync(configNote, 'keep me', 'utf8');
  const browserFile = path.join(ctx.browserOne, 'Local State');
  fs.writeFileSync(browserFile, 'keep me too', 'utf8');
  const downloadFile = path.join(ctx.downloads, 'keep.mp4');
  fs.writeFileSync(downloadFile, 'video', 'utf8');

  // Dry-run uninstall leaves everything in place.
  const dry = buildOptions(ctx, { dryRun: true });
  const dryResult = await uninstall(dry.options);
  assert.equal(dryResult.dryRun, true);
  assert.deepEqual([...dryResult.wouldRemove].sort(), [...generated].sort());
  assert.equal(dryResult.removed.length, 0);
  for (const filePath of generated) assert.ok(fs.existsSync(filePath), `${filePath} must remain`);
  assert.ok(dry.logs.some((line) => line.includes('[dry-run] Would remove') && line.includes(configPath)));

  // Real uninstall.
  const real = buildOptions(ctx);
  const realResult = await uninstall(real.options);
  assert.deepEqual([...realResult.removed].sort(), [...generated].sort());
  for (const filePath of generated) {
    assert.equal(fs.existsSync(filePath), false, `${filePath} should be removed`);
    assert.ok(real.logs.includes(`Removed ${filePath}`), `log should print Removed ${filePath}`);
  }

  // Directories and unrelated files stay.
  assert.equal(fs.existsSync(ctx.configDir), true);
  assert.equal(fs.existsSync(ctx.browserOne), true);
  assert.equal(fs.existsSync(ctx.browserTwo), true);
  assert.equal(fs.readFileSync(configNote, 'utf8'), 'keep me');
  assert.equal(fs.readFileSync(browserFile, 'utf8'), 'keep me too');
  assert.equal(fs.readFileSync(downloadFile, 'utf8'), 'video');
  assert.ok(fs.existsSync(path.join(ctx.projectRoot, 'extension', 'manifest.json')));
  assert.ok(fs.existsSync(path.join(ctx.projectRoot, 'host', 'native_host.mjs')));

  // Second uninstall is a no-op.
  const again = buildOptions(ctx);
  const againResult = await uninstall(again.options);
  assert.equal(againResult.removed.length, 0);
  assert.equal(again.logs.some((line) => line.startsWith('Removed ')), false);
});

test('install fails with actionable errors when tools or manifest are missing', async (t) => {
  // Missing yt-dlp.
  {
    const ctx = makeInstallContext(t);
    const { options } = buildOptions(ctx, { ytdlp: null, env: { ...ctx.env, PATH: '' } });
    await assert.rejects(
      install(options),
      (err) => err instanceof InstallerError && /yt-dlp/.test(err.message) && /--ytdlp/.test(err.message),
    );
    assert.equal(fs.existsSync(ctx.configDir), false);
    assert.equal(fs.existsSync(path.join(ctx.browserOne, 'NativeMessagingHosts')), false);
  }

  // Missing ffmpeg.
  {
    const ctx = makeInstallContext(t);
    const { options } = buildOptions(ctx, { ffmpeg: null, env: { ...ctx.env, PATH: '' } });
    await assert.rejects(
      install(options),
      (err) => err instanceof InstallerError && /ffmpeg/.test(err.message) && /--ffmpeg/.test(err.message),
    );
    assert.equal(fs.existsSync(ctx.configDir), false);
  }

  // Invalid explicit --ytdlp never falls back to PATH.
  {
    const ctx = makeInstallContext(t);
    const missing = path.join(ctx.root, 'no-such-ytdlp');
    const { options } = buildOptions(ctx, {
      ytdlp: missing,
      env: { ...ctx.env, PATH: ctx.toolsDir },
    });
    await assert.rejects(
      install(options),
      (err) => err instanceof InstallerError && err.message.includes(missing) && /--ytdlp/.test(err.message),
    );
    assert.equal(fs.existsSync(ctx.configDir), false);
  }

  // Missing extension manifest.
  {
    const ctx = makeInstallContext(t, { project: { omitManifest: true } });
    const { options } = buildOptions(ctx);
    await assert.rejects(
      install(options),
      (err) => err instanceof InstallerError && /manifest\.json/.test(err.message),
    );
    assert.equal(fs.existsSync(ctx.configDir), false);
  }
});

// ---------------------------------------------------------------------------
// Windows install / uninstall (simulated platform, injected registry runner)
// ---------------------------------------------------------------------------

const WINDOWS_HOST_KEYS = [
  `Software\\Google\\Chrome\\NativeMessagingHosts\\${constants.hostName}`,
  `Software\\Chromium\\NativeMessagingHosts\\${constants.hostName}`,
  `Software\\Microsoft\\Edge\\NativeMessagingHosts\\${constants.hostName}`,
  `Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${constants.hostName}`,
  `Software\\Vivaldi\\NativeMessagingHosts\\${constants.hostName}`,
];

function makeWindowsContext(t, { projectName = 'project' } = {}) {
  const temp = makeTempProject(t, { projectName });
  const home = path.join(temp.root, 'Users', 'dani');
  const appData = path.join(home, 'AppData', 'Roaming');
  const localAppData = path.join(home, 'AppData', 'Local');
  const downloads = path.join(home, 'Downloads');
  fs.mkdirSync(home, { recursive: true });
  const toolsDir = path.join(temp.root, 'tools');
  const ytdlp = makeFakeTool(path.join(toolsDir, 'yt-dlp.exe'), { ytdlp: true });
  const ffmpeg = makeFakeTool(path.join(toolsDir, 'ffmpeg.exe'));
  const env = {
    USERPROFILE: home,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    PATH: toolsDir,
    PATHEXT: '.EXE;.CMD;.BAT;.COM',
    YTDLP_DOWNLOADER_NIX_STORE: path.join(temp.root, 'empty-nix-store'),
  };
  const configDir = path.join(appData, 'ytdlp-chrome-downloader');
  return { ...temp, home, appData, localAppData, downloads, toolsDir, ytdlp, ffmpeg, env, configDir };
}

function buildWindowsOptions(ctx, overrides = {}) {
  const logs = [];
  const options = {
    projectRoot: ctx.projectRoot,
    ytdlp: ctx.ytdlp,
    ffmpeg: ctx.ffmpeg,
    downloadDir: null,
    configDir: null,
    browserDirs: [],
    env: ctx.env,
    platform: 'win32',
    nodePath: process.execPath,
    dryRun: false,
    log: (line) => logs.push(line),
    ...overrides,
  };
  return { options, logs };
}

function makeRegistryStub({ failKeys = {} } = {}) {
  const calls = [];
  const run = (call) => {
    calls.push(call);
    const failure = failKeys[call.key];
    if (failure) return { status: 1, stdout: '', stderr: failure };
    return { status: 0, stdout: '', stderr: '' };
  };
  return { calls, run };
}

test('win32 registry helpers: exact keys, reg.exe arguments and usage text', () => {
  assert.deepEqual(windowsRegistryKeys().map((entry) => entry.key), WINDOWS_HOST_KEYS);
  assert.deepEqual(
    windowsRegistryKeys().map((entry) => entry.browser),
    ['Chrome', 'Chromium', 'Edge', 'Brave', 'Vivaldi'],
  );
  assert.deepEqual(registryAddArgs(WINDOWS_HOST_KEYS[0], 'C:\\cfg\\host.json'), [
    'add',
    `HKCU\\${WINDOWS_HOST_KEYS[0]}`,
    '/ve',
    '/t',
    'REG_SZ',
    '/d',
    'C:\\cfg\\host.json',
    '/f',
  ]);
  assert.deepEqual(registryDeleteArgs(WINDOWS_HOST_KEYS[1]), [
    'delete',
    `HKCU\\${WINDOWS_HOST_KEYS[1]}`,
    '/f',
  ]);
  // An already-prefixed key is not double-prefixed.
  assert.equal(registryAddArgs(`HKCU\\${WINDOWS_HOST_KEYS[0]}`, 'C:\\cfg\\host.json')[1], `HKCU\\${WINDOWS_HOST_KEYS[0]}`);
  assert.ok(USAGE.includes('run-host.cmd'));
  assert.ok(USAGE.includes('HKCU'));
  assert.ok(USAGE.includes('--browser-dir'));
});

test('install win32: writes config, run-host.cmd, manifest and registers HKCU keys', async (t) => {
  const ctx = makeWindowsContext(t);
  const registry = makeRegistryStub();
  const { options, logs } = buildWindowsOptions(ctx, { registryRunner: registry.run });
  const result = await install(options);

  const configPath = path.join(ctx.configDir, 'config.json');
  const launcherPath = path.join(ctx.configDir, 'run-host.cmd');
  const manifestPath = path.join(ctx.configDir, `${constants.hostName}.json`);
  const hostPath = path.join(ctx.projectRoot, 'host', 'native_host.mjs');

  assert.equal(result.platform, 'win32');
  assert.equal(result.configDir, ctx.configDir);
  assert.equal(result.configPath, configPath);
  assert.equal(result.launcherPath, launcherPath);
  assert.equal(result.downloadDir, ctx.downloads);
  assert.deepEqual(result.browserDirs, []);
  assert.deepEqual(result.manifests, [manifestPath]);
  assert.deepEqual(result.registryEntries.map((entry) => entry.key), WINDOWS_HOST_KEYS);
  for (const entry of result.registryEntries) assert.equal(entry.manifestPath, manifestPath);
  assert.deepEqual(listDir(ctx.configDir), [`${constants.hostName}.json`, 'config.json', 'run-host.cmd']);

  assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')), {
    ytdlpPath: ctx.ytdlp,
    ffmpegPath: ctx.ffmpeg,
    downloadDir: ctx.downloads,
  });

  const launcher = fs.readFileSync(launcherPath, 'utf8');
  assert.equal(/[^\r]\n/.test(launcher), false, 'launcher must use CRLF line endings');
  assert.equal(/\r(?!\n)/.test(launcher), false, 'launcher must not contain bare CR');
  assert.ok(launcher.endsWith('\r\n'));
  assert.deepEqual(launcher.split('\r\n'), [
    '@echo off',
    `if not defined YTDLP_DOWNLOADER_CONFIG set "YTDLP_DOWNLOADER_CONFIG=${configPath}"`,
    `"${process.execPath}" "${hostPath}" %*`,
    '',
  ]);
  assert.equal(fs.existsSync(path.join(ctx.configDir, 'run-host.sh')), false);

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.name, constants.hostName);
  assert.equal(manifest.type, 'stdio');
  assert.equal(manifest.path, launcherPath);
  assert.equal(typeof manifest.description, 'string');
  assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${constants.extensionId}/`]);

  assert.deepEqual(registry.calls.map((call) => call.key), WINDOWS_HOST_KEYS);
  for (const call of registry.calls) {
    assert.deepEqual(call.args, [
      'add',
      `HKCU\\${call.key}`,
      '/ve',
      '/t',
      'REG_SZ',
      '/d',
      manifestPath,
      '/f',
    ]);
    assert.equal(call.env, ctx.env);
  }

  assert.ok(logs.includes(`Wrote ${configPath}`));
  assert.ok(logs.includes(`Wrote ${launcherPath}`));
  assert.ok(logs.includes(`Wrote ${manifestPath}`));
  for (const key of WINDOWS_HOST_KEYS) {
    assert.ok(logs.includes(`Registered HKCU\\${key} -> ${manifestPath}`), `expected log for ${key}`);
  }
});

test('install win32: discovers yt-dlp.exe and ffmpeg.exe from PATH using PATHEXT', async (t) => {
  const ctx = makeWindowsContext(t);
  const registry = makeRegistryStub();
  const { options } = buildWindowsOptions(ctx, {
    ytdlp: null,
    ffmpeg: null,
    registryRunner: registry.run,
  });
  const result = await install(options);
  assert.equal(result.ytdlpPath, ctx.ytdlp);
  assert.equal(result.ffmpegPath, ctx.ffmpeg);
});

test('install win32: dry-run logs writes and registry keys, touches nothing', async (t) => {
  const ctx = makeWindowsContext(t);
  const registry = makeRegistryStub();
  const { options, logs } = buildWindowsOptions(ctx, {
    dryRun: true,
    registryRunner: registry.run,
  });
  const result = await install(options);

  const configPath = path.join(ctx.configDir, 'config.json');
  const launcherPath = path.join(ctx.configDir, 'run-host.cmd');
  const manifestPath = path.join(ctx.configDir, `${constants.hostName}.json`);
  assert.equal(result.dryRun, true);
  assert.equal(fs.existsSync(ctx.configDir), false);
  assert.equal(registry.calls.length, 0);
  assert.deepEqual(result.actions.map((action) => action.type), [
    'write',
    'write',
    'write',
    'registry-add',
    'registry-add',
    'registry-add',
    'registry-add',
    'registry-add',
  ]);
  assert.ok(logs.includes(`[dry-run] Would write ${configPath}`));
  assert.ok(logs.includes(`[dry-run] Would write ${launcherPath}`));
  assert.ok(logs.includes(`[dry-run] Would write ${manifestPath}`));
  for (const key of WINDOWS_HOST_KEYS) {
    assert.ok(logs.includes(`[dry-run] Would register HKCU\\${key} -> ${manifestPath}`), `expected log for ${key}`);
  }
});

test('install win32: a failed registry call throws InstallerError with the key and detail', async (t) => {
  const ctx = makeWindowsContext(t);
  const failingKey = WINDOWS_HOST_KEYS[2];
  const registry = makeRegistryStub({
    failKeys: { [failingKey]: 'ERROR: Access is denied.\r\n' },
  });
  const { options } = buildWindowsOptions(ctx, { registryRunner: registry.run });
  await assert.rejects(
    install(options),
    (err) =>
      err instanceof InstallerError &&
      err.message.includes(failingKey) &&
      err.message.includes('Access is denied'),
  );
  assert.deepEqual(registry.calls.map((call) => call.key), WINDOWS_HOST_KEYS.slice(0, 3));
});

test('install win32: paths with spaces and percent signs are quoted and escaped', async (t) => {
  const ctx = makeWindowsContext(t, { projectName: 'project dir with spaces' });
  const customConfigDir = path.join(ctx.root, 'Program Data', 'yt dlp 100%', 'config');
  const registry = makeRegistryStub();
  const { options } = buildWindowsOptions(ctx, {
    configDir: customConfigDir,
    registryRunner: registry.run,
  });
  const result = await install(options);

  const configPath = path.join(customConfigDir, 'config.json');
  const launcherPath = path.join(customConfigDir, 'run-host.cmd');
  const manifestPath = path.join(customConfigDir, `${constants.hostName}.json`);
  const hostPath = path.join(ctx.projectRoot, 'host', 'native_host.mjs');
  assert.ok(ctx.projectRoot.includes('project dir with spaces'));
  assert.ok(hostPath.includes(' '));
  assert.equal(result.configPath, configPath);
  assert.equal(result.launcherPath, launcherPath);
  assert.ok(fs.existsSync(manifestPath));

  const launcher = fs.readFileSync(launcherPath, 'utf8');
  assert.deepEqual(launcher.split('\r\n'), [
    '@echo off',
    `if not defined YTDLP_DOWNLOADER_CONFIG set "YTDLP_DOWNLOADER_CONFIG=${configPath.replace(/%/g, '%%')}"`,
    `"${process.execPath}" "${hostPath}" %*`,
    '',
  ]);
  assert.ok(launcher.includes('100%%'));
  assert.ok(launcher.includes(`"${hostPath}"`));

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.path, launcherPath);
  assert.equal(manifest.allowed_origins[0], `chrome-extension://${constants.extensionId}/`);
  assert.equal(registry.calls.length, WINDOWS_HOST_KEYS.length);
  assert.equal(registry.calls[0].args[0], 'add');
  assert.equal(registry.calls[0].args[6], manifestPath);
});

test('win32: --browser-dir is rejected for install and uninstall', async (t) => {
  const ctx = makeWindowsContext(t);
  const registry = makeRegistryStub();
  const browserDir = path.join(ctx.root, 'browsers', 'chrome');
  fs.mkdirSync(browserDir, { recursive: true });
  const { options } = buildWindowsOptions(ctx, {
    browserDirs: [browserDir],
    registryRunner: registry.run,
  });
  await assert.rejects(
    install(options),
    (err) =>
      err instanceof InstallerError &&
      err.message.includes('--browser-dir') &&
      err.message.includes('Windows') &&
      err.message.includes('HKCU'),
  );
  assert.equal(fs.existsSync(ctx.configDir), false);
  assert.equal(registry.calls.length, 0);

  const { options: uninstallOptions } = buildWindowsOptions(ctx, {
    browserDirs: [browserDir],
    registryRunner: registry.run,
  });
  await assert.rejects(uninstall(uninstallOptions), InstallerError);
  assert.equal(registry.calls.length, 0);

  // resolveBrowserDirs targets no browser folders on win32.
  assert.deepEqual(resolveBrowserDirs({ env: ctx.env, platform: 'win32' }), []);
  assert.throws(
    () => resolveBrowserDirs({ env: ctx.env, platform: 'win32', browserDirs: [browserDir] }),
    InstallerError,
  );
});

test('uninstall win32: removes generated files and registry keys, tolerates missing entries', async (t) => {
  const ctx = makeWindowsContext(t);
  const installRegistry = makeRegistryStub();
  const { options } = buildWindowsOptions(ctx, { registryRunner: installRegistry.run });
  await install(options);

  const configPath = path.join(ctx.configDir, 'config.json');
  const launcherPath = path.join(ctx.configDir, 'run-host.cmd');
  const manifestPath = path.join(ctx.configDir, `${constants.hostName}.json`);
  const generated = [configPath, launcherPath, manifestPath];
  const keepNote = path.join(ctx.configDir, 'notes.txt');
  fs.writeFileSync(keepNote, 'keep me', 'utf8');

  // Dry-run touches nothing and calls no registry command.
  const dryRegistry = makeRegistryStub();
  const { options: dryOptions, logs: dryLogs } = buildWindowsOptions(ctx, {
    dryRun: true,
    registryRunner: dryRegistry.run,
  });
  const dryResult = await uninstall(dryOptions);
  assert.equal(dryResult.dryRun, true);
  assert.equal(dryRegistry.calls.length, 0);
  assert.deepEqual([...dryResult.wouldRemove].sort(), [...generated].sort());
  assert.deepEqual(dryResult.wouldRemoveRegistryKeys, WINDOWS_HOST_KEYS);
  assert.equal(dryResult.removed.length, 0);
  assert.equal(dryResult.registryRemoved.length, 0);
  for (const target of generated) assert.ok(fs.existsSync(target), `${target} must remain`);
  assert.ok(dryLogs.includes(`[dry-run] Would remove ${configPath}`));
  for (const key of WINDOWS_HOST_KEYS) {
    assert.ok(dryLogs.includes(`[dry-run] Would remove HKCU\\${key}`), `expected dry-run log for ${key}`);
  }

  // Real uninstall: the Brave key is already gone.
  const missingKey = WINDOWS_HOST_KEYS[3];
  const missingDetail = 'ERROR: The system was unable to find the specified registry key or value.';
  const deleteRegistry = makeRegistryStub({ failKeys: { [missingKey]: missingDetail } });
  const { options: realOptions, logs: realLogs } = buildWindowsOptions(ctx, {
    registryRunner: deleteRegistry.run,
  });
  const realResult = await uninstall(realOptions);
  assert.deepEqual([...realResult.removed].sort(), [...generated].sort());
  for (const target of generated) {
    assert.equal(fs.existsSync(target), false, `${target} should be removed`);
    assert.ok(realLogs.includes(`Removed ${target}`));
  }
  assert.deepEqual(deleteRegistry.calls.map((call) => call.key), WINDOWS_HOST_KEYS);
  for (const call of deleteRegistry.calls) {
    assert.deepEqual(call.args, ['delete', `HKCU\\${call.key}`, '/f']);
  }
  assert.deepEqual(realResult.registryKeys, WINDOWS_HOST_KEYS);
  assert.deepEqual(realResult.registryRemoved, WINDOWS_HOST_KEYS.filter((key) => key !== missingKey));
  assert.deepEqual(realResult.registrySkipped, [missingKey]);
  assert.ok(realLogs.includes(`Removed HKCU\\${WINDOWS_HOST_KEYS[0]}`));
  assert.ok(realLogs.includes(`Skipped HKCU\\${missingKey}: ${missingDetail}`));

  // The config folder and unrelated files stay.
  assert.equal(fs.existsSync(ctx.configDir), true);
  assert.equal(fs.readFileSync(keepNote, 'utf8'), 'keep me');

  // A second uninstall skips the missing files and keys without throwing.
  const againRegistry = makeRegistryStub({
    failKeys: Object.fromEntries(WINDOWS_HOST_KEYS.map((key) => [key, 'ERROR: not found'])),
  });
  const { options: againOptions } = buildWindowsOptions(ctx, { registryRunner: againRegistry.run });
  const againResult = await uninstall(againOptions);
  assert.equal(againResult.removed.length, 0);
  assert.equal(againResult.registryRemoved.length, 0);
  assert.deepEqual([...againResult.skipped].sort(), [...generated].sort());
  assert.deepEqual(againResult.registrySkipped, WINDOWS_HOST_KEYS);
});

test('CLI entry: node scripts/install.mjs handles help, install, uninstall and bad flags', (t) => {
  const help = spawnSync(process.execPath, [CLI_PATH, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes('Usage: node scripts/install.mjs'));

  const bad = spawnSync(process.execPath, [CLI_PATH, '--nope'], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.ok(bad.stderr.includes('Unknown option'));

  const ctx = makeInstallContext(t);
  const cliEnv = {
    ...process.env,
    HOME: ctx.home,
    XDG_CONFIG_HOME: ctx.xdg,
    PATH: '',
    YTDLP_DOWNLOADER_NIX_STORE: ctx.emptyNix,
    YTDLP_DOWNLOADER_PROJECT_ROOT: ctx.projectRoot,
  };
  for (const key of ['XDG_DOWNLOAD_DIR', 'YTDLP_BIN', 'FFMPEG_BIN', 'YTDLP_DOWNLOAD_DIR', 'YTDLP_DOWNLOADER_CONFIG']) {
    delete cliEnv[key];
  }

  const installRun = spawnSync(
    process.execPath,
    [
      CLI_PATH,
      '--ytdlp',
      ctx.ytdlp,
      '--ffmpeg',
      ctx.ffmpeg,
      '--download-dir',
      ctx.downloads,
      '--config-dir',
      ctx.configDir,
      '--browser-dir',
      ctx.browserOne,
    ],
    { encoding: 'utf8', env: cliEnv },
  );
  assert.equal(installRun.status, 0, `install CLI failed: ${installRun.stderr}`);
  assert.ok(installRun.stdout.includes(`Wrote ${path.join(ctx.configDir, 'config.json')}`));
  assert.ok(fs.existsSync(path.join(ctx.configDir, 'config.json')));
  assert.ok(fs.existsSync(path.join(ctx.configDir, 'run-host.sh')));
  assert.ok(fs.existsSync(manifestPathFor(ctx.browserOne)));

  const uninstallRun = spawnSync(
    process.execPath,
    [CLI_PATH, '--uninstall', '--config-dir', ctx.configDir, '--browser-dir', ctx.browserOne],
    { encoding: 'utf8', env: cliEnv },
  );
  assert.equal(uninstallRun.status, 0, `uninstall CLI failed: ${uninstallRun.stderr}`);
  assert.ok(uninstallRun.stdout.includes(`Removed ${path.join(ctx.configDir, 'config.json')}`));
  assert.equal(fs.existsSync(path.join(ctx.configDir, 'config.json')), false);
  assert.equal(fs.existsSync(path.join(ctx.configDir, 'run-host.sh')), false);
  assert.equal(fs.existsSync(manifestPathFor(ctx.browserOne)), false);

  // CLI failure for missing tools is nonzero and actionable.
  const failRun = spawnSync(
    process.execPath,
    [CLI_PATH, '--dry-run', '--ytdlp', ctx.ytdlp, '--ffmpeg', path.join(ctx.root, 'missing-ffmpeg')],
    { encoding: 'utf8', env: cliEnv },
  );
  assert.notEqual(failRun.status, 0);
  assert.ok(/ffmpeg/.test(failRun.stderr));
});
