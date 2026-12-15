// Real Chromium action popup driver over browser-level CDP.
// The popup is not in context.pages(), so attach non-flattened sessions.
import fs from 'node:fs';
import { sleep, readPngSize } from './util.mjs';

const SNAPSHOT_EXPR = `(() => {
  const q = (id) => document.querySelector('[data-testid="' + id + '"]');
  const text = (el) => el ? (el.textContent || '').replace(/\\s+/g, ' ').trim() : null;
  const visible = (el) => {
    if (!el || el.hidden) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    return el.getClientRects().length > 0;
  };
  const card = q('status-card');
  const cardState = card ? card.getAttribute('data-state') : null;
  const detailEl = document.querySelector('[data-role="status-detail"]');
  const videoCard = document.querySelector('[data-role="video-card"]');
  const thumb = q('video-thumb');
  const fallback = document.querySelector('[data-role="thumb-fallback"]');
  const button = q('download-button');
  const retry = q('retry-button');
  const pageInstead = q('page-instead-button');
  const actionError = q('action-error');
  const input = q('link-input');
  const linkError = q('link-error');
  const activity = q('activity');
  const note = q('activity-note');
  const items = Array.from(document.querySelectorAll('[data-testid="download-item"]')).map((item) => {
    const g = (id) => item.querySelector('[data-testid="' + id + '"]');
    const progress = g('download-progress');
    const pathEl = g('download-path');
    const errorEl = g('download-error');
    const dismiss = g('download-dismiss');
    const progressAriaNow = progress ? progress.getAttribute('aria-valuenow') : null;
    const progressValue =
      progress && 'value' in progress && progress.hasAttribute('value')
        ? Number(progress.value)
        : progressAriaNow !== null
          ? Number(progressAriaNow)
          : null;
    return {
      id: item.getAttribute('data-download-id'),
      state: item.getAttribute('data-state'),
      title: text(g('download-title')),
      status: text(g('download-status')),
      statusVisible: visible(g('download-status')),
      progressVisible: visible(progress),
      progressValue,
      progressAriaNow,
      path: text(pathEl),
      pathVisible: visible(pathEl),
      error: text(errorEl),
      errorVisible: visible(errorEl),
      dismissVisible: visible(dismiss),
    };
  });
  return {
    href: location.href,
    readyState: document.readyState,
    theme: window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
    viewport: {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollHeight: document.documentElement.scrollHeight,
      appScrollHeight: document.querySelector('.app') ? document.querySelector('.app').scrollHeight : null,
      appClientHeight: document.querySelector('.app') ? document.querySelector('.app').clientHeight : null,
    },
    card: {
      state: cardState,
      busy: card ? card.getAttribute('aria-busy') : null,
      heading: text(q('status-heading')),
      context: text(q('probe-context')),
      detail: text(detailEl),
      detailVisible: visible(detailEl),
    },
    video: {
      visible: visible(videoCard),
      title: text(q('video-title')),
      meta: text(q('video-meta')),
      metaVisible: visible(q('video-meta')),
      thumbVisible: visible(thumb),
      thumbLoaded: !!(thumb && thumb.complete && thumb.naturalWidth > 0),
      thumbSrc: thumb ? thumb.getAttribute('src') : null,
      fallbackVisible: visible(fallback),
    },
    downloadButton: {
      visible: visible(button),
      disabled: button ? !!button.disabled : null,
      text: text(button),
    },
    retryVisible: visible(retry),
    pageInsteadVisible: visible(pageInstead),
    actionError: { text: text(actionError), visible: visible(actionError) },
    link: {
      value: input ? input.value : null,
      invalid: input ? input.getAttribute('aria-invalid') : null,
      error: text(linkError),
      errorVisible: visible(linkError),
      submitVisible: visible(q('link-submit')),
    },
    activity: {
      visible: visible(activity),
      noteVisible: visible(note),
      note: text(note),
      items,
    },
  };
})()`;

