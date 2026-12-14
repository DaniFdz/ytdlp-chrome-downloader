// Scenario B: open native port keeps the MV3 service worker alive past the 30 s idle timer,
// using a temp yt-dlp wrapper that takes ~36 s while the popup is closed.
import fs from 'node:fs';
import path from 'node:path';
import { installHost } from './lib/install-host.mjs';
import { ExtensionBrowser } from './lib/extension-browser.mjs';
import {
  assertPopupDimensions,
  classifyIssues,
  cleanupBrowserScenario,
  formatIssues,
  prepareBrowserPrefix,
} from './lib/scenario-common.mjs';
import { makeTempPrefix, sleep } from './lib/util.mjs';
import { projectRoot, screenshotsDir } from './lib/env.mjs';

const PAGE_URL = 'https://example.com/';
const VIDEO_TITLE = 'Keepalive test video';

function buildWrapperSource({ outFile, totalSeconds }) {
  return `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';

const OUT_FILE = ${JSON.stringify(outFile)};
const TOTAL_SECONDS = ${totalSeconds};
const TOTAL_BYTES = 1000000;
const argv = process.argv.slice(2);

function writeLine(line) {
  try {
    fs.writeSync(1, line + '\\n');
  } catch {
    // ignore broken pipe
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

if (argv.includes('--version')) {
  writeLine('2026.08.19-e2e-keepalive');
  process.exit(0);
}

if (argv.includes('--dump-single-json')) {
  const urlArg = argv[argv.length - 1] || 'https://example.com/';
  writeLine(JSON.stringify({
    _type: 'video',
    id: 'e2e-keepalive',
    title: ${JSON.stringify(VIDEO_TITLE)},
    uploader: 'E2E Tester',
    duration: 60,
    thumbnail: null,
    formats: [
      { format_id: '1', ext: 'mp4', vcodec: 'avc1.4d401e', acodec: 'none', url: 'https://example.com/video.mp4' },
      { format_id: '2', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', url: 'https://example.com/audio.m4a' }
    ],
    extractor: 'generic',
    extractor_key: 'Generic',
    webpage_url: urlArg,
    original_url: urlArg,
    is_live: false
  }));
  process.exit(0);
}

const stepsPerPhase = 6;
const intervalMs = Math.max(20, Math.round((TOTAL_SECONDS * 1000) / (stepsPerPhase * 2)));
const speed = Math.max(1, Math.round(TOTAL_BYTES / Math.max(1, TOTAL_SECONDS) / 2));
let phase = 1;

for (let step = 1; step <= stepsPerPhase; step += 1) {
  await sleep(intervalMs);
  const downloaded = Math.round((TOTAL_BYTES * step) / stepsPerPhase);
  const eta = Math.max(0, Math.round(TOTAL_SECONDS - (TOTAL_SECONDS * step) / (stepsPerPhase * 2)));
  writeLine('__YTDLP_PROGRESS__ downloading ' + downloaded + ' ' + TOTAL_BYTES + ' NA ' + speed + ' ' + eta);
}
writeLine('__YTDLP_PROGRESS__ finished ' + TOTAL_BYTES + ' ' + TOTAL_BYTES + ' NA NA NA');

phase = 2;
for (let step = 1; step <= stepsPerPhase; step += 1) {
  await sleep(intervalMs);
  const downloaded = Math.round((TOTAL_BYTES * step) / stepsPerPhase);
  const eta = phase === 2 ? Math.max(0, Math.round(TOTAL_SECONDS - (TOTAL_SECONDS * step) / (stepsPerPhase * 2))) : 0;
  writeLine('__YTDLP_PROGRESS__ downloading ' + downloaded + ' ' + TOTAL_BYTES + ' NA ' + speed + ' ' + eta);
}
writeLine('__YTDLP_PROGRESS__ finished ' + TOTAL_BYTES + ' ' + TOTAL_BYTES + ' NA NA NA');

fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
fs.writeFileSync(OUT_FILE, Buffer.alloc(4096, 0x41));
writeLine('__YTDLP_FILE__:' + OUT_FILE);
process.exit(0);
`;
}

