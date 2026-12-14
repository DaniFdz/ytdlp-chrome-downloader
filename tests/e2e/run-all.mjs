#!/usr/bin/env node
// Entry point for `npm run test:e2e`: real host protocol checks plus real Chromium popup scenarios.
import fs from 'node:fs';
import path from 'node:path';
import { loadPlaywright, resolveTools, screenshotsDir, projectRoot } from './lib/env.mjs';
import { runHostScenario } from './host.e2e.mjs';
import { runScenarioA } from './scenario-a.mjs';
import { runScenarioB } from './scenario-b.mjs';
import { runScenarioC } from './scenario-c.mjs';
import { runScenarioD } from './scenario-d.mjs';
import {
  describeError,
  killPids,
  readPngSize,
  scanProcesses,
  sleep,
} from './lib/util.mjs';
import { formatIssues } from './lib/scenario-common.mjs';

const REQUIRED_SCREENSHOTS = [
  'found-light.png',
  'found-dark.png',
  'progress-active.png',
  'saved-light.png',
  'empty-light.png',
  'paste-found.png',
  'keepalive-saved.png',
  'helper-error.png',
  'nonweb-light.png',
];

function printScreenshotLines(details) {
  if (!details || !Array.isArray(details.screenshots)) return;
  for (const shot of details.screenshots) {
    console.log(
      `  screenshot ${shot.name}: ${shot.path} (${shot.width}x${shot.height}, ${shot.bytes} bytes, theme=${shot.theme ?? (shot.dark ? 'dark' : 'light')})`,
    );
  }
}

function printIssues(details) {
  const fatal = details.issuesFatal || [];
  const notes = details.issuesNotes || [];
  console.log(`  popup/SW issues: fatal=${fatal.length ? formatIssues(fatal) : 'none'}; notes=${notes.length ? formatIssues(notes) : 'none'}`);
}

function printHostDetails(details) {
  console.log(`  install: manifest=${details.manifestPath}`);
  console.log(`  manifest checks: ${JSON.stringify(details.manifest)}`);
  console.log(`  config: ${JSON.stringify(details.config)}`);
  console.log(`  status: yt-dlp=${details.status.ytdlp.path} (${details.status.ytdlp.version}); ffmpeg=${details.status.ffmpeg.path} (${details.status.ffmpeg.version}); downloadDir=${details.status.downloadDir}`);
  console.log(`  probe (${details.probeMs} ms): title=${JSON.stringify(details.video.title)} site=${details.video.site} duration=${details.video.duration}s uploader=${JSON.stringify(details.video.uploader)} thumbnail=${details.video.thumbnail ? 'https' : 'null'}`);
  console.log(`  download (${details.downloadMs} ms, ${details.progressCount} progress events): first=${JSON.stringify(details.firstProgress)} last=${JSON.stringify(details.lastProgress)}`);
  console.log(`  saved: ${details.done.filePath} (${details.done.fileSize} bytes)`);
  console.log(`  ffprobe: video=${details.ffprobe.videoStreams} audio=${details.ffprobe.audioStreams} duration=${details.ffprobe.duration}s format=${details.ffprobe.format} streams=${JSON.stringify(details.ffprobe.streams.map((s) => `${s.type}:${s.codec}`))}`);
  console.log(`  host exit: ${JSON.stringify(details.hostExit)}; tempRemoved=${details.tempRemoved}; survivors=${details.processSurvivors.length}`);
}

