// 创建时间：2026-12-05 13:47:00
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { Cdp, sleep } from './e2e_lib.mjs';

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'tempokiri-stretch-'));
const source = path.join(out, `${path.basename(out)}.mp4`);
const dist = path.resolve(process.argv[2] || 'dist/tempokiri-workstation.html');
const url = pathToFileURL(dist).href;
const media = (mode, file) => execFileSync(process.env.PYTHON || 'python', [path.resolve('tools/verify_stretch_media.py'), mode, file], { encoding: 'utf8' });
const q = JSON.stringify;
const near = (a, b, tol = 1e-3) => typeof a === 'number' && Math.abs(a - b) <= tol;
const field = name => `[data-mv-field="${name}"]`;
const card = i => `#seqList .seq-card:nth-child(${i})`;
const mode = '.mv-speed select';
let c, pass = 0, fail = 0;
const remote = [];
const log = (status, name, value) => console.log(`${new Date().toISOString()} [${status}] ${name}: ${q(value)}`);
function check(name, value, ok) {
  if (ok) pass++; else fail++;
  log(ok ? 'PASS' : 'FAIL', name, value);
}
async function run(name, fn) {
  try { await fn(); } catch (e) {
    check(name, { error: e.message, status: await c?.evalJs(`document.querySelector('#statusBar')?.textContent`).catch(() => null) }, false);
  }
}
const js = expr => c.evalJs(expr);
const wait = (expr, label, timeout = 10000) => c.waitFor(expr, timeout, label);
const read = (selector, prop = 'value') => js(`document.querySelector(${q(selector)})?.[${q(prop)}]`);
const set = (selector, value) => js(`(() => { const el = document.querySelector(${q(selector)}); if (!el) throw Error(${q(selector)}); el.value = ${q(String(value))}; el.dispatchEvent(new Event('change', {bubbles:true})); })()`);
const select = i => c.click(`${card(i)} .seq-open-mix`);
const storeExpr = `Object.values(JSON.parse(localStorage.getItem('tempokiri.remix.settings.v1') || '{}')).find((_,i) => Object.keys(JSON.parse(localStorage.getItem('tempokiri.remix.settings.v1') || '{}'))[i].startsWith(${q(path.basename(source) + '|')}))`;
const stored = async () => { await sleep(320); return js(`${storeExpr}?.sequence`); };
const clipInfo = async i => (await stored())[i - 1];
const geometry = () => js(`[...document.querySelectorAll('.mv-seg')].map(e => [parseFloat(e.style.left), parseFloat(e.style.width)])`);
async function importSource(restore = false) {
  await c.navigate(url);
  await c.injectFile(source);
  await wait(restore ? `document.querySelectorAll('#seqList .seq-card').length === 2` : `document.querySelector('#statusBar').textContent.includes('视频就绪')`, '导入与工作区恢复', 20000);
}
async function grid(cross = false) {
  await c.click('#btnSettings');
  await wait(`!document.querySelector('#modalOverlay')?.hidden && !!document.querySelector('.seg-bpm')`, '网格弹窗');
  await set('.seg-bpm', 120);
  await set('#mOffset', 0);
  if (cross) {
    await c.click('#mAddSeg');
    await set('.seg-length .len-cells', 0);
    await set('.seg-length .len-bars', 1);
    await js(`(() => { const e = document.querySelectorAll('.seg-bpm')[1]; e.value = '150'; e.dispatchEvent(new Event('change', {bubbles:true})); })()`);
  }
  await c.click('#mOk');
  await wait(`document.querySelector('#modalOverlay').hidden && !document.querySelector('#quickBar').hidden`, '网格应用');
}
async function add(start, end, count) {
  await c.click('#btnManualAdd');
  await c.click('#maRange .ri-block-time input[type=radio]');
  // 先扩终点，避免被上一个片段的终点挡住新起点。
  await set('#maRange .ri-te', end);
  await set('#maRange .ri-ts', start);
  await c.click('#btnManualOk');
  await wait(`document.querySelectorAll('#seqList .seq-card').length === ${count}`, `添加第 ${count} 段`);
}
async function render(tab, name, setup, extension) {
  await c.click('#btnExport');
  await wait(`!!document.querySelector('#exportOverlay:not([hidden])')`, '导出弹窗');
  await c.click(`.exp-tab[data-tab="${tab}"]`);
  await js(setup);
  const before = Date.now();
  await c.trustedClick('#xOk');
  await wait(`/导出完成|导出失败/.test(document.querySelector('#statusBar').textContent)`, `导出 ${name}`, 45000);
  const status = await read('#statusBar', 'textContent');
  if (status.includes('失败')) throw Error(status);
  return c.waitForDownload(out, extension, 10000, before, name + extension);
}
const expectedHz = [440 * 2 ** (0.37 / 12), 660];
const expectedSrc = t => t < 2 ? 2 * t : 4 + (t - 2) * 1.6;
const audioOkay = v => v.hz.every((hz, i) => near(hz, expectedHz[i], 0.75)) && v.audioMarkers.every((t, i) => near(t, [1.0625, 3.328125][i], 0.09));
const videoSetup = `document.querySelector('#vResolution').value='orig'; document.querySelector('#vFadeIn').value=0; document.querySelector('#vFadeOut').value=0;`;