class CdpSession {
  constructor(cdp, sessionId) {
    this.cdp = cdp;
    this.sessionId = sessionId;
    this.pending = new Map();
    this.listeners = new Set();
    this.closed = false;
  }

  async send(method, params = {}, { timeoutMs = 12_000 } = {}) {
    if (this.closed) throw new Error(`CDP session ${this.sessionId} is closed`);
    const id = this.cdp.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout after ${timeoutMs} ms: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.cdp.bs
        .send('Target.sendMessageToTarget', { sessionId: this.sessionId, message: JSON.stringify({ id, method, params }) })
        .catch((err) => {
          const entry = this.pending.get(id);
          if (entry) {
            this.pending.delete(id);
            entry.reject(err);
          }
        });
    });
  }

  onEvent(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  handleMessage(message) {
    if (!message || typeof message !== 'object') return;
    if (message.id !== undefined) {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
      else entry.resolve(message.result);
      return;
    }
    if (typeof message.method === 'string') {
      for (const listener of [...this.listeners]) {
        try {
          listener(message);
        } catch {
          // listener errors must not break the session
        }
      }
    }
  }

  fail(reason) {
    for (const entry of this.pending.values()) entry.reject(new Error(reason));
    this.pending.clear();
  }

  detach() {
    this.closed = true;
    this.fail('CDP session detached');
    this.cdp.sessions.delete(this.sessionId);
  }
}

class BrowserCdp {
  constructor(bs) {
    this.bs = bs;
    this.sessions = new Map();
    this.nextId = 1;
    this.bs.on('Target.receivedMessageFromTarget', (event) => {
      const session = this.sessions.get(event.sessionId);
      if (!session) return;
      let parsed;
      try {
        parsed = JSON.parse(event.message);
      } catch {
        return;
      }
      session.handleMessage(parsed);
    });
    this.bs.on('Target.detachedFromTarget', (event) => {
      const session = this.sessions.get(event.sessionId);
      if (session) session.detach();
    });
  }

  async getTargets() {
    const result = await this.bs.send('Target.getTargets');
    return result.targetInfos || [];
  }

  async attach(targetId) {
    const result = await this.bs.send('Target.attachToTarget', { targetId, flatten: false });
    const session = new CdpSession(this, result.sessionId);
    this.sessions.set(result.sessionId, session);
    return session;
  }

  async closeTarget(targetId) {
    try {
      await this.bs.send('Target.closeTarget', { targetId });
    } catch (err) {
      // target may already be gone
      if (!/No target/i.test(String(err?.message || err))) throw err;
    }
  }

  async detachSession(session) {
    if (!session || session.closed) return;
    try {
      await this.bs.send('Target.detachFromTarget', { sessionId: session.sessionId });
    } catch {
      // ignore
    }
    session.detach();
  }
}

export class PopupSession {
  constructor(extension, cdp, session, targetInfo) {
    this.extension = extension;
    this.cdp = cdp;
    this.session = session;
    this.targetInfo = targetInfo;
    this.targetId = targetInfo.targetId;
    this.issues = [];
    this.closed = false;
    this.session.onEvent((message) => this.#onEvent(message));
  }

  #onEvent(message) {
    if (this.issues.length >= 60) return;
    if (message.method === 'Runtime.exceptionThrown') {
      const details = message.params.exceptionDetails || {};
      const text = (details.exception && (details.exception.description || details.exception.value)) || details.text || 'exception';
      this.issues.push({ kind: 'exception', text: String(text).slice(0, 400) });
    } else if (message.method === 'Runtime.consoleAPICalled') {
      const type = message.params.type;
      if (type !== 'error' && type !== 'warning' && type !== 'assert') return;
      const text = (message.params.args || [])
        .map((arg) => (arg.value !== undefined ? String(arg.value) : arg.description || arg.type || ''))
        .join(' ')
        .slice(0, 400);
      this.issues.push({ kind: 'console', level: type, text });
    } else if (message.method === 'Log.entryAdded') {
      const entry = message.params.entry || {};
      if (entry.level !== 'error') return;
      this.issues.push({
        kind: 'log',
        level: entry.level,
        source: entry.source || '',
        url: entry.url || '',
        text: (entry.text || '').slice(0, 400),
      });
    }
  }