function printScenarioADetails(details) {
  console.log(`  extensionId=${details.extensionId}; page=${details.page.finalUrl} (title=${JSON.stringify(details.page.title)}, consentClick=${details.page.consentClicked || 'none'})`);
  console.log(`  timings: probeToFound=${details.timings.probeToFoundMs}ms closeAfterActive=${details.timings.closeAfterActiveMs}ms download=${details.downloadMs}ms`);
  console.log(`  uiRetryUsed=${details.uiRetryUsed}${details.uiRetryNote ? ` (${details.uiRetryNote})` : ''}`);
  console.log(`  found: heading=${JSON.stringify(details.found.card.heading)} context=${JSON.stringify(details.found.card.context)} title=${JSON.stringify(details.found.video.title)} meta=${JSON.stringify(details.found.video.meta)} button=${JSON.stringify(details.found.downloadButton)}`);
  console.log(`  found thumbnail: thumbVisible=${details.found.video.thumbVisible} loaded=${details.found.video.thumbLoaded} fallbackVisible=${details.found.video.fallbackVisible} src=${details.found.video.thumbSrc}`);
  console.log(`  dimensions found: ${JSON.stringify(details.dimensionsFound)}; saved: ${JSON.stringify(details.dimensionsSaved)}`);
  console.log(`  active: ${JSON.stringify(details.active)}; popupClosedWhileActive=${details.popupClosedWhileActive}`);
  console.log(`  record: state=${details.record.state} file=${details.record.filePath} size=${details.record.fileSize} displayPath=${JSON.stringify(details.record.displayPath)}`);
  console.log(`  ffprobe: video=${details.ffprobe.videoStreams} audio=${details.ffprobe.audioStreams} duration=${details.ffprobe.duration}s format=${details.ffprobe.format}`);
  console.log(`  reopened: cardState=${details.saved.cardState} context=${JSON.stringify(details.saved.cardContext)} title=${JSON.stringify(details.saved.videoTitle)} path=${JSON.stringify(details.saved.item.path)} noteVisible=${details.saved.noteVisible}`);
  if (details.dismiss) {
    console.log(`  dismiss: clicked=${details.dismiss.clicked} item=${details.dismiss.itemId} activityVisibleAfter=${details.dismiss.activityVisibleAfter} itemsAfter=${details.dismiss.itemsAfter} noteVisibleAfter=${details.dismiss.noteVisibleAfter} storageRecordRemoved=${details.dismiss.storageRecordRemoved} elapsed=${details.dismiss.elapsedMs}ms`);
  }
  console.log(`  ~/Downloads untouched=${details.downloadsUntouched}`);
  printIssues(details);
  printScreenshotLines(details);
  console.log(`  cleanup: tempRemoved=${details.cleanup.tempRemoved} survivors=${details.cleanup.processSurvivors.length}`);
}

function printScenarioBDetails(details) {
  console.log(`  wrapper=${details.wrapperPath}; keepalive target=${details.keepaliveSecondsTarget}s${details.keepaliveSecondsOverridden ? ' (env override)' : ''}`);
  if (details.liveProgress) {
    console.log(`  live progress: state=${details.liveProgress.state} progressVisible=${details.liveProgress.progressVisible} value=${details.liveProgress.progressValue} ariaValuenow=${details.liveProgress.ariaValuenow} percent=${details.liveProgress.percentText} speed=${JSON.stringify(details.liveProgress.speedText)} eta=${JSON.stringify(details.liveProgress.etaText)} status=${JSON.stringify(details.liveProgress.status)} noteVisible=${details.liveProgress.noteVisible} detectedAt=${details.liveProgress.detectedAtMsAfterClick}ms after click`);
  }
  console.log(`  closedWhileActive=${details.popupClosedWhileActive} stateAtClose=${details.closedWhileActiveState} closed ${details.closedAtMsAfterClick}ms after click; remaining target at close=${details.remainingTargetSecondsAtClose}s`);
  console.log(`  no browser calls until file appeared=${details.waitedWithoutBrowserCalls}; elapsed to file=${details.elapsedToFileSeconds}s (${details.elapsedFromCloseToFileSeconds}s after close); elapsed to storage done=${details.elapsedToStorageDoneSeconds}s (${details.elapsedFromCloseToDoneSeconds}s after close)`);
  console.log(`  record: state=${details.record.state} file=${details.record.filePath} size=${details.record.fileSize}`);
  console.log(`  reopened: cardState=${details.saved.cardState} title=${JSON.stringify(details.saved.videoTitle)} path=${JSON.stringify(details.saved.item.path)} noteVisible=${details.saved.noteVisible}`);
  console.log(`  dimensions found: ${JSON.stringify(details.dimensionsFound)}; progress: ${JSON.stringify(details.dimensionsProgress)}; saved: ${JSON.stringify(details.dimensionsSaved)}`);
  printIssues(details);
  printScreenshotLines(details);
  console.log(`  cleanup: tempRemoved=${details.cleanup.tempRemoved} survivors=${details.cleanup.processSurvivors.length}`);
}

