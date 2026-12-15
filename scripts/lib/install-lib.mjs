// Native messaging host installer/uninstaller library.
// Uses injected env/platform/log/options so unit tests can run against temp dirs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  HOST_NAME,
  NATIVE_HOSTS_DIR_NAME,
  defaultConfigDir,
  defaultDownloadDir,
  discoverTool,
  getToolVersion,
  isExecutableFile,
  resolveUserPath,
} from '../../host/lib/config.mjs';

export class InstallerError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = 'InstallerError';
    this.exitCode = exitCode;
  }
}

export const USAGE = `Usage: node scripts/install.mjs [options]

Options:
  --dry-run              Show what would change without writing anything
  --ytdlp <path>         Path to the yt-dlp executable
  --ffmpeg <path>        Path to the ffmpeg executable
  --download-dir <dir>   Folder where videos are saved
  --config-dir <dir>     Folder for config.json and the launcher (run-host.sh,
                         or run-host.cmd on Windows)
  --browser-dir <dir>    Browser config dir to install into (repeatable,
                         Linux and macOS only)
  --uninstall            Remove generated files (and HKCU registry entries on
                         Windows)
  --help, -h             Show this help

On Windows the host manifest is written to %APPDATA%\\ytdlp-chrome-downloader
and registered under HKCU for Chrome, Chromium, Edge, Brave and Vivaldi. No
admin rights are needed.`;

export const WINDOWS_LAUNCHER_NAME = 'run-host.cmd';
export const POSIX_LAUNCHER_NAME = 'run-host.sh';

export const WINDOWS_BROWSER_DIR_ERROR =
  '--browser-dir is not supported on Windows. Windows registers the native host under HKCU ' +
  '(HKEY_CURRENT_USER) for Chrome, Chromium, Edge, Brave and Vivaldi, so no browser config ' +
  'folder is needed. Re-run without --browser-dir.';

// Standard Chromium-family native messaging registry roots (HKCU).
export const WINDOWS_REGISTRY_ROOTS = [
  { browser: 'Chrome', root: 'Software\\Google\\Chrome\\NativeMessagingHosts' },
  { browser: 'Chromium', root: 'Software\\Chromium\\NativeMessagingHosts' },
  { browser: 'Edge', root: 'Software\\Microsoft\\Edge\\NativeMessagingHosts' },
  { browser: 'Brave', root: 'Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts' },
  { browser: 'Vivaldi', root: 'Software\\Vivaldi\\NativeMessagingHosts' },
];

/** Registry keys (under HKCU) that point each browser at the host manifest. */
export function windowsRegistryKeys(hostName = HOST_NAME) {
  return WINDOWS_REGISTRY_ROOTS.map((entry) => ({
    browser: entry.browser,
    key: `${entry.root}\\${hostName}`,
  }));
}

function fullRegistryKey(key) {
  const text = String(key);
  return /^(HKCU|HKLM|HKCR|HKU|HKCC)\\/i.test(text) ? text : `HKCU\\${text}`;
}

export function registryAddArgs(key, manifestPath) {
  return ['add', fullRegistryKey(key), '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f'];
}

export function registryDeleteArgs(key) {
  return ['delete', fullRegistryKey(key), '/f'];
}

/** Default registry runner: runs reg.exe with windowsHide, injectable for tests. */
export function defaultRegistryRunner({ key, args, env = process.env } = {}) {
  void key;
  const result = spawnSync('reg.exe', args, { encoding: 'utf8', windowsHide: true, env });
  return {
    status: result.status,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
    error: result.error || null,
  };
}

function registryFailureDetail(outcome) {
  if (!outcome) return 'the registry runner returned no result';
  if (outcome.error && outcome.error.message) return outcome.error.message;
  const stderr = typeof outcome.stderr === 'string' ? outcome.stderr.trim() : '';
  if (stderr) return stderr;
  const stdout = typeof outcome.stdout === 'string' ? outcome.stdout.trim() : '';
  if (stdout) return stdout;
  return `reg exited with status ${outcome.status}`;
}

