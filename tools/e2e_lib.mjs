// 创建时间：2026-08-23 23:05:00
/**
 * e2e_lib.mjs — 无头 Edge（CDP 9338）端到端测试基础库。
 * 供 e2e_user.mjs 使用：连接、求值、等待、手势、截图、文件注入、下载与产物校验。
 */
import fs from 'node:fs';
import path from 'node:path';

export const PORT = Number(process.env.TEMPOKIRI_CDP_PORT || 9338);
const finiteTimeout = (value, fallback) => Number.isFinite(value) && value > 0 ? value : fallback;

async function fetchCdp(url, init, opts, readBody = (response) => response.json()) {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(async () => {
        const response = await opts.fetch(url, { ...init, signal: controller.signal });
        if (!response.ok) throw new Error('CDP HTTP 错误: ' + response.status);
        return readBody(response);
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('CDP HTTP 超时: ' + url));
          controller.abort();
        }, opts.connectTimeoutMs);
      }),
    ]);
  } finally { clearTimeout(timer); }
}
async function closeTarget(id, opts) {
  if (!id) return;
  try {
    await fetchCdp(`http://127.0.0.1:${opts.port ?? PORT}/json/close/${encodeURIComponent(id)}`, {}, {
      ...opts,
      connectTimeoutMs: opts.closeTimeoutMs,
    }, (response) => response.text());
  } catch {}
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 下载文件名匹配：精确名，或浏览器重名去重后的「名 (1).ext」。 */
function nameMatches(file, expected) {
  if (file === expected) return true;
  const dot = expected.lastIndexOf('.');
  const stem = dot > 0 ? expected.slice(0, dot) : expected;
  const tail = dot > 0 ? expected.slice(dot) : '';
  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('^' + escape(stem) + ' \\(\\d+\\)' + escape(tail) + '$').test(file);
}

/** 扫描下载目录：扩展名 + （可选）文件名匹配 + 基线时刻之后的候选，按 mtime 降序。 */
function scanDownloads(dir, ext, beforeMtime, names) {
  let hits = [];
  try {
    hits = fs.readdirSync(dir)
      .filter((f) => f.endsWith(ext) && (!names || !names.length || names.some((n) => nameMatches(f, n))))
      .map((f) => {
        try { return { f, m: fs.statSync(path.join(dir, f)).mtimeMs }; }
        catch { return null; }
      })
      .filter((x) => x && x.m > beforeMtime);
  } catch { /* 目录尚未建立：下一轮重试 */ }
  hits.sort((a, b) => b.m - a.m);
  return hits;
}

/** 从候选中挑出已写稳的文件：间隔 80ms 两次采样大小相等，避免返回写入中的中间态。 */
async function firstStableFile(dir, hits) {
  for (const hit of hits) {
    const file = path.join(dir, hit.f);
    let size;
    try { size = fs.statSync(file).size; } catch { continue; }
    if (size <= 0) continue;
    await sleep(80);
    let size2;
    try { size2 = fs.statSync(file).size; } catch { continue; }
    if (size === size2) return file;
  }
  return null;
}

export class Cdp {
  constructor(ws, opts = {}) {
    this.ws = ws;
    this.opts = {
      ...opts,
      port: opts.port ?? PORT,
      fetch: opts.fetch ?? globalThis.fetch,
      WebSocket: opts.WebSocket ?? globalThis.WebSocket,
      requestTimeoutMs: finiteTimeout(opts.requestTimeoutMs, 30000),
      connectTimeoutMs: finiteTimeout(opts.connectTimeoutMs, 10000),
      closeTimeoutMs: finiteTimeout(opts.closeTimeoutMs, 1000),
    };
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.errs = []; // Runtime.exceptionThrown / Log.entryAdded(error)
    this._downloads = []; // Page.downloadWillBegin 收到的建议文件名（含到达时刻）
    this._closed = false;
    this._ownedTargetId = null;
    this._browserWs = null;
    this._browserCdp = null;
    ws.onopen = () => this._openWaiter?.resolve();
    ws.onerror = () => { void this.close(new Error('WebSocket 连接失败')); };
    ws.onclose = () => {
      this._resolveSocketClose?.();
      void this.close(new Error('WebSocket 连接断开'));
    };
    ws.onmessage = (ev) => {
      if (this._closed) return;
      let m;
      try { m = JSON.parse(ev.data); }
      catch { void this.close(new Error('CDP 响应不是合法 JSON')); return; }
      if (m.id && this.pending.has(m.id)) {
        const pending = this.pending.get(m.id);
        if (m.error) pending.reject(new Error(m.error.message));
        else pending.resolve(m.result);
      } else if (m.method) {
        if (m.method === 'Runtime.exceptionThrown') {
          const d = m.params.exceptionDetails;
          this.errs.push('EXC: ' + (d?.exception?.description || d?.text || ''));
        } else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
          this.errs.push('LOG: ' + m.params.entry.text);
        } else if (m.method === 'Page.downloadWillBegin') {
          this._downloads.push({ name: m.params.suggestedFilename || '', at: Date.now() });
        }
        for (const fn of this.listeners.get(m.method) || []) fn(m.params);
      }
    };
  }

  async _waitOpen() {
    if (this._closed) throw this._error;
    if (this.ws.readyState === 1) return;
    let timer;
    try {
      await new Promise((resolve, reject) => {
        this._openWaiter = { resolve, reject };
        timer = setTimeout(() => reject(new Error('WebSocket 连接超时')), this.opts.connectTimeoutMs);
      });
    } finally {
      clearTimeout(timer);
      this._openWaiter = null;
    }
  }

  static async connect(opts = {}) {
    const settings = {
      ...opts,
      fetch: opts.fetch ?? globalThis.fetch,
      connectTimeoutMs: finiteTimeout(opts.connectTimeoutMs, 10000),
      closeTimeoutMs: finiteTimeout(opts.closeTimeoutMs, 1000),
    };
    const page = await fetchCdp(`http://127.0.0.1:${opts.port ?? PORT}/json/new?${encodeURIComponent('about:blank')}`, { method: 'PUT' }, settings);
    const Ws = opts.WebSocket ?? globalThis.WebSocket;
    let c;
    try {
      c = new Cdp(new Ws(page.webSocketDebuggerUrl), opts);
      c._ownedTargetId = page.id;
      await c._waitOpen();
      await c.send('Runtime.enable');
      await c.send('Log.enable');
      await c.send('Page.enable');
      await c.send('DOM.enable');
      c.on('Page.downloadWillBegin', (p) => console.log('  [DL-EVT] ' + (p.suggestedFilename || '?') + ' url=' + (p.url || '').slice(0, 40)));
      await c.watchErrors();
      return c;
    } catch (error) {
      if (c) await c.close();
      else await closeTarget(page.id, settings);
      throw error;
    }
  }

  send(method, params = {}, opts = {}) {
    return new Promise((resolve, reject) => {
      if (this._closed) { reject(this._error); return; }
      if (this.ws.readyState !== 1) { reject(new Error('WebSocket 未连接')); return; }
      if (opts.signal?.aborted) { reject(opts.signal.reason); return; }
      const id = ++this.id;
      const finish = (fn, value) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', abort);
        fn(value);
      };
      const abort = () => finish(reject, opts.signal.reason);
      const timer = setTimeout(() => finish(reject, new Error('CDP 请求超时: ' + method)), finiteTimeout(opts.timeoutMs, this.opts.requestTimeoutMs));
      this.pending.set(id, {
        resolve: (value) => finish(resolve, value),
        reject: (error) => finish(reject, error),
      });
      opts.signal?.addEventListener('abort', abort, { once: true });
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch (error) { finish(reject, error); }
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  async evalJs(expr, opts = {}) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, opts);
    if (r.exceptionDetails) throw new Error('页面表达式异常: ' + JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result ? r.result.value : undefined;
  }

  /** 轮询页面表达式直到为真。 */
  async waitFor(expr, timeoutMs = 15000, label = expr) {
    const timeout = new Error('等待超时: ' + label);
    const controller = new AbortController();
    const duration = Number.isFinite(timeoutMs) ? Math.max(0, timeoutMs) : 15000;
    const deadline = performance.now() + duration;
    let timer, pollTimer;
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(timeout);
        controller.abort(timeout);
      }, duration);
    });
    try {
      while (performance.now() < deadline) {
        if (await Promise.race([this.evalJs(expr, { signal: controller.signal }), expired])) return;
        await Promise.race([
          new Promise((resolve) => { pollTimer = setTimeout(resolve, Math.min(150, Math.max(0, deadline - performance.now()))); }),
          expired,
        ]);
      }
      throw timeout;
    } finally {
      clearTimeout(timer);
      clearTimeout(pollTimer);
      controller.abort(timeout);
    }
  }

  async navigate(url, waitReady = true) {
    await this.send('Page.navigate', { url: 'about:blank' });
    await sleep(500);
    await this.send('Page.navigate', { url });
    if (waitReady) await this.waitFor("document.readyState === 'complete'", 15000, '页面加载完成');
    await sleep(300);
    await this.watchErrors();
  }

  /** 在当前 document 注入错误监听（导航后须重新注入）。 */
  async watchErrors() {
    await this.evalJs("if(!window.__e2eWatchingErrors){window.__e2eWatchingErrors=true;window.__e2eErr=null;window.addEventListener('error',e=>{window.__e2eErr=(window.__e2eErr||'')+'|err:'+e.message});window.addEventListener('unhandledrejection',e=>{window.__e2eErr=(window.__e2eErr||'')+'|rej:'+(e.reason&&e.reason.message)});}");
  }

  /** 通过文件选择器注入文件（等价用户打开文件）。 */
  async injectFile(filePath, selector = '#fileInput') {
    const { root } = await this.send('DOM.getDocument', { depth: -1 });
    const { nodeId } = await this.send('DOM.querySelector', { nodeId: root.nodeId, selector });
    await this.send('DOM.setFileInputFiles', { nodeId, files: [filePath] });
  }

  async click(selector) {
    const ok = await this.evalJs(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`);
    if (!ok) throw new Error('元素不存在: ' + selector);
    await sleep(120);
  }

  /** 受信任鼠标事件（真实手势）：click/dbl/mousedown+mousemove+mouseup。 */
  async mouse(type, x, y) {
    const clickCount = type === 'dbl' ? 2 : 1;
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount });
    if (type === 'dbl') {
      await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 2 });
      await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 2 });
    }
  }

  async drag(x0, y0, x1, y1) {
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: x0, y: y0, button: 'left', buttons: 1, clickCount: 1 });
    const steps = 8;
    for (let i = 1; i <= steps; i++) {
      await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x0 + (x1 - x0) * i / steps, y: y0 + (y1 - y0) * i / steps, button: 'left', buttons: 1 });
      await sleep(20);
    }
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x1, y: y1, button: 'left', buttons: 0, clickCount: 1 });
  }

  async wheel(x, y, deltaY, ctrl = false) {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY, modifiers: ctrl ? 2 : 0 });
  }

  /** 取元素中心坐标（先滚动到视口内，避免长弹窗里按钮在可视区外点空）。 */
  async center(selector) {
    return this.evalJs(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; el.scrollIntoView({ block: 'center', inline: 'center' }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, top: r.top, width: r.width, height: r.height }; })()`);
  }

  async screenshot(filePath) {
    const s = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(filePath, Buffer.from(s.data, 'base64'));
  }

  async setViewport(width, height) {
    await this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await sleep(500);
  }

  /** 受信任鼠标点击（用户手势场景；找不到元素时抛错）。 */
  async trustedClick(selector) {
    const r = await this.center(selector);
    if (!r) throw new Error('元素不存在: ' + selector);
    await this.mouse('click', r.x, r.y);
  }

  /** 设置下载目录（browser 级 setDownloadBehavior，连接保持打开——关闭后配置会失效）。 */
  prepareDownloads(dir) {
    this._downloadsTask = (this._downloadsTask ?? Promise.resolve())
      .catch(() => {})
      .then(() => this._prepareDownloads(dir));
    return this._downloadsTask;
  }

  async _prepareDownloads(dir) {
    if (this._closed) throw this._error;
    fs.mkdirSync(dir, { recursive: true });
    await this._browserCdp?.close();
    if (this._closed) throw this._error;
    this._browserCdp = null;
    this._browserWs = null;
    const info = await fetchCdp(`http://127.0.0.1:${this.opts.port}/json/version`, {}, this.opts);
    if (this._closed) throw this._error;
    const browser = new Cdp(new this.opts.WebSocket(info.webSocketDebuggerUrl), this.opts);
    this._browserCdp = browser;
    this._browserWs = browser.ws;
    try {
      await browser._waitOpen();
      await browser.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: path.resolve(dir), eventsEnabled: true });
    } catch (error) {
      await browser.close();
      if (this._browserCdp === browser) {
        this._browserCdp = null;
        this._browserWs = null;
      }
      throw error;
    }
  }

  /**
   * 等待目录中出现本次下载的目标文件。
   * 文件名优先取 beforeMtime 之后 Page.downloadWillBegin 给出的建议名（同名覆盖也可靠），
   * 未收到事件时按扩展名回退；大小需间隔 ~80ms 两次采样相等，避免返回写入中的中间态。
   * @param {string} dir 下载目录
   * @param {string} ext 扩展名（含点）
   * @param {number} [timeoutMs]
   * @param {number} [beforeMtime] 基线时刻（ms），早于它的陈旧文件不算本次下载
   * @param {string|string[]} [expectedName] 显式期望文件名（测试用；生产由下载事件给出）
   */
  async waitForDownload(dir, ext, timeoutMs = 60000, beforeMtime = 0, expectedName = null) {
    const t0 = Date.now();
    const names = expectedName
      ? [].concat(expectedName)
      : this._downloads.filter((d) => d.at >= beforeMtime && d.name.endsWith(ext)).map((d) => d.name);
    while (Date.now() - t0 < timeoutMs) {
      const passes = names.length ? [true, false] : [false];
      for (const strict of passes) {
        const hits = scanDownloads(dir, ext, beforeMtime, strict ? names : null);
        if (strict && hits.length) {
          // 有名字候选就只等它写完：本轮不进兜底趟，否则并发写入时会被同目录其它文件抢走
          const file = await firstStableFile(dir, hits);
          if (file) return file;
          break;
        }
        const file = await firstStableFile(dir, hits);
        if (file) {
          // 落到兜底通道说明下载事件给的名字与落盘名不一致（浏览器改名），留痕便于发现
          if (!strict) this._downloadNameFallback = (this._downloadNameFallback || 0) + 1;
          return file;
        }
      }
      await sleep(300);
    }
    throw new Error('等待下载超时: ' + ext);
  }

  pageErrs() {
    return this.evalJs('window.__e2eErr || null').then((pageErr) => pageErr ? [...this.errs, 'PAGE:' + pageErr] : [...this.errs]);
  }

  close(error = new Error('CDP 连接已关闭')) {
    if (this._closePromise) return this._closePromise;
    this._closed = true;
    this._error = error;
    this._openWaiter?.reject(error);
    for (const pending of this.pending.values()) pending.reject(error);
    this.listeners.clear();
    const browser = this._browserCdp;
    const targetId = this._ownedTargetId;
    this._ownedTargetId = null;
    this._browserCdp = null;
    this._browserWs = null;
    let timer;
    const socketClosed = new Promise((resolve) => {
      this._resolveSocketClose = resolve;
      timer = setTimeout(() => {
        try { this.ws.terminate?.(); } catch {}
        resolve();
      }, this.opts.closeTimeoutMs);
    });
    this._closePromise = Promise.all([socketClosed, browser?.close(), closeTarget(targetId, this.opts)]).then(() => {
      clearTimeout(timer);
      this._resolveSocketClose = null;
    });
    try {
      this.ws.close();
      if (this.ws.readyState === 3) this._resolveSocketClose?.();
    } catch { this._resolveSocketClose?.(); }
    return this._closePromise;
  }
}

