const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const lib = import('../tools/e2e_lib.mjs');
const checkBrowser = import('../tools/check_browser.mjs');

class FakeWs {
  constructor(open = true) {
    this.readyState = open ? 1 : 0;
    this.sent = [];
    this.closeCount = 0;
  }
  send(data) {
    if (this.sendError) throw this.sendError;
    const message = JSON.parse(data);
    this.sent.push(message);
    if (this.reply) queueMicrotask(() => this.receive({ id: message.id, ...this.reply(message) }));
  }
  receive(message) { this.onmessage?.({ data: JSON.stringify(message) }); }
  open() { this.readyState = 1; this.onopen?.(); }
  disconnect() { this.readyState = 3; this.onclose?.(); }
  close() { this.closeCount++; this.disconnect(); }
}

async function make(ws = new FakeWs(), opts = {}) {
  const { Cdp } = await lib;
  return new Cdp(ws, { requestTimeoutMs: 35, connectTimeoutMs: 35, ...opts });
}

function downloadOptions(ws) {
  return {
    fetch: async () => ({ ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://fake/browser' }) }),
    WebSocket: function () { return ws; },
  };
}

test('CDP 成功响应按编号匹配并清理 pending', async () => {
  const c = await make();
  try {
    const first = c.send('First');
    const second = c.send('Second');
    c.ws.receive({ id: 2, result: { value: 2 } });
    c.ws.receive({ id: 1, result: { value: 1 } });
    assert.deepEqual(await first, { value: 1 });
    assert.deepEqual(await second, { value: 2 });
    assert.equal(c.pending.size, 0);
  } finally { c.close(); }
});

test('CDP 错误拒绝请求并清理 pending', async () => {
  const c = await make();
  try {
    const p = c.send('Bad');
    c.ws.receive({ id: 1, error: { code: -1, message: '协议错误' } });
    await assert.rejects(p, /协议错误/);
    assert.equal(c.pending.size, 0);
  } finally { c.close(); }
});

test('请求超时清理 pending，迟到响应不影响后续请求', { timeout: 1000 }, async () => {
  const c = await make();
  try {
    await assert.rejects(c.send('Never'), /超时.*Never/);
    assert.equal(c.pending.size, 0);
    c.ws.receive({ id: 1, result: {} });
    const next = c.send('Next');
    c.ws.receive({ id: 2, result: { ok: true } });
    assert.deepEqual(await next, { ok: true });
  } finally { c.close(); }
});

test('断连立即拒绝全部 pending，后续请求同样拒绝', async () => {
  const c = await make();
  const results = Promise.allSettled([c.send('One'), c.send('Two')]);
  c.ws.disconnect();
  for (const result of await results) {
    assert.equal(result.status, 'rejected');
    assert.match(result.reason.message, /断开/);
  }
  assert.equal(c.pending.size, 0);
  await assert.rejects(c.send('After'), /断开/);
  c.close();
});

test('WebSocket error 拒绝 pending 并关闭连接', async () => {
  const c = await make();
  const p = c.send('Pending');
  c.ws.onerror?.({});
  await assert.rejects(p, /连接失败/);
  assert.equal(c.pending.size, 0);
  assert.equal(c.ws.closeCount, 1);
});

test('发送同步 throw 不残留 pending', async () => {
  const c = await make();
  try {
    c.ws.sendError = new Error('发送失败');
    await assert.rejects(c.send('Throw'), /发送失败/);
    assert.equal(c.pending.size, 0);
  } finally { c.close(); }
});

test('waitFor 的整体 deadline 中止挂起的 evaluate 并清理 pending', { timeout: 1000 }, async () => {
  const c = await make(undefined, { requestTimeoutMs: 5000 });
  try {
    const start = performance.now();
    await assert.rejects(c.waitFor('never', 40, '挂起表达式'), /等待超时: 挂起表达式/);
    assert.ok(performance.now() - start < 500);
    assert.equal(c.pending.size, 0);
  } finally { c.close(); }
});

test('waitFor 即使 evalJs 自身永不 settle 也有 deadline', { timeout: 1000 }, async () => {
  const c = await make();
  try {
    c.evalJs = () => new Promise(() => {});
    await assert.rejects(c.waitFor('never', 35), /等待超时/);
  } finally { c.close(); }
});

test('waitFor 轮询等待也受整体 deadline 限制', { timeout: 1000 }, async () => {
  const c = await make();
  try {
    c.evalJs = async () => false;
    const start = performance.now();
    await assert.rejects(c.waitFor('false', 35), /等待超时/);
    assert.ok(performance.now() - start < 120);
  } finally { c.close(); }
});

test('waitFor 保留成功和表达式异常语义', async () => {
  const c = await make();
  try {
    c.evalJs = async () => true;
    await c.waitFor('true');
    c.evalJs = async () => { throw new Error('表达式失败'); };
    await assert.rejects(c.waitFor('bad'), /表达式失败/);
  } finally { c.close(); }
});

test('watchErrors 每个 document 只注册一次，且不清空既有错误', async () => {
  const c = await make();
  try {
    const handlers = new Map();
    const window = { addEventListener: (name, fn) => {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(fn);
    } };
    c.evalJs = async (expr) => vm.runInNewContext(expr, { window });
    await c.watchErrors();
    handlers.get('error')[0]({ message: '页面失败' });
    await c.watchErrors();
    assert.equal(handlers.get('error').length, 1);
    assert.equal(handlers.get('unhandledrejection').length, 1);
    assert.match(window.__e2eErr, /页面失败/);
  } finally { c.close(); }
});

test('pageErrs 与 watchErrors 不吞连接错误', async () => {
  const c = await make();
  c.ws.disconnect();
  await assert.rejects(c.pageErrs(), /断开/);
  await assert.rejects(c.watchErrors(), /断开/);
});

test('pageErrs 汇总协议事件与页面错误', async () => {
  const c = await make();
  try {
    c.ws.receive({ method: 'Runtime.exceptionThrown', params: { exceptionDetails: { text: '异常' } } });
    c.ws.receive({ method: 'Log.entryAdded', params: { entry: { level: 'error', text: '日志' } } });
    c.ws.reply = () => ({ result: { result: { value: '页面' } } });
    assert.deepEqual(await c.pageErrs(), ['EXC: 异常', 'LOG: 日志', 'PAGE:页面']);
  } finally { c.close(); }
});

test('重复 close 只关闭一次，并拒绝 pending', async () => {
  const c = await make();
  const p = c.send('Pending');
  c.close();
  c.close();
  await assert.rejects(p, /关闭/);
  assert.equal(c.ws.closeCount, 1);
  assert.equal(c.pending.size, 0);
});

test('下载连接成功后保持连接，close 释放两个连接与引用', async () => {
  const browser = new FakeWs();
  browser.reply = () => ({ result: {} });
  const c = await make(undefined, downloadOptions(browser));
  await c.prepareDownloads('.');
  assert.equal(browser.sent[0].method, 'Browser.setDownloadBehavior');
  assert.equal(browser.closeCount, 0);
  assert.equal(c._browserWs, browser);
  c.close();
  c.close();
  assert.equal(browser.closeCount, 1);
  assert.equal(c._browserWs, null);
  assert.equal(c.ws.closeCount, 1);
});

for (const mode of ['请求超时', '连接超时', 'CDP错误', '断连', '发送throw']) {
  test(`下载初始化失败释放连接：${mode}`, { timeout: 1000 }, async () => {
    const browser = new FakeWs(mode !== '连接超时');
    if (mode === 'CDP错误') browser.reply = () => ({ error: { message: '下载失败' } });
    if (mode === '发送throw') browser.sendError = new Error('发送失败');
    if (mode === '断连') browser.reply = () => { browser.disconnect(); return { result: {} }; };
    const c = await make(undefined, downloadOptions(browser));
    try {
      await assert.rejects(c.prepareDownloads('.'));
      assert.equal(browser.closeCount, 1);
      assert.equal(c._browserWs, null);
    } finally { c.close(); }
  });
}

test('主连接在下载初始化期间关闭，也释放下载 pending', async () => {
  const browser = new FakeWs();
  const c = await make(undefined, downloadOptions(browser));
  const p = c.prepareDownloads('.');
  await new Promise((resolve) => setImmediate(resolve));
  const download = c._browserCdp;
  assert.equal(download.pending.size, 1);
  c.close();
  await assert.rejects(p, /关闭/);
  assert.equal(download.pending.size, 0);
  assert.equal(browser.closeCount, 1);
  assert.equal(c._browserWs, null);
});

function ownedOptions({ ws = new FakeWs(), id = 'owned/page', fetchClose, ...opts } = {}) {
  const calls = [];
  ws.reply = () => ({ result: {} });
  return {
    ws,
    calls,
    options: {
      port: 19444,
      requestTimeoutMs: 35,
      connectTimeoutMs: 35,
      closeTimeoutMs: 35,
      WebSocket: function () { return ws; },
      fetch: async (url, init) => {
        calls.push([url, init]);
        if (url.includes('/json/new?')) return { ok: true, json: async () => ({ id, webSocketDebuggerUrl: 'ws://fake/owned' }) };
        if (fetchClose) return fetchClose(url, init);
        return { ok: true, text: async () => 'Target is closing' };
      },
      ...opts,
    },
  };
}

test('connect 关闭时只释放自己创建的 target，重复关闭只请求一次', async () => {
  const { Cdp } = await lib;
  const setup = ownedOptions();
  const c = await Cdp.connect(setup.options);
  assert.equal(c._ownedTargetId, 'owned/page');
  const closing = c.close();
  assert.equal(c.close(), closing);
  await closing;
  assert.deepEqual(setup.calls.map(([url]) => url), [
    'http://127.0.0.1:19444/json/new?about%3Ablank',
    'http://127.0.0.1:19444/json/close/owned%2Fpage',
  ]);
  assert.equal(c._ownedTargetId, null);
  assert.equal(setup.ws.closeCount, 1);
});

test('借入 WebSocket 的 constructor 不关闭任何 target', async () => {
  const calls = [];
  const c = await make(undefined, { fetch: async (url) => { calls.push(url); throw new Error('不应发出 HTTP'); } });
  await c.close();
  assert.deepEqual(calls, []);
});

for (const mode of ['初始化错误', '握手超时', '构造throw']) {
  test(`connect 失败也释放新建 target：${mode}`, { timeout: 1000 }, async () => {
    const { Cdp } = await lib;
    const ws = new FakeWs(mode !== '握手超时');
    const setup = ownedOptions({ ws });
    ws.reply = () => ({ error: { message: '初始化失败' } });
    if (mode === '构造throw') setup.options.WebSocket = function () { throw new Error('构造失败'); };
    await assert.rejects(Cdp.connect(setup.options), mode === '握手超时' ? /超时/ : /失败/);
    assert.equal(setup.calls.length, 2);
    assert.equal(setup.calls[1][0], 'http://127.0.0.1:19444/json/close/owned%2Fpage');
    assert.equal(ws.closeCount, mode === '构造throw' ? 0 : 1);
  });
}

for (const mode of ['初始化错误', '构造throw']) {
  test(`connect 失败后清理挂起仍有限，并保留原始错误：${mode}`, { timeout: 1000 }, async () => {
    const { Cdp } = await lib;
    let signal;
    const setup = ownedOptions({ fetchClose: async (url, init) => {
      signal = init.signal;
      return new Promise(() => {});
    } });
    setup.ws.reply = () => ({ error: { message: '原始初始化失败' } });
    setup.ws.close = function () { this.closeCount++; this.readyState = 2; };
    if (mode === '构造throw') setup.options.WebSocket = function () { throw new Error('原始构造失败'); };
    const start = performance.now();
    await assert.rejects(Cdp.connect(setup.options), mode === '构造throw' ? /原始构造失败/ : /原始初始化失败/);
    assert.ok(performance.now() - start < 300);
    assert.equal(setup.calls.length, 2);
    assert.equal(signal.aborted, true);
  });
}

for (const mode of ['404', 'HTTP拒绝', '请求挂起', '响应体挂起']) {
  test(`owned target 清理安全且有限：${mode}`, { timeout: 1000 }, async () => {
    const { Cdp } = await lib;
    let signal;
    const setup = ownedOptions({ fetchClose: async (url, init) => {
      signal = init.signal;
      if (mode === 'HTTP拒绝') throw new Error('连接失败');
      if (mode === '请求挂起') return new Promise(() => {});
      return { ok: mode !== '404', status: 404, text: () => new Promise(() => {}) };
    } });
    const c = await Cdp.connect(setup.options);
    const start = performance.now();
    await c.close();
    assert.ok(performance.now() - start < 300);
    assert.equal(setup.calls.length, 2);
    if (mode.includes('挂起')) assert.equal(signal.aborted, true);
    await c.close();
    assert.equal(setup.calls.length, 2);
  });
}

test('owned target、页面及下载 socket 关闭并行共享整体时限', { timeout: 1000 }, async () => {
  const { Cdp } = await lib;
  let signal;
  const setup = ownedOptions({ closeTimeoutMs: 100, fetchClose: async (url, init) => {
    signal = init.signal;
    return new Promise(() => {});
  } });
  const c = await Cdp.connect(setup.options);
  const browserWs = new FakeWs();
  const browser = await make(browserWs, { closeTimeoutMs: 100 });
  c._browserCdp = browser;
  c._browserWs = browserWs;
  for (const ws of [setup.ws, browserWs]) {
    ws.close = function () { this.closeCount++; this.readyState = 2; };
    ws.terminate = () => ws.disconnect();
  }
  const start = performance.now();
  await c.close();
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 180, `关闭耗时 ${elapsed}ms`);
  assert.equal(signal.aborted, true);
  assert.equal(c.pending.size, 0);
  assert.equal(c._browserWs, null);
  assert.equal(c._ownedTargetId, null);
  for (const ws of [setup.ws, browserWs]) assert.equal(ws.readyState, 3);
});

test('owned target 页面断连时仍定点释放', async () => {
  const { Cdp } = await lib;
  const setup = ownedOptions();
  const c = await Cdp.connect(setup.options);
  setup.ws.disconnect();
  await c.close();
  assert.equal(setup.calls.length, 2);
  assert.equal(setup.calls[1][0], 'http://127.0.0.1:19444/json/close/owned%2Fpage');
});

test('connect 只创建专属 page，不枚举或关闭其他 page', async () => {
  const { Cdp } = await lib;
  const urls = [];
  let ws;
  const c = await Cdp.connect({
    port: 19444,
    requestTimeoutMs: 100,
    connectTimeoutMs: 100,
    fetch: async (url, init) => {
      urls.push([url, init.method]);
      return { ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://fake/owned' }) };
    },
    WebSocket: function (url) {
      assert.equal(url, 'ws://fake/owned');
      ws = new FakeWs();
      ws.reply = () => ({ result: {} });
      return ws;
    },
  });
  c.close();
  assert.deepEqual(urls, [['http://127.0.0.1:19444/json/new?about%3Ablank', 'PUT']]);
  assert.equal(ws.sent.some((m) => m.method === 'Target.closeTarget'), false);
});

test('close 等待 WebSocket 真正关闭，重复调用复用同一 Promise', async () => {
  const ws = new FakeWs();
  ws.close = function () { this.closeCount++; this.readyState = 2; };
  const c = await make(ws);
  let settled = false;
  const closing = c.close();
  assert.equal(closing, c.close());
  closing.then(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  ws.disconnect();
  await closing;
  assert.equal(settled, true);
  assert.equal(ws.closeCount, 1);
});

test('close 握手挂起也有限等待，并在可用时强制终止', { timeout: 1000 }, async () => {
  const ws = new FakeWs();
  ws.close = function () { this.closeCount++; this.readyState = 2; };
  let terminated = false;
  ws.terminate = () => { terminated = true; };
  const c = await make(ws, { closeTimeoutMs: 35 });
  const start = performance.now();
  await c.close();
  assert.ok(performance.now() - start < 500);
  assert.equal(terminated, true);
});

test('重复准备下载先释放旧连接，主连接断开时释放新下载连接', async () => {
  const sockets = [new FakeWs(), new FakeWs()];
  for (const ws of sockets) ws.reply = () => ({ result: {} });
  let index = 0;
  const c = await make(undefined, {
    ...downloadOptions(sockets[0]),
    WebSocket: function () { return sockets[index++]; },
  });
  await c.prepareDownloads('.');
  await c.prepareDownloads('.');
  assert.equal(sockets[0].closeCount, 1);
  assert.equal(sockets[1].closeCount, 0);
  c.ws.disconnect();
  await c.close();
  assert.equal(sockets[1].closeCount, 1);
  assert.equal(c._browserWs, null);
});

test('并发 prepareDownloads 不遗留被覆盖的浏览器连接', async () => {
  const sockets = [];
  const c = await make(undefined, {
    ...downloadOptions(null),
    WebSocket: function () {
      const ws = new FakeWs();
      ws.reply = () => ({ result: {} });
      sockets.push(ws);
      return ws;
    },
  });
  try {
    await Promise.all([c.prepareDownloads('.'), c.prepareDownloads('.')]);
  } finally { await c.close(); }
  assert.equal(sockets.length, 2);
  for (const ws of sockets) {
    assert.equal(ws.readyState, 3);
    assert.equal(ws.closeCount, 1);
  }
  assert.equal(c._browserWs, null);
});

test('并发下载初始化前项失败不阻塞后项，也不泄漏失败连接', async () => {
  const sockets = [];
  const c = await make(undefined, {
    ...downloadOptions(null),
    WebSocket: function () {
      const ws = new FakeWs();
      const fail = sockets.length === 0;
      ws.reply = () => fail ? { error: { message: '首项失败' } } : { result: {} };
      sockets.push(ws);
      return ws;
    },
  });
  try {
    const results = await Promise.allSettled([c.prepareDownloads('.'), c.prepareDownloads('.')]);
    assert.equal(results[0].status, 'rejected');
    assert.match(results[0].reason.message, /首项失败/);
    assert.equal(results[1].status, 'fulfilled');
    assert.equal(c._browserWs, sockets[1]);
    assert.equal(sockets[0].closeCount, 1);
  } finally { await c.close(); }
  for (const ws of sockets) assert.equal(ws.closeCount, 1);
});

for (const stage of ['HTTP', '握手', '请求']) {
  test(`并发下载初始化与 close 交错：${stage}`, { timeout: 1000 }, async () => {
    const sockets = [];
    let resolveMetadata;
    const c = await make(undefined, {
      ...downloadOptions(null),
      fetch: () => new Promise((resolve) => {
        resolveMetadata = () => resolve({ ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://fake/browser' }) });
        if (stage !== 'HTTP') resolveMetadata();
      }),
      WebSocket: function () {
        const ws = new FakeWs(stage !== '握手');
        sockets.push(ws);
        return ws;
      },
    });
    const results = Promise.allSettled([c.prepareDownloads('.'), c.prepareDownloads('.')]);
    await new Promise((resolve) => setImmediate(resolve));
    const active = c._browserCdp;
    const closing = c.close();
    if (stage === 'HTTP') resolveMetadata();
    await closing;
    const settled = await results;
    assert.equal(settled.length, 2);
    for (const result of settled) {
      assert.equal(result.status, 'rejected');
      assert.match(result.reason.message, /关闭/);
    }
    assert.equal(sockets.length, stage === 'HTTP' ? 0 : 1);
    for (const ws of sockets) {
      assert.equal(ws.readyState, 3);
      assert.equal(ws.closeCount, 1);
    }
    if (active) assert.equal(active.pending.size, 0);
    assert.equal(c._browserWs, null);
    assert.equal(c._browserCdp, null);
  });
}

test('等待旧下载连接关闭时主 close 不允许队列再创建连接', { timeout: 1000 }, async () => {
  const ws = new FakeWs();
  ws.reply = () => ({ result: {} });
  let fetches = 0;
  const c = await make(undefined, {
    ...downloadOptions(ws),
    fetch: async () => {
      fetches++;
      return { ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://fake/browser' }) };
    },
  });
  await c.prepareDownloads('.');
  ws.close = function () { this.closeCount++; this.readyState = 2; };
  const results = Promise.allSettled([c.prepareDownloads('.'), c.prepareDownloads('.')]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ws.readyState, 2);
  const closing = c.close();
  ws.disconnect();
  await closing;
  for (const result of await results) {
    assert.equal(result.status, 'rejected');
    assert.match(result.reason.message, /关闭/);
  }
  assert.equal(fetches, 1);
  assert.equal(ws.closeCount, 1);
  assert.equal(c._browserWs, null);
});

test('PORT 默认 9338，也支持 TEMPOKIRI_CDP_PORT 覆盖', async () => {
  const oldPort = process.env.TEMPOKIRI_CDP_PORT;
  try {
    delete process.env.TEMPOKIRI_CDP_PORT;
    assert.equal((await import('../tools/e2e_lib.mjs?default-port')).PORT, 9338);
    process.env.TEMPOKIRI_CDP_PORT = '19445';
    assert.equal((await import('../tools/e2e_lib.mjs?custom-port')).PORT, 19445);
  } finally {
    if (oldPort === undefined) delete process.env.TEMPOKIRI_CDP_PORT;
    else process.env.TEMPOKIRI_CDP_PORT = oldPort;
  }
});

for (const mode of ['握手挂起', '初始化挂起', 'HTTP挂起', 'JSON挂起']) {
  test(`connect 有限超时且失败清理：${mode}`, { timeout: 1000 }, async () => {
    const { Cdp } = await lib;
    let ws;
    await assert.rejects(Cdp.connect({
      requestTimeoutMs: 35,
      connectTimeoutMs: 35,
      fetch: mode === 'HTTP挂起' ? () => new Promise(() => {}) : async () => ({
        ok: true,
        json: mode === 'JSON挂起' ? () => new Promise(() => {}) : async () => ({ webSocketDebuggerUrl: 'ws://fake/owned' }),
      }),
      WebSocket: function () { ws = new FakeWs(mode !== '握手挂起'); return ws; },
    }), /超时/);
    if (ws) assert.equal(ws.closeCount, 1);
  });
}

function tempDownloadDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tempokiri-dl-'));
}

test('waitForDownload：按文件名匹配，不选 mtime 更新但文件名不符的陈旧文件', { timeout: 5000 }, async () => {
  const { Cdp } = await lib;
  const dir = tempDownloadDir();
  const c = new Cdp(new FakeWs(), { requestTimeoutMs: 35, connectTimeoutMs: 35 });
  try {
    const stale = path.join(dir, 'previous_take.wav');
    fs.writeFileSync(stale, Buffer.alloc(4096, 1));
    const future = new Date(Date.now() + 60000);
    fs.utimesSync(stale, future, future); // 陈旧文件反而 mtime 更新
    const target = path.join(dir, 'e2e_v_audio.wav');
    fs.writeFileSync(target, Buffer.alloc(2048, 2));

    const got = await c.waitForDownload(dir, '.wav', 3000, 0, 'e2e_v_audio.wav');
    assert.equal(path.basename(String(got)), 'e2e_v_audio.wav', '必须返回文件名匹配的目标文件');
  } finally {
    c.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('waitForDownload：浏览器重名去重后的「名 (1).ext」也算目标文件', { timeout: 5000 }, async () => {
  const { Cdp } = await lib;
  const dir = tempDownloadDir();
  const c = new Cdp(new FakeWs(), { requestTimeoutMs: 35, connectTimeoutMs: 35 });
  try {
    const stale = path.join(dir, 'take.wav');
    fs.writeFileSync(stale, Buffer.alloc(2048, 1));
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(stale, old, old);
    const dedup = path.join(dir, 'take (1).wav');
    fs.writeFileSync(dedup, Buffer.alloc(4096, 2));

    const got = await c.waitForDownload(dir, '.wav', 3000, Date.now() - 1000, 'take.wav');
    assert.equal(path.basename(String(got)), 'take (1).wav', '重名去重文件必须被识别');
  } finally {
    c.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('waitForDownload：下载事件给的名字与落盘名不符时按扩展名兜底返回并留痕', { timeout: 5000 }, async () => {
  const { Cdp } = await lib;
  const dir = tempDownloadDir();
  const c = new Cdp(new FakeWs(), { requestTimeoutMs: 35, connectTimeoutMs: 35 });
  try {
    // 浏览器改名落盘：事件说 reported.wav，实际写 landed-renamed.wav
    const real = path.join(dir, 'landed-renamed.wav');
    fs.writeFileSync(real, Buffer.alloc(4096, 7));

    const got = await c.waitForDownload(dir, '.wav', 3000, Date.now() - 1000, 'reported.wav');
    assert.equal(path.basename(String(got)), 'landed-renamed.wav', '名字不符时必须仍找到落盘文件');
    assert.equal(c._downloadNameFallback, 1, '兜底通道要留痕，不能静默');
  } finally {
    c.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('waitForDownload：名字匹配的文件仍在写入时不被同目录其它文件抢走', { timeout: 15000 }, async () => {
  const { Cdp } = await lib;
  const dir = tempDownloadDir();
  const c = new Cdp(new FakeWs(), { requestTimeoutMs: 35, connectTimeoutMs: 35 });
  const target = path.join(dir, 'reported.wav');
  fs.writeFileSync(target, Buffer.alloc(1, 0));
  let appended = 0;
  const timer = setInterval(() => {
    appended += 1;
    if (appended > 10) { clearInterval(timer); return; }
    fs.appendFileSync(target, Buffer.alloc(300, 5));
  }, 60);
  try {
    // 同目录另有一个稳定且更新的文件：兜底通道绝不能把它当成目标
    fs.writeFileSync(path.join(dir, 'other.wav'), Buffer.alloc(4096, 9));

    const got = await c.waitForDownload(dir, '.wav', 8000, Date.now() - 1000, 'reported.wav');
    assert.equal(path.basename(String(got)), 'reported.wav', '名字匹配的文件写入中必须等它写完，不能被并发文件顶替');
    assert.equal(c._downloadNameFallback, undefined, '走了兜底通道说明被并发文件抢走');
    assert.ok(fs.statSync(target).size > 1, '返回时目标文件应已写入数据');
  } finally {
    clearInterval(timer);
    c.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('waitForDownload：大小持续增长的文件要等两次采样稳定才返回', { timeout: 10000 }, async () => {
  const { Cdp } = await lib;
  const dir = tempDownloadDir();
  const c = new Cdp(new FakeWs(), { requestTimeoutMs: 35, connectTimeoutMs: 35 });
  const file = path.join(dir, 'growing.wav');
  fs.writeFileSync(file, Buffer.alloc(1, 0));
  let appended = 0;
  const timer = setInterval(() => {
    if (appended >= 2000) return;
    fs.appendFileSync(file, Buffer.alloc(50, 3));
    appended += 50;
  }, 20);
  try {
    const got = await c.waitForDownload(dir, '.wav', 8000, 0, 'growing.wav');
    clearInterval(timer);
    assert.equal(path.basename(String(got)), 'growing.wav');
    assert.equal(fs.statSync(got).size, 2001, '返回时写入必须已完成（不是中间态大小）');
  } finally {
    clearInterval(timer);
    c.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('closeBrowser：首个 wsUrl 打不开时重新取版本并连上新地址', async () => {
  const { closeBrowser } = await checkBrowser;
  const sockets = [];
  const versions = [];
  const result = await closeBrowser(
    { webSocketDebuggerUrl: 'ws://stale/target' },
    {
      WebSocketImpl: function () {
        const ws = new FakeWs(false);
        sockets.push(ws);
        if (sockets.length === 1) return ws; // 旧地址：握手永不成
        ws.reply = () => ({ result: {} });
        queueMicrotask(() => ws.open());
        return ws;
      },
      getVersion: async () => { versions.push(Date.now()); return { webSocketDebuggerUrl: 'ws://fresh/target' }; },
      timeoutMs: 120,
    },
  );
  assert.equal(result.attempts, 2);
  assert.equal(versions.length, 1, '首次失败后必须重新 fetch /json/version');
  assert.equal(result.info.webSocketDebuggerUrl, 'ws://fresh/target');
  assert.deepEqual(result.reply, { id: 1, result: {} });
  assert.equal(sockets[0].closeCount, 1, '失败的首个连接必须关闭');
});

test('closeBrowser：两次都打不开时 throw，且 message 含两次失败原因', async () => {
  const { closeBrowser } = await checkBrowser;
  await assert.rejects(
    closeBrowser(
      { webSocketDebuggerUrl: 'ws://dead/one' },
      {
        WebSocketImpl: function () { return new FakeWs(false); }, // 永不 open
        getVersion: async () => ({ webSocketDebuggerUrl: 'ws://dead/two' }),
        timeoutMs: 120,
      },
    ),
    (error) => {
      assert.match(error.message, /两次发送失败/);
      assert.match(error.message, /200ms|120ms 内未收到 Browser.close ACK/);
      assert.equal(error.failures.length, 2, '两次失败原因都要保留');
      return true;
    },
  );
});

test('mergeShutdownError：保留「未自然退出」并拼上原始错误文本与 cause', async () => {
  const { mergeShutdownError } = await checkBrowser;
  const pending = new Error('专用浏览器未自然退出：{}');
  const original = new Error('body 内部错误');
  const merged = mergeShutdownError(pending, original);
  assert.match(merged.message, /未自然退出/);
  assert.match(merged.message, /原始错误：body 内部错误/);
  assert.equal(merged.cause, original);

  const onlyOriginal = mergeShutdownError(null, original);
  assert.equal(onlyOriginal, original, '浏览器正常退出时必须原样抛原始错误');
  assert.equal(mergeShutdownError(pending, null), pending);
});
