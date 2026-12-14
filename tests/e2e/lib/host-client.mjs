// Framed-JSON native messaging client for the real host launcher.
// Independent of host/lib so the test exercises the real wire framing.
import { spawn } from 'node:child_process';
import { sleep } from './util.mjs';

export function encodeFrame(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

export class FrameDecoder {
  constructor(onMessage, onError) {
    this.buffer = Buffer.alloc(0);
    this.onMessage = onMessage;
    this.onError = onError;
  }

  push(chunk) {
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32LE(0);
      if (length > 16 * 1024 * 1024) {
        this.onError?.(new Error(`frame too large: ${length}`));
        this.buffer = Buffer.alloc(0);
        return;
      }
      if (this.buffer.length < 4 + length) return;
      const body = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      let parsed;
      try {
        parsed = JSON.parse(body.toString('utf8'));
      } catch (err) {
        this.onError?.(new Error(`invalid JSON frame: ${err?.message || err}`));
        continue;
      }
      this.onMessage(parsed);
    }
  }
}

export class HostProcess {
  constructor(launcherPath, env) {
    this.launcherPath = launcherPath;
    this.messages = [];
    this.stderr = '';
    this.waiters = new Set();
    this.exited = false;
    this.exitInfo = null;
    this.frameErrors = [];
    this.child = spawn(launcherPath, [], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    this.pid = this.child.pid;
    this.exitPromise = new Promise((resolve) => {
      this.child.once('close', (code, signal) => {
        this.exited = true;
        this.exitInfo = { code, signal };
        resolve(this.exitInfo);
        this.#notify();
      });
    });
    this.exitPromise.catch(() => {});
    this.decoder = new FrameDecoder(
      (message) => {
        this.messages.push(message);
        this.#notify();
      },
      (err) => {
        this.frameErrors.push(String(err?.message || err));
      },
    );
    this.child.stdout.on('data', (chunk) => this.decoder.push(chunk));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk) => {
      if (this.stderr.length < 32_000) this.stderr += chunk;
    });
    this.child.on('error', (err) => {
      this.frameErrors.push(`spawn error: ${err?.message || err}`);
    });
  }

  #notify() {
    for (const waiter of [...this.waiters]) waiter();
  }

  send(message) {
    this.child.stdin.write(encodeFrame(message));
  }

  waitFor(predicate, { timeoutMs = 30_000, label = 'message' } = {}) {
    return new Promise((resolve, reject) => {
      const check = () => {
        const found = this.messages.find(predicate);
        if (found) {
          cleanup();
          resolve(found);
          return true;
        }
        return false;
      };
      const cleanup = () => {
        clearTimeout(timer);
        this.waiters.delete(wake);
      };
      const wake = () => {
        check();
      };
      if (check()) return;
      const timer = setTimeout(() => {
        cleanup();
        const seen = this.messages.slice(-6).map((m) => `${m.id}:${m.event}`);
        reject(
          new Error(
            `timed out waiting for ${label} after ${timeoutMs} ms; seen=[${seen.join(', ')}]; exited=${this.exited}` +
              (this.stderr ? `; stderr=${this.stderr.slice(-300)}` : ''),
          ),
        );
      }, timeoutMs);
      this.waiters.add(wake);
    });
  }

  async close() {
    if (this.exited) return this.exitInfo;
    try {
      this.child.stdin.end();
    } catch {
      // ignore
    }
    const graceful = await Promise.race([
      this.exitPromise,
      sleep(2500).then(() => null),
    ]);
    if (graceful) return graceful;
    await killGroup(this.pid, 'SIGTERM');
    const afterTerm = await Promise.race([this.exitPromise, sleep(1500).then(() => null)]);
    if (afterTerm) return afterTerm;
    await killGroup(this.pid, 'SIGKILL');
    try {
      this.child.kill('SIGKILL');
    } catch {
      // ignore
    }
    const final = await Promise.race([this.exitPromise, sleep(1000).then(() => null)]);
    return final || { code: null, signal: 'KILL_TIMEOUT' };
  }
}

async function killGroup(pid, signal) {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // already gone
    }
  }
}