  async enable() {
    await this.session.send('Runtime.enable').catch(() => {});
    await this.session.send('Log.enable').catch(() => {});
  }

  async evaluate(expression, { awaitPromise = true, timeoutMs = 10_000 } = {}) {
    const result = await this.session.send(
      'Runtime.evaluate',
      { expression, awaitPromise, returnByValue: true, userGesture: true },
      { timeoutMs },
    );
    if (result && result.exceptionDetails) {
      const details = result.exceptionDetails;
      const text = (details.exception && (details.exception.description || details.exception.value)) || details.text || 'evaluation failed';
      throw new Error(`popup evaluate failed: ${String(text).slice(0, 400)}`);
    }
    return result && result.result ? result.result.value : undefined;
  }

  async snapshot() {
    const snap = await this.evaluate(SNAPSHOT_EXPR);
    if (!snap || typeof snap !== 'object') throw new Error('popup snapshot failed');
    return snap;
  }

  async waitForReady({ timeoutMs = 15_000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        const ready = await this.evaluate(
          `document.readyState !== 'loading' && !!document.querySelector('[data-testid="status-card"]') && typeof chrome !== 'undefined' && !!chrome.runtime && !!chrome.runtime.id`,
          { awaitPromise: false, timeoutMs: 2000 },
        );
        if (ready) {
          await sleep(120);
          return;
        }
      } catch (err) {
        lastError = err;
      }
      await sleep(100);
    }
    throw new Error(`popup never became ready${lastError ? `: ${lastError.message}` : ''}`);
  }

  async waitForSnapshot(predicate, { label = 'condition', timeoutMs = 30_000, intervalMs = 120 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        const snap = await this.snapshot();
        last = snap;
        if (predicate(snap)) return snap;
      } catch (err) {
        lastError = err;
      }
      await sleep(intervalMs);
    }
    throw new Error(
      `popup timed out waiting for ${label} after ${timeoutMs} ms; last snapshot=${JSON.stringify(last)?.slice(0, 900) || 'none'}${lastError ? `; error=${lastError.message}` : ''}`,
    );
  }

  async click(selector) {
    const expr = `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const rect = el.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, width: rect.width, height: rect.height, disabled: !!el.disabled };
    })()`;
    const rect = await this.evaluate(expr);
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      throw new Error(`popup click: ${selector} is not visible`);
    }
    if (rect.disabled) throw new Error(`popup click: ${selector} is disabled`);
    await this.session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y });
    await this.session.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: rect.x,
      y: rect.y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await this.session.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: rect.x,
      y: rect.y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
    await sleep(40);
  }

  async focus(selector) {
    const expr = `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.focus();
      if (el.focus && document.activeElement !== el) el.focus();
      return document.activeElement === el;
    })()`;
    const focused = await this.evaluate(expr);
    if (!focused) throw new Error(`popup focus failed for ${selector}`);
  }

  async insertText(text) {
    await this.session.send('Input.insertText', { text });
  }

  async setValue(selector, value) {
    const expr = `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return el.value === ${JSON.stringify(value)};
    })()`;
    const ok = await this.evaluate(expr);
    if (!ok) throw new Error(`popup setValue failed for ${selector}`);
  }

  async pasteValue(selector, value) {
    const expr = `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.focus();
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, ${JSON.stringify(value)});
      let inputEvent;
      try {
        inputEvent = new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: ${JSON.stringify(value)} });
      } catch (err) {
        inputEvent = new Event('input', { bubbles: true });
      }
      el.dispatchEvent(inputEvent);
      let pasteEvent;
      try {
        pasteEvent = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
      } catch (err) {
        pasteEvent = new Event('paste', { bubbles: true, cancelable: true });
      }
      el.dispatchEvent(pasteEvent);
      return el.value === ${JSON.stringify(value)};
    })()`;
    const ok = await this.evaluate(expr);
    if (!ok) throw new Error(`popup pasteValue failed for ${selector}`);
  }

  async setColorScheme(scheme) {
    await this.session.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: scheme }],
    });
  }

  async screenshot(filePath, { dark = false } = {}) {
    await this.setColorScheme(dark ? 'dark' : 'light');
    await sleep(220);
    const theme = await this.evaluate(
      "window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'",
      { awaitPromise: false },
    );
    const shot = await this.session.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    fs.writeFileSync(filePath, Buffer.from(shot.data, 'base64'));
    const dims = readPngSize(filePath);
    return { path: filePath, dark, theme, ...dims };
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await this.cdp.closeTarget(this.targetId);
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const targets = await this.cdp.getTargets().catch(() => []);
      if (!targets.some((target) => target.targetId === this.targetId)) break;
      await sleep(80);
    }
    await this.cdp.detachSession(this.session);
  }
}