// ---------- 产物校验 ----------

/** WAV：RIFF/fmt/data 解析。返回 {sr, ch, bits, dur, peak, clip}。 */
export function wavInfo(buf) {
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') throw new Error('非 WAV');
  let off = 12, fmt = null, dataLen = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const len = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') {
      fmt = { ch: buf.readUInt16LE(off + 10), sr: buf.readUInt32LE(off + 12), bits: buf.readUInt16LE(off + 22) };
    } else if (id === 'data') {
      dataLen = len;
      break;
    }
    off += 8 + len + (len % 2);
  }
  if (!fmt || dataLen === null) throw new Error('WAV 结构不完整');
  // 峰值（16-bit 有符号）
  let peak = 0;
  const start = off + 8;
  const n = Math.min(dataLen, (buf.length - start - 1)) >> 1;
  for (let i = 0; i < n; i++) {
    const v = Math.abs(buf.readInt16LE(start + i * 2));
    if (v > peak) peak = v;
  }
  return { sr: fmt.sr, ch: fmt.ch, bits: fmt.bits, dur: dataLen / (fmt.sr * fmt.ch * (fmt.bits / 8)), peak, clip: peak >= 32767 };
}

/** MP3：从帧头精确步进扫描，提取 MPEG 版本/采样率/码率/帧数/时长（lamejs 固定 MPEG1 Layer3）。 */
export function mp3Info(buf) {
  const srTable = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
  const brTable = { 3: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0], 2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0], 0: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0] };
  // 找第一帧头
  let i = 0;
  while (i < buf.length - 4 && !(buf[i] === 0xff && (buf[i + 1] & 0xe0) === 0xe0)) i++;
  let frames = 0, sr = null, bitrate = null, pos = i;
  while (pos + 4 <= buf.length) {
    if (!(buf[pos] === 0xff && (buf[pos + 1] & 0xe0) === 0xe0)) break;
    const v = (buf[pos + 1] >> 3) & 0x3;
    const l = (buf[pos + 1] >> 1) & 0x3;
    if (v === 1 || l === 0) break;
    const srI = (buf[pos + 2] >> 2) & 0x3;
    if (srI === 3) break;
    const brI = (buf[pos + 2] >> 4) & 0xf;
    if (brI === 0 || brI === 15) break;
    if (sr === null) { sr = srTable[v][srI]; bitrate = brTable[v][brI]; }
    const padding = (buf[pos + 2] >> 1) & 0x1;
    const frameLen = Math.floor((144 * (bitrate * 1000)) / sr) + padding;
    if (frameLen <= 4) break;
    frames++;
    pos += frameLen;
  }
  return { frames, sr, bitrate, dur: sr && frames ? frames * 1152 / sr : null };
}

/** MP4：检查 ftyp/moov/mdat 盒与顶层结构。 */
export function mp4Info(buf) {
  const find = (tag) => {
    let off = 0;
    while (off + 8 <= buf.length) {
      const size = buf.readUInt32BE(off);
      const type = buf.toString('ascii', off + 4, off + 8);
      if (type === tag) return { off, size };
      if (size < 8) break;
      off += size;
    }
    return null;
  };
  return { ftyp: !!find('ftyp'), moov: !!find('moov'), mdat: !!find('mdat'), bytes: buf.length };
}

/** 数组文本截断（日志用）。 */
export function clip(s, n = 400) {
  s = String(s);
  return s.length > n ? s.slice(0, n) + '…' : s;
}
