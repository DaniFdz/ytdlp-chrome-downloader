// Shared browser-scenario steps: page preparation, probe wait/retry, assertions.
import fs from 'node:fs';
import path from 'node:path';
import {
  killPids,
  removeTempPrefix,
  scanProcesses,
  sleep,
} from './util.mjs';

export function prepareBrowserPrefix(prefix) {
  const profileDir = path.join(prefix, 'profile');
  const configDir = path.join(prefix, 'config');
  const downloadDir = path.join(prefix, 'downloads');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(downloadDir, { recursive: true });
  return { profileDir, configDir, downloadDir };
}

export async function prepareYouTubePage(page, url) {
  const watchId = 'jNQXAC9IVRw';
  const consentSelectors = [
    'button[aria-label="Reject all"]',
    'button[aria-label="Accept all"]',
    'button:has-text("Reject all")',
    'button:has-text("Accept all")',
    'tp-yt-panel-footer button:has-text("Reject all")',
    'form[action*="consent"] button',
  ];
  const clickFirst = async () => {
    for (const selector of consentSelectors) {
      try {
        const locator = page.locator(selector).first();
        if (await locator.isVisible({ timeout: 400 })) {
          await locator.click({ timeout: 2000 });
          await page.waitForTimeout(900);
          return selector;
        }
      } catch {
        // keep trying
      }
    }
    return null;
  };

  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await page.waitForTimeout(1200);
  let consentClicked = null;
  const title = await page.title().catch(() => '');
  if (/consent\./i.test(page.url()) || /Before you continue/i.test(title)) {
    consentClicked = await clickFirst();
    await page.waitForTimeout(1300);
  }
  if (!page.url().includes(watchId)) {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {});
    await page.waitForTimeout(900);
    if (/consent\./i.test(page.url())) {
      consentClicked = (await clickFirst()) || consentClicked;
      await page.waitForTimeout(1300);
    }
  }
  await page.bringToFront();
  await page.waitForTimeout(300);
  const finalUrl = page.url();
  if (!finalUrl.includes(watchId)) {
    throw new Error(`active tab is not the YouTube watch URL (${finalUrl})`);
  }
  return {
    finalUrl,
    title: await page.title().catch(() => ''),
    consentClicked,
  };
}

export function isBotCheckSnapshot(snapshot) {
  const detail = (snapshot.card.detail || '').toLowerCase();
  return /sign-in|sign in|not a bot|confirm you/.test(detail);
}

/**
 * Wait for the status card to show the expected found state.
 * If a YouTube sign-in/bot check appears after the host's own retry,
 * allow at most one user-like retry through the popup UI (Check / submit).
 */
export async function waitForFoundWithOneRetry(popup, {
  expectedContext,
  titlePattern,
  timeoutMs = 60_000,
  log = null,
}) {
  const matches = (snapshot) => {
    if (!snapshot || snapshot.card.state !== 'found') return false;
    if (expectedContext && snapshot.card.context !== expectedContext) return false;
    if (titlePattern && !titlePattern.test(snapshot.video.title || '')) return false;
    return true;
  };

  const started = Date.now();
  let uiRetryUsed = false;
  let last = null;
  const deadline = started + timeoutMs;
  while (Date.now() < deadline) {
    let snapshot;
    try {
      snapshot = await popup.snapshot();
    } catch {
      await sleep(200);
      continue;
    }
    last = snapshot;
    if (matches(snapshot)) return { snapshot, uiRetryUsed };
    if (!uiRetryUsed && snapshot.card.state !== 'checking' && isBotCheckSnapshot(snapshot)) {
      uiRetryUsed = true;
      const note = `YouTube bot/sign-in check persisted; using one user-like UI retry via link-submit (card detail: ${snapshot.card.detail})`;
      if (log) log.uiRetryNote = note;
      await popup.click('[data-testid="link-submit"]');
      await sleep(400);
      continue;
    }
    await sleep(250);
  }
  throw new Error(
    `status card never reached found (${expectedContext || 'any context'}): ${JSON.stringify(last)?.slice(0, 900)}`,
  );
}

export function assertPopupDimensions(snapshot, label) {
  const { innerWidth, innerHeight, scrollHeight, appScrollHeight, appClientHeight } = snapshot.viewport;
  const info = { label, innerWidth, innerHeight, scrollHeight, appScrollHeight, appClientHeight };
  if (innerWidth !== 380) throw new Error(`${label}: popup width is ${innerWidth}, expected 380`);
  if (innerHeight > 600) throw new Error(`${label}: popup height is ${innerHeight}, expected <= 600`);
  return info;
}

/** Split popup/SW console output into fatal and informational issues. */
export function classifyIssues(issues) {
  const fatal = [];
  const notes = [];
  for (const issue of issues) {
    if (issue.kind === 'exception') {
      fatal.push(issue);
    } else if (issue.kind === 'console') {
      if (issue.level === 'error' || issue.level === 'assert') fatal.push(issue);
      else notes.push(issue);
    } else if (issue.kind === 'sw-console') {
      if (issue.level === 'error') fatal.push(issue);
      else notes.push(issue);
    } else if (issue.kind === 'log') {
      // Network resource failures (for example a remote thumbnail) are reported, not fatal.
      if (issue.source === 'network') notes.push(issue);
      else fatal.push(issue);
    } else {
      notes.push(issue);
    }
  }
  return { fatal, notes };
}

export async function cleanupBrowserScenario({ prefix, extBrowser }) {
  if (extBrowser) {
    try {
      await extBrowser.close();
    } catch {
      // ignore
    }
  }
  await sleep(300);
  removeTempPrefix(prefix);
  await sleep(200);
  const survivors = scanProcesses([prefix]);
  if (survivors.length > 0) {
    killPids(
      survivors.map((entry) => entry.pid),
      'SIGTERM',
    );
    await sleep(350);
    killPids(
      survivors.map((entry) => entry.pid),
      'SIGKILL',
    );
    await sleep(200);
  }
  return {
    tempRemoved: !fs.existsSync(prefix),
    rawSurvivorsCleaned: survivors.length,
    processSurvivors: scanProcesses([prefix]),
  };
}

export function formatIssues(issues) {
  if (!issues || issues.length === 0) return 'none';
  return issues
    .map((issue) => {
      if (issue.kind === 'exception') return `exception: ${issue.text}`;
      if (issue.kind === 'console') return `console.${issue.level}: ${issue.text}`;
      if (issue.kind === 'log') return `log(${issue.source}${issue.url ? ` ${issue.url}` : ''}): ${issue.text}`;
      return `${issue.kind}: ${issue.text}`;
    })
    .join(' | ');
}