try {
  log('INFO', '产物目录', out);
  media('make', source);
  c = await Cdp.connect();
  await c.send('Network.enable');
  await c.send('Network.setBlockedURLs', { urls: ['http://*', 'https://*', 'ws://*', 'wss://*'] });
  c.on('Network.requestWillBeSent', e => { if (/^(https?|wss?):/.test(e.request.url)) remote.push(e.request.url); });
  await c.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.__stretchStarts = [];
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      if (this.buffer) __stretchStarts.push({ args, duration:this.buffer.duration, clock:this.context.currentTime, ctx:this.context });
      return start.apply(this, args);
    };` });
  await c.setViewport(1440, 1050);
  await c.prepareDownloads(out);
  await importSource();
  const page = await js(`({url:location.href, video:document.querySelector('#video').duration})`);
  check('离线 file:// 导入合成 MP4；交付上限 1.85 MiB', { ...page, bytes: fs.statSync(dist).size }, page.url === url && near(page.video, 8, 0.03) && fs.statSync(dist).size <= 1.85 * 1024 ** 2);
  await grid();
  await add(0, 4, 1);
  await add(4, 8, 2);
  await select(1);
  const steps = await js(`[document.querySelector('.mv-pitch-slider').step,document.querySelector('${field('semitones').replaceAll("'", "\\'")}').step]`);
  check('变调输入滑块步进 0.1、数值步进 0.01', steps, steps.join() === '0.1,0.01');
  await set(field('semitones'), 0.37);
  await set(field('speed'), 2);
  await set(field('joinOutMs'), 200);
  const speedFirst = await clipInfo(1);
  const geom = await geometry();
  check('源 4 s 保留；2× 变为 2 s；第二段移至 2 s；成片接缝 200 ms', { speedFirst, geom }, speedFirst.startTime === 0 && speedFirst.endTime === 4 && speedFirst.speed === 2 && speedFirst.joinOutMs === 200 && near(geom[1][0], 100 / 3, 0.1));
  await select(2);
  await set(mode, 'music');
  await set(field('targetBars'), 1);
  await set(field('targetCells'), 1);
  const music = await clipInfo(2);
  check('120 BPM 4/4：锁定 1 小节 + 1 格 = 2.5 s', music, music.speedMode === 'music' && music.targetBars === 1 && music.targetCells === 1 && near(music.targetDurationSec, 2.5) && near(music.speed, 1.6));
  await set(mode, 'time');
  await set(field('targetDurationSec'), 2.5);
  await set(field('joinInMs'), 0);
  const time = await clipInfo(2);
  check('绝对时长锁定 2.5 s', time, time.speedMode === 'time' && near(time.targetDurationSec, 2.5) && near(time.speed, 1.6));
  await importSource(true);
  await select(1);
  const restoredA = { pitch: await read(field('semitones')), speed: await read(field('speed')), mode: await read(mode), seamMs: await read(field('joinOutMs')) };
  await select(2);
  const restoredB = { mode: await read(mode), seconds: await read(field('targetDurationSec')), geom: await geometry() };
  check('重新导航并导入同一媒体：恢复小数半音、两种锁定模式、接缝和布局', { restoredA, restoredB }, +restoredA.pitch === 0.37 && +restoredA.speed === 2 && restoredA.mode === 'speed' && +restoredA.seamMs === 200 && restoredB.mode === 'time' && +restoredB.seconds === 2.5 && near(restoredB.geom[1][0], 100 * 2 / 4.5, 0.1));

  await run('接缝试听', async () => {
    await c.trustedClick('.mv-preview');
    await wait(`__stretchStarts.length > 0`, '接缝试听启动');
    const v = await js(`({duration:__stretchStarts.at(-1).duration, status:document.querySelector('#statusBar').textContent})`);
    check('试听实际缓冲包含 200 ms 接缝和前后各 1.5 s', v, near(v.duration, 3.2, 0.005));
    await c.click('#seqStopInline');
  });
  await run('序列视频播放与定位', async () => {
    await c.trustedClick('#seqPlayInline');
    await wait(`__stretchStarts.length > 0 && parseFloat(document.querySelector('#seqProgressKnob').style.left) > 10`, '播放进度推进');
    const sample = () => js(`({mix:parseFloat(document.querySelector('#seqProgressKnob').style.left)*0.045, video:document.querySelector('#video').currentTime, duration:__stretchStarts.at(-1).duration})`);
    const a = await sample();
    const bar = await c.center('#seqProgressTrack');
    await c.mouse('click', bar.left + bar.width * 0.65, bar.y);
    await wait(`parseFloat(document.querySelector('#seqProgressKnob').style.left) >= 67`, '定位后继续播放');
    const b = await sample();
    check('预览真实 AudioBuffer 长 4.5 s，预览视频跟随变速源位置（含 seek）', [a,b], [a,b].every(v => near(v.duration, 4.5, 0.005) && near(v.video, expectedSrc(v.mix), 0.27)) && a.mix < 2 && b.mix > 2.9);
    await c.click('#seqStopInline');
  });

  await run('WAV 导出', async () => {
    const f = await render('audio', 'stretch-audio', `document.querySelector('#aName').value='stretch-audio'; document.querySelector('#aFormat').value='wav'; document.querySelector('#aNormalize').checked=false; document.querySelector('#aLufs').value='';`, '.wav');
    const v = JSON.parse(media('measure', f));
    check('下载 WAV：4.5 s、小数变调、保音高变速及双事件时间', { actual: v, expectedHz }, near(v.duration, 4.5, 1 / 48000) && audioOkay(v));
  });
  for (const include of [true, false]) await run(include ? 'MP4 带声导出' : 'MP4 纯画面导出', async () => {
    const name = include ? 'stretch-av' : 'stretch-video';
    const f = await render('video', name, `document.querySelector('#vName').value=${q(name)}; document.querySelector('#vAudio').checked=${include}; document.querySelector('#vResolution').value='orig';`, '.mp4');
    const v = JSON.parse(media('measure', f));
    const mapped = v.videoSamples.every(([t, s]) => near(s, expectedSrc(t), 0.085));
    const aligned = !include || (near(v.trackSecs.audio, 4.5, 0.06) && audioOkay(v) && v.videoMarkers.every((t, i) => near(t, v.audioMarkers[i], 0.08)));
    check(`下载 ${name}：视频轨时长、实际像素的源时间映射${include ? '与 A/V 标记对齐' : ''}`, v, near(v.trackSecs.video, 4.5, 0.05) && mapped && aligned && (('audio' in v.trackSecs) === include));
  });

  await run('源范围编辑和跨 BPM', async () => {
    await select(1);
    await c.click(`${card(1)} .seq-toggle`);
    await set(`${card(1)} .ri-te`, 3);
    const a = await clipInfo(1);
    check('源 4 → 3 s：倍速仍为 2×，成片 1.5 s', { a, target: await read(field('targetDurationSec')) }, a.endTime === 3 && a.speed === 2 && +await read(field('targetDurationSec')) === 1.5);
    await select(2);
    await c.click(`${card(2)} .seq-toggle`);
    await set(`${card(2)} .ri-ts`, 5);
    const b = await clipInfo(2);
    check('源 4 → 3 s：长度锁仍为 2.5 s，倍速反算为 1.2×', b, b.startTime === 5 && near(b.speed, 1.2) && near(b.targetDurationSec, 2.5));
    await set(field('targetDurationSec'), 20);
    const clamped = await clipInfo(2);
    check('目标 20 s 超界：夹到 0.5×，目标更新为 6 s', clamped, clamped.speed === 0.5 && near(clamped.targetDurationSec, 6));
    await grid(true);
    await select(1);
    const state = await js(`({disabled:document.querySelector('.mv-speed select option[value=music]').disabled, segments: ${storeExpr}.segments})`);
    check('跨 120/150 BPM 片段禁用音乐长度', state, state.disabled && state.segments.map(s => +s.bpm).join() === '120,150');
  });
  await run('旧工程恢复', async () => {
    await js(`(() => { const key='tempokiri.remix.settings.v1'; const all=JSON.parse(localStorage.getItem(key)); const rec=Object.entries(all).find(([k])=>k.startsWith(${q(path.basename(source) + '|')}))[1]; for (const it of rec.sequence) for (const field of ['semitones','speed','speedMode','targetDurationSec','targetBars','targetCells']) delete it[field]; localStorage.setItem(key,JSON.stringify(all)); })()`);
    await importSource(true);
    await select(1);
    const old = { semitones: await read(field('semitones')), speed: await read(field('speed')), geom: await geometry() };
    check('缺少变速/变调字段的旧工程：0 半音、1×，两个源 3 s 段平均分配', old, +old.semitones === 0 && +old.speed === 1 && near(old.geom[1][0], 50, 0.1));
  });
  check('不发起外部请求', remote, remote.length === 0);
  const errors = await c.pageErrs();
  check('无页面异常', errors, errors.length === 0);
} catch (e) {
  check('浏览器场景中断', { error: e.stack, status: await c?.evalJs(`document.querySelector('#statusBar')?.textContent`).catch(() => null) }, false);
} finally {
  await c?.close();
  log('TOTAL', '检查', { pass, fail, out });
  process.exitCode = fail ? 1 : 0;
}