export class ExtensionBrowser {
  constructor({ ctx, sw, extId, cdp, bs }) {
    this.ctx = ctx;
    this.sw = sw;
    this.extId = extId;
    this.bs = bs;
    this.cdp = cdp;
    this.issues = [];
    this.attachedWorker = false;
  }

  static async launch({ chromium, executablePath, extensionDir, profileDir, configPath }) {
    const env = { ...process.env };
    delete env.YTDLP_BIN;
    delete env.FFMPEG_BIN;
    delete env.YTDLP_DOWNLOAD_DIR;
    if (configPath) env.YTDLP_DOWNLOADER_CONFIG = configPath;
    else delete env.YTDLP_DOWNLOADER_CONFIG;

    const ctx = await chromium.launchPersistentContext(profileDir, {
      executablePath,
      headless: true,
      env,
      locale: 'en-US',
      viewport: { width: 1000, height: 700 },
      args: [
        '--no-sandbox',
        '--disable-dev-shm-usage',
        `--disable-extensions-except=${extensionDir}`,
        `--load-extension=${extensionDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--lang=en-US',
      ],
    });

    let sw = null;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      sw = ctx.serviceWorkers().find((worker) => worker.url().startsWith('chrome-extension://'));
      if (sw) break;
      const remaining = deadline - Date.now();
      try {
        const next = await ctx.waitForEvent('serviceworker', { timeout: Math.max(500, Math.min(remaining, 3000)) });
        if (next && next.url().startsWith('chrome-extension://')) {
          sw = next;
          break;
        }
      } catch {
        // keep polling
      }
    }
    if (!sw) {
      await ctx.close().catch(() => {});
      throw new Error('extension service worker did not start');
    }
    const extId = sw.url().split('/')[2];
    const browser = ctx.browser();
    if (!browser) throw new Error('browser handle missing');
    const bs = await browser.newBrowserCDPSession();
    const cdp = new BrowserCdp(bs);
    const instance = new ExtensionBrowser({ ctx, sw, extId, cdp, bs });
    const recordSw = (worker) => {
      if (typeof worker.on === 'function') {
        worker.on('console', (msg) => {
          const type = typeof msg.type === 'function' ? msg.type() : msg.type;
          if ((type === 'error' || type === 'warning') && instance.issues.length < 40) {
            instance.issues.push({ kind: 'sw-console', level: type, text: String(msg.text()).slice(0, 300) });
          }
        });
      }
      worker.on('close', () => {
        if (instance.sw === worker) instance.sw = null;
      });
    };
    recordSw(sw);
    instance._recordSw = recordSw;
    return instance;
  }

  get activePage() {
    return this.ctx.pages().find((page) => !page.url().startsWith('chrome-extension://')) || null;
  }

  async getWorker() {
    const prefix = `chrome-extension://${this.extId}/`;
    const candidates = this.ctx
      .serviceWorkers()
      .filter((worker) => worker.url().startsWith(prefix))
      .reverse();
    for (const worker of candidates) {
      try {
        await worker.evaluate(() => true);
        if (this.sw !== worker) {
          this.sw = worker;
          this.issues.length = Math.min(this.issues.length, 40);
        }
        return worker;
      } catch {
        // try another / wait for a new worker
      }
    }
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      try {
        const worker = await this.ctx.waitForEvent('serviceworker', {
          timeout: Math.max(300, Math.min(deadline - Date.now(), 2000)),
        });
        if (worker && worker.url().startsWith(prefix)) {
          await worker.evaluate(() => true);
          this.sw = worker;
          if (this._recordSw) this._recordSw(worker);
          return worker;
        }
      } catch {
        // keep trying until deadline
      }
    }
    return null;
  }

  async workerCdpEvaluate(expression) {
    const prefix = `chrome-extension://${this.extId}/`;
    const targets = await this.cdp.getTargets();
    const target = targets.find((info) => info.type === 'service_worker' && (info.url || '').startsWith(prefix));
    if (!target) throw new Error('no service_worker target found over CDP');
    const session = await this.cdp.attach(target.targetId);
    try {
      const result = await session.send(
        'Runtime.evaluate',
        { expression, awaitPromise: true, returnByValue: true, userGesture: true },
        { timeoutMs: 10_000 },
      );
      if (result && result.exceptionDetails) {
        const details = result.exceptionDetails;
        throw new Error(String((details.exception && details.exception.description) || details.text || 'evaluate failed'));
      }
      return result && result.result ? result.result.value : undefined;
    } finally {
      await this.cdp.detachSession(session);
    }
  }

  async storageDownloads() {
    const getter = () => chrome.storage.session.get('downloads');
    const tryWorker = async (worker) => {
      if (!worker) return null;
      try {
        const result = await worker.evaluate(getter);
        return result && Array.isArray(result.downloads) ? result.downloads : [];
      } catch {
        return null;
      }
    };
    let records = await tryWorker(this.sw);
    if (records === null) {
      const worker = await this.getWorker();
      records = await tryWorker(worker);
    }
    if (records !== null) return records;
    const viaCdp = await this.workerCdpEvaluate(
      `chrome.storage.session.get('downloads').then((result) => (result && result.downloads) || [])`,
    );
    return Array.isArray(viaCdp) ? viaCdp : [];
  }

  async openPopup({ timeoutMs = 15_000 } = {}) {
    const openFn = async () => {
      try {
        await chrome.action.openPopup();
        return { ok: true };
      } catch (err) {
        return { ok: false, error: String((err && err.message) || err) };
      }
    };
    let result = null;
    const worker = (await this.getWorker()) || this.sw;
    if (worker) {
      try {
        result = await worker.evaluate(openFn);
      } catch (err) {
        result = { ok: false, error: String(err?.message || err) };
      }
    }
    if (!result || result.ok !== true) {
      try {
        const viaCdp = await this.workerCdpEvaluate(
          `(async () => { try { await chrome.action.openPopup(); return { ok: true }; } catch (err) { return { ok: false, error: String(err && err.message || err) }; } })()`,
        );
        if (viaCdp && viaCdp.ok === true) result = viaCdp;
        else if (!result) result = viaCdp;
      } catch {
        // keep the original failure below
      }
    }
    if (!result || result.ok !== true) {
      throw new Error(`chrome.action.openPopup failed: ${JSON.stringify(result)}`);
    }
    const prefix = `chrome-extension://${this.extId}/popup.html`;
    const deadline = Date.now() + timeoutMs;
    let info = null;
    while (Date.now() < deadline) {
      const targets = await this.cdp.getTargets();
      info = targets.find((target) => (target.url || '').startsWith(prefix));
      if (info) break;
      await sleep(100);
    }
    if (!info) throw new Error('action popup target did not appear');
    const session = await this.cdp.attach(info.targetId);
    const popup = new PopupSession(this, this.cdp, session, info);
    await popup.enable();
    await popup.waitForReady();
    return popup;
  }

  async close() {
    try {
      await this.bs.detach();
    } catch {
      // ignore
    }
    try {
      await this.ctx.close();
    } catch {
      // ignore
    }
  }
}