function printScenarioCDetails(details) {
  console.log(`  page=${details.activePageUrl}`);
  console.log(`  empty probe (${details.timings.emptyProbeMs} ms): heading=${JSON.stringify(details.empty.card.heading)} context=${JSON.stringify(details.empty.card.context)} detail=${JSON.stringify(details.empty.card.detail)} detailVisible=${details.empty.card.detailVisible} detailSuppressed=${details.emptyDetailSuppressed}`);
  console.log(`  paste probe (${details.timings.pasteProbeMs} ms): heading=${JSON.stringify(details.pasteFound.card.heading)} context=${JSON.stringify(details.pasteFound.card.context)} title=${JSON.stringify(details.pasteFound.video.title)} meta=${JSON.stringify(details.pasteFound.video.meta)} uiRetryUsed=${details.pasteUiRetryUsed}`);
  console.log(`  paste method: ${details.pasteMethod}`);
  console.log(`  invalid input: ${JSON.stringify(details.invalidInput)}; removedBeforeDownload=${JSON.stringify(details.removedBeforeDownload)}; downloadDirEmptyBeforeClick=${details.downloadDirEmptyBeforeClick}`);
  if (details.staleProbe) {
    console.log(`  stale probe: checking=${JSON.stringify(details.staleProbe.checking)} hostBefore=${JSON.stringify(details.staleProbe.hostBefore)} hostFoundMs=${details.staleProbe.hostFoundMs}ms afterInvalid=${JSON.stringify(details.staleProbe.afterInvalid)} drained=${details.staleProbe.hostAfter?.length === 0} drainMs=${details.staleProbe.drainMs}ms (budget=${details.staleProbe.probeDrainBudgetMs}ms) elapsed=${details.staleProbe.elapsedMs}ms final=${JSON.stringify(details.staleProbe.final)}`);
  }
  console.log(`  active: ${JSON.stringify(details.active)}; download=${details.downloadMs}ms`);
  console.log(`  done item: state=${details.doneItem.state} path=${JSON.stringify(details.doneItem.path)}`);
  if (details.pageInstead) {
    console.log(`  check-this-page-instead: linkEmpty=${JSON.stringify({ heading: details.pageInstead.linkEmpty.card.heading, context: details.pageInstead.linkEmpty.card.context, detail: details.pageInstead.linkEmpty.card.detail, detailVisible: details.pageInstead.linkEmpty.card.detailVisible, pageInsteadVisible: details.pageInstead.linkEmpty.pageInsteadVisible })}`);
    console.log(`  check-this-page-instead: clicked -> pageEmpty=${JSON.stringify({ heading: details.pageInstead.pageEmpty.card.heading, context: details.pageInstead.pageEmpty.card.context, detail: details.pageInstead.pageEmpty.card.detail, detailVisible: details.pageInstead.pageEmpty.card.detailVisible, pageInsteadVisible: details.pageInstead.pageEmpty.pageInsteadVisible, probeMs: details.pageInstead.pageEmpty.probeMs })} worked=${details.pageInstead.worked}`);
  }
  console.log(`  record: file=${details.record.filePath} size=${details.record.fileSize}; ffprobe video=${details.ffprobe.videoStreams} audio=${details.ffprobe.audioStreams} duration=${details.ffprobe.duration}s`);
  console.log(`  dimensions empty=${JSON.stringify(details.dimensionsEmpty)} pasteFound=${JSON.stringify(details.dimensionsPasteFound)} done=${JSON.stringify(details.dimensionsDone)}${details.dimensionsLinkEmpty ? ` linkEmpty=${JSON.stringify(details.dimensionsLinkEmpty)}` : ''}${details.dimensionsPageInstead ? ` pageInstead=${JSON.stringify(details.dimensionsPageInstead)}` : ''}`);
  console.log(`  ~/Downloads untouched=${details.downloadsUntouched}`);
  printIssues(details);
  printScreenshotLines(details);
  console.log(`  cleanup: tempRemoved=${details.cleanup.tempRemoved} survivors=${details.cleanup.processSurvivors.length}`);
}