function assertRegistrySuccess(outcome, key, action) {
  if (outcome && outcome.status === 0 && !outcome.error) return;
  throw new InstallerError(
    `Couldn't ${action} the native messaging host under HKCU\\${key}: ${registryFailureDetail(outcome)}`,
  );
}

function defaultLog(line) {
  process.stdout.write(`${line}\n`);
}

export function defaultProjectRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
}

/** Chrome extension ID: SHA-256 of DER SPKI key, first 16 bytes, nibbles mapped 0-15 -> a-p. */
export function computeExtensionId(key) {
  const cleaned = String(key || '').replace(/\s+/g, '');
  if (!cleaned || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new InstallerError('manifest key is missing or not valid base64.');
  }
  const der = Buffer.from(cleaned, 'base64');
  if (der.length === 0) throw new InstallerError('manifest key decoded to an empty value.');
  const digest = createHash('sha256').update(der).digest();
  let id = '';
  for (let index = 0; index < 16; index += 1) {
    id += String.fromCharCode(97 + (digest[index] >> 4));
    id += String.fromCharCode(97 + (digest[index] & 0x0f));
  }
  return id;
}

export function parseArgs(argv = []) {
  const result = {
    dryRun: false,
    uninstall: false,
    help: false,
    ytdlp: null,
    ffmpeg: null,
    downloadDir: null,
    configDir: null,
    browserDirs: [],
  };
  const valueFlags = new Map([
    ['--ytdlp', 'ytdlp'],
    ['--ffmpeg', 'ffmpeg'],
    ['--download-dir', 'downloadDir'],
    ['--config-dir', 'configDir'],
  ]);

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--dry-run') {
      result.dryRun = true;
      continue;
    }
    if (arg === '--uninstall') {
      result.uninstall = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      result.help = true;
      continue;
    }
    if (arg === '--browser-dir' || arg.startsWith('--browser-dir=')) {
      let value;
      if (arg === '--browser-dir') {
        index += 1;
        value = argv[index];
        if (value === undefined) throw new InstallerError('--browser-dir needs a directory value.');
      } else {
        value = arg.slice('--browser-dir='.length);
      }
      if (!value) throw new InstallerError('--browser-dir needs a directory value.');
      result.browserDirs.push(value);
      continue;
    }
    const equalsIndex = arg.indexOf('=');
    if (arg.startsWith('--') && equalsIndex > 0) {
      const flag = arg.slice(0, equalsIndex);
      const value = arg.slice(equalsIndex + 1);
      if (!valueFlags.has(flag)) {
        throw new InstallerError(`Unknown option: ${flag}. Run with --help for usage.`);
      }
      if (!value) throw new InstallerError(`${flag} needs a value.`);
      result[valueFlags.get(flag)] = value;
      continue;
    }
    if (valueFlags.has(arg)) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new InstallerError(`${arg} needs a value.`);
      }
      result[valueFlags.get(arg)] = value;
      index += 1;
      continue;
    }
    throw new InstallerError(
      `${arg.startsWith('-') ? 'Unknown option' : 'Unknown argument'}: ${arg}. Run with --help for usage.`,
    );
  }
  return result;
}

function browserConfigRoot(env, platform) {
  const home = env.HOME || os.homedir();
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support');
  if (env.XDG_CONFIG_HOME) return resolveUserPath(env.XDG_CONFIG_HOME, env);
  return path.join(home, '.config');
}

