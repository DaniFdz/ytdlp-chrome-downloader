// Scenario D: helper-missing error, non-web page state and mid-session manifest recovery,
// using a temp Chromium profile that starts WITHOUT a native host manifest.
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
import { listDirSnapshot, makeTempPrefix, sameSnapshot, sleep } from './lib/util.mjs';
import { projectRoot, screenshotsDir } from './lib/env.mjs';

const PAGE_URL = 'https://example.com/';
const DOWNLOADS_DIR = '/home/dani/Downloads';
const HELPER_HEADING = 'Downloader helper needs attention';
const NONWEB_HEADING = 'Open a video page to check it.';
const NONWEB_DETAIL = 'Or paste a video link below.';
const PAGE_EMPTY_HEADING = 'No downloadable video on this page.';

export async function runScenarioD({ tools, chromium }) {
  const startedAt = Date.now();
  const prefix = makeTempPrefix('d');
  const { profileDir, configDir, downloadDir } = prepareBrowserPrefix(prefix);
  const downloadsBefore = listDirSnapshot(DOWNLOADS_DIR);
  const details = { prefix, screenshots: [], timings: {}, popupIssues: [], cleanup: null };
  let extBrowser = null;
  let popup = null;
  let scenarioError = null;

  const keepPopupIssues = (session) => {
    if (session && Array.isArray(session.issues)) details.popupIssues.push(...session.issues);
  };

  try {
    // The profile must have no native messaging host manifest at launch.
    const manifestDir = path.join(profileDir, 'NativeMessagingHosts');
    if (fs.existsSync(path.join(manifestDir, 'com.dani.ytdlp_downloader.json'))) {
      throw new Error(`temp profile unexpectedly has a host manifest: ${manifestDir}`);
    }
    details.profileHadManifestAtLaunch = false;

    const extensionDir = path.join(projectRoot(), 'extension');
    extBrowser = await ExtensionBrowser.launch({
      chromium,
      executablePath: tools.chromium,
      extensionDir,
      profileDir,
    });
    details.extensionId = extBrowser.extId;
    if (extBrowser.extId !== 'ogokjcjhdhmnghjonbnapdajijkhehnp') {
      throw new Error(`unexpected extension id: ${extBrowser.extId}`);
    }

    const page = extBrowser.ctx.pages()[0] || (await extBrowser.ctx.newPage());
    await page.goto(PAGE_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await page.bringToFront();
    await sleep(250);
    if (!page.url().startsWith('https://example.com')) {
      throw new Error(`active page is not example.com: ${page.url()}`);
    }
    details.activePageUrl = page.url();

    // 1. Helper-missing error state on a web page.
    const helperStarted = Date.now();
    popup = await extBrowser.openPopup({ timeoutMs: 20_000 });
    const helperSnap = await popup.waitForSnapshot(
      (snap) =>
        snap.card.state === 'error' &&
        snap.card.heading === HELPER_HEADING &&
        snap.retryVisible &&
        snap.card.detailVisible &&
        !!snap.card.detail,
      { label: 'helper-missing error state', timeoutMs: 20_000 },
    );
    details.timings.helperErrorMs = Date.now() - helperStarted;
    details.helper = {
      card: helperSnap.card,
      retryVisible: helperSnap.retryVisible,
      pageInsteadVisible: helperSnap.pageInsteadVisible,
      downloadButton: helperSnap.downloadButton,
      videoVisible: helperSnap.video.visible,
      viewport: helperSnap.viewport,
    };
    if (helperSnap.card.context !== 'This page') {
      throw new Error(`helper error context: ${JSON.stringify(helperSnap.card.context)}`);
    }
    if (!/installer/i.test(helperSnap.card.detail || '')) {
      throw new Error(`helper error detail is not actionable: ${JSON.stringify(helperSnap.card.detail)}`);
    }
    if (!/helper/i.test(helperSnap.card.detail || '')) {
      throw new Error(`helper error detail does not mention the helper: ${JSON.stringify(helperSnap.card.detail)}`);
    }
    if (!helperSnap.retryVisible) throw new Error('retry button not visible in helper error state');
    if (helperSnap.pageInsteadVisible) throw new Error('page-instead button should not show for a page probe');
    if (helperSnap.downloadButton.visible) throw new Error('download button visible in helper error state');
    details.dimensionsHelper = assertPopupDimensions(helperSnap, 'helper-error');
    const helperShot = await popup.screenshot(path.join(screenshotsDir(), 'helper-error.png'), { dark: false });
    details.screenshots.push({ name: 'helper-error.png', ...helperShot });

    // 2. Mid-session recovery: install the manifest into this profile while Chromium runs,
    // then click Retry in the same popup. Recovery to the page empty result is required
    // within 25 s without restarting Chromium; leaving the helper error fails the scenario.
    const recoveryStarted = Date.now();
    const installed = await installHost({
      configDir,
      downloadDir,
      browserDir: profileDir,
      ytdlpPath: tools.ytdlp,
      ffmpegPath: tools.ffmpeg,
    });
    const manifestInstalled = fs.existsSync(installed.manifestPath);
    if (!manifestInstalled) {
      throw new Error(`installer did not write the host manifest mid-session: ${installed.manifestPath}`);
    }
    details.profileManifestBeforeRetry = {
      path: installed.manifestPath,
      exists: fs.statSync(installed.manifestPath).isFile(),
      configPath: installed.configPath,
      launcherPath: installed.launcherPath,
    };
    const retryClickedAt = Date.now();
    await popup.click('[data-testid="retry-button"]');
    let recoveryWorked = false;
    let recoveryLast = null;
    let repeatedError = null;
    let recoveredAt = null;
    const recoveryBudgetMs = 25_000;
    const recoveryDeadline = retryClickedAt + recoveryBudgetMs;
    while (Date.now() < recoveryDeadline) {
      recoveryLast = await popup.snapshot();
      if (recoveryLast.card.state === 'empty' && recoveryLast.card.heading === PAGE_EMPTY_HEADING) {
        recoveryWorked = true;
        recoveredAt = Date.now();
        break;
      }
      if (
        !repeatedError &&
        recoveryLast.card.state === 'error' &&
        recoveryLast.card.heading === HELPER_HEADING
      ) {
        repeatedError = {
          heading: recoveryLast.card.heading,
          detail: recoveryLast.card.detail,
          retryVisible: recoveryLast.retryVisible,
          atMs: Date.now() - retryClickedAt,
        };
      }
      await sleep(150);
    }
    details.recovery = {
      attempted: true,
      manifestInstalled,
      manifestPath: installed.manifestPath,
      retryClicked: true,
      worked: recoveryWorked,
      recoveryBudgetMs,
      recoveryMs: recoveredAt ? recoveredAt - retryClickedAt : null,
      finalCardState: recoveryLast ? recoveryLast.card.state : null,
      finalHeading: recoveryLast ? recoveryLast.card.heading : null,
      finalContext: recoveryLast ? recoveryLast.card.context : null,
      finalDetail: recoveryLast ? recoveryLast.card.detail : null,
      finalVideoTitle: recoveryLast ? recoveryLast.video.title : null,
      retryVisibleAfter: recoveryLast ? recoveryLast.retryVisible : null,
      repeatedError,
      elapsedMs: Date.now() - recoveryStarted,
      note: recoveryWorked
        ? 'Retry after installing the host manifest mid-session probed the page in the same popup without restarting Chromium.'
        : `Retry after installing the host manifest mid-session did not recover within ${recoveryBudgetMs} ms; the helper error persisted.`,
    };
    if (!recoveryWorked) {
      throw new Error(
        `Retry after mid-session host install did not reach the page empty result within ${recoveryBudgetMs} ms: ${JSON.stringify(details.recovery)}`,
      );
    }
    if (recoveryLast.card.context !== 'This page') {
      throw new Error(`recovery probe context: ${JSON.stringify(recoveryLast.card.context)}`);
    }
    if (recoveryLast.card.detailVisible || recoveryLast.card.detail) {
      throw new Error(`recovery empty state shows a detail line: ${JSON.stringify(recoveryLast.card)}`);
    }
    if (recoveryLast.retryVisible) throw new Error('retry button visible after a successful recovery probe');
    const popupIssuesBeforeClose = [...popup.issues];
    details.popupIssues.push(...popupIssuesBeforeClose);
    popup.issues.length = 0;
    await popup.close();
    popup = null;

    // 3. Non-web active tab: about:blank (fall back to a chrome:// page if needed).
    const nonWebCandidates = ['about:blank', 'chrome://version'];
    details.nonWebAttempts = [];
    let nonWebSnap = null;
    let lastNonWebError = null;
    for (const candidate of nonWebCandidates) {
      await page.goto(candidate, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
      await page.bringToFront();
      await sleep(250);
      const nonWebStarted = Date.now();
      popup = await extBrowser.openPopup({ timeoutMs: 20_000 });
      try {
        nonWebSnap = await popup.waitForSnapshot(
          (snap) =>
            snap.card.state === 'empty' &&
            snap.card.heading === NONWEB_HEADING &&
            snap.card.context === 'This page' &&
            snap.card.detail === NONWEB_DETAIL &&
            snap.card.detailVisible &&
            !snap.downloadButton.visible,
          { label: `non-web empty state for ${candidate}`, timeoutMs: 15_000 },
        );
        details.nonWebAttempts.push({
          url: candidate,
          finalUrl: page.url(),
          ok: true,
          ms: Date.now() - nonWebStarted,
        });
        details.nonWebUrl = candidate;
        details.nonWebPageUrl = page.url();
        break;
      } catch (err) {
        lastNonWebError = err;
        details.nonWebAttempts.push({
          url: candidate,
          finalUrl: page.url(),
          ok: false,
          error: String(err?.message || err).slice(0, 400),
          ms: Date.now() - nonWebStarted,
        });
        details.popupIssues.push(...popup.issues);
        await popup.close().catch(() => {});
        popup = null;
        nonWebSnap = null;
      }
    }
    if (!nonWebSnap || !popup) {
      throw new Error(`non-web empty state was not reached: ${lastNonWebError?.message || 'no candidate worked'}`);
    }
    details.timings.nonWebMs = details.nonWebAttempts[details.nonWebAttempts.length - 1].ms;
    details.nonWeb = {
      card: nonWebSnap.card,
      downloadButton: nonWebSnap.downloadButton,
      retryVisible: nonWebSnap.retryVisible,
      pageInsteadVisible: nonWebSnap.pageInsteadVisible,
      videoVisible: nonWebSnap.video.visible,
      viewport: nonWebSnap.viewport,
    };
    if (nonWebSnap.card.heading !== NONWEB_HEADING) {
      throw new Error(`non-web heading: ${JSON.stringify(nonWebSnap.card.heading)}`);
    }
    if (nonWebSnap.card.detail !== NONWEB_DETAIL || !nonWebSnap.card.detailVisible) {
      throw new Error(`non-web detail: ${JSON.stringify(nonWebSnap.card)}`);
    }
    if (nonWebSnap.card.context !== 'This page') {
      throw new Error(`non-web context: ${JSON.stringify(nonWebSnap.card.context)}`);
    }
    if (nonWebSnap.downloadButton.visible) throw new Error('download button visible on a non-web page');
    if (nonWebSnap.retryVisible) throw new Error('retry button visible on a non-web page');
    if (nonWebSnap.pageInsteadVisible) throw new Error('page-instead button visible on a non-web page');
    if (nonWebSnap.video.visible) throw new Error('video card visible on a non-web page');
    details.dimensionsNonWeb = assertPopupDimensions(nonWebSnap, 'nonweb');
    const nonWebShot = await popup.screenshot(path.join(screenshotsDir(), 'nonweb-light.png'), { dark: false });
    details.screenshots.push({ name: 'nonweb-light.png', ...nonWebShot });

    details.popupIssues.push(...popup.issues);
    details.swIssues = [...extBrowser.issues];
    const { fatal, notes } = classifyIssues([...details.popupIssues, ...details.swIssues]);
    details.issuesFatal = fatal;
    details.issuesNotes = notes;
    if (fatal.length > 0) throw new Error(`popup/service worker console errors: ${formatIssues(fatal)}`);

    const downloadsAfter = listDirSnapshot(DOWNLOADS_DIR);
    details.downloadsUntouched = sameSnapshot(downloadsBefore, downloadsAfter);
    if (!details.downloadsUntouched) {
      throw new Error('~/Downloads changed during scenario D');
    }

    await popup.close();
    popup = null;
  } catch (err) {
    scenarioError = err;
  } finally {
    if (popup) await popup.close().catch(() => {});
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