function printScenarioDDetails(details) {
  console.log(`  extensionId=${details.extensionId || 'n/a'}; profile had manifest at launch=${details.profileHadManifestAtLaunch}; page=${details.activePageUrl}`);
  console.log(`  helper error (${details.timings.helperErrorMs ?? 'n/a'} ms): heading=${JSON.stringify(details.helper?.card.heading)} context=${JSON.stringify(details.helper?.card.context)} detail=${JSON.stringify(details.helper?.card.detail)} detailVisible=${details.helper?.card.detailVisible} retryVisible=${details.helper?.retryVisible} pageInsteadVisible=${details.helper?.pageInsteadVisible} downloadVisible=${details.helper?.downloadButton?.visible}`);
  console.log(`  dimensions helper=${JSON.stringify(details.dimensionsHelper)}`);
  if (details.recovery) {
    console.log(`  mid-session recovery: manifestInstalled=${details.recovery.manifestInstalled} retryClicked=${details.recovery.retryClicked} worked=${details.recovery.worked} recoveryMs=${details.recovery.recoveryMs}ms finalState=${details.recovery.finalCardState} finalHeading=${JSON.stringify(details.recovery.finalHeading)} finalContext=${JSON.stringify(details.recovery.finalContext)} retryVisibleAfter=${details.recovery.retryVisibleAfter} repeatedError=${JSON.stringify(details.recovery.repeatedError)} elapsed=${details.recovery.elapsedMs}ms`);
    console.log(`  recovery note: ${details.recovery.note}`);
  }
  if (details.nonWeb) {
    console.log(`  non-web state (${details.nonWebUrl}; page=${details.nonWebPageUrl}; ${details.timings.nonWebMs} ms): heading=${JSON.stringify(details.nonWeb.card.heading)} context=${JSON.stringify(details.nonWeb.card.context)} detail=${JSON.stringify(details.nonWeb.card.detail)} detailVisible=${details.nonWeb.card.detailVisible} downloadVisible=${details.nonWeb.downloadButton.visible} retryVisible=${details.nonWeb.retryVisible} pageInsteadVisible=${details.nonWeb.pageInsteadVisible}`);
    console.log(`  non-web attempts: ${JSON.stringify(details.nonWebAttempts)}`);
    console.log(`  dimensions nonweb=${JSON.stringify(details.dimensionsNonWeb)}`);
  }
  console.log(`  ~/Downloads untouched=${details.downloadsUntouched}`);
  printIssues(details);
  printScreenshotLines(details);
  console.log(`  cleanup: tempRemoved=${details.cleanup.tempRemoved} survivors=${details.cleanup.processSurvivors.length}`);
}

function parseScenarioSelection(argv) {
  let selection = 'all';
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--scenario' || arg === '--only') {
      selection = argv[index + 1] || 'all';
      index += 1;
    } else if (arg.startsWith('--scenario=')) {
      selection = arg.slice('--scenario='.length);
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node tests/e2e/run-all.mjs [--scenario all|host|a|b|c|d]');
      process.exit(0);
    }
  }
  const known = ['all', 'host', 'a', 'b', 'c', 'd'];
  if (!known.includes(selection)) throw new Error(`Unknown scenario: ${selection} (use ${known.join(', ')})`);
  return selection;
}