const BROWSER_DIRS = {
  darwin: [
    'Google/Chrome',
    'Google/Chrome Beta',
    'Google/Chrome Canary',
    'Chromium',
    'BraveSoftware/Brave-Browser',
    'BraveSoftware/Brave-Browser-Beta',
    'BraveSoftware/Brave-Browser-Nightly',
    'Microsoft Edge',
    'Microsoft Edge Beta',
    'Microsoft Edge Dev',
    'Vivaldi',
    'Vivaldi Snapshot',
    'com.operasoftware.Opera',
  ],
  linux: [
    'google-chrome',
    'google-chrome-beta',
    'google-chrome-unstable',
    'chromium',
    'BraveSoftware/Brave-Browser',
    'BraveSoftware/Brave-Browser-Beta',
    'BraveSoftware/Brave-Browser-Nightly',
    'microsoft-edge',
    'microsoft-edge-beta',
    'microsoft-edge-dev',
    'vivaldi',
    'vivaldi-snapshot',
    'opera',
    'opera-beta',
    'opera-developer',
  ],
};

const DEFAULT_BROWSER_DIR = {
  darwin: 'Google/Chrome',
  linux: 'google-chrome',
};

/**
 * Explicit --browser-dir entries win. Otherwise target existing Chrome-family
 * config dirs, falling back to google-chrome if none exist.
 */
export function resolveBrowserDirs({
  browserDirs = [],
  env = process.env,
  platform = process.platform,
  warn = () => {},
} = {}) {
  if (platform === 'win32') {
    if (Array.isArray(browserDirs) && browserDirs.length > 0) {
      throw new InstallerError(WINDOWS_BROWSER_DIR_ERROR);
    }
    return [];
  }
  if (Array.isArray(browserDirs) && browserDirs.length > 0) {
    const resolved = [];
    for (const dir of browserDirs) {
      const full = resolveUserPath(dir, env);
      if (!resolved.includes(full)) resolved.push(full);
    }
    return resolved;
  }
  const key = platform === 'darwin' ? 'darwin' : 'linux';
  const root = browserConfigRoot(env, platform);
  const existing = [];
  for (const name of BROWSER_DIRS[key]) {
    const full = path.join(root, name);
    try {
      if (fs.statSync(full).isDirectory()) existing.push(full);
    } catch {
      // not present
    }
  }
  if (existing.length > 0) return existing;
  const fallback = path.join(root, DEFAULT_BROWSER_DIR[key]);
  warn(
    `No Chrome-family browser config folder found. Falling back to ${fallback}. ` +
      'If your browser stores its profile elsewhere (for example Flatpak or Snap), pass --browser-dir <dir> and re-run.',
  );
  return [fallback];
}

function resolveConfigDir({ configDir, env, platform }) {
  if (typeof configDir === 'string' && configDir.trim()) {
    return resolveUserPath(configDir.trim(), env);
  }
  return defaultConfigDir(env, platform);
}

function detectNodePath({ nodePath }, env) {
  const resolved = nodePath ? resolveUserPath(nodePath, env) : process.execPath;
  if (!isExecutableFile(resolved)) {
    throw new InstallerError(`Node was not found or is not executable at ${resolved}.`);
  }
  return resolved;
}

function detectToolForInstall(kind, { explicit }, { env, platform }) {
  const label = kind === 'ytdlp' ? 'yt-dlp' : 'ffmpeg';
  if (typeof explicit === 'string' && explicit.trim()) {
    const resolved = resolveUserPath(explicit.trim(), env);
    if (!isExecutableFile(resolved)) {
      throw new InstallerError(
        `${label} was not found or is not executable at ${resolved}. Install ${label} or pass --${kind} <path>.`,
      );
    }
    return resolved;
  }
  const found = discoverTool(kind, { env, platform, config: {} });
  if (!found) {
    throw new InstallerError(
      `${label} wasn't found. Install ${label} or pass --${kind} <path>, then run the installer again.`,
    );
  }
  return found;
}

