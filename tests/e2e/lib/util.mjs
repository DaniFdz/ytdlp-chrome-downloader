// Shared helpers for the end-to-end checks: temp dirs, processes, ffprobe, PNG sizes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function makeTempPrefix(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ytdlp-e2e-${label}-`));
}

export function removeTempPrefix(prefix) {
  try {
    fs.rmSync(prefix, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // cleanup is best effort; the caller reports leftovers
  }
}

export function isExecutableFile(filePath) {
  if (typeof filePath !== 'string' || !filePath) return false;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function readPngSize(filePath) {
  const buffer = fs.readFileSync(filePath);
  if (buffer.length < 24) throw new Error(`not a PNG: ${filePath}`);
  const signature = buffer.subarray(0, 8).toString('hex');
  if (signature !== '89504e470d0a1a0a') throw new Error(`not a PNG: ${filePath}`);
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20), bytes: buffer.length };
}

export function runCommand(command, args, { env = process.env, timeoutMs = 60_000, cwd } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ code: null, signal: null, stdout: '', stderr: String(err?.message || err), error: err });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, timeoutMs);
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (stdout.length < 200_000) stdout += chunk;
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 200_000) stderr += chunk;
    });
    child.on('error', (err) => finish({ code: null, signal: null, stdout, stderr, error: err }));
    child.on('close', (code, signal) => finish({ code, signal, stdout, stderr, error: null }));
  });
}

export async function ffprobeFile(ffprobePath, filePath) {
  const result = await runCommand(
    ffprobePath,
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath],
    { timeoutMs: 20_000 },
  );
  if (result.code !== 0) {
    throw new Error(`ffprobe failed (${result.code}): ${(result.stderr || result.stdout).slice(0, 400)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch (err) {
    throw new Error(`ffprobe returned invalid JSON: ${result.stdout.slice(0, 200)}`);
  }
  const streams = (parsed.streams || []).map((stream) => ({
    type: stream.codec_type || null,
    codec: stream.codec_name || null,
    width: stream.width ?? null,
    height: stream.height ?? null,
  }));
  const videoStreams = streams.filter((stream) => stream.type === 'video');
  const audioStreams = streams.filter((stream) => stream.type === 'audio');
  const durationRaw = parsed.format && parsed.format.duration;
  const duration = durationRaw !== undefined ? Number(durationRaw) : null;
  const sizeRaw = parsed.format && parsed.format.size;
  const size = sizeRaw !== undefined ? Number(sizeRaw) : null;
  return {
    filePath,
    streams,
    videoCount: videoStreams.length,
    audioCount: audioStreams.length,
    duration: Number.isFinite(duration) ? duration : null,
    size: Number.isFinite(size) ? size : null,
    formatName: (parsed.format && parsed.format.format_name) || null,
  };
}

export function listDirSnapshot(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch (err) {
    if (err && err.code === 'ENOENT') return {};
    throw err;
  }
  const snapshot = {};
  for (const name of entries.sort()) {
    try {
      const stat = fs.statSync(path.join(dir, name));
      snapshot[name] = `${stat.size}:${Math.round(stat.mtimeMs)}`;
    } catch {
      snapshot[name] = 'missing';
    }
  }
  return snapshot;
}

export function sameSnapshot(a, b) {
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  if (keysA.length !== keysB.length) return false;
  for (let index = 0; index < keysA.length; index += 1) {
    if (keysA[index] !== keysB[index] || a[keysA[index]] !== b[keysB[index]]) return false;
  }
  return true;
}

/** Find processes whose cmdline or environ mentions any of the unique needles. */
export function scanProcesses(needles) {
  const cleaned = needles.filter(Boolean);
  if (cleaned.length === 0) return [];
  const matches = [];
  let entries;
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return [];
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    let cmdline = '';
    try {
      cmdline = fs.readFileSync(`/proc/${name}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
    } catch {
      continue;
    }
    if (!cmdline) continue;
    let hit = cleaned.find((needle) => cmdline.includes(needle)) || null;
    if (!hit) {
      try {
        const environ = fs.readFileSync(`/proc/${name}/environ`, 'utf8');
        if (environ) hit = cleaned.find((needle) => environ.includes(needle)) || null;
      } catch {
        // process may have exited or belong to another user
      }
    }
    if (hit) matches.push({ pid, needle: hit, cmdline: cmdline.slice(0, 240) });
  }
  return matches;
}

/**
 * Native host processes running this project's host/native_host.mjs for a
 * scenario prefix. The cmdline filter keeps unrelated processes (or needle
 * hits in other environments) from counting as the host.
 */
export function scanHostProcesses(hostPath, prefix) {
  if (!hostPath) return [];
  if (!prefix) return scanProcesses([hostPath]).filter((entry) => entry.cmdline.includes(hostPath));
  return scanProcesses([prefix]).filter((entry) => entry.cmdline.includes(hostPath));
}

export function killPids(pids, signal) {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {
      // already gone
    }
  }
}

export function describeError(err) {
  if (!err) return 'unknown error';
  return err.stack || err.message || String(err);
}
