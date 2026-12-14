// Host E2E: real installer, generated launcher, framed protocol, real probe/download.
import fs from 'node:fs';
import path from 'node:path';
import { installHost, HOST_NAME } from './lib/install-host.mjs';
import { HostProcess } from './lib/host-client.mjs';
import {
  ffprobeFile,
  killPids,
  makeTempPrefix,
  removeTempPrefix,
  scanProcesses,
  sleep,
} from './lib/util.mjs';
import { projectRoot } from './lib/env.mjs';

const WATCH_URL = 'https://www.youtube.com/watch?v=jNQXAC9IVRw';

function compactProgress(message) {
  return {
    phase: message.phase,
    status: message.status,
    percent: message.percent,
    downloaded: message.downloaded,
    total: message.total,
    speed: message.speed,
    eta: message.eta,
  };
}

export async function runHostScenario({ tools }) {
  const startedAt = Date.now();
  const prefix = makeTempPrefix('host');
  const configDir = path.join(prefix, 'config');
  const downloadDir = path.join(prefix, 'downloads');
  const browserDir = path.join(prefix, 'browser');
  const details = { prefix };
  let host = null;
  let scenarioError = null;

  try {
    const installed = await installHost({
      configDir,
      downloadDir,
      browserDir,
      ytdlpPath: tools.ytdlp,
      ffmpegPath: tools.ffmpeg,
    });
    details.manifestPath = installed.manifestPath;
    details.manifest = {
      name: installed.manifest.name,
      path: installed.manifest.path,
      type: installed.manifest.type,
      allowed_origins: installed.manifest.allowed_origins,
    };
    details.config = installed.config;
    details.launcherExecutable = fs.existsSync(installed.launcherPath);
    const launcher = fs.readFileSync(installed.launcherPath, 'utf8').trim();
    details.launcher = launcher.split('\n').slice(-1)[0];
    if (!launcher.includes(process.execPath)) throw new Error(`launcher missing node path: ${launcher}`);
    if (!launcher.includes(path.join(projectRoot(), 'host', 'native_host.mjs'))) {
      throw new Error(`launcher missing host script: ${launcher}`);
    }
    if (installed.manifest.name !== HOST_NAME) throw new Error('manifest host name mismatch');
    if (!installed.manifest.allowed_origins.includes('chrome-extension://ogokjcjhdhmnghjonbnapdajijkhehnp/')) {
      throw new Error('manifest allowed_origins mismatch');
    }

    const env = { ...process.env, YTDLP_DOWNLOADER_CONFIG: installed.configPath };
    delete env.YTDLP_BIN;
    delete env.FFMPEG_BIN;
    delete env.YTDLP_DOWNLOAD_DIR;
    host = new HostProcess(installed.launcherPath, env);
    details.hostPid = host.pid;

    // 1. status
    const statusId = 'e2e-status-1';
    host.send({ id: statusId, action: 'status' });
    const statusEvent = await host.waitFor((message) => message.id === statusId && message.event === 'status', {
      timeoutMs: 20_000,
      label: 'status event',
    });
    if (statusEvent.ok !== true) throw new Error(`status failed: ${JSON.stringify(statusEvent)}`);
    const status = statusEvent.status;
    details.status = {
      hostVersion: status.hostVersion,
      node: status.node,
      platform: status.platform,
      ytdlp: status.ytdlp,
      ffmpeg: status.ffmpeg,
      downloadDir: status.downloadDir,
    };
    if (!status.ytdlp || status.ytdlp.found !== true) throw new Error('status: yt-dlp not found');
    if (status.ytdlp.path !== tools.ytdlp) throw new Error(`status ytdlp path ${status.ytdlp.path} != ${tools.ytdlp}`);
    if (!status.ytdlp.version) throw new Error('status: yt-dlp version missing');
    if (!status.ffmpeg || status.ffmpeg.found !== true) throw new Error('status: ffmpeg not found');
    if (status.ffmpeg.path !== tools.ffmpeg) throw new Error(`status ffmpeg path ${status.ffmpeg.path} != ${tools.ffmpeg}`);
    if (!status.ffmpeg.version) throw new Error('status: ffmpeg version missing');
    if (status.downloadDir !== downloadDir) throw new Error(`status downloadDir ${status.downloadDir} != ${downloadDir}`);

    // 2. real probe
    const probeId = 'e2e-probe-1';
    const probeStarted = Date.now();
    host.send({ id: probeId, action: 'probe', url: WATCH_URL });
    const probeEvent = await host.waitFor((message) => message.id === probeId && message.event === 'probe', {
      timeoutMs: 45_000,
      label: 'probe event',
    });
    details.probeMs = Date.now() - probeStarted;
    if (probeEvent.ok !== true) throw new Error(`probe failed: ${JSON.stringify(probeEvent)}`);
    const video = probeEvent.video;
    details.video = video;
    if (!/Me at the zoo/i.test(video.title || '')) throw new Error(`unexpected title: ${JSON.stringify(video.title)}`);
    if (video.site !== 'YouTube') throw new Error(`unexpected site: ${JSON.stringify(video.site)}`);
    if (!(typeof video.duration === 'number' && video.duration > 0)) {
      throw new Error(`unexpected duration: ${JSON.stringify(video.duration)}`);
    }
    if (!/^https:\/\//.test(video.thumbnail || '')) throw new Error(`thumbnail is not https: ${JSON.stringify(video.thumbnail)}`);
    if (video.url !== WATCH_URL) throw new Error(`normalized url mismatch: ${video.url}`);

    // 3. real download
    const downloadId = 'e2e-download-1';
    const downloadStarted = Date.now();
    host.send({ id: downloadId, action: 'download', url: WATCH_URL });
    const doneEvent = await host.waitFor((message) => message.id === downloadId && message.event === 'done', {
      timeoutMs: 240_000,
      label: 'download done event',
    });
    details.downloadMs = Date.now() - downloadStarted;
    if (doneEvent.ok !== true) throw new Error(`download failed: ${JSON.stringify(doneEvent)}`);

    const progressEvents = host.messages
      .filter((message) => message.id === downloadId && message.event === 'progress')
      .map(compactProgress);
    details.progressCount = progressEvents.length;
    details.firstProgress = progressEvents[0] || null;
    details.lastProgress = progressEvents[progressEvents.length - 1] || null;
    if (progressEvents.length === 0) throw new Error('download emitted no progress events');

    const filePath = doneEvent.filePath;
    details.done = {
      ok: doneEvent.ok,
      filePath,
      fileName: doneEvent.fileName,
      displayPath: doneEvent.displayPath,
      fileSize: doneEvent.fileSize,
    };
    if (!filePath || !path.isAbsolute(filePath)) throw new Error(`done filePath not absolute: ${filePath}`);
    if (!filePath.startsWith(downloadDir + path.sep)) throw new Error(`file saved outside temp download dir: ${filePath}`);
    if (!fs.existsSync(filePath)) throw new Error(`downloaded file missing: ${filePath}`);
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size <= 0) throw new Error(`downloaded file is empty: ${filePath}`);
    if (doneEvent.fileSize !== stat.size) throw new Error(`done fileSize ${doneEvent.fileSize} != stat ${stat.size}`);
    if (doneEvent.fileName !== path.basename(filePath)) throw new Error('done fileName mismatch');
    if (!doneEvent.displayPath) throw new Error('done displayPath missing');

    // 4. ffprobe
    const probe = await ffprobeFile(tools.ffprobe, filePath);
    details.ffprobe = {
      videoStreams: probe.videoCount,
      audioStreams: probe.audioCount,
      duration: probe.duration,
      size: probe.size,
      format: probe.formatName,
      streams: probe.streams,
    };
    if (probe.videoCount !== 1) throw new Error(`ffprobe video streams: ${probe.videoCount}`);
    if (probe.audioCount !== 1) throw new Error(`ffprobe audio streams: ${probe.audioCount}`);
    if (!(probe.duration > 5 && probe.duration < 120)) throw new Error(`ffprobe duration: ${probe.duration}`);

    details.hostExit = await host.close();
    host = null;
    await sleep(250);
  } catch (err) {
    scenarioError = err;
  } finally {
    if (host) {
      try {
        details.hostExit = await host.close();
      } catch {
        // ignore
      }
    }
    removeTempPrefix(prefix);
    await sleep(150);
    const survivors = scanProcesses([prefix]);
    if (survivors.length > 0) {
      killPids(
        survivors.map((entry) => entry.pid),
        'SIGTERM',
      );
      await sleep(300);
      killPids(
        survivors.map((entry) => entry.pid),
        'SIGKILL',
      );
      await sleep(150);
    }
    const remaining = scanProcesses([prefix]);
    details.tempRemoved = !fs.existsSync(prefix);
    details.processSurvivors = remaining;
    details.rawSurvivorsCleaned = survivors.length;
  }

  if (scenarioError) throw scenarioError;
  if (!details.tempRemoved) throw new Error(`temp prefix not removed: ${prefix}`);
  if (details.processSurvivors.length > 0) {
    throw new Error(`processes survived cleanup: ${JSON.stringify(details.processSurvivors)}`);
  }
  details.durationMs = Date.now() - startedAt;
  return details;
}
