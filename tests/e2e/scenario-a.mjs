// Scenario A: real YouTube page, auto-detect, real download, popup close and reopen.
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
  prepareYouTubePage,
  waitForFoundWithOneRetry,
} from './lib/scenario-common.mjs';
import {
  ffprobeFile,
  listDirSnapshot,
  makeTempPrefix,
  sameSnapshot,
  sleep,
} from './lib/util.mjs';
import { projectRoot, screenshotsDir } from './lib/env.mjs';

const WATCH_URL = 'https://www.youtube.com/watch?v=jNQXAC9IVRw';
const DOWNLOADS_DIR = '/home/dani/Downloads';

function pickRecord(record) {
  return {
    id: record.id,
    url: record.url,
    title: record.title,
    state: record.state,
    percent: record.percent,
    filePath: record.filePath,
    fileName: record.fileName,
    displayPath: record.displayPath,
    fileSize: record.fileSize,
    error: record.error,
  };
}

export async function runScenarioA({ tools, chromium }) {
  const startedAt = Date.now();
  const prefix = makeTempPrefix('a');
  const { profileDir, configDir, downloadDir } = prepareBrowserPrefix(prefix);
  const details = { prefix, screenshots: [], timings: {}, cleanup: null };
  const downloadsBefore = listDirSnapshot(DOWNLOADS_DIR);
  let extBrowser = null;
  let popup = null;
  let scenarioError = null;

  try {
    const installed = await installHost({
      configDir,
      downloadDir,
      browserDir: profileDir,
      ytdlpPath: tools.ytdlp,
      ffmpegPath: tools.ffmpeg,
    });
    details.install = {
      configPath: installed.configPath,
      launcherPath: installed.launcherPath,
      manifestPath: installed.manifestPath,
      manifest: {
        name: installed.manifest.name,
        path: installed.manifest.path,
        allowed_origins: installed.manifest.allowed_origins,
      },
    };

    const extensionDir = path.join(projectRoot(), 'extension');
    extBrowser = await ExtensionBrowser.launch({
      chromium,
      executablePath: tools.chromium,
      extensionDir,
      profileDir,
      configPath: installed.configPath,
    });
    details.extensionId = extBrowser.extId;
    if (extBrowser.extId !== 'ogokjcjhdhmnghjonbnapdajijkhehnp') {
      throw new Error(`unexpected extension id: ${extBrowser.extId}`);
    }

    const page = extBrowser.ctx.pages()[0] || (await extBrowser.ctx.newPage());
    details.page = await prepareYouTubePage(page, WATCH_URL);

    popup = await extBrowser.openPopup({ timeoutMs: 20_000 });
    const probeStarted = Date.now();
    const foundResult = await waitForFoundWithOneRetry(popup, {
      expectedContext: 'This page',
      titlePattern: /Me at the zoo/i,
      timeoutMs: 60_000,
      log: details,
    });
    const foundSnap = foundResult.snapshot;
    details.timings.probeToFoundMs = Date.now() - probeStarted;
    details.uiRetryUsed = foundResult.uiRetryUsed;
    details.found = {
      card: foundSnap.card,
      video: foundSnap.video,
      downloadButton: foundSnap.downloadButton,
      viewport: foundSnap.viewport,
    };

    if (foundSnap.card.heading !== 'Downloadable video found') {
      throw new Error(`unexpected status heading: ${JSON.stringify(foundSnap.card.heading)}`);
    }
    if (foundSnap.card.context !== 'This page') {
      throw new Error(`unexpected probe context: ${JSON.stringify(foundSnap.card.context)}`);
    }
    if (!/Me at the zoo/i.test(foundSnap.video.title || '')) {
      throw new Error(`unexpected video title: ${JSON.stringify(foundSnap.video.title)}`);
    }
    if (!(foundSnap.video.meta || '').includes('YouTube')) {
      throw new Error(`video meta missing YouTube: ${JSON.stringify(foundSnap.video.meta)}`);
    }
    if (!(foundSnap.video.meta || '').includes('0:19')) {
      throw new Error(`video meta missing duration 0:19: ${JSON.stringify(foundSnap.video.meta)}`);
    }
    if (!foundSnap.downloadButton.visible || foundSnap.downloadButton.disabled) {
      throw new Error(`download button not ready: ${JSON.stringify(foundSnap.downloadButton)}`);
    }
    details.dimensionsFound = assertPopupDimensions(foundSnap, 'found');

    const foundLight = await popup.screenshot(path.join(screenshotsDir(), 'found-light.png'), { dark: false });
    details.screenshots.push({ name: 'found-light.png', ...foundLight });
    const foundDark = await popup.screenshot(path.join(screenshotsDir(), 'found-dark.png'), { dark: true });
    details.screenshots.push({ name: 'found-dark.png', ...foundDark });
    if (foundDark.theme !== 'dark') throw new Error('dark color scheme emulation did not apply');
    await popup.setColorScheme('light');

    const clickAt = Date.now();
    await popup.click('[data-testid="download-button"]');
    const activeSnap = await popup.waitForSnapshot(
      (snap) =>
        snap.activity.visible &&
        snap.activity.items.some((item) => item.state === 'starting' || item.state === 'downloading'),
      { label: 'active download item', timeoutMs: 15_000, intervalMs: 60 },
    );
    const activeItem = activeSnap.activity.items.find(
      (item) => item.state === 'starting' || item.state === 'downloading',
    );
    details.active = {
      state: activeItem.state,
      status: activeItem.status,
      progressVisible: activeItem.progressVisible,
      note: activeSnap.activity.note,
      noteVisible: activeSnap.activity.noteVisible,
    };
    if (!activeSnap.activity.noteVisible) {
      throw new Error('activity note should be visible while a download is active');
    }
    details.active.progressValue = activeItem.progressValue;
    details.active.progressAriaNow = activeItem.progressAriaNow;
    const popupIssues1 = [...popup.issues];
    const closeAt = Date.now();
    await popup.close();
    popup = null;
    details.timings.closeAfterActiveMs = closeAt - clickAt;
    details.popupClosedWhileActive = true;

    const targetsAfterClose = await extBrowser.cdp.getTargets();
    if (
      targetsAfterClose.some((target) =>
        (target.url || '').startsWith(`chrome-extension://${extBrowser.extId}/popup.html`),
      )
    ) {
      throw new Error('popup target still present after close');
    }

    const doneDeadline = Date.now() + 220_000;
    let record = null;
    let lastRecords = [];
    while (Date.now() < doneDeadline) {
      try {
        const records = await extBrowser.storageDownloads();
        lastRecords = records;
        const match = records.find((entry) => entry && entry.url === WATCH_URL);
        if (match && (match.state === 'done' || match.state === 'error')) {
          record = match;
          break;
        }
      } catch {
        // worker may be mid-restart; keep polling
      }
      await sleep(900);
    }
    if (!record) {
      throw new Error(`download never finished; last storage records: ${JSON.stringify(lastRecords).slice(0, 700)}`);
    }
    if (record.state !== 'done') {
      throw new Error(`download ended in ${record.state}: ${JSON.stringify(record.error)}`);
    }
    details.downloadMs = Date.now() - clickAt;
    details.record = pickRecord(record);
    if (!record.filePath || !record.filePath.startsWith(downloadDir + path.sep)) {
      throw new Error(`saved path is outside the temp download dir: ${record.filePath}`);
    }
    if (!fs.existsSync(record.filePath)) throw new Error(`saved file missing: ${record.filePath}`);
    const stat = fs.statSync(record.filePath);
    if (!stat.isFile() || stat.size <= 0) throw new Error(`saved file is empty: ${record.filePath}`);
    details.savedFile = { size: stat.size, exists: true };

    const probe = await ffprobeFile(tools.ffprobe, record.filePath);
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
    if (!(probe.duration > 5 && probe.duration < 120)) {
      throw new Error(`ffprobe duration unexpected: ${probe.duration}`);
    }

    const downloadsAfter = listDirSnapshot(DOWNLOADS_DIR);
    details.downloadsUntouched = sameSnapshot(downloadsBefore, downloadsAfter);
    if (!details.downloadsUntouched) {
      throw new Error('~/Downloads changed during the temp-profile download');
    }

    await page.bringToFront();
    popup = await extBrowser.openPopup({ timeoutMs: 20_000 });
    const savedSnap = await popup.waitForSnapshot(
      (snap) =>
        snap.card.state === 'found' &&
        snap.activity.visible &&
        snap.activity.items.some((item) => item.state === 'done'),
      { label: 'saved item after reopening popup', timeoutMs: 20_000 },
    );
    const doneItem = savedSnap.activity.items.find((item) => item.state === 'done');
    details.saved = {
      cardState: savedSnap.card.state,
      cardContext: savedSnap.card.context,
      videoTitle: savedSnap.video.title,
      item: doneItem,
      noteVisible: savedSnap.activity.noteVisible,
      viewport: savedSnap.viewport,
    };
    if (savedSnap.card.context !== 'This page') {
      throw new Error(`reopened popup context: ${JSON.stringify(savedSnap.card.context)}`);
    }
    if (!/Me at the zoo/i.test(savedSnap.video.title || '')) {
      throw new Error(`reopened popup title: ${JSON.stringify(savedSnap.video.title)}`);
    }
    if (!doneItem || !doneItem.pathVisible) throw new Error('saved item path is not visible');
    if (!doneItem.path || !/^Saved to /.test(doneItem.path)) {
      throw new Error(`saved path text unexpected: ${JSON.stringify(doneItem.path)}`);
    }
    if (!doneItem.path.includes(path.basename(record.filePath))) {
      throw new Error(`saved path text missing file name: ${doneItem.path}`);
    }
    if (doneItem.id !== record.id) throw new Error(`saved item id ${doneItem.id} != ${record.id}`);
    if (savedSnap.activity.noteVisible) {
      throw new Error('activity note should be hidden when no download is active');
    }
    if (!doneItem.dismissVisible) throw new Error('dismiss button missing on saved item');
    details.dimensionsSaved = assertPopupDimensions(savedSnap, 'saved');
    const savedLight = await popup.screenshot(path.join(screenshotsDir(), 'saved-light.png'), { dark: false });
    details.screenshots.push({ name: 'saved-light.png', ...savedLight });

    // Dismiss the finished record: the activity list disappears and the record leaves storage.
    const dismissStarted = Date.now();
    const dismissSelector = `[data-testid="download-item"][data-download-id="${record.id}"] [data-testid="download-dismiss"]`;
    await popup.click(dismissSelector);
    const dismissedSnap = await popup.waitForSnapshot(
      (snap) => !snap.activity.visible && snap.activity.items.length === 0,
      { label: 'activity hidden after dismissing the saved item', timeoutMs: 8000, intervalMs: 60 },
    );
    let storageRecordGone = false;
    const dismissDeadline = Date.now() + 6000;
    while (Date.now() < dismissDeadline) {
      try {
        const recordsAfterDismiss = await extBrowser.storageDownloads();
        if (!recordsAfterDismiss.some((entry) => entry && entry.id === record.id)) {
          storageRecordGone = true;
          break;
        }
      } catch {
        // worker may be mid-restart; keep polling
      }
      await sleep(200);
    }
    details.dismiss = {
      clicked: true,
      itemId: record.id,
      activityVisibleAfter: dismissedSnap.activity.visible,
      itemsAfter: dismissedSnap.activity.items.length,
      noteVisibleAfter: dismissedSnap.activity.noteVisible,
      cardStateAfter: dismissedSnap.card.state,
      storageRecordRemoved: storageRecordGone,
      elapsedMs: Date.now() - dismissStarted,
    };
    if (dismissedSnap.activity.visible) throw new Error('activity still visible after dismiss');
    if (dismissedSnap.activity.items.length !== 0) {
      throw new Error(`activity items remain after dismiss: ${JSON.stringify(dismissedSnap.activity.items)}`);
    }
    if (!storageRecordGone) throw new Error('dismissed record still present in storage.session');

    const popupIssues2 = [...popup.issues];
    details.popupIssues = [...popupIssues1, ...popupIssues2];
    details.swIssues = [...extBrowser.issues];
    const { fatal, notes } = classifyIssues([...details.popupIssues, ...details.swIssues]);
    details.issuesFatal = fatal;
    details.issuesNotes = notes;
    if (fatal.length > 0) {
      throw new Error(`popup/service worker console errors: ${formatIssues(fatal)}`);
    }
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
