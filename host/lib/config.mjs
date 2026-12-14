// Config loading, tool discovery and environment precedence for the native host
// and the installer.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const HOST_NAME = 'com.dani.ytdlp_downloader';
export const HOST_VERSION = '1.0.0';
export const CONFIG_DIR_NAME = 'ytdlp-chrome-downloader';
export const NATIVE_HOSTS_DIR_NAME = 'NativeMessagingHosts';

export function expandHome(input, env = process.env) {
  if (typeof input !== 'string' || !input) return input;
  const home = env.HOME || os.homedir();
  if (input === '~') return home;
  if (input.startsWith('~/')) return path.join(home, input.slice(2));
  return input;
}

/** Expand ~ and make the path absolute. */
export function resolveUserPath(input, env = process.env) {
  if (typeof input !== 'string' || !input) return input;
  return path.resolve(expandHome(input, env));
}

export function isExecutableFile(filePath) {
  if (typeof filePath !== 'string' || !filePath) return false;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function defaultConfigDir(env = process.env, platform = process.platform) {
  const home = env.HOME || os.homedir();
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', CONFIG_DIR_NAME);
  }
  const xdg = env.XDG_CONFIG_HOME ? expandHome(env.XDG_CONFIG_HOME, env) : path.join(home, '.config');
  return path.join(xdg, CONFIG_DIR_NAME);
}

export function resolveConfigPath(env = process.env, platform = process.platform) {
  if (env.YTDLP_DOWNLOADER_CONFIG) {
    return resolveUserPath(env.YTDLP_DOWNLOADER_CONFIG, env);
  }
  return path.join(defaultConfigDir(env, platform), 'config.json');
}

export function loadConfig(env = process.env, platform = process.platform) {
  const configPath = resolveConfigPath(env, platform);
  let raw;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch {
    return { configPath, config: {} };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { configPath, config: {} };
    }
    const config = {};
    for (const key of ['ytdlpPath', 'ffmpegPath', 'downloadDir']) {
      if (typeof parsed[key] === 'string' && parsed[key].trim()) {
        config[key] = parsed[key].trim();
      }
    }
    return { configPath, config };
  } catch {
    return { configPath, config: {} };
  }
}

export function searchPath(command, env = process.env) {
  const rawPath = env.PATH || '';
  for (const dir of rawPath.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, command);
    if (isExecutableFile(candidate)) return path.resolve(candidate);
  }
  return null;
}

function commonToolPaths(kind, env = process.env, platform = process.platform) {
  const home = env.HOME || os.homedir();
  if (kind === 'ytdlp') {
    return [
      path.join(home, '.yt-dlp-venv', 'bin', 'yt-dlp'),
      path.join(home, '.local', 'bin', 'yt-dlp'),
      '/usr/local/bin/yt-dlp',
      '/usr/bin/yt-dlp',
      '/opt/homebrew/bin/yt-dlp',
      '/nix/var/nix/profiles/default/bin/yt-dlp',
    ];
  }
  void platform;
  return [
    path.join(home, '.local', 'bin', 'ffmpeg'),
    '/usr/local/bin/ffmpeg',
    '/usr/bin/ffmpeg',
    '/opt/homebrew/bin/ffmpeg',
  ];
}

