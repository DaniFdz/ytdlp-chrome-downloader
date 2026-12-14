// Playwright/Chromium/y-t-dlp/ffmpeg discovery for the E2E harness.
// No npm dependencies: Playwright is resolved dynamically from the host install.
import fs from 'node:fs';
import path from 'node:path';
import { discoverTool } from '../../../host/lib/config.mjs';
import { isExecutableFile, runCommand } from './util.mjs';

const PLAYWRIGHT_CANDIDATES = ['playwright', '/home/dani/node_modules/playwright/index.mjs'];
const CHROMIUM_CANDIDATES = [
  '/nix/store/pjs3c3z4kln7b54665zs78qg76qb6v44-chromium-158.0.8127.88/bin/chromium',
];
const YTDLP_CANDIDATES = ['/home/dani/.yt-dlp-venv/bin/yt-dlp'];
const FFMPEG_CANDIDATES = ['/nix/store/nm4ih3jrw0zma6qxhk5s2ks2r0gppzfl-ffmpeg-9.0.1-bin/bin/ffmpeg'];

export async function loadPlaywright() {
  const errors = [];
  for (const candidate of PLAYWRIGHT_CANDIDATES) {
    try {
      const mod = await import(candidate);
      const chromium = mod.chromium || (mod.default && mod.default.chromium);
      if (chromium && typeof chromium.launchPersistentContext === 'function') return chromium;
      errors.push(`${candidate}: no chromium export`);
    } catch (err) {
      errors.push(`${candidate}: ${err?.message || err}`);
    }
  }
  throw new Error(`Could not load Playwright (${errors.join('; ')})`);
}

export function findChromium(env = process.env) {
  const explicit = env.CHROMIUM_BIN;
  if (explicit && isExecutableFile(explicit)) return path.resolve(explicit);
  for (const candidate of CHROMIUM_CANDIDATES) {
    if (isExecutableFile(candidate)) return candidate;
  }
  const fromPath = (env.PATH || '')
    .split(path.delimiter)
    .filter(Boolean)
    .map((dir) => path.join(dir, 'chromium'))
    .find((candidate) => isExecutableFile(candidate));
  if (fromPath) return path.resolve(fromPath);
  throw new Error('Chromium was not found; set CHROMIUM_BIN or add chromium to PATH.');
}

export function findRealYtdlp(env = process.env) {
  const explicit = env.E2E_YTDLP;
  if (explicit && isExecutableFile(explicit)) return path.resolve(explicit);
  for (const candidate of YTDLP_CANDIDATES) {
    if (isExecutableFile(candidate)) return candidate;
  }
  const discovered = discoverTool('ytdlp', { env, platform: process.platform, config: {} });
  if (discovered && isExecutableFile(discovered)) return discovered;
  throw new Error('Real yt-dlp was not found for E2E; set E2E_YTDLP.');
}

export function findRealFfmpeg(env = process.env) {
  const explicit = env.E2E_FFMPEG;
  if (explicit && isExecutableFile(explicit)) return path.resolve(explicit);
  for (const candidate of FFMPEG_CANDIDATES) {
    if (isExecutableFile(candidate)) return candidate;
  }
  const discovered = discoverTool('ffmpeg', { env, platform: process.platform, config: {} });
  if (discovered && isExecutableFile(discovered)) return discovered;
  throw new Error('Real ffmpeg was not found for E2E; set E2E_FFMPEG.');
}

export function findFfprobeFor(ffmpegPath, env = process.env) {
  const explicit = env.E2E_FFPROBE;
  if (explicit && isExecutableFile(explicit)) return path.resolve(explicit);
  const sibling = path.join(path.dirname(ffmpegPath), 'ffprobe');
  if (isExecutableFile(sibling)) return sibling;
  const fallback = path.join(path.dirname(FFMPEG_CANDIDATES[0]), 'ffprobe');
  if (isExecutableFile(fallback)) return fallback;
  throw new Error(`ffprobe was not found next to ffmpeg (${ffmpegPath}).`);
}

export async function resolveTools() {
  const env = process.env;
  const chromium = findChromium(env);
  const ytdlp = findRealYtdlp(env);
  const ffmpeg = findRealFfmpeg(env);
  const ffprobe = findFfprobeFor(ffmpeg, env);
  const [ytdlpVersion, ffmpegVersion] = await Promise.all([
    runCommand(ytdlp, ['--version'], { timeoutMs: 10_000 }),
    runCommand(ffmpeg, ['-version'], { timeoutMs: 10_000 }),
  ]);
  return {
    chromium,
    ytdlp,
    ffmpeg,
    ffprobe,
    ytdlpVersion: (ytdlpVersion.stdout.split(/\r?\n/)[0] || '').trim() || null,
    ffmpegVersion: /ffmpeg version (\S+)/.exec(ffmpegVersion.stdout || '')?.[1] || null,
  };
}

export function projectRoot() {
  return path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..');
}

export function screenshotsDir() {
  const dir = path.join(projectRoot(), 'work', 'screenshots');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
