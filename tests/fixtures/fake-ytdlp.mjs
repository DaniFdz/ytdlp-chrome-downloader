#!/usr/bin/env node
// Deterministic stand-in for yt-dlp used by unit tests.
// Behaviour is driven by FAKE_YTDLP_SCENARIO (path to JSON) plus env state/log paths.
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);

if (process.env.FAKE_YTDLP_ARGS_LOG) {
  try {
    fs.appendFileSync(process.env.FAKE_YTDLP_ARGS_LOG, `${JSON.stringify(argv)}\n`);
  } catch {
    // ignore logging failures
  }
}

let scenario = {};
if (process.env.FAKE_YTDLP_SCENARIO) {
  try {
    scenario = JSON.parse(fs.readFileSync(process.env.FAKE_YTDLP_SCENARIO, 'utf8'));
  } catch {
    scenario = {};
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function nextCount(key) {
  const file = process.env.FAKE_YTDLP_STATE_FILE;
  if (!file) return 0;
  let state = {};
  try {
    state = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    state = {};
  }
  const index = Number.isInteger(state[key]) ? state[key] : 0;
  state[key] = index + 1;
  try {
    fs.writeFileSync(file, JSON.stringify(state));
  } catch {
    // ignore
  }
  return index;
}

function pickResponse(section, key) {
  if (!section) return null;
  if (Array.isArray(section)) {
    if (section.length === 0) return null;
    const index = nextCount(key);
    return section[Math.min(index, section.length - 1)];
  }
  return section;
}

function writeLine(stream, text) {
  if (text === undefined || text === null) return;
  const value = String(text);
  stream.write(value.endsWith('\n') ? value : `${value}\n`);
}

if (argv.includes('--version')) {
  writeLine(process.stdout, scenario.version || '2026.08.19');
  process.exit(0);
}

if (argv.includes('--dump-single-json')) {
  const response = pickResponse(scenario.probe, 'probe');
  if (!response) {
    writeLine(process.stderr, 'ERROR: fake-ytdlp has no probe scenario');
    process.exit(1);
  }
  if (response.delayMs) await sleep(response.delayMs);
  if (response.stdout !== undefined) {
    const text = typeof response.stdout === 'string' ? response.stdout : JSON.stringify(response.stdout);
    writeLine(process.stdout, text);
  }
  if (response.stderr) writeLine(process.stderr, response.stderr);
  process.exit(response.exitCode ?? 0);
}

if (argv.includes('--print') || argv.includes('--progress-template')) {
  const response = pickResponse(scenario.download, 'download');
  if (!response) {
    writeLine(process.stderr, 'ERROR: fake-ytdlp has no download scenario');
    process.exit(1);
  }
  if (response.ignoreSigterm) {
    process.on('SIGTERM', () => {
      // deliberately ignore SIGTERM to exercise the host's SIGKILL escalation
    });
  }
  if (process.env.FAKE_YTDLP_PID_FILE) {
    try {
      fs.writeFileSync(process.env.FAKE_YTDLP_PID_FILE, String(process.pid));
    } catch {
      // ignore
    }
  }
  if (response.delayMs) await sleep(response.delayMs);
  for (const line of response.lines || []) {
    writeLine(process.stdout, line);
    if (response.lineDelayMs) await sleep(response.lineDelayMs);
  }
  let filePath = null;
  if (response.file) {
    const dir = process.env.FAKE_DOWNLOAD_DIR;
    if (!dir) {
      writeLine(process.stderr, 'ERROR: FAKE_DOWNLOAD_DIR is not set');
      process.exit(2);
    }
    filePath = path.join(dir, response.file.name);
    fs.writeFileSync(filePath, response.file.content ?? '');
  }
  if (response.markerPath) writeLine(process.stdout, `__YTDLP_FILE__:${response.markerPath}`);
  else if (response.marker !== false && filePath) writeLine(process.stdout, `__YTDLP_FILE__:${filePath}`);
  if (response.stderr) writeLine(process.stderr, response.stderr);
  if (response.sleepMs) await sleep(response.sleepMs);
  process.exit(response.exitCode ?? 0);
}

writeLine(process.stderr, `ERROR: fake-ytdlp got unsupported arguments: ${argv.join(' ')}`);
process.exit(1);
