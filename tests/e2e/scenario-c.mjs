// Scenario C: empty page state, paste flow, invalid input and a second real transfer.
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
  waitForFoundWithOneRetry,
} from './lib/scenario-common.mjs';
import {
  ffprobeFile,
  listDirSnapshot,
  makeTempPrefix,
  sameSnapshot,
  scanHostProcesses,
  sleep,
} from './lib/util.mjs';
import { projectRoot, screenshotsDir } from './lib/env.mjs';

const PAGE_URL = 'https://example.com/';
const WATCH_URL = 'https://www.youtube.com/watch?v=jNQXAC9IVRw';
const DOWNLOADS_DIR = '/home/dani/Downloads';

export async function runScenarioC({ tools, chromium }) {
  const startedAt = Date.now();
  const prefix = makeTempPrefix('c');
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
    const emptyStarted = Date.now();
    const emptySnap = await popup.waitForSnapshot(
      (snap) =>
        snap.card.state === 'empty' && snap.card.heading === 'No downloadable video on this page.',
      { label: 'empty status card for example.com', timeoutMs: 45_000 },
    );
    details.timings.emptyProbeMs = Date.now() - emptyStarted;
    details.empty = {
      card: emptySnap.card,
      viewport: emptySnap.viewport,
    };
    if (emptySnap.card.context !== 'This page') {
      throw new Error(`empty card context: ${JSON.stringify(emptySnap.card.context)}`);
    }
    // Empty-state copy: one clear heading for the page, no contradictory or redundant detail line.
    if ((emptySnap.card.heading || '').includes('at this link')) {
      throw new Error(`page empty heading mentions a link: ${JSON.stringify(emptySnap.card.heading)}`);
    }
    if (emptySnap.card.detailVisible || emptySnap.card.detail) {
      throw new Error(`page empty state shows a detail line: ${JSON.stringify(emptySnap.card)}`);
    }
    details.emptyDetailSuppressed = !emptySnap.card.detailVisible && !emptySnap.card.detail;
    details.dimensionsEmpty = assertPopupDimensions(emptySnap, 'empty');
    const emptyShot = await popup.screenshot(path.join(screenshotsDir(), 'empty-light.png'), { dark: false });
    details.screenshots.push({ name: 'empty-light.png', ...emptyShot });

    // Paste flow: focus the input, set the value and dispatch a paste event (no button click).
    details.pasteMethod = 'focus link-input, set value with native setter, dispatch input(insertFromPaste) + paste event; no Check click';
    await popup.focus('[data-testid="link-input"]');
    await popup.pasteValue('[data-testid="link-input"]', WATCH_URL);
    const pasteStarted = Date.now();
    const pasteResult = await waitForFoundWithOneRetry(popup, {
      expectedContext: 'Pasted link',
      titlePattern: /Me at the zoo/i,
      timeoutMs: 60_000,
      log: details,
    });
    const pasteSnap = pasteResult.snapshot;
    details.timings.pasteProbeMs = Date.now() - pasteStarted;
    details.pasteUiRetryUsed = pasteResult.uiRetryUsed;
    details.pasteFound = {
      card: pasteSnap.card,
      video: pasteSnap.video,
      downloadButton: pasteSnap.downloadButton,
      linkValue: pasteSnap.link.value,
      viewport: pasteSnap.viewport,
    };
    if (pasteSnap.card.heading !== 'Downloadable video found') {
      throw new Error(`paste status heading: ${JSON.stringify(pasteSnap.card.heading)}`);
    }
    if (pasteSnap.card.context !== 'Pasted link') {
      throw new Error(`paste context: ${JSON.stringify(pasteSnap.card.context)}`);
    }
    if (!/Me at the zoo/i.test(pasteSnap.video.title || '')) {
      throw new Error(`paste video title: ${JSON.stringify(pasteSnap.video.title)}`);
    }
    if (!(pasteSnap.video.meta || '').includes('YouTube') || !(pasteSnap.video.meta || '').includes('0:19')) {
      throw new Error(`paste video meta: ${JSON.stringify(pasteSnap.video.meta)}`);
    }
    if (!pasteSnap.downloadButton.visible || pasteSnap.downloadButton.disabled) {
      throw new Error(`paste download button not ready: ${JSON.stringify(pasteSnap.downloadButton)}`);
    }
    details.dimensionsPasteFound = assertPopupDimensions(pasteSnap, 'paste-found');
    const pasteShot = await popup.screenshot(path.join(screenshotsDir(), 'paste-found.png'), {
      dark: false,
    });
    details.screenshots.push({ name: 'paste-found.png', ...pasteShot });

    // Invalid input shows link-error and leaves the status card untouched.
    await popup.focus('[data-testid="link-input"]');
    await popup.setValue('[data-testid="link-input"]', 'not a link');
    await popup.click('[data-testid="link-submit"]');
    const invalidSnap = await popup.waitForSnapshot((snap) => snap.link.errorVisible && !!snap.link.error, {
      label: 'link error for invalid input',
      timeoutMs: 6000,
    });
    details.invalidInput = {
      linkError: invalidSnap.link.error,
      ariaInvalid: invalidSnap.link.invalid,
      cardState: invalidSnap.card.state,
      heading: invalidSnap.card.heading,
      context: invalidSnap.card.context,
      videoTitle: invalidSnap.video.title,
    };
    if (invalidSnap.card.state !== 'found' || invalidSnap.card.context !== 'Pasted link') {
      throw new Error(`invalid input changed card: ${JSON.stringify(details.invalidInput)}`);
    }
    if (invalidSnap.card.heading !== 'Downloadable video found' || !/Me at the zoo/i.test(invalidSnap.video.title || '')) {
      throw new Error(`invalid input changed found content: ${JSON.stringify(details.invalidInput)}`);
    }
    if (invalidSnap.link.invalid !== 'true') {
      throw new Error(`link input aria-invalid is ${invalidSnap.link.invalid}`);
    }
    await popup.setValue('[data-testid="link-input"]', '');
    const clearedSnap = await popup.waitForSnapshot((snap) => !snap.link.errorVisible, {
      label: 'link error cleared after clearing input',
      timeoutMs: 4000,
    });
    if (clearedSnap.card.state !== 'found' || !/Me at the zoo/i.test(clearedSnap.video.title || '')) {
      throw new Error('clearing invalid input changed the status card');
    }

    // Stale probe: while a pasted link check is in flight, invalid input must invalidate it
    // and restore the previous settled card instead of letting the late result overwrite it.
    // Probe completion is observed deterministically through the native host process: the host
    // exits only after the service worker receives the probe response and releases the idle port.
    details.staleProbe = {};
    const hostPath = path.join(projectRoot(), 'host', 'native_host.mjs');
    await popup.focus('[data-testid="link-input"]');
    await popup.pasteValue('[data-testid="link-input"]', PAGE_URL);
    const staleCheckingSnap = await popup.waitForSnapshot(
      (snap) => snap.card.state === 'checking' && snap.card.context === 'Pasted link',
      { label: 'checking state for pasted example.com link', timeoutMs: 4000, intervalMs: 30 },
    );
    details.staleProbe.checking = {
      state: staleCheckingSnap.card.state,
      heading: staleCheckingSnap.card.heading,
      context: staleCheckingSnap.card.context,
      busy: staleCheckingSnap.card.busy,
    };
    const staleStartedAt = Date.now();
    // Confirm the probe is genuinely in flight: a native host process for this scenario exists.
    const hostWaitDeadline = Date.now() + 5000;
    let hostBefore = [];
    while (Date.now() < hostWaitDeadline) {
      hostBefore = scanHostProcesses(hostPath, prefix);
      if (hostBefore.length > 0) break;
      await sleep(40);
    }
    details.staleProbe.hostPath = hostPath;
    details.staleProbe.hostBefore = hostBefore;
    details.staleProbe.hostFoundMs = Date.now() - staleStartedAt;
    if (hostBefore.length === 0) {
      throw new Error(`no native host process for ${hostPath} while the stale probe should be in flight`);
    }
    const staleInvalidAt = Date.now();
    await popup.focus('[data-testid="link-input"]');
    await popup.setValue('[data-testid="link-input"]', 'not a link');
    await popup.click('[data-testid="link-submit"]');
    const restoredSnap = await popup.waitForSnapshot(
      (snap) => snap.link.errorVisible && !!snap.link.error && snap.card.state !== 'checking',
      { label: 'invalid input restores the settled card while the link probe is pending', timeoutMs: 3000, intervalMs: 30 },
    );
    details.staleProbe.afterInvalid = {
      linkError: restoredSnap.link.error,
      ariaInvalid: restoredSnap.link.invalid,
      cardState: restoredSnap.card.state,
      heading: restoredSnap.card.heading,
      context: restoredSnap.card.context,
      videoTitle: restoredSnap.video.title,
      videoMeta: restoredSnap.video.meta,
      downloadButton: restoredSnap.downloadButton,
    };
    if (restoredSnap.card.state !== 'found') {
      throw new Error(`invalid input during pending probe left card in ${restoredSnap.card.state}: ${JSON.stringify(details.staleProbe.afterInvalid)}`);
    }
    if (restoredSnap.card.heading !== 'Downloadable video found') {
      throw new Error(`restored card heading: ${JSON.stringify(restoredSnap.card.heading)}`);
    }
    if (restoredSnap.card.context !== 'Pasted link') {
      throw new Error(`restored card context: ${JSON.stringify(restoredSnap.card.context)}`);
    }
    if (!/Me at the zoo/i.test(restoredSnap.video.title || '')) {
      throw new Error(`restored video title: ${JSON.stringify(restoredSnap.video.title)}`);
    }
    if (restoredSnap.link.invalid !== 'true') {
      throw new Error(`stale probe invalid input link aria-invalid is ${restoredSnap.link.invalid}`);
    }
    // Wait for the in-flight probe to drain while the popup ignores it: the host process must exit.
    // The probe budget is 25 s, so wait up to that long, sampling the card so an overwrite fails fast.
    const probeDrainBudgetMs = 25_000;
    const drainStartedAt = Date.now();
    const drainDeadline = drainStartedAt + probeDrainBudgetMs;
    let remainingHosts = scanHostProcesses(hostPath, prefix);
    let staleFinalSnap = await popup.snapshot();
    while (Date.now() < drainDeadline && remainingHosts.length > 0) {
      if (staleFinalSnap.card.state !== 'found' || !/Me at the zoo/i.test(staleFinalSnap.video.title || '')) {
        throw new Error(`pending probe overwrote the restored card: ${JSON.stringify(staleFinalSnap.card)} video=${JSON.stringify(staleFinalSnap.video.title)}`);
      }
      await sleep(100);
      remainingHosts = scanHostProcesses(hostPath, prefix);
      staleFinalSnap = await popup.snapshot();
    }
    const drainMs = Date.now() - drainStartedAt;
    details.staleProbe.probeDrainBudgetMs = probeDrainBudgetMs;
    details.staleProbe.drainMs = drainMs;
    details.staleProbe.hostAfter = remainingHosts;
    details.staleProbe.invalidSubmittedAtMs = staleInvalidAt - staleStartedAt;
    details.staleProbe.elapsedMs = Date.now() - staleStartedAt;
    if (remainingHosts.length > 0) {
      throw new Error(`stale probe did not drain within ${probeDrainBudgetMs} ms: host processes still running ${JSON.stringify(remainingHosts)}`);
    }
    // One more poll interval after the host exited so any late response would have landed.
    await sleep(150);
    staleFinalSnap = await popup.snapshot();
    details.staleProbe.final = {
      cardState: staleFinalSnap.card.state,
      heading: staleFinalSnap.card.heading,
      context: staleFinalSnap.card.context,
      detail: staleFinalSnap.card.detail,
      videoTitle: staleFinalSnap.video.title,
      linkErrorVisible: staleFinalSnap.link.errorVisible,
      linkError: staleFinalSnap.link.error,
      ariaInvalid: staleFinalSnap.link.invalid,
    };
    if (staleFinalSnap.card.state !== 'found' || staleFinalSnap.card.heading !== 'Downloadable video found') {
      throw new Error(`stale probe final card state: ${JSON.stringify(details.staleProbe.final)}`);
    }
    if (staleFinalSnap.card.context !== 'Pasted link' || !/Me at the zoo/i.test(staleFinalSnap.video.title || '')) {
      throw new Error(`stale probe final card content: ${JSON.stringify(details.staleProbe.final)}`);
    }
    if (!staleFinalSnap.link.errorVisible || !staleFinalSnap.link.error) {
      throw new Error(`link error disappeared after the stale wait: ${JSON.stringify(details.staleProbe.final)}`);
    }
    if (staleFinalSnap.link.invalid !== 'true') {
      throw new Error(`link input lost aria-invalid after the stale wait: ${staleFinalSnap.link.invalid}`);
    }
    await popup.setValue('[data-testid="link-input"]', '');
    await popup.waitForSnapshot((snap) => !snap.link.errorVisible, {
      label: 'link error cleared after stale-probe test',
      timeoutMs: 4000,
    });

    // Remove any earlier output file so this click must perform a real transfer.
    const existing = fs.readdirSync(downloadDir);
    for (const name of existing) {
      fs.rmSync(path.join(downloadDir, name), { recursive: true, force: true });
    }
    details.removedBeforeDownload = existing;
    details.downloadDirEmptyBeforeClick = fs.readdirSync(downloadDir).length === 0;

    const clickAt = Date.now();
    await popup.click('[data-testid="download-button"]');
    const activeSnap = await popup.waitForSnapshot(
      (snap) =>
        snap.activity.visible &&
        snap.activity.items.some((item) => item.state === 'starting' || item.state === 'downloading'),
      { label: 'active download item (popup open)', timeoutMs: 10_000, intervalMs: 60 },
    );
    const activeItem = activeSnap.activity.items.find(
      (item) => item.state === 'starting' || item.state === 'downloading',
    );
    details.active = {
      state: activeItem.state,
      progressVisible: activeItem.progressVisible,
      noteVisible: activeSnap.activity.noteVisible,
      note: activeSnap.activity.note,
    };

    const finishedSnap = await popup.waitForSnapshot(
      (snap) =>
        snap.activity.visible &&
        snap.activity.items.some((item) => item.state === 'done' || item.state === 'error'),
      { label: 'download completion in popup', timeoutMs: 240_000, intervalMs: 250 },
    );
    const doneItem = finishedSnap.activity.items.find(
      (item) => item.state === 'done' || item.state === 'error',
    );
    if (doneItem.state !== 'done') {
      throw new Error(`download failed in popup: ${JSON.stringify(doneItem.error)}`);
    }
    details.downloadMs = Date.now() - clickAt;
    details.doneItem = doneItem;
    if (!doneItem.pathVisible || !doneItem.path.startsWith('Saved to ')) {
      throw new Error(`done path not visible: ${JSON.stringify(doneItem)}`);
    }
    details.dimensionsDone = assertPopupDimensions(finishedSnap, 'c-done');

    const storedRecords = await extBrowser.storageDownloads();
    const storedRecord = storedRecords.find(
      (record) => record && record.url === WATCH_URL && record.state === 'done',
    );
    if (!storedRecord) {
      throw new Error(`no done record in storage.session: ${JSON.stringify(storedRecords).slice(0, 600)}`);
    }
    details.record = {
      id: storedRecord.id,
      state: storedRecord.state,
      filePath: storedRecord.filePath,
      fileName: storedRecord.fileName,
      displayPath: storedRecord.displayPath,
      fileSize: storedRecord.fileSize,
    };
    if (!storedRecord.filePath || !storedRecord.filePath.startsWith(downloadDir + path.sep)) {
      throw new Error(`stored filePath outside temp dir: ${storedRecord.filePath}`);
    }
    if (!doneItem.path.includes(path.basename(storedRecord.filePath))) {
      throw new Error(`popup saved path missing file name: ${doneItem.path}`);
    }
    if (!fs.existsSync(storedRecord.filePath)) throw new Error(`saved file missing: ${storedRecord.filePath}`);
    const stat = fs.statSync(storedRecord.filePath);
    if (!stat.isFile() || stat.size <= 0) throw new Error(`saved file empty: ${storedRecord.filePath}`);
    details.savedFile = { size: stat.size, path: storedRecord.filePath };

    const ffprobe = await ffprobeFile(tools.ffprobe, storedRecord.filePath);
    details.ffprobe = {
      videoStreams: ffprobe.videoCount,
      audioStreams: ffprobe.audioCount,
      duration: ffprobe.duration,
      size: ffprobe.size,
      format: ffprobe.formatName,
      streams: ffprobe.streams,
    };
    if (ffprobe.videoCount !== 1) throw new Error(`ffprobe video streams: ${ffprobe.videoCount}`);
    if (ffprobe.audioCount !== 1) throw new Error(`ffprobe audio streams: ${ffprobe.audioCount}`);
    if (!(ffprobe.duration > 5 && ffprobe.duration < 120)) {
      throw new Error(`ffprobe duration unexpected: ${ffprobe.duration}`);
    }

    const downloadsAfter = listDirSnapshot(DOWNLOADS_DIR);
    details.downloadsUntouched = sameSnapshot(downloadsBefore, downloadsAfter);
    if (!details.downloadsUntouched) {
      throw new Error('~/Downloads changed during the temp-profile download');
    }

    // "Check this page instead": a pasted link with no video offers a probe of the active page.
    details.pageInstead = {};
    await popup.focus('[data-testid="link-input"]');
    await popup.pasteValue('[data-testid="link-input"]', PAGE_URL);
    const linkEmptySnap = await popup.waitForSnapshot(
      (snap) =>
        snap.card.state === 'empty' &&
        snap.card.context === 'Pasted link' &&
        snap.card.heading === 'No downloadable video at this link.' &&
        snap.pageInsteadVisible,
      { label: 'pasted example.com empty state with page-instead action', timeoutMs: 45000 },
    );
    details.pageInstead.linkEmpty = {
      card: linkEmptySnap.card,
      pageInsteadVisible: linkEmptySnap.pageInsteadVisible,
      retryVisible: linkEmptySnap.retryVisible,
      viewport: linkEmptySnap.viewport,
    };
    if (linkEmptySnap.card.detailVisible || linkEmptySnap.card.detail) {
      throw new Error(`link empty state shows a redundant detail line: ${JSON.stringify(linkEmptySnap.card)}`);
    }
    if ((linkEmptySnap.card.detail || '').includes('No downloadable video found')) {
      throw new Error('link empty state repeats the NO_VIDEO message');
    }
    if (!linkEmptySnap.pageInsteadVisible) throw new Error('page-instead button not visible on link empty state');
    if (linkEmptySnap.retryVisible) throw new Error('retry button should not be visible on a NO_VIDEO empty state');
    details.dimensionsLinkEmpty = assertPopupDimensions(linkEmptySnap, 'c-link-empty');

    const pageInsteadClickedAt = Date.now();
    await popup.click('[data-testid="page-instead-button"]');
    const pageInsteadSnap = await popup.waitForSnapshot(
      (snap) =>
        snap.card.state === 'empty' &&
        snap.card.context === 'This page' &&
        snap.card.heading === 'No downloadable video on this page.' &&
        !snap.pageInsteadVisible,
      { label: 'page-instead empty state for the active page', timeoutMs: 45000 },
    );
    details.pageInstead.pageEmpty = {
      card: pageInsteadSnap.card,
      pageInsteadVisible: pageInsteadSnap.pageInsteadVisible,
      retryVisible: pageInsteadSnap.retryVisible,
      probeMs: Date.now() - pageInsteadClickedAt,
      viewport: pageInsteadSnap.viewport,
    };
    if (pageInsteadSnap.card.detailVisible || pageInsteadSnap.card.detail) {
      throw new Error(`page empty state shows a detail line after page-instead: ${JSON.stringify(pageInsteadSnap.card)}`);
    }
    if ((pageInsteadSnap.card.heading || '').includes('at this link')) {
      throw new Error(`page empty heading after page-instead mentions a link: ${JSON.stringify(pageInsteadSnap.card.heading)}`);
    }
    details.pageInstead.worked = true;
    details.dimensionsPageInstead = assertPopupDimensions(pageInsteadSnap, 'c-page-instead');

    details.popupIssues = [...popup.issues];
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
