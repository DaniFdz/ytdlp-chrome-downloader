// Runs the real installer CLI against a temp prefix and inspects what it wrote.
import fs from 'node:fs';
import path from 'node:path';
import { isExecutableFile, runCommand } from './util.mjs';
import { projectRoot } from './env.mjs';

export const HOST_NAME = 'com.dani.ytdlp_downloader';
export const EXTENSION_ID = 'ogokjcjhdhmnghjonbnapdajijkhehnp';

export async function installHost({
  configDir,
  downloadDir,
  browserDir,
  ytdlpPath,
  ffmpegPath,
  env = process.env,
}) {
  const root = projectRoot();
  const installer = path.join(root, 'scripts', 'install.mjs');
  const args = [
    installer,
    '--ytdlp',
    ytdlpPath,
    '--ffmpeg',
    ffmpegPath,
    '--download-dir',
    downloadDir,
    '--config-dir',
    configDir,
    '--browser-dir',
    browserDir,
  ];
  const result = await runCommand(process.execPath, args, { env, timeoutMs: 30_000 });
  if (result.code !== 0) {
    throw new Error(
      `installer failed (${result.code}, signal ${result.signal}):\n${result.stdout}\n${result.stderr}`.trim(),
    );
  }

  const configPath = path.join(configDir, 'config.json');
  const launcherPath = path.join(configDir, 'run-host.sh');
  const manifestPath = path.join(browserDir, 'NativeMessagingHosts', `${HOST_NAME}.json`);

  const problems = [];
  if (!fs.existsSync(configPath)) problems.push(`missing config ${configPath}`);
  if (!fs.existsSync(launcherPath)) problems.push(`missing launcher ${launcherPath}`);
  if (!isExecutableFile(launcherPath)) problems.push(`launcher is not executable: ${launcherPath}`);
  if (!fs.existsSync(manifestPath)) problems.push(`missing native manifest ${manifestPath}`);

  let config = null;
  let manifest = null;
  if (!problems.length) {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (config.ytdlpPath !== ytdlpPath) problems.push(`config.ytdlpPath=${config.ytdlpPath}`);
    if (config.ffmpegPath !== ffmpegPath) problems.push(`config.ffmpegPath=${config.ffmpegPath}`);
    if (config.downloadDir !== downloadDir) problems.push(`config.downloadDir=${config.downloadDir}`);
    const origins = Array.isArray(manifest.allowed_origins) ? manifest.allowed_origins : [];
    if (!origins.includes(`chrome-extension://${EXTENSION_ID}/`)) {
      problems.push(`allowed_origins missing extension origin: ${JSON.stringify(origins)}`);
    }
    if (manifest.path !== launcherPath) problems.push(`manifest.path=${manifest.path} != ${launcherPath}`);
    if (manifest.name !== HOST_NAME) problems.push(`manifest.name=${manifest.name}`);
    if (!isExecutableFile(manifest.path)) problems.push(`manifest path not executable: ${manifest.path}`);
  }
  if (problems.length) throw new Error(`installer output check failed: ${problems.join('; ')}`);

  return {
    configDir,
    downloadDir,
    browserDir,
    configPath,
    launcherPath,
    manifestPath,
    config,
    manifest,
    installOutput: result.stdout.trim(),
    installStderr: result.stderr.trim(),
  };
}

export function readLauncher(launcherPath) {
  return fs.readFileSync(launcherPath, 'utf8');
}
