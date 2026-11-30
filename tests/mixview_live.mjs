// PR04 专属端到端验签：真实无头 Edge 上跑 fixture，覆盖指针拖动、键盘、Esc 取消、
// 精确输入、接缝继承/恢复、硬切竖带、静音接缝、极短段入口、重排与 200 段性能；
// 另在成片页上逐主题实测文字对比度。用法：node tests/mixview_live.mjs
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Cdp, sleep } from '../tools/e2e_lib.mjs';
import { run } from '../tools/check_browser.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '..');
process.chdir(projectRoot);
const fixtureUrl = 'file:///' + path.resolve(here, 'mixview_fixture.html').replace(/\\/g, '/');
const distFile = path.join(projectRoot, 'dist', 'tempokiri-workstation.html');
const distUrl = 'file:///' + distFile.replace(/\\/g, '/');
const mixViewSource = fs.readFileSync(path.join(projectRoot, 'src', 'mixView.js'), 'utf8');

// 自管无头浏览器：tools/check_browser.mjs 的收尾在本机会等 Edge 自然退出 5 s 后强杀并抛错，
// 测项全过也拿不到 0 退出码；这里按同一组启动参数自管，退出码只由断言决定。
function findEdge() {
  const candidates = [
    process.env.TEMPOKIRI_BROWSER,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
  ];
  return candidates.find((p) => p && fs.existsSync(p));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function launchBrowser() {
  const edge = findEdge();
  if (!edge) throw new Error('找不到 Edge/Chrome，可设 TEMPOKIRI_BROWSER 指定路径');
  const port = await freePort();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'mixview-browser-'));
  const child = spawn(edge, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-component-update', '--disable-sync',
    '--disable-extensions', '--autoplay-policy=no-user-gesture-required',
    '--window-size=1240,900', '--remote-debugging-port=' + port,
    '--user-data-dir=' + profile, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });
  let exited = false;
  child.once('exit', () => { exited = true; });
  const deadline = Date.now() + 20000;
  for (;;) {
    if (exited) throw new Error('浏览器启动即退出：' + stderr);
    try {
      const res = await fetch('http://127.0.0.1:' + port + '/json/version');
      if (res.ok) break;
    } catch { /* 未就绪 */ }
    if (Date.now() > deadline) throw new Error('浏览器 20 s 未就绪：' + stderr);
    await sleep(100);
  }
  process.env.TEMPOKIRI_CDP_PORT = String(port);
  return {
    port,
    async stop() {
      try {
        const version = await (await fetch('http://127.0.0.1:' + port + '/json/version')).json();
        const ws = new WebSocket(version.webSocketDebuggerUrl);
        await new Promise((resolve) => {
          ws.addEventListener('open', () => {
            ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
            setTimeout(resolve, 1200);
          }, { once: true });
          ws.addEventListener('error', () => resolve(), { once: true });
        });
      } catch { /* 浏览器可能已退出 */ }
      const waitExit = Date.now() + 3000;
      while (!exited && Date.now() < waitExit) await sleep(100);
      if (!exited) {
        await new Promise((resolve) => {
          const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
          killer.once('exit', resolve);
          killer.once('error', resolve);
        });
      }
      try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* profile 留着也不影响结果 */ }
    },
  };
}

await run(process.execPath, ['--test', path.join(here, 'test_mixView.js')], { timeout: 120000 });
await run(process.env.PYTHON || 'python', ['build.py'], { timeout: 180000 });
if (!fs.existsSync(distFile)) throw new Error('构建产物缺失：' + distFile);
const browser = await launchBrowser();

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok, detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail != null ? ' — ' + detail : ''));
}

async function key(cdp, spec) {
  const base = {
    key: spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.vk,
    nativeVirtualKeyCode: spec.vk,
    modifiers: spec.modifiers || 0,
  };
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  await sleep(80);
}

async function mouse(cdp, type, x, y) {
  await cdp.send('Input.dispatchMouseEvent', {
    type,
    x,
    y,
    button: 'left',
    buttons: type === 'mouseReleased' ? 0 : 1,
    clickCount: type === 'mouseMoved' ? 0 : 1,
  });
  await sleep(20);
}