/** NixOS fallback: scan /nix/store for a non-headless ffmpeg-*-bin/bin/ffmpeg. */
export function findInNixStore(env = process.env) {
  const storeRoot = env.YTDLP_DOWNLOADER_NIX_STORE || '/nix/store';
  let entries;
  try {
    entries = fs.readdirSync(storeRoot, { withFileTypes: true });
  } catch {
    return null;
  }
  const candidates = entries
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => entry.name)
    .filter((name) => /-ffmpeg-(?:full-)?[^/]+-bin$/.test(name) && !/headless/i.test(name))
    .sort()
    .reverse();
  for (const name of candidates) {
    const candidate = path.join(storeRoot, name, 'bin', 'ffmpeg');
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/**
 * Tool discovery precedence: env override > config > PATH > common locations
 * (and the NixOS store fallback for ffmpeg). Non-executable entries are skipped.
 */
export function discoverTool(kind, { env = process.env, platform = process.platform, config = {} } = {}) {
  const envVar = kind === 'ytdlp' ? 'YTDLP_BIN' : 'FFMPEG_BIN';
  const configValue = kind === 'ytdlp' ? config.ytdlpPath : config.ffmpegPath;
  const command = kind === 'ytdlp' ? 'yt-dlp' : 'ffmpeg';

  const candidates = [];
  if (env[envVar]) candidates.push(resolveUserPath(env[envVar], env));
  if (configValue) candidates.push(resolveUserPath(configValue, env));
  const fromPath = searchPath(command, env);
  if (fromPath) candidates.push(fromPath);
  for (const candidate of commonToolPaths(kind, env, platform)) {
    candidates.push(resolveUserPath(candidate, env));
  }
  for (const candidate of candidates) {
    if (candidate && isExecutableFile(candidate)) return path.resolve(candidate);
  }
  if (kind === 'ffmpeg') {
    const nix = findInNixStore(env);
    if (nix) return nix;
  }
  return null;
}

/** Parse XDG_DOWNLOAD_DIR from ~/.config/user-dirs.dirs when present. */
export function xdgDownloadDirFromUserDirs(env = process.env) {
  const home = env.HOME || os.homedir();
  const configRoot = env.XDG_CONFIG_HOME ? expandHome(env.XDG_CONFIG_HOME, env) : path.join(home, '.config');
  const file = path.join(configRoot, 'user-dirs.dirs');
  let content;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  for (const line of content.split(/\r?\n/)) {
    const match = line.match(/^\s*XDG_DOWNLOAD_DIR\s*=\s*"(.*)"\s*$/);
    if (!match) continue;
    let value = match[1].replace(/\\"/g, '"');
    if (value === '$HOME') value = home;
    else if (value.startsWith('$HOME/')) value = path.join(home, value.slice('$HOME/'.length));
    else if (value === '~') value = home;
    else if (value.startsWith('~/')) value = path.join(home, value.slice(2));
    if (value) return path.resolve(value);
  }
  return null;
}

export function defaultDownloadDir(env = process.env) {
  if (env.XDG_DOWNLOAD_DIR) return resolveUserPath(env.XDG_DOWNLOAD_DIR, env);
  const fromUserDirs = xdgDownloadDirFromUserDirs(env);
  if (fromUserDirs) return fromUserDirs;
  const home = env.HOME || os.homedir();
  return path.join(home, 'Downloads');
}

/** Download directory precedence: YTDLP_DOWNLOAD_DIR > config.downloadDir > XDG default. */
export function resolveDownloadDir({ env = process.env, config = {} } = {}) {
  const raw = env.YTDLP_DOWNLOAD_DIR || config.downloadDir || defaultDownloadDir(env);
  return resolveUserPath(raw, env);
}

export function resolveRuntime({ env = process.env, platform = process.platform } = {}) {
  const { configPath, config } = loadConfig(env, platform);
  const ytdlpPath = discoverTool('ytdlp', { env, platform, config });
  const ffmpegPath = discoverTool('ffmpeg', { env, platform, config });
  const downloadDir = resolveDownloadDir({ env, config });
  return {
    configPath,
    config,
    ytdlpPath,
    ffmpegPath,
    downloadDir,
    nodeVersion: process.version,
    platform: process.platform,
  };
}

/**
 * Kill a child through its process group when possible, falling back to a
 * direct kill when the group id is unknown or the group is already gone
 * (ESRCH, for example a child that left its group). Returns 'group', 'child'
 * or 'none' and never throws. `killGroup` is injectable for tests.
 */
export function killProcessGroupOrChild(
  child,
  { pgid = null, signal = 'SIGKILL', isPosix = process.platform !== 'win32', killGroup } = {},
) {
  if (isPosix && pgid) {
    const sendGroup = killGroup || ((group, sig) => process.kill(-group, sig));
    try {
      sendGroup(pgid, signal);
      return 'group';
    } catch {
      // ESRCH: the group is gone; other failures also still try the direct child.
    }
  }
  try {
    child.kill(signal);
    return 'child';
  } catch {
    return 'none';
  }
}

/**
 * Query a tool's version string (yt-dlp --version, ffmpeg -version).
 * `spawnChild` lets the host track the child for shutdown; `signal` aborts
 * the query when the host shuts down. `killChild` lets the host kill the
 * child (and its process group) on timeout or abort; the default kills only
 * the direct child, which is what installer calls need.
 */
export function getToolVersion(
  kind,
  toolPath,
  { env = process.env, timeoutMs = 8000, spawnChild = spawn, signal, killChild } = {},
) {
  return new Promise((resolve) => {
    if (!toolPath || signal?.aborted) {
      resolve(null);
      return;
    }
    const args = kind === 'ytdlp' ? ['--version'] : ['-version'];
    let child;
    try {
      child = spawnChild(toolPath, args, { stdio: ['ignore', 'pipe', 'pipe'], env });
    } catch {
      resolve(null);
      return;
    }
    let output = '';
    let settled = false;
    let timer = null;
    const terminate = (killSignal = 'SIGKILL') => {
      try {
        if (killChild) killChild(child, killSignal);
        else child.kill(killSignal);
      } catch {
        // ignore failed kills
      }
    };
    const onAbort = () => {
      terminate();
      finish(null);
    };
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    timer = setTimeout(() => {
      terminate();
      finish(null);
    }, timeoutMs);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (output.length < 8192) output += chunk;
    });
    child.stderr.resume();
    child.on('error', () => finish(null));
    child.on('close', (code) => {
      const line = output
        .split(/\r?\n/)
        .map((entry) => entry.trim())
        .find(Boolean);
      if (!line) {
        finish(null);
        return;
      }
      if (code !== 0) {
        finish(null);
        return;
      }
      if (kind === 'ffmpeg') {
        const match = line.match(/^ffmpeg version (\S+)/i);
        finish(match ? match[1] : line.split(/\s+/)[0]);
      } else {
        finish(line);
      }
    });
  });
}