async function main() {
  const selection = parseScenarioSelection(process.argv.slice(2));
  const startedAt = Date.now();
  const shots = screenshotsDir();
  // Clean the screenshot artifacts produced by this suite so a clean run cannot reuse stale files.
  for (const name of REQUIRED_SCREENSHOTS) {
    try {
      fs.rmSync(path.join(shots, name), { force: true });
    } catch {
      // ignore
    }
  }
  console.log('yt-dlp Chrome downloader E2E');
  console.log(`node=${process.version} projectRoot=${projectRoot()} screenshots=${shots}`);
  console.log('display: none needed (headless Chromium; no Xvfb)');

  const tools = await resolveTools();
  console.log(`chromium=${tools.chromium}`);
  console.log(`yt-dlp=${tools.ytdlp} (${tools.ytdlpVersion})`);
  console.log(`ffmpeg=${tools.ffmpeg} (${tools.ffmpegVersion}); ffprobe=${tools.ffprobe}`);

  let chromium = null;
  const needsBrowser = selection === 'all' || ['a', 'b', 'c', 'd'].includes(selection);
  if (needsBrowser) chromium = await loadPlaywright();

  const scenarios = [
    { name: 'host', run: () => runHostScenario({ tools }), print: printHostDetails, filters: ['all', 'host'] },
    { name: 'browser-a', run: () => runScenarioA({ tools, chromium }), print: printScenarioADetails, filters: ['all', 'a'] },
    { name: 'browser-b', run: () => runScenarioB({ tools, chromium }), print: printScenarioBDetails, filters: ['all', 'b'] },
    { name: 'browser-c', run: () => runScenarioC({ tools, chromium }), print: printScenarioCDetails, filters: ['all', 'c'] },
    { name: 'browser-d', run: () => runScenarioD({ tools, chromium }), print: printScenarioDDetails, filters: ['all', 'd'] },
  ];

  const results = [];
  const prefixesUsed = [];
  for (const scenario of scenarios) {
    if (!scenario.filters.includes(selection)) continue;
    console.log(`\n=== ${scenario.name} ===`);
    const scenarioStarted = Date.now();
    try {
      const details = await scenario.run();
      if (details.prefix) prefixesUsed.push(details.prefix);
      console.log(`PASS ${scenario.name} (${Date.now() - scenarioStarted} ms)`);
      scenario.print(details);
      results.push({ name: scenario.name, ok: true, durationMs: Date.now() - scenarioStarted, details });
    } catch (err) {
      const details = err && err.details ? err.details : null;
      if (details && details.prefix) prefixesUsed.push(details.prefix);
      console.log(`FAIL ${scenario.name} (${Date.now() - scenarioStarted} ms)`);
      console.log(`  error: ${err?.message || err}`);
      if (details) {
        try {
          scenario.print(details);
        } catch {
          // printing failed partial details must not hide the scenario error
        }
        if (details.uiRetryNote) console.log(`  note: ${details.uiRetryNote}`);
      }
      if (process.env.E2E_VERBOSE === '1') console.log(describeError(err));
      results.push({ name: scenario.name, ok: false, durationMs: Date.now() - scenarioStarted, error: err, details });
    }
  }

  // Final cleanup verification: no processes that mention any temp prefix used in this run.
  await sleep(250);
  let leftover = scanProcesses(prefixesUsed);
  if (leftover.length > 0) {
    console.log(`\nCleaning leftover processes: ${JSON.stringify(leftover)}`);
    killPids(
      leftover.map((entry) => entry.pid),
      'SIGTERM',
    );
    await sleep(400);
    killPids(
      leftover.map((entry) => entry.pid),
      'SIGKILL',
    );
    await sleep(250);
    leftover = scanProcesses(prefixesUsed);
  }
  console.log(
    `\nProcess check: ${leftover.length === 0 ? 'no leftover Chromium, host or yt-dlp processes' : `SURVIVORS ${JSON.stringify(leftover)}`}`,
  );

  const allTempRemoved = results.every((result) => {
    const details = result.details;
    if (!details) return true;
    if (details.cleanup) return details.cleanup.tempRemoved;
    return details.tempRemoved !== false;
  });
  console.log(`Temp cleanup: ${allTempRemoved ? 'all temp dirs removed' : 'SOME TEMP DIRS REMAIN'}`);

  console.log('\nScreenshots:');
  let missingScreenshots = [];
  const requiredToCheck = selection === 'all' ? REQUIRED_SCREENSHOTS : [];
  for (const name of requiredToCheck) {
    const filePath = path.join(shots, name);
    if (!fs.existsSync(filePath)) {
      missingScreenshots.push(name);
      console.log(`  MISSING ${name}`);
      continue;
    }
    const size = readPngSize(filePath);
    console.log(`  ${name}: ${filePath} (${size.width}x${size.height}, ${size.bytes} bytes)`);
  }
  if (selection === 'all') {
    console.log(`Required screenshot set: ${missingScreenshots.length === 0 ? 'complete' : `missing ${missingScreenshots.join(', ')}`}`);
  }

  console.log('\nSummary:');
  for (const result of results) {
    console.log(
      `  ${result.ok ? 'PASS' : 'FAIL'}  ${result.name.padEnd(10)} ${String(result.durationMs).padStart(7)} ms${result.ok ? '' : `  ${result.error?.message || result.error}`}`,
    );
  }
  const failures = results.filter((result) => !result.ok);
  const totalMs = Date.now() - startedAt;
  console.log(`\nTotal time: ${(totalMs / 1000).toFixed(1)} s`);
  const ok =
    failures.length === 0 &&
    leftover.length === 0 &&
    allTempRemoved &&
    missingScreenshots.length === 0;
  console.log(`Result: ${ok ? 'PASS' : 'FAIL'} (${results.length - failures.length}/${results.length} scenarios passed)`);
  process.exitCode = ok ? 0 : 1;
}

main().catch((err) => {
  console.error(`E2E harness error: ${describeError(err)}`);
  process.exitCode = 1;
});