function detectDownloadDir(options, env, platform) {
  if (typeof options.downloadDir === 'string' && options.downloadDir.trim()) {
    return resolveUserPath(options.downloadDir.trim(), env);
  }
  if (env.YTDLP_DOWNLOAD_DIR) return resolveUserPath(env.YTDLP_DOWNLOAD_DIR, env);
  return defaultDownloadDir(env, platform);
}

function readExtensionId(projectRoot) {
  const manifestPath = path.join(projectRoot, 'extension', 'manifest.json');
  let raw;
  try {
    raw = fs.readFileSync(manifestPath, 'utf8');
  } catch {
    throw new InstallerError(`Couldn't read ${manifestPath}. Run the installer from the project checkout.`);
  }
  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch {
    throw new InstallerError(`Couldn't parse ${manifestPath} as JSON.`);
  }
  if (!manifest || typeof manifest.key !== 'string' || !manifest.key.trim()) {
    throw new InstallerError(`${manifestPath} doesn't contain a "key" field; the extension ID can't be computed.`);
  }
  return computeExtensionId(manifest.key);
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function buildLauncher(nodePath, hostPath, configPath) {
  return [
    '#!/bin/sh',
    '# Generated by the ytdlp-chrome-downloader installer.',
    'if [ -z "${YTDLP_DOWNLOADER_CONFIG:-}" ]; then',
    `  export YTDLP_DOWNLOADER_CONFIG=${shellQuote(configPath)}`,
    'fi',
    `exec ${shellQuote(nodePath)} ${shellQuote(hostPath)} "$@"`,
    '',
  ].join('\n');
}

/** Escape a value for a batch file: % becomes %%. */
function escapeBatchValue(value) {
  return String(value).replace(/%/g, '%%');
}

/** Windows launcher (run-host.cmd) with CRLF lines. */
function buildWindowsLauncher(nodePath, hostPath, configPath) {
  const lines = [
    '@echo off',
    `if not defined YTDLP_DOWNLOADER_CONFIG set "YTDLP_DOWNLOADER_CONFIG=${escapeBatchValue(configPath)}"`,
    `"${escapeBatchValue(nodePath)}" "${escapeBatchValue(hostPath)}" %*`,
  ];
  return `${lines.join('\r\n')}\r\n`;
}

function buildNativeManifest({ launcherPath, extensionId }) {
  return `${JSON.stringify(
    {
      name: HOST_NAME,
      description: 'Native messaging host for the yt-dlp Downloader extension',
      path: launcherPath,
      type: 'stdio',
      allowed_origins: [`chrome-extension://${extensionId}/`],
    },
    null,
    2,
  )}\n`;
}

/** Install config.json, the launcher and the native host registration. */
export async function install(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const isWindows = platform === 'win32';
  const log = options.log || defaultLog;
  const dryRun = Boolean(options.dryRun);
  const projectRoot = path.resolve(options.projectRoot || defaultProjectRoot());
  const runRegistry = options.registryRunner || defaultRegistryRunner;

  if (isWindows && Array.isArray(options.browserDirs) && options.browserDirs.length > 0) {
    throw new InstallerError(WINDOWS_BROWSER_DIR_ERROR);
  }

  const nodePath = detectNodePath({ nodePath: options.nodePath }, env);
  const ytdlpPath = detectToolForInstall('ytdlp', { explicit: options.ytdlp }, { env, platform });
  const ffmpegPath = detectToolForInstall('ffmpeg', { explicit: options.ffmpeg }, { env, platform });
  const downloadDir = detectDownloadDir(options, env, platform);
  const extensionId = readExtensionId(projectRoot);

  const hostPath = path.join(projectRoot, 'host', 'native_host.mjs');
  try {
    if (!fs.statSync(hostPath).isFile()) throw new Error('not a file');
  } catch {
    throw new InstallerError(`Native host not found at ${hostPath}.`);
  }

  const configDir = resolveConfigDir({ configDir: options.configDir, env, platform });
  const configPath = path.join(configDir, 'config.json');
  const launcherPath = path.join(configDir, isWindows ? WINDOWS_LAUNCHER_NAME : POSIX_LAUNCHER_NAME);
  const browserDirs = resolveBrowserDirs({
    browserDirs: options.browserDirs,
    env,
    platform,
    warn: (line) => log(`Warning: ${line}`),
  });
  const manifestTargets = isWindows
    ? [{ browserDir: null, manifestPath: path.join(configDir, `${HOST_NAME}.json`) }]
    : browserDirs.map((browserDir) => ({
        browserDir,
        manifestPath: path.join(browserDir, NATIVE_HOSTS_DIR_NAME, `${HOST_NAME}.json`),
      }));
  const registryEntries = isWindows
    ? windowsRegistryKeys().map((entry) => ({
        ...entry,
        manifestPath: manifestTargets[0].manifestPath,
      }))
    : [];

  const configContent = `${JSON.stringify({ ytdlpPath, ffmpegPath, downloadDir }, null, 2)}\n`;
  const launcherContent = isWindows
    ? buildWindowsLauncher(nodePath, hostPath, configPath)
    : buildLauncher(nodePath, hostPath, configPath);
  const manifestContent = buildNativeManifest({ launcherPath, extensionId });

  const [ytdlpVersion, ffmpegVersion] = await Promise.all([
    getToolVersion('ytdlp', ytdlpPath, { env, timeoutMs: 5000 }),
    getToolVersion('ffmpeg', ffmpegPath, { env, timeoutMs: 5000 }),
  ]);

  log(`Node: ${nodePath} (${process.version})`);
  log(`yt-dlp: ${ytdlpPath}${ytdlpVersion ? ` (${ytdlpVersion})` : ''}`);
  log(`ffmpeg: ${ffmpegPath}${ffmpegVersion ? ` (${ffmpegVersion})` : ''}`);
  log(`Download directory: ${downloadDir}`);
  log(`Extension ID: ${extensionId}`);

  const actions = [];
  const result = {
    dryRun,
    platform,
    projectRoot,
    nodePath,
    ytdlpPath,
    ffmpegPath,
    downloadDir,
    extensionId,
    configDir,
    configPath,
    launcherPath,
    browserDirs,
    manifests: manifestTargets.map((target) => target.manifestPath),
    registryEntries,
    actions,
  };

  if (dryRun) {
    log(`[dry-run] Would write ${configPath}`);
    actions.push({ type: 'write', path: configPath });
    log(`[dry-run] Would write ${launcherPath}`);
    actions.push({ type: 'write', path: launcherPath });
    for (const target of manifestTargets) {
      log(`[dry-run] Would write ${target.manifestPath}`);
      actions.push({ type: 'write', path: target.manifestPath });
    }
    for (const entry of registryEntries) {
      log(`[dry-run] Would register HKCU\\${entry.key} -> ${entry.manifestPath}`);
      actions.push({ type: 'registry-add', key: entry.key, path: entry.manifestPath });
    }
    return result;
  }

  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(configPath, configContent, 'utf8');
  actions.push({ type: 'write', path: configPath });
  log(`Wrote ${configPath}`);

  if (isWindows) {
    fs.writeFileSync(launcherPath, launcherContent, 'utf8');
  } else {
    fs.writeFileSync(launcherPath, launcherContent, { encoding: 'utf8', mode: 0o755 });
    fs.chmodSync(launcherPath, 0o755);
  }
  actions.push({ type: 'write', path: launcherPath });
  log(`Wrote ${launcherPath}`);

  for (const target of manifestTargets) {
    fs.mkdirSync(path.dirname(target.manifestPath), { recursive: true });
    fs.writeFileSync(target.manifestPath, manifestContent, 'utf8');
    actions.push({ type: 'write', path: target.manifestPath });
    log(`Wrote ${target.manifestPath}`);
  }

  for (const entry of registryEntries) {
    const outcome = runRegistry({
      key: entry.key,
      args: registryAddArgs(entry.key, entry.manifestPath),
      env,
    });
    assertRegistrySuccess(outcome, entry.key, 'register');
    actions.push({ type: 'registry-add', key: entry.key, path: entry.manifestPath });
    log(`Registered HKCU\\${entry.key} -> ${entry.manifestPath}`);
  }

  return result;
}

/** Remove only the generated files and (on Windows) the HKCU registry entries. */
export async function uninstall(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const isWindows = platform === 'win32';
  const log = options.log || defaultLog;
  const dryRun = Boolean(options.dryRun);
  const runRegistry = options.registryRunner || defaultRegistryRunner;

  if (isWindows && Array.isArray(options.browserDirs) && options.browserDirs.length > 0) {
    throw new InstallerError(WINDOWS_BROWSER_DIR_ERROR);
  }

  const configDir = resolveConfigDir({ configDir: options.configDir, env, platform });
  const browserDirs = resolveBrowserDirs({
    browserDirs: options.browserDirs,
    env,
    platform,
    warn: (line) => log(`Warning: ${line}`),
  });
  const manifestPaths = isWindows
    ? [path.join(configDir, `${HOST_NAME}.json`)]
    : browserDirs.map((browserDir) => path.join(browserDir, NATIVE_HOSTS_DIR_NAME, `${HOST_NAME}.json`));
  const targets = [
    path.join(configDir, 'config.json'),
    path.join(configDir, isWindows ? WINDOWS_LAUNCHER_NAME : POSIX_LAUNCHER_NAME),
    ...manifestPaths,
  ];

  const removed = [];
  const wouldRemove = [];
  const skipped = [];
  const actions = [];

  for (const target of targets) {
    let exists = false;
    try {
      exists = fs.statSync(target).isFile();
    } catch {
      exists = false;
    }
    if (!exists) {
      skipped.push(target);
      continue;
    }
    if (dryRun) {
      log(`[dry-run] Would remove ${target}`);
      actions.push({ type: 'remove', path: target });
      wouldRemove.push(target);
      continue;
    }
    try {
      fs.unlinkSync(target);
      actions.push({ type: 'remove', path: target });
      removed.push(target);
      log(`Removed ${target}`);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        skipped.push(target);
      } else {
        throw new InstallerError(`Couldn't remove ${target}: ${err?.message || err}`);
      }
    }
  }

  const registryEntries = isWindows ? windowsRegistryKeys() : [];
  const registryKeys = registryEntries.map((entry) => entry.key);
  const registryRemoved = [];
  const wouldRemoveRegistryKeys = [];
  const registrySkipped = [];

  for (const entry of registryEntries) {
    if (dryRun) {
      log(`[dry-run] Would remove HKCU\\${entry.key}`);
      actions.push({ type: 'registry-remove', key: entry.key });
      wouldRemoveRegistryKeys.push(entry.key);
      continue;
    }
    let outcome;
    try {
      outcome = runRegistry({ key: entry.key, args: registryDeleteArgs(entry.key), env });
    } catch (err) {
      outcome = { status: 1, stdout: '', stderr: String(err?.message || err), error: err };
    }
    if (outcome && outcome.status === 0 && !outcome.error) {
      actions.push({ type: 'registry-remove', key: entry.key });
      registryRemoved.push(entry.key);
      log(`Removed HKCU\\${entry.key}`);
    } else {
      // A missing key is fine: reg.exe reports it as an error, which we skip.
      registrySkipped.push(entry.key);
      log(`Skipped HKCU\\${entry.key}: ${registryFailureDetail(outcome)}`);
    }
  }

  return {
    dryRun,
    platform,
    configDir,
    browserDirs,
    removed,
    wouldRemove,
    skipped,
    registryKeys,
    registryRemoved,
    wouldRemoveRegistryKeys,
    registrySkipped,
    actions,
  };
}