async function selectSeg(cdp, id) {
  await cdp.trustedClick(`.mv-seg[data-mv-id="${id}"] .mv-seg-btn`);
  await cdp.waitFor(`window.__mixView.getSelected() === '${id}'`, 5000, '选中 ' + id);
}

async function resetFixture(cdp) {
  await cdp.trustedClick('#reset4');
  await cdp.waitFor('window.__mixViewItems && window.__mixViewItems.length === 4', 5000, '还原 4 段');
  await sleep(100);
}

async function typeInto(cdp, selector, text) {
  await cdp.trustedClick(selector);
  await key(cdp, { key: 'a', code: 'KeyA', vk: 65, modifiers: 2 });
  await cdp.send('Input.insertText', { text });
  await key(cdp, { key: 'Enter', code: 'Enter', vk: 13 });
  await sleep(120);
}

const cdp = await Cdp.connect();
try {
  await cdp.setViewport(1240, 900);
  await cdp.navigate(fixtureUrl);
  await cdp.waitFor('window.__mixViewReady === true', 15000, 'fixture 初始化');

  const initial = await cdp.evalJs(`(() => ({
    segs: Array.from(document.querySelectorAll('.mv-seg')).map(n => n.getAttribute('data-mv-id')),
    selected: window.__mixView.getSelected(),
    fields: document.querySelectorAll('.mv-input').length,
    ticks: document.querySelectorAll('.mv-tick').length,
    joinDisabled: document.querySelector('[data-mv-field="joinMs"]').disabled,
    summary: document.querySelector('.mv-summary').textContent,
    inspector: document.querySelector('.mv-inspector').textContent
  }))()`);
  check('fixture 初始 4 段、选中 A、6 个字段、5 个刻度',
    initial.segs.join(',') === 'a,b,c,d' && initial.selected === 'a'
    && initial.fields === 6 && initial.ticks === 5,
    JSON.stringify(initial.segs) + ' fields=' + initial.fields + ' ticks=' + initial.ticks);
  check('首段接缝输入禁用', initial.joinDisabled === true);
  check('摘要显示总时长，检查器含成片位置', /4 段/.test(initial.summary) && /成片位置/.test(initial.inspector), initial.summary);

  // 真实点击选中 C
  await cdp.trustedClick('.mv-seg[data-mv-id="c"] .mv-seg-btn');
  await cdp.waitFor("window.__mixView.getSelected() === 'c'", 5000, '选中 C');
  const afterClick = await cdp.evalJs(`(() => ({
    selected: window.__mixView.getSelected(),
    segSelected: Array.from(document.querySelectorAll('.mv-seg.is-selected')).map(n => n.getAttribute('data-mv-id')),
    log: document.getElementById('mixLog').textContent,
    letter: document.querySelector('.mv-insp-letter').textContent
  }))()`);
  check('点击段：选中 C 且回调记录', afterClick.selected === 'c' && afterClick.letter === 'C'
    && /"type":"select"/.test(afterClick.log), 'letter=' + afterClick.letter);

  // 键盘调淡入（段内手柄，焦点直接落到手柄上）
  await cdp.trustedClick('.mv-seg[data-mv-id="b"] .mv-seg-btn');
  await cdp.waitFor("window.__mixView.getSelected() === 'b'", 5000, '选中 B');
  await cdp.evalJs(`document.querySelector('[data-mv-id="b"][data-mv-role="fade-in"]').focus(); true`);
  await key(cdp, { key: 'ArrowRight', code: 'ArrowRight', vk: 39 });
  const afterKey = await cdp.evalJs(`(() => ({
    aria: document.querySelector('[data-mv-id="b"][data-mv-role="fade-in"]').getAttribute('aria-valuenow'),
    log: document.getElementById('mixLog').textContent
  }))()`);
  check('键盘 →：淡入 300→310 ms 并回传 patch',
    afterKey.aria === '310' && /"fadeInMs":310/.test(afterKey.log), 'aria=' + afterKey.aria);

  // 指针拖动淡出手柄（向左加长）：移动过程不重建段列表
  await cdp.evalJs(`(() => {
    window.__mvObs = { addedEls: 0, ids: Array.from(document.querySelectorAll('.mv-seg')).map(n => n.getAttribute('data-mv-id')) };
    window.__mvObserver = new MutationObserver(recs => recs.forEach(r => {
      r.addedNodes.forEach(n => { if (n.nodeType === 1) window.__mvObs.addedEls++; });
    }));
    window.__mvObserver.observe(document.querySelector('.mv-lane'), { childList: true, subtree: true });
    return true;
  })()`);
  const startAria = Number(await cdp.evalJs(`document.querySelector('[data-mv-id="b"][data-mv-role="fade-out"]').getAttribute('aria-valuenow')`));
  const handlePos = await cdp.center('[data-mv-id="b"][data-mv-role="fade-out"]');
  await cdp.drag(handlePos.x, handlePos.y, handlePos.x - 90, handlePos.y);
  await sleep(150);
  const afterDrag = await cdp.evalJs(`(() => ({
    aria: document.querySelector('[data-mv-id="b"][data-mv-role="fade-out"]').getAttribute('aria-valuenow'),
    log: document.getElementById('mixLog').textContent,
    obs: window.__mvObs,
    ids: Array.from(document.querySelectorAll('.mv-seg')).map(n => n.getAttribute('data-mv-id'))
  }))()`);
  const dragValue = Number(afterDrag.aria);
  check('指针拖动：淡出增大且 patch 在 pointerup 后回传',
    dragValue > startAria + 100 && /"fadeOutMs"/.test(afterDrag.log),
    startAria + ' → ' + dragValue);
  check('拖动过程不重建段列表（childList 0、节点顺序不变）',
    afterDrag.obs.addedEls === 0 && afterDrag.ids.join(',') === 'a,b,c,d',
    'addedEls=' + afterDrag.obs.addedEls);

  // 精确输入：Ctrl+A 后输入 250，Enter 提交
  await typeInto(cdp, '[data-mv-field="fadeOutMs"]', '250');
  const afterInput = await cdp.evalJs(`(() => ({
    value: document.querySelector('[data-mv-field="fadeOutMs"]').value,
    log: document.getElementById('mixLog').textContent
  }))()`);
  check('精确输入：淡出输入 250 并提交', afterInput.value === '250' && /"fadeOutMs":250/.test(afterInput.log),
    'value=' + afterInput.value);

  // 继承接缝与试听
  const joinInfo = await cdp.evalJs(`(() => ({
    label: document.querySelector('[data-mv-field="joinMs"]').closest('.mv-field').querySelector('.mv-field-name').textContent,
    value: document.querySelector('[data-mv-field="joinMs"]').value,
    hint: !document.querySelector('.mv-join-hint').hidden
  }))()`);
  check('B 接缝未单段设置：显示全局 30 ms 并标注', joinInfo.label.indexOf('全局') >= 0 && joinInfo.value === '30' && joinInfo.hint,
    joinInfo.label + ' ' + joinInfo.value);
  await cdp.trustedClick('#seam');
  await cdp.waitFor("document.querySelector('.mv-playhead') && document.querySelector('.mv-playhead').hidden === false", 5000, '接缝试听播放头');
  const seamInfo = await cdp.evalJs(`(() => ({
    log: document.getElementById('mixLog').textContent,
    left: document.querySelector('.mv-playhead').style.left
  }))()`);
  check('接缝试听：回调给出 atSample 并移动播放头',
    /"type":"preview"/.test(seamInfo.log) && /"atSample":190560/.test(seamInfo.log) && seamInfo.left !== '',
    'left=' + seamInfo.left);

  // 重排：交换 B/C，选中 id 不变
  await cdp.trustedClick('#reorder');
  await sleep(200);
  const afterReorder = await cdp.evalJs(`(() => ({
    ids: Array.from(document.querySelectorAll('.mv-seg')).map(n => n.getAttribute('data-mv-id')),
    selected: window.__mixView.getSelected(),
    order: (document.getElementById('mixLog').textContent.match(/"type":"reorder","order":\\[[^\\]]*\\]/) || [''])[0],
    selectedNodes: Array.from(document.querySelectorAll('.mv-seg.is-selected')).map(n => n.getAttribute('data-mv-id'))
  }))()`);
  check('重排：DOM 顺序 a,c,b,d 且选中仍为 B',
    afterReorder.ids.join(',') === 'a,c,b,d' && afterReorder.selected === 'b'
    && afterReorder.selectedNodes.join(',') === 'b',
    afterReorder.ids.join(',') + ' selected=' + afterReorder.selected);

  // 200 段性能
  await cdp.trustedClick('#make200');
  await cdp.waitFor('window.__mixViewItems && window.__mixViewItems.length === 200', 5000, '200 段');
  const perfCreate = await cdp.evalJs('window.__perfCreate200');
  check('200 段全量渲染 < 800 ms', perfCreate < 800, perfCreate.toFixed(1) + ' ms');
  await cdp.trustedClick('#bump200');
  await cdp.waitFor('window.__mvBumpDone === true', 15000, '增量 20 轮 + 负对照');
  const bump = await cdp.evalJs(`(() => ({
    avg: window.__mvBumpMs.reduce((a, b) => a + b, 0) / window.__mvBumpMs.length,
    max: Math.max(...window.__mvBumpMs),
    stats: window.__mvBumpMutations,
    segs: document.querySelectorAll('.mv-seg').length
  }))()`);
  check('200 段增量更新 ×20：平均 < 40 ms 且不重建段节点',
    bump.avg < 40 && bump.stats.inPlace.addedSegs === 0 && bump.stats.inPlace.removedSegs === 0
    && bump.segs === 200,
    'avg=' + bump.avg.toFixed(2) + 'ms max=' + bump.max.toFixed(2) + 'ms inPlace=' + JSON.stringify(bump.stats.inPlace));
  check('节点重建负对照：takeRecords 能测到 setData 的真重建',
    bump.stats.control.addedSegs > 0 && bump.stats.control.removedSegs > 0,
    JSON.stringify(bump.stats.control));

  // Esc 取消拖动：焦点在界面外（#reset4），真鼠标拖到 3113 也不提交，ARIA/绘制回原位
  await resetFixture(cdp);
  await selectSeg(cdp, 'b');
  await cdp.evalJs("document.getElementById('reset4').focus(); true");
  const escPos = await cdp.evalJs(`(() => {
    const r = document.querySelector('[data-mv-id="b"][data-mv-role="fade-out"]').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  const beforeEsc = await cdp.evalJs(`({
    patches: (document.getElementById('mixLog').textContent.match(/"type":"patch"/g) || []).length,
    aria: document.querySelector('[data-mv-id="b"][data-mv-role="fade-out"]').getAttribute('aria-valuenow'),
    width: document.querySelector('.mv-seg[data-mv-id="b"] .mv-fade-out').style.width
  })`);
  await mouse(cdp, 'mousePressed', escPos.x, escPos.y);
  for (const dx of [30, 60, 90]) await mouse(cdp, 'mouseMoved', escPos.x - dx, escPos.y);
  await key(cdp, { key: 'Escape', code: 'Escape', vk: 27 });
  await mouse(cdp, 'mouseReleased', escPos.x - 90, escPos.y);
  await sleep(150);
  const afterEsc = await cdp.evalJs(`({
    patches: (document.getElementById('mixLog').textContent.match(/"type":"patch"/g) || []).length,
    aria: document.querySelector('[data-mv-id="b"][data-mv-role="fade-out"]').getAttribute('aria-valuenow'),
    width: document.querySelector('.mv-seg[data-mv-id="b"] .mv-fade-out').style.width,
    dragging: document.querySelector('[data-mv-id="b"][data-mv-role="fade-out"]').classList.contains('is-dragging'),
    model: window.__mixViewItems[1].fadeOutMs
  })`);
  check('Esc 取消拖动：不提交、模型 300 ms、ARIA 与绘制回原位',
    afterEsc.patches === beforeEsc.patches && afterEsc.model === 300 && afterEsc.aria === '300'
    && afterEsc.width === '7.5%' && afterEsc.dragging === false && beforeEsc.aria === '300',
    'patches ' + beforeEsc.patches + '→' + afterEsc.patches + ' aria=' + afterEsc.aria + ' width=' + afterEsc.width);

  // 硬切同列两端手柄按上下分区命中：先把 B 的淡出清零，让 ho 落在接缝上（C 的接缝为 0）
  await resetFixture(cdp);
  await selectSeg(cdp, 'b');
  await typeInto(cdp, '[data-mv-field="fadeOutMs"]', '0');
  const band = await cdp.evalJs(`(() => {
    const lane = document.querySelector('.mv-lane').getBoundingClientRect();
    const c = document.querySelector('.mv-seg[data-mv-id="c"]').getBoundingClientRect();
    const b = document.querySelector('.mv-seg[data-mv-id="b"]').getBoundingClientRect();
    const ho = document.querySelector('[data-mv-id="b"][data-mv-role="fade-out"]').getBoundingClientRect();
    const rect = (r) => ({ left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height });
    const xOut = (ho.left + ho.right) / 2;
    const hit = (x, y) => {
      const n = document.elementFromPoint(x, y);
      const h = n && n.closest ? n.closest('.mv-handle') : null;
      return h ? { id: h.getAttribute('data-mv-id'), role: h.getAttribute('data-mv-role') } : null;
    };
    return { xOut, xIn: c.left + 3, yOut: lane.bottom - 20, yIn: lane.bottom - 6,
      hitOut: hit(xOut, lane.bottom - 20), hitIn: hit(c.left + 3, lane.bottom - 6),
      hoCenter: xOut, seamX: c.left,
      bRect: rect(b), cRect: rect(c), laneRect: rect(lane), hoRect: rect(ho) };
  })()`);
  check('硬切竖带：淡出带命中前段 ho，淡入带命中后段 hi',
    band.hitOut && band.hitOut.id === 'b' && band.hitOut.role === 'fade-out'
    && band.hitIn && band.hitIn.id === 'c' && band.hitIn.role === 'fade-in'
    && Math.abs(band.hoCenter - band.seamX) < 1,
    JSON.stringify({ out: band.hitOut, in: band.hitIn, dx: band.hoCenter - band.seamX }));
  const outAria = Number(await cdp.evalJs(`document.querySelector('[data-mv-id="b"][data-mv-role="fade-out"]').getAttribute('aria-valuenow')`));
  await mouse(cdp, 'mousePressed', band.xOut, band.yOut);
  for (const dx of [15, 30, 45, 60]) await mouse(cdp, 'mouseMoved', band.xOut - dx, band.yOut);
  await mouse(cdp, 'mouseReleased', band.xOut - 60, band.yOut);
  await sleep(150);
  const bandAfter = await cdp.evalJs(`({
    aria: document.querySelector('[data-mv-id="b"][data-mv-role="fade-out"]').getAttribute('aria-valuenow'),
    log: document.getElementById('mixLog').textContent
  })`);
  check('硬切处前段淡出手柄仍可拖动（不被后段 hi 覆盖）',
    Number(bandAfter.aria) > outAria + 100 && /"id":"b"[^}]*"fadeOutMs"/.test(bandAfter.log),
    outAria + ' → ' + bandAfter.aria);

  // 恢复继承：接缝输入 10 → 跟随全局按钮 → joinMs:null 并显示 30
  await resetFixture(cdp);
  await selectSeg(cdp, 'b');
  await typeInto(cdp, '[data-mv-field="joinMs"]', '10');
  const setJoin = await cdp.evalJs(`({
    value: document.querySelector('[data-mv-field="joinMs"]').value,
    followHidden: document.querySelector('.mv-inherit').hidden,
    label: document.querySelector('[data-mv-field="joinMs"]').closest('.mv-field').querySelector('.mv-field-name').textContent
  })`);
  await cdp.trustedClick('.mv-inherit');
  await sleep(150);
  const backJoin = await cdp.evalJs(`({
    value: document.querySelector('[data-mv-field="joinMs"]').value,
    followHidden: document.querySelector('.mv-inherit').hidden,
    label: document.querySelector('[data-mv-field="joinMs"]').closest('.mv-field').querySelector('.mv-field-name').textContent,
    log: document.getElementById('mixLog').textContent
  })`);
  check('接缝恢复继承：显式 10 ms 后点「跟随全局」，回传 joinMs:null 并显示 30',
    setJoin.value === '10' && setJoin.followHidden === false
    && backJoin.value === '30' && backJoin.followHidden === true && backJoin.label.indexOf('全局') >= 0
    && /"joinMs":null/.test(backJoin.log),
    'set=' + setJoin.value + ' back=' + backJoin.value + ' label=' + backJoin.label);

  // 静音段的接缝手柄可用：可聚焦、可拖动
  await resetFixture(cdp);
  await selectSeg(cdp, 'c');
  const silentHandle = await cdp.evalJs(`(() => {
    const h = document.querySelector('[data-mv-id="c"][data-mv-role="join"]');
    const r = h.getBoundingClientRect();
    return { disabled: h.getAttribute('aria-disabled'), tab: h.tabIndex, aria: h.getAttribute('aria-valuenow'), x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await mouse(cdp, 'mousePressed', silentHandle.x, silentHandle.y);
  for (const dx of [10, 20, 30, 40]) await mouse(cdp, 'mouseMoved', silentHandle.x + dx, silentHandle.y);
  await mouse(cdp, 'mouseReleased', silentHandle.x + 40, silentHandle.y);
  await sleep(150);
  const silentAfter = await cdp.evalJs(`({
    aria: document.querySelector('[data-mv-id="c"][data-mv-role="join"]').getAttribute('aria-valuenow'),
    log: document.getElementById('mixLog').textContent,
    fade: document.querySelector('[data-mv-id="c"][data-mv-role="fade-in"]').getAttribute('aria-disabled')
  })`);
  check('静音段接缝手柄可拖动，淡入淡出手柄禁用',
    silentHandle.disabled == null && silentHandle.tab === 0 && Number(silentAfter.aria) > 0
    && /"id":"c"[^}]*"joinMs"/.test(silentAfter.log) && silentAfter.fade === 'true',
    'join=' + silentAfter.aria);

  // 极短段：编号清单可见，时间轴不设最小宽度，chip 可选中
  await resetFixture(cdp);
  await cdp.trustedClick('#tiny');
  await cdp.waitFor('window.__mixViewItems && window.__mixViewItems.length === 5', 5000, '微段加入');
  const tiny = await cdp.evalJs(`(() => {
    const e = document.querySelector('.mv-seg[data-mv-id="e"]');
    const r = e.getBoundingClientRect();
    const lane = document.querySelector('.mv-lane').getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return {
      jumpHidden: document.querySelector('.mv-jump').hidden,
      chips: document.querySelectorAll('.mv-jump-btn').length,
      width: r.width,
      ratio: r.width / lane.width,
      hitId: hit && hit.closest('.mv-seg') ? hit.closest('.mv-seg').getAttribute('data-mv-id') : null
    };
  })()`);
  await cdp.trustedClick('[data-mv-id="e"][data-mv-role="jump"]');
  await cdp.waitFor("window.__mixView.getSelected() === 'e'", 5000, 'chip 选中 e');
  const chipPressed = await cdp.evalJs(`document.querySelector('[data-mv-id="e"][data-mv-role="jump"]').getAttribute('aria-pressed')`);
  check('极短段：清单可见、5 个编号、时间轴宽度按比例且可点中',
    tiny.jumpHidden === false && tiny.chips === 5 && tiny.width < 20 && tiny.hitId === 'e' && tiny.ratio < 0.02,
    'width=' + tiny.width.toFixed(2) + ' hit=' + tiny.hitId + ' chips=' + tiny.chips);
  check('极短段入口：点击编号切换选中并回传 aria-pressed',
    chipPressed === 'true' && (await cdp.evalJs('window.__mixView.getSelected()')) === 'e');

  // Tab 停点：禁用/零长度手柄必须 aria-disabled 且 tabindex=-1，其余可聚焦
  await resetFixture(cdp);
  const tabStops = await cdp.evalJs(`(() => {
    const hs = Array.from(document.querySelectorAll('.mv-handle'));
    return {
      total: hs.length,
      disabled: hs.filter(h => h.getAttribute('aria-disabled') === 'true').length,
      bad: hs.filter(h => (h.getAttribute('aria-disabled') === 'true') !== (h.tabIndex === -1)).length,
      unnamed: hs.filter(h => !h.getAttribute('aria-label')).length
    };
  })()`);
  check('手柄 Tab 序：禁用者 aria-disabled + tabindex=-1，且都有名字',
    tabStops.total > 0 && tabStops.disabled > 0 && tabStops.bad === 0 && tabStops.unnamed === 0,
    JSON.stringify(tabStops));

  await resetFixture(cdp);
  const errs = await cdp.pageErrs();
  check('零页面错误（fixture 全流程）', errs.length === 0, errs.join(' | ') || 'none');

  const shot = path.join(os.tmpdir(), 'mixview-live.png');
  await cdp.screenshot(shot);
  console.log('截图：' + shot);

  // 六主题对比度：在成片页注入未打包的 mixView，逐主题真实令牌计 WCAG 比值
  await cdp.navigate(distUrl);
  await cdp.waitFor('window.MC && typeof MC === "object"', 20000, '成片页就绪');
  const contrast = await cdp.evalJs(`(() => {
    (0, eval)(${JSON.stringify(mixViewSource)});
    const lum = (rgb) => {
      const m = /rgba?\\(([^)]+)\\)/.exec(rgb);
      if (!m) return NaN;
      const p = m[1].split(',').map(Number);
      const lin = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
      return 0.2126 * lin(p[0]) + 0.7152 * lin(p[1]) + 0.0722 * lin(p[2]);
    };
    const ratio = (fg, bg) => { const a = lum(fg), b = lum(bg); return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05); };
    const themes = ['aurora', 'nebula', 'paper', 'seigaiha', 'kurenai', 'mono'];
    return themes.map((theme) => {
      document.documentElement.setAttribute('data-theme', theme);
      const host = document.createElement('div');
      host.style.width = '860px';
      document.body.appendChild(host);
      const view = MC.mixView.create(host, {
        sampleRate: 48000,
        layout: { totalSamples: 96000, spans: [{ at: 0, len: 96000, overlap: 0 }] },
        items: [{ id: 'a', name: '对照段' }],
        selectedId: 'a',
        T: (k) => k
      });
      const q = (sel) => host.querySelector(sel);
      const cs = (n) => getComputedStyle(n);
      const lane = cs(q('.mv-lane')).backgroundColor;
      const panel = cs(q('.mixview')).backgroundColor;
      const letter = q('.mv-letter');
      const pairs = {
        name: [cs(q('.mv-name')).color, lane],
        dur: [cs(q('.mv-dur')).color, lane],
        letter: [cs(letter).color, cs(letter).backgroundColor],
        title: [cs(q('.mv-insp-title')).color, panel],
        summary: [cs(q('.mv-summary')).color, panel],
        status: [cs(q('.mv-status')).color, panel],
        field: [cs(q('.mv-field-name')).color, panel],
        tag: [cs(q('.mv-tag')).color, panel]
      };
      const detail = {};
      let min = 99;
      Object.keys(pairs).forEach((k) => {
        const v = ratio(pairs[k][0], pairs[k][1]);
        detail[k] = Math.round(v * 100) / 100;
        if (v < min) min = v;
      });
      view.destroy();
      host.remove();
      return { theme, min: Math.round(min * 100) / 100, detail, lane };
    });
  })()`);
  const worst = contrast.reduce((a, b) => (a.min <= b.min ? a : b));
  check('六主题文字对比度：最小 WCAG 比值 ≥ 4.5',
    contrast.length === 6 && worst.min >= 4.5,
    contrast.map((c) => c.theme + '=' + c.min).join(' ') + ' 最差 ' + worst.theme + ' ' + JSON.stringify(worst.detail));
  const laneFallback = contrast.filter((c) => /rgba?\(210, 229, 222/.test(c.lane));
  check('轨道使用主题真实令牌（无 --mint fallback）', laneFallback.length === 0,
    contrast.map((c) => c.theme + ':' + c.lane).join(' '));

  const distErrs = await cdp.pageErrs();
  check('零页面错误（成片页注入与六主题）', distErrs.length === 0, distErrs.join(' | ') || 'none');

  const failed = checks.filter((c) => !c.ok);
  console.log('\n结果：' + (checks.length - failed.length) + '/' + checks.length + ' PASS');
  if (failed.length) {
    console.log('失败项：' + failed.map((c) => c.name).join('；'));
    process.exitCode = 1;
  }
} finally {
  await cdp.close();
  await browser.stop();
}