export async function runScenarioB({ tools, chromium }) {
  const startedAt = Date.now();
  const prefix = makeTempPrefix('b');
  const { profileDir, configDir, downloadDir } = prepareBrowserPrefix(prefix);
  const envOverride = Number(process.env.E2E_KEEPALIVE_SECONDS);
  const keepaliveSeconds = Number.isFinite(envOverride) && envOverride > 0 ? envOverride : 36;
  const secondsOverridden = Number.isFinite(envOverride) && envOverride > 0 && envOverride !== 36;
  const outFile = path.join(downloadDir, 'Keepalive test video [e2e].mp4');
  const wrapperPath = path.join(prefix, 'bin', 'fake-ytdlp.mjs');
  const details = {
    prefix,
    screenshots: [],
    timings: {},
    cleanup: null,
    keepaliveSecondsTarget: keepaliveSeconds,
    keepaliveSecondsOverridden: secondsOverridden,
  };
  let extBrowser = null;
  let popup = null;
  let scenarioError = null;

  try {
    fs.mkdirSync(path.dirname(wrapperPath), { recursive: true });
    fs.writeFileSync(wrapperPath, buildWrapperSource({ outFile, totalSeconds: keepaliveSeconds }), {
      encoding: 'utf8',
      mode: 0o755,
    });
    fs.chmodSync(wrapperPath, 0o755);
    details.wrapperPath = wrapperPath;

    const installed = await installHost({
      configDir,
      downloadDir,
      browserDir: profileDir,
      ytdlpPath: wrapperPath,
      ffmpegPath: tools.ffmpeg,
    });
    details.install = {
      configPath: installed.configPath,
      manifestPath: installed.manifestPath,
      config: installed.config,
    };

    const extensionDir = path.join(projectRoot(), 'extension');
    extBrowser = await ExtensionBrowser.launch({
      chromium,
      executablePath: tools.chromium,
      extensionDir,
      profileDir,
      configPath: installed.configPath,
    });

    const page = extBrowser.ctx.pages()[0] || (await extBrowser.ctx.newPage());
    await page.goto(PAGE_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await page.bringToFront();
    await sleep(200);
    if (!page.url().startsWith('https://example.com')) {
      throw new Error(`active page is not example.com: ${page.url()}`);
    }
    details.activePageUrl = page.url();

    popup = await extBrowser.openPopup({ timeoutMs: 20_000 });
    const foundSnap = await popup.waitForSnapshot(
      (snap) =>
        snap.card.state === 'found' &&
        snap.card.context === 'This page' &&
        (snap.video.title || '').includes(VIDEO_TITLE),
      { label: 'wrapper probe found state', timeoutMs: 20_000 },
    );
    details.found = {
      card: foundSnap.card,
      video: foundSnap.video,
      downloadButton: foundSnap.downloadButton,
      viewport: foundSnap.viewport,
    };
    details.dimensionsFound = assertPopupDimensions(foundSnap, 'keepalive-found');

    const clickAt = Date.now();
    await popup.click('[data-testid="download-button"]');

    // Live progress: wait for the first real progress event (the wrapper emits it at ~3 s),
    // prove the item is downloading with a numeric progress bar, percent, speed and ETA.
    const SPEED_RE = /\d+(\.\d+)?\s*(B|KB|MB|GB)\/s/;
    const ETA_RE = /ETA\s+\d+(\.\d+)?(s|m|h|:)/;
    const progressSnap = await popup.waitForSnapshot(
      (snap) => {
        if (!snap.activity.visible) return false;
        return snap.activity.items.some((item) => {
          if (item.state !== 'downloading') return false;
          if (!item.progressVisible) return false;
          const aria = item.progressAriaNow === null || item.progressAriaNow === undefined ? Number.NaN : Number(item.progressAriaNow);
          if (!Number.isFinite(aria) || aria <= 0 || aria > 100) return false;
          const status = item.status || '';
          if (!status.includes('Downloading video')) return false;
          if (!status.includes(`${aria}%`)) return false;
          if (!SPEED_RE.test(status)) return false;
          if (!ETA_RE.test(status)) return false;
          return true;
        });
      },
      { label: 'live progress item (downloading, numeric progress, percent, speed, ETA)', timeoutMs: 20_000, intervalMs: 50 },
    );
    const progressItem = progressSnap.activity.items.find((item) => item.state === 'downloading');
    const progressAria = Number(progressItem.progressAriaNow);
    details.liveProgress = {
      state: progressItem.state,
      title: progressItem.title,
      status: progressItem.status,
      progressVisible: progressItem.progressVisible,
      progressValue: progressItem.progressValue,
      ariaValuenow: progressItem.progressAriaNow,
      percentText: `${progressAria}%`,
      speedText: (progressItem.status.match(SPEED_RE) || [null])[0],
      etaText: (progressItem.status.match(ETA_RE) || [null])[0],
      noteVisible: progressSnap.activity.noteVisible,
      detectedAtMsAfterClick: Date.now() - clickAt,
      viewport: progressSnap.viewport,
    };
    if (!(progressItem.progressValue > 0 && progressItem.progressValue <= 100)) {
      throw new Error(`live progress value out of range: ${JSON.stringify(progressItem)}`);
    }
    if (!progressSnap.activity.noteVisible) {
      throw new Error('activity note should be visible while the download is active');
    }
    details.dimensionsProgress = assertPopupDimensions(progressSnap, 'progress-active');
    const progressShot = await popup.screenshot(path.join(screenshotsDir(), 'progress-active.png'), {
      dark: false,
    });
    details.screenshots.push({ name: 'progress-active.png', ...progressShot });

    // Confirm the item is still active right before closing the popup.
    const beforeCloseSnap = await popup.snapshot();
    const beforeCloseItem = beforeCloseSnap.activity.items.find((item) => item.id === progressItem.id);
    const beforeCloseActive = Boolean(beforeCloseItem) && (beforeCloseItem.state === 'starting' || beforeCloseItem.state === 'downloading');
    details.closedWhileActiveState = beforeCloseItem ? beforeCloseItem.state : null;
    details.closedWhileActiveProgress = beforeCloseItem
      ? {
          progressVisible: beforeCloseItem.progressVisible,
          progressValue: beforeCloseItem.progressValue,
          ariaValuenow: beforeCloseItem.progressAriaNow,
          status: beforeCloseItem.status,
        }
      : null;
    if (!beforeCloseActive) {
      throw new Error(`download was not active right before popup close: ${JSON.stringify(beforeCloseItem)}`);
    }
    const popupIssues1 = [...popup.issues];
    const closeAt = Date.now();
    await popup.close();
    popup = null;
    details.closedAtMsAfterClick = closeAt - clickAt;
    details.popupClosedWhileActive = beforeCloseActive;
    details.remainingTargetSecondsAtClose = Number((keepaliveSeconds - details.closedAtMsAfterClick / 1000).toFixed(2));
    if (!details.popupClosedWhileActive) throw new Error('popup was not closed while the download was active');
    if (!secondsOverridden && details.remainingTargetSecondsAtClose <= 30) {
      throw new Error(
        `popup closed too late: only ${details.remainingTargetSecondsAtClose}s of the ${keepaliveSeconds}s target remained`,
      );
    }
    const targetsAfterClose = await extBrowser.cdp.getTargets();
    if (
      targetsAfterClose.some((target) =>
        (target.url || '').startsWith(`chrome-extension://${extBrowser.extId}/popup.html`),
      )
    ) {
      throw new Error('popup target still present after close');
    }

    // Do not touch the browser/service worker until the wrapper output exists.
    const deadline = Date.now() + (keepaliveSeconds + 45) * 1000;
    let fileSeenAt = null;
    while (Date.now() < deadline) {
      if (fs.existsSync(outFile)) {
        const stat = fs.statSync(outFile);
        if (stat.isFile() && stat.size >= 4096) {
          fileSeenAt = Date.now();
          break;
        }
      }
      await sleep(250);
    }
    if (!fileSeenAt) {
      throw new Error(`wrapper output file never appeared after ${keepaliveSeconds + 45} s`);
    }
    details.elapsedToFileSeconds = Number(((fileSeenAt - clickAt) / 1000).toFixed(2));
    details.elapsedFromCloseToFileSeconds = Number(((fileSeenAt - closeAt) / 1000).toFixed(2));
    details.waitedWithoutBrowserCalls = true;
    if (secondsOverridden) {
      const floor = Math.max(0.5, keepaliveSeconds - 2);
      if (details.elapsedToFileSeconds < floor) {
        throw new Error(`wrapper finished too early: ${details.elapsedToFileSeconds}s < ${floor}s`);
      }
    } else if (details.elapsedToFileSeconds < 35) {
      throw new Error(`keepalive download finished before 35 s: ${details.elapsedToFileSeconds}s`);
    }

    const doneDeadline = Date.now() + 20_000;
    let record = null;
    let lastRecords = [];
    while (Date.now() < doneDeadline) {
      const records = await extBrowser.storageDownloads();
      lastRecords = records;
      const match = records.find((entry) => entry && entry.url === PAGE_URL);
      if (match && (match.state === 'done' || match.state === 'error')) {
        record = match;
        break;
      }
      await sleep(250);
    }
    if (!record) {
      throw new Error(`no finished record in storage.session: ${JSON.stringify(lastRecords).slice(0, 700)}`);
    }
    if (record.state !== 'done') {
      throw new Error(`wrapper download record ended in ${record.state}: ${JSON.stringify(record.error)}`);
    }
    details.elapsedToStorageDoneSeconds = Number(((Date.now() - clickAt) / 1000).toFixed(2));
    details.elapsedFromCloseToDoneSeconds = Number(((Date.now() - closeAt) / 1000).toFixed(2));
    details.record = {
      id: record.id,
      state: record.state,
      percent: record.percent,
      title: record.title,
      filePath: record.filePath,
      fileName: record.fileName,
      displayPath: record.displayPath,
      fileSize: record.fileSize,
    };
    if (path.resolve(record.filePath || '') !== path.resolve(outFile)) {
      throw new Error(`record filePath ${record.filePath} != ${outFile}`);
    }
    if (record.fileSize !== 4096) throw new Error(`record fileSize ${record.fileSize} != 4096`);
    const stat = fs.statSync(outFile);
    if (!stat.isFile() || stat.size !== 4096) throw new Error(`output file invalid: ${stat.size} bytes`);
    if (!secondsOverridden && details.elapsedToStorageDoneSeconds <= 30) {
      throw new Error(`storage done recorded before 30 s: ${details.elapsedToStorageDoneSeconds}s`);
    }
    if (secondsOverridden) {
      const closeFloor = Math.max(0.5, keepaliveSeconds - details.closedAtMsAfterClick / 1000 - 2.5);
      if (details.elapsedFromCloseToDoneSeconds < closeFloor) {
        throw new Error(
          `download finished too soon after popup close: ${details.elapsedFromCloseToDoneSeconds}s < ${closeFloor}s`,
        );
      }
    } else if (!(details.elapsedFromCloseToDoneSeconds > 30)) {
      throw new Error(
        `download finished only ${details.elapsedFromCloseToDoneSeconds}s after the popup closed; expected > 30 s`,
      );
    }

    await page.bringToFront();
    popup = await extBrowser.openPopup({ timeoutMs: 20_000 });
    const savedSnap = await popup.waitForSnapshot(
      (snap) =>
        snap.card.state === 'found' &&
        snap.activity.visible &&
        snap.activity.items.some((item) => item.state === 'done'),
      { label: 'keepalive saved item after reopening popup', timeoutMs: 20_000 },
    );
    const doneItem = savedSnap.activity.items.find((item) => item.state === 'done');
    details.saved = {
      cardState: savedSnap.card.state,
      videoTitle: savedSnap.video.title,
      item: doneItem,
      noteVisible: savedSnap.activity.noteVisible,
      viewport: savedSnap.viewport,
    };
    if (!doneItem || !doneItem.pathVisible) throw new Error('keepalive saved path not visible');
    if (!doneItem.path.includes('Saved to ') || !doneItem.path.includes('Keepalive test video [e2e].mp4')) {
      throw new Error(`keepalive saved path text unexpected: ${JSON.stringify(doneItem.path)}`);
    }
    if (savedSnap.activity.noteVisible) {
      throw new Error('activity note should be hidden after completion');
    }
    details.dimensionsSaved = assertPopupDimensions(savedSnap, 'keepalive-saved');
    const savedShot = await popup.screenshot(path.join(screenshotsDir(), 'keepalive-saved.png'), {
      dark: false,
    });
    details.screenshots.push({ name: 'keepalive-saved.png', ...savedShot });

    const popupIssues2 = [...popup.issues];
    details.popupIssues = [...popupIssues1, ...popupIssues2];
    details.swIssues = [...extBrowser.issues];
    const { fatal, notes } = classifyIssues([...details.popupIssues, ...details.swIssues]);
    details.issuesFatal = fatal;
    details.issuesNotes = notes;
    if (fatal.length > 0) throw new Error(`popup/service worker console errors: ${formatIssues(fatal)}`);
    await popup.close();
    popup = null;
  } catch (err) {
    scenarioError = err;
  } finally {
    details.cleanup = await cleanupBrowserScenario({ prefix, extBrowser });
    extBrowser = null;
  }

  if (scenarioError) {
    scenarioError.details = details;
    throw scenarioError;
  }
  if (!details.cleanup.tempRemoved) throw new Error(`temp prefix not removed: ${prefix}`);
  if (details.cleanup.processSurvivors.length > 0) {
    throw new Error(`processes survived cleanup: ${JSON.stringify(details.cleanup.processSurvivors)}`);
  }
  details.durationMs = Date.now() - startedAt;
  return details;
}
