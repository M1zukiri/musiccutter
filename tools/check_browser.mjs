import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

export async function run(command, args, { env = process.env, timeout = 180000, expectedFailure = false } = {}) {
  const child = spawn(command, args, { env, stdio: 'inherit', windowsHide: true });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeout);
  try {
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve(signal ? -1 : code));
    });
    if (timedOut) throw new Error('子进程超时，不计作正常结束：' + args.join(' '));
    if (expectedFailure ? code === 0 || code === null : code !== 0) {
      throw new Error('子进程退出码不符：' + code + '，' + args.join(' '));
    }
    return code;
  } finally { clearTimeout(timer); }
}

/**
 * 通过一个 WebSocket 发 Browser.close 并等待 ACK。任一步失败（构造/打开/发送/关闭）
 * 都立即 reject，避免旧实现中 `sent:false` 后空等 3s+5s。
 */
export function sendBrowserClose(wsUrl, { WebSocketImpl = globalThis.WebSocket, timeoutMs = 3000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!wsUrl) { reject(new Error('缺少 webSocketDebuggerUrl')); return; }
    let ws;
    try { ws = new WebSocketImpl(wsUrl); }
    catch (error) { reject(new Error('WebSocket 构造失败：' + (error.message || String(error)))); return; }
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch { /* 已关闭 */ }
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error(`${timeoutMs}ms 内未收到 Browser.close ACK`)), timeoutMs);
    ws.onopen = () => {
      try { ws.send(JSON.stringify({ id: 1, method: 'Browser.close' })); }
      catch (error) { finish(new Error('Browser.close 发送抛错：' + (error.message || String(error)))); }
    };
    ws.onmessage = (event) => {
      let reply;
      try { reply = JSON.parse(event.data); } catch { return; }
      if (reply.id !== 1) return;
      if (reply.error) finish(new Error('Browser.close 协议错误：' + JSON.stringify(reply.error)));
      else finish(null, reply);
    };
    ws.onerror = (event) => finish(new Error('WebSocket 错误：' + ((event && (event.message || event.type)) || 'error')));
    ws.onclose = (event) => { if (!settled) finish(new Error('WebSocket 在 ACK 前关闭（code ' + (event && event.code) + '）')); };
  });
}

/**
 * 关闭专用浏览器：首次失败后重新取 /json/version（浏览器可能换端口/旧 target 失效）再试一次。
 * 两次都失败才 throw，message 含两次原因。
 */
export async function closeBrowser(info, { getVersion, WebSocketImpl = globalThis.WebSocket, timeoutMs = 3000 } = {}) {
  const failures = [];
  let current = info;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const reply = await sendBrowserClose(current && current.webSocketDebuggerUrl, { WebSocketImpl, timeoutMs });
      return { attempts: attempt + 1, info: current, reply };
    } catch (error) {
      failures.push(error.message || String(error));
    }
    if (attempt === 0) {
      try { current = await getVersion(); }
      catch (error) { failures.push('重新获取 /json/version 失败：' + (error.message || String(error))); current = null; }
    }
  }
  const error = new Error('Browser.close 两次发送失败：' + failures.join('；'));
  error.failures = failures;
  throw error;
}

/** 合并「未自然退出」与 body 原始错误：保留原始错误文本与 cause，不让前者遮蔽根因。 */
export function mergeShutdownError(pendingError, bodyError) {
  if (!pendingError) return bodyError || null;
  if (!bodyError) return pendingError;
  const merged = new Error(pendingError.message + '（原始错误：' + (bodyError.message || String(bodyError)) + '）');
  merged.cause = bodyError;
  return merged;
}

export async function withBrowser(fn) {
  const executable = process.env.TEMPOKIRI_BROWSER || [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].find(p => fs.existsSync(p));
  if (!executable) throw new Error('未找到 Edge/Chromium，请指定 TEMPOKIRI_BROWSER');
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tempokiri-browser-'));
  const child = spawn(executable, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-extensions',
    '--autoplay-policy=no-user-gesture-required', '--window-size=1280,900',
    `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  let exited = false, launchError;
  const shutdown = { pid: child.pid, sent: false, ack: false };
  child.once('exit', (code, signal) => { exited = true; shutdown.exitCode = code; shutdown.signal = signal; });
  child.once('error', error => { launchError = error; });
  let info;
  let bodyError = null;
  try {
    const deadline = Date.now() + 20000;
    while (!info && Date.now() < deadline) {
      if (launchError) throw launchError;
      if (exited) throw new Error('专用浏览器提前退出');
      try { info = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) })).json(); }
      catch { await delay(100); }
    }
    if (!info) throw new Error('专用浏览器 CDP 启动超时');
    console.log('[REC] browser = ' + info.Browser);
    return await fn({ ...process.env, TEMPOKIRI_CDP_PORT: String(port) });
  } catch (error) {
    bodyError = error;
    throw error;
  } finally {
    if (info && !exited) {
      const getVersion = async () => (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) })).json();
      try {
        const closed = await closeBrowser(info, { getVersion, timeoutMs: 3000 });
        shutdown.sent = true;
        shutdown.ack = true;
        shutdown.attempts = closed.attempts;
      } catch (error) {
        shutdown.closeError = error.message;
        shutdown.closeAttempts = 2;
      }
    }
    const deadline = Date.now() + 5000;
    while (!exited && !launchError && Date.now() < deadline) await delay(50);
    let pendingError = null;
    if (!exited && !launchError) {
      try {
        if (process.platform === 'win32') await run('taskkill', ['/PID', String(child.pid), '/T', '/F'], { timeout: 10000 });
        else child.kill();
        const cleanupDeadline = Date.now() + 2000;
        while (!exited && Date.now() < cleanupDeadline) await delay(50);
        shutdown.cleanupExited = exited;
      } catch (error) { shutdown.cleanupError = error.message; }
      pendingError = new Error('专用浏览器未自然退出：' + JSON.stringify(shutdown));
    }
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
    catch (error) { console.warn('[WARN] 浏览器 profile 未清理（不影响判定）：' + error.message); }
    if (pendingError) throw mergeShutdownError(pendingError, bodyError);
  }
}
