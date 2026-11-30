// 创建时间：2026-08-23 23:20:00 ｜ 重建：2026-08-24 01:00（避免 PowerShell 中文编码破坏）
/**
 * e2e_user.mjs — 模拟真实用户的端到端体验测试（无头 Edge + CDP 9338）。
 * 用法：node tools/e2e_user.mjs [core|video|crossfade|ui|perf|autocut]   （可传多个阶段，缺省=全部）
 * 依赖：tools/e2e_lib.mjs；先启动无头 Edge（remote-debugging-port=9338）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { Cdp, sleep, wavInfo, mp3Info, mp4Info, clip } from './e2e_lib.mjs';

const DIST = path.resolve('dist/tempokiri-workstation.html');
const WAV = path.resolve(process.env.TEMPOKIRI_TEST_TRACK || 'examples/test_track.wav');
const VID = path.resolve('examples/test_video.mp4');
const OUT = path.resolve(process.env.TEMPOKIRI_E2E_OUT || 'tools/e2e_out');
fs.mkdirSync(OUT, { recursive: true });
const RESULTS = {};
let cdp = null;
const STRINGS = JSON.parse(fs.readFileSync(new URL('../strings.json', import.meta.url), 'utf8'));
const restoreText = (name) => STRINGS.status.appliedCached.replace('{name}', name);

function record(name, status, value) {
  RESULTS[name] = { status, value };
  console.log(`  [${status}] ${name} = ${clip(JSON.stringify(value))}`);
}
function rec(name, value) { record(name, 'REC', value); }
function check(name, value, predicate) {
  if (typeof predicate !== 'function') throw new Error('缺少明确判据：' + name);
  const passed = predicate(value) === true;
  record(name, passed ? 'PASS' : 'FAIL', value);
  return passed;
}
const bpmValid = v => Number.isFinite(Number(v)) && Number(v) >= 40 && Number(v) <= 300;
const selected = v => /^已选定：第 .+ 小节$/.test(v);
const sequenceInfo = v => /^2\s*段\s*·\s*总时长\s+\d+:\d{2}\.\d$/.test(v.trim());
const exported = v => /导出完成/.test(v) && !/失败/.test(v);
const planSummary = v => /^拼接总时长 \d+:\d{2}\.\d · 保留原音频的 (?:100|[1-9]?\d)%$/.test(v);
const noErrors = v => Array.isArray(v) && v.length === 0;
const videoBoxes = v => v.ftyp === true && v.moov === true && v.mdat === true && v.bytes > 32;
const predicates = {
  '空状态-提示文案': v => v.includes('打开音频或视频文件'),
  '空状态-按钮禁用': v => v.settings === true && v.autoCut === true && v.export === true && v.play === true,
  '品牌版本徽标': v => /^v?\d+\.\d+\.\d+$/.test(v.trim()),
  '初始状态栏': v => v === '拖入音频或视频文件开始',
  '导入后-状态栏': v => v === '就绪：' + path.basename(WAV),
  '导入后-波形canvas': v => /^\d+x\d+$/.test(v) && v.split('x').every(n => Number(n) > 0),
  '导入后-控制栏': v => v.hidden === false && v.play === false && v.autoCut === false,
  '设置弹窗-标题': v => v.includes('节拍设置') && v.includes('BPM'),
  '识别': v => v.status.includes('识别完成') && bpmValid(v.bpm),
  '确认前-网格未应用(确认制)': v => v === true,
  '确认后-快捷栏': v => bpmValid(v.bpm) && Number.isFinite(Number(v.offset)),
  '确认后-波形提示': v => v.hidden === true && v.display === 'none',
  '双击选中-状态栏': selected,
  '双击选中-添加按钮可用': v => v === false,
  '序列-第1张卡片': v => v === 1,
  '序列-第2张卡片': v => v === 2,
  '序列-信息栏': sequenceInfo,
  '序列-卡片内容': v => Array.isArray(v) && v.length === 2 && v.every(t => /小节/.test(t)),
  '播放中-状态栏': v => v === '正在播放拼接序列',
  '播放中-进度时间': v => /^0:0[1-9]\.\d/.test(v),
  '播放中-播放头位置': v => typeof v === 'string' && v.endsWith('%') && parseFloat(v) > 0 && parseFloat(v) < 100,
  '进度条seek50%': v => v.fraction >= 0.5 && v.fraction < 0.95 && v.after !== v.before,
  'seek后-状态栏': v => v === '正在播放拼接序列',
  '空格暂停-状态栏': v => v === '序列已暂停',
  '空格恢复-状态栏': v => v === '正在播放拼接序列',
  '停止-状态栏': v => v === '已停止',
  '←平移-无异常': v => v === 'OK',
  '手动添加-表单可见': v => v === false,
  '手动添加-双语义组件': v => v === true,
  '手动添加后-卡片数': v => v === 3,
  '手动添加后-信息栏': v => /^3\s*段\s*·/.test(v.trim()),
  '手动添加后-状态栏': v => v.startsWith('已手动添加：'),
  '删除最后一张卡片': v => v.before === 3 && v.after === 2,
  '导出弹窗-默认Tab(音频)': v => v === 'audio',
  '导出WAV-状态栏': exported,
  '导出WAV-结构校验': v => v.sr === wavInfo(fs.readFileSync(WAV)).sr && v.ch === 1 && v.bits === 16 && v.dur > 0 && v.peak > 0,
  '导出MP3-状态栏': exported,
  '导出MP3-结构校验': v => v.sr === wavInfo(fs.readFileSync(WAV)).sr && v.frames > 0 && v.bitrate > 0 && v.dur > 0,
  '重开文件-自动恢复提示': v => v === restoreText(path.basename(WAV)),
  '重开文件-序列卡片恢复': v => v === 2,
  '重开文件-快捷栏恢复': bpmValid,
  'CORE-页面错误': noErrors,
  '视频-状态栏': v => v === '视频就绪：' + path.basename(VID),
  '视频-预览与波形': v => v.videoWrap === false && v.videoDur > 0 && v.waveSize.split('x').every(n => Number(n) > 0),
  '视频-提示': v => v.includes('设置节拍') && !v.includes('失败'),
  '视频-手动BPM网格': v => Number(v) === 120,
  '视频-双击选中': selected,
  '视频-序列卡片': v => v === 1,
  '导出弹窗-默认Tab(视频)': v => v === 'video',
  '视频Tab-包含音轨默认开': v => v === true,
  '视频Tab-AAC码率选项': v => Array.isArray(v) && [96, 128, 192].every(n => v.includes(String(n))) && v.every(n => [96, 128, 192, 256].includes(Number(n))),
  '视频导出带音轨-结束状态': exported,
  '视频导出带音轨-结构校验': v => videoBoxes(v) && v.handlers.includes('vide') && v.handlers.includes('soun'),
  'AAC不支持-可读提示': v => /导出失败/.test(v) && /AAC.*音频编码/.test(v) && /Majdata/.test(v) && /纯视频/.test(v),
  '视频导出纯视频-状态': exported,
  '视频导出纯视频-结构校验': videoBoxes,
  'AAC不支持-恢复纯视频导出': exported,
  'Majdata-结束状态': v => v === 'Majdata 导出完成：bg.mp4 + track.mp3',
  'Majdata-bg.mp4校验': videoBoxes,
  'Majdata-track.mp3校验': v => v.sr === 44100 && v.frames > 0 && v.dur > 0,
  'VIDEO-页面错误': noErrors,
  '高级设置-主题默认': v => v === 'aurora',
  ...Object.fromEntries(['nebula', 'paper', 'aurora'].map(th => ['切换主题 ' + th, v => v.theme === th && v.stored === th])),
  '高级设置-sensitivity修改': v => v.sensitivity === 0.7,
  '元数据-来源文件': v => v === path.basename(WAV),
  '元数据-编辑持久化': v => v === 'E2E标题测试',
  'README弹窗-标题': v => /README|使用说明|Tempokiri/.test(v),
  'README-Esc关闭': v => v === true,
  '检查更新-离线反馈': v => v.includes('检查更新失败') && v.includes('E2E 离线测试'),
  '空文件名-校验提示': v => typeof v === 'string' && /文件名|名称/.test(v),
  '窄屏360-横向溢出': v => v.innerW === 360 && v.scrollW <= v.innerW && v.overflow === false,
  '设置弹窗-Esc关闭': v => v === true,
  'UI-页面错误': noErrors,
  '样本视频-状态': v => v === '视频就绪：' + path.basename(VID),
  '样本视频-提示': v => v.includes('设置节拍') && !v.includes('失败'),
  '样本音轨-识别反馈': v => /识别完成|未能识别|未检测到节拍/.test(v.status) && !/失败/.test(v.status),
  'Ctrl滚轮缩放-无异常': v => v === 'OK',
  '拼接播放-无异常': v => v === 'OK',
  'PERF-页面错误': noErrors,
  '无方案-反馈(状态栏提示)': v => /未找到|无.*剪切|没有/.test(v),
  '无方案-弹窗打开(1.9.1修复)': v => v === true,
  '无方案-导入按钮禁用': v => v === true,
  '有网格-方案摘要': planSummary,
  '有网格-对齐开关可见': v => v === true,
  '有网格-剪切点依据': v => Array.isArray(v) && v.length > 0 && v.every(t => /能量低谷|小节线|拍线/.test(t)),
  '关闭对齐-重分析': v => v.segs > 0 && planSummary(v.summary) && v.aligned === false && v.calls.length === 1 && v.calls[0].grid === false && v.calls[0].segments === v.segs && v.calls[0].cuts === v.cuts && v.replaced === true,
  'AUTOCUT-页面错误': noErrors,
  '22050-两段序列': v => v === 2,
  '22050-序列信息': sequenceInfo,
  'CROSSFADE-页面错误': noErrors,
  'E2E-页面错误汇总': noErrors,
};
async function checkObservation(name, fn) {
  try {
    let value = await fn();
    if (typeof value === 'string' && /^[{[]/.test(value)) value = JSON.parse(value);
    check(name, value, predicates[name]);
  } catch (e) { record(name, 'FAIL', e.message); }
}

/** 遍历 MP4 box 子块（处理 size=1 扩展头与 size=0 延伸到结尾）。 */
function mp4Children(buf, start, end) {
  const result = [];
  for (let pos = start; pos < end;) {
    if (end - pos < 8) throw new Error('MP4 box 头不完整');
    let size = buf.readUInt32BE(pos), header = 8;
    const type = buf.toString('ascii', pos + 4, pos + 8);
    if (size === 1) {
      if (end - pos < 16) throw new Error('MP4 扩展 box 头不完整');
      size = Number(buf.readBigUInt64BE(pos + 8)); header = 16;
    } else if (size === 0) size = end - pos;
    if (!Number.isSafeInteger(size) || size < header || pos + size > end) throw new Error('MP4 box 长度无效');
    result.push({ type, start: pos + header, end: pos + size });
    pos += size;
  }
  return result;
}

/** 读取 moov/trak/mdia/hdlr，确认导出文件实际包含音频轨。 */
function mp4WithHandlers(buf) {
  const handlers = [];
  for (const moov of mp4Children(buf, 0, buf.length).filter(b => b.type === 'moov')) {
    for (const trak of mp4Children(buf, moov.start, moov.end).filter(b => b.type === 'trak')) {
      for (const mdia of mp4Children(buf, trak.start, trak.end).filter(b => b.type === 'mdia')) {
        for (const hdlr of mp4Children(buf, mdia.start, mdia.end).filter(b => b.type === 'hdlr')) {
          if (hdlr.end - hdlr.start < 12) throw new Error('MP4 hdlr 内容不完整');
          handlers.push(buf.toString('ascii', hdlr.start + 8, hdlr.start + 12));
        }
      }
    }
  }
  return { ...mp4Info(buf), handlers };
}

/** 取 MP4 音轨（hdlr=soun）的 mdhd timescale，即该音轨的真实采样率。 */
function audioTrackSampleRate(buf) {
  for (const moov of mp4Children(buf, 0, buf.length).filter(b => b.type === 'moov')) {
    for (const trak of mp4Children(buf, moov.start, moov.end).filter(b => b.type === 'trak')) {
      for (const mdia of mp4Children(buf, trak.start, trak.end).filter(b => b.type === 'mdia')) {
        const kids = mp4Children(buf, mdia.start, mdia.end);
        const isSound = kids.some(b => b.type === 'hdlr' && b.end - b.start >= 12 && buf.toString('ascii', b.start + 8, b.start + 12) === 'soun');
        if (!isSound) continue;
        const mdhd = kids.find(b => b.type === 'mdhd');
        if (!mdhd) throw new Error('音轨缺 mdhd');
        const v1 = buf[mdhd.start] === 1;
        if (mdhd.end - mdhd.start < (v1 ? 24 : 16)) throw new Error('mdhd 内容不完整');
        const rate = buf.readUInt32BE(mdhd.start + (v1 ? 20 : 12));
        if (!(rate > 0)) throw new Error('音轨采样率无效：' + rate);
        return rate;
      }
    }
  }
  throw new Error('未找到音轨采样率');
}

async function screenshot(name) {
  const file = path.join(OUT, name);
  await cdp.screenshot(file);
  rec('截图-' + name, file);
}

/** 波形 canvas 上按比例定位 CSS 坐标（view 假设为全览）。 */
async function waveXYOf(ratio) {
  const r = await cdp.evalJs(`(() => { const cv = document.getElementById('wave'); const b = cv.getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height }; })()`);
  return { x: r.x + ratio * r.w, y: r.y + r.h / 2 };
}

async function pressKey(key, code, vk) {
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: vk });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk });
  await sleep(300);
}

/** 打开导出弹窗并等待可见。 */
async function openExport() {
  await cdp.click('#btnExport');
  await cdp.waitFor("(() => { const el = document.getElementById('exportOverlay'); return el && !el.hidden; })()", 8000, '导出弹窗');
}

/** 等待导出状态栏出现 完成/失败。 */
async function waitExportStatus(timeoutMs = 90000) {
  await cdp.waitFor("document.getElementById('statusBar').textContent.indexOf('导出完成') !== -1 || document.getElementById('statusBar').textContent.indexOf('导出失败') !== -1 || document.getElementById('statusBar').textContent.indexOf('失败') !== -1", timeoutMs, '导出结束');
  return await cdp.evalJs("document.getElementById('statusBar').textContent");
}

// ---------------- core：音频核心链路 ----------------
async function stageCore() {
  console.log('\n===== STAGE CORE：音频全链路 =====');
  await cdp.navigate(pathToFileURL(DIST).href);
  await cdp.evalJs('localStorage.clear()');
  await cdp.navigate(pathToFileURL(DIST).href);

  await checkObservation('空状态-提示文案', () => cdp.evalJs("document.getElementById('hintCard').innerText.trim()"));
  await checkObservation('空状态-按钮禁用', () => cdp.evalJs("JSON.stringify({settings: document.getElementById('btnSettings').disabled, autoCut: document.getElementById('btnAutoCut').disabled, export: document.getElementById('btnExport').disabled, play: document.getElementById('btnPlay').disabled})"));
  await checkObservation('品牌版本徽标', () => cdp.evalJs("document.querySelector('[data-version]').textContent"));
  await checkObservation('初始状态栏', () => cdp.evalJs("document.getElementById('statusBar').textContent"));

  const t0 = Date.now();
  await cdp.injectFile(WAV);
  await cdp.waitFor("document.getElementById('statusBar').textContent.indexOf('就绪') !== -1", 20000, '音频就绪');
  rec('导入耗时(ms)', Date.now() - t0);
  await checkObservation('导入后-状态栏', () => cdp.evalJs("document.getElementById('statusBar').textContent"));
  await checkObservation('导入后-波形canvas', () => cdp.evalJs("(() => { const cv = document.getElementById('wave'); return cv.width + 'x' + cv.height; })()"));
  await checkObservation('导入后-控制栏', () => cdp.evalJs("JSON.stringify({hidden: document.getElementById('controlBar').hidden, play: document.getElementById('btnPlay').disabled, autoCut: document.getElementById('btnAutoCut').disabled})"));

  await cdp.click('#btnSettings');
  await cdp.waitFor("(() => { const el = document.getElementById('modalOverlay'); return el && !el.hidden; })()", 5000, '设置弹窗');
  await checkObservation('设置弹窗-标题', () => cdp.evalJs("document.getElementById('modalOverlay').textContent.replace(/\\s+/g, ' ').slice(0, 80)"));
  await cdp.evalJs('window.__t0 = performance.now()');
  await cdp.click('.seg-auto');
  await checkObservation('识别', async () => {
    await cdp.waitFor("document.getElementById('mAutoStatus').textContent.indexOf('识别完成') !== -1 || document.getElementById('mAutoStatus').textContent.indexOf('识别失败') !== -1", 30000, '识别完成');
    rec('识别耗时(ms)', await cdp.evalJs('Math.round(performance.now() - window.__t0)'));
    return await cdp.evalJs("JSON.stringify({status: document.getElementById('mAutoStatus').textContent, bpm: document.querySelector('.seg-bpm').value})");
  });
  await checkObservation('确认前-网格未应用(确认制)', () => cdp.evalJs("document.getElementById('quickBar').hidden"));
  await cdp.click('#mOk');
  await cdp.waitFor("document.getElementById('quickBar').hidden === false", 8000, '网格应用');
  await checkObservation('确认后-快捷栏', () => cdp.evalJs("JSON.stringify({bpm: document.getElementById('qBpmVal').textContent, offset: document.getElementById('qOffsetVal').textContent})"));
  await checkObservation('确认后-波形提示', () => cdp.evalJs("(() => { const el = document.getElementById('waveHint'); return { hidden: el.hidden, display: getComputedStyle(el).display }; })()"));

  // 真实手势：在全览的两个不同位置各选择一个小节。
  const p2 = await waveXYOf(3 / 16);
  await cdp.mouse('dbl', p2.x, p2.y);
  await sleep(300);
  await checkObservation('双击选中-状态栏', () => cdp.evalJs("document.getElementById('statusBar').textContent"));
  await checkObservation('双击选中-添加按钮可用', () => cdp.evalJs("document.getElementById('btnAddSelection').disabled"));
  await cdp.click('#btnAddSelection');
  await sleep(300);
  await checkObservation('序列-第1张卡片', () => cdp.evalJs("document.querySelectorAll('#seqList .seq-card').length"));
  const p5 = await waveXYOf(9 / 16);
  await cdp.mouse('dbl', p5.x, p5.y);
  await sleep(300);
  await cdp.click('#btnAddSelection');
  await sleep(300);
  await checkObservation('序列-第2张卡片', () => cdp.evalJs("document.querySelectorAll('#seqList .seq-card').length"));
  await checkObservation('序列-信息栏', () => cdp.evalJs("document.getElementById('seqInfo').textContent"));
  await checkObservation('序列-卡片内容', () => cdp.evalJs("JSON.stringify([...document.querySelectorAll('#seqList .seq-card')].map(c => c.innerText.replace(/\\s+/g, ' ').slice(0, 100)))"));

  await cdp.click('#btnPlaySeq');
  await sleep(1500);
  await checkObservation('播放中-状态栏', () => cdp.evalJs("document.getElementById('statusBar').textContent"));
  await checkObservation('播放中-进度时间', () => cdp.evalJs("document.getElementById('seqProgressTime').textContent"));
  await checkObservation('播放中-播放头位置', () => cdp.evalJs("(() => { const k = document.getElementById('seqProgressKnob'); return k ? k.style.left : null; })()"));

  const tr = await cdp.center('#seqProgressTrack');
  const before = await cdp.evalJs("document.getElementById('seqProgressTime').textContent");
  await cdp.mouse('click', tr.left + tr.width * 0.5, tr.top + tr.height / 2);
  await sleep(700);
  await checkObservation('进度条seek50%', () => cdp.evalJs("({before: " + JSON.stringify(before) + ", after: document.getElementById('seqProgressTime').textContent, fraction: parseFloat(document.getElementById('seqProgressKnob').style.left) / 100})"));
  await checkObservation('seek后-状态栏', () => cdp.evalJs("document.getElementById('statusBar').textContent"));

  await pressKey(' ', 'Space', 32);
  await checkObservation('空格暂停-状态栏', () => cdp.evalJs("document.getElementById('statusBar').textContent"));
  await pressKey(' ', 'Space', 32);
  await checkObservation('空格恢复-状态栏', () => cdp.evalJs("document.getElementById('statusBar').textContent"));
  await cdp.click('#btnStop');
  await sleep(300);
  await checkObservation('停止-状态栏', () => cdp.evalJs("document.getElementById('statusBar').textContent"));

  await pressKey('ArrowLeft', 'ArrowLeft', 37);
  await checkObservation('←平移-无异常', () => cdp.evalJs("(window.__e2eErr || '') === '' ? 'OK' : (window.__e2eErr || '').slice(0, 120)"));

  // 手动添加（时间模式）：0.5s–2.5s
  await cdp.click('#btnManualAdd');
  await sleep(300);
  await checkObservation('手动添加-表单可见', () => cdp.evalJs("document.getElementById('manualForm').hidden"));
  // 1.17.0 起手动添加表单改用 rangeInput 双语义组件（#maRange .range-input），旧 UnitInput（#maStart/#maEnd）已移除
  await checkObservation('手动添加-双语义组件', () => cdp.evalJs("!!document.querySelector('#maRange .range-input')"));
  await cdp.evalJs("(() => { const r = document.querySelector('#maRange .ri-block-time input[type=radio]'); r.checked = true; r.dispatchEvent(new Event('change', {bubbles:true})); return true; })()");
  await sleep(150);
  await cdp.evalJs("(() => { const set = (sel, v) => { const i = document.querySelector(sel); i.value = String(v); i.dispatchEvent(new Event('change', {bubbles:true})); }; set('#maRange .ri-ts', 0.5); set('#maRange .ri-te', 2.5); return true; })()");
  await sleep(200);
  await cdp.click('#btnManualOk');
  await sleep(400);
  await checkObservation('手动添加后-卡片数', () => cdp.evalJs("document.querySelectorAll('#seqList .seq-card').length"));
  await checkObservation('手动添加后-信息栏', () => cdp.evalJs("document.getElementById('seqInfo').textContent"));
  await checkObservation('手动添加后-状态栏', () => cdp.evalJs("document.getElementById('statusBar').textContent"));

  await screenshot('shot_core_seq.png');

  await checkObservation('删除最后一张卡片', async () => {
    const n0 = await cdp.evalJs("document.querySelectorAll('#seqList .seq-card').length");
    await cdp.evalJs("document.querySelector('#seqList .seq-card:last-child .del')?.click()");
    await sleep(400);
    const n1 = await cdp.evalJs("document.querySelectorAll('#seqList .seq-card').length");
    return JSON.stringify({ before: n0, after: n1 });
  });

  // 导出 WAV
  const dlBefore = Date.now();
  await openExport();
  await checkObservation('导出弹窗-默认Tab(音频)', () => cdp.evalJs("document.querySelector('#exportOverlay .exp-tab.active').dataset.tab"));
  await cdp.evalJs("document.getElementById('aName').value = 'e2e_wav'");
  await cdp.trustedClick('#xOk');
  await checkObservation('导出WAV-状态栏', async () => await waitExportStatus());
  const wavFile = await cdp.waitForDownload(OUT, '.wav', 60000, dlBefore);
  rec('导出WAV-文件', path.basename(wavFile) + ' (' + fs.statSync(wavFile).size + 'B)');
  check('导出WAV-结构校验', wavInfo(fs.readFileSync(wavFile)), predicates['导出WAV-结构校验']);

  // 导出 MP3
  const dlBefore2 = Date.now();
  await openExport();
  await cdp.evalJs("document.getElementById('aFormat').value = 'mp3'; document.getElementById('aFormat').dispatchEvent(new Event('change', {bubbles:true})); document.getElementById('aName').value = 'e2e_mp3'");
  await cdp.trustedClick('#xOk');
  await checkObservation('导出MP3-状态栏', async () => await waitExportStatus());
  const mp3File = await cdp.waitForDownload(OUT, '.mp3', 60000, dlBefore2);
  rec('导出MP3-文件', path.basename(mp3File) + ' (' + fs.statSync(mp3File).size + 'B)');
  check('导出MP3-结构校验', mp3Info(fs.readFileSync(mp3File)), predicates['导出MP3-结构校验']);

  // 工作区持久化：重开同一文件（per-file 恢复语义）
  await cdp.navigate(pathToFileURL(DIST).href);
  await cdp.injectFile(WAV);
  await checkObservation('重开文件-自动恢复提示', async () => {
    await cdp.waitFor(`document.getElementById('statusBar').textContent === ${JSON.stringify(restoreText(path.basename(WAV)))}`, 20000, '恢复提示');
    return await cdp.evalJs("document.getElementById('statusBar').textContent");
  });
  await checkObservation('重开文件-序列卡片恢复', () => cdp.evalJs("document.querySelectorAll('#seqList .seq-card').length"));
  await checkObservation('重开文件-快捷栏恢复', () => cdp.evalJs("document.getElementById('qBpmVal').textContent"));
  await checkObservation('CORE-页面错误', () => cdp.pageErrs());
}

// ---------------- video：视频链路 ----------------
async function stageVideo() {
  console.log('\n===== STAGE VIDEO：视频链路 =====');
  await cdp.navigate(pathToFileURL(DIST).href);
  await cdp.evalJs('localStorage.clear()');
  await cdp.navigate(pathToFileURL(DIST).href);

  const t0 = Date.now();
  await cdp.injectFile(VID);
  await cdp.waitFor("['就绪','已应用','已恢复','提取失败'].some(k => document.getElementById('statusBar').textContent.indexOf(k) !== -1)", 30000, '视频就绪');
  rec('视频导入+音轨提取耗时(ms)', Date.now() - t0);
  await checkObservation('视频-状态栏', () => cdp.evalJs("document.getElementById('statusBar').textContent"));
  await checkObservation('视频-预览与波形', () => cdp.evalJs("JSON.stringify({videoWrap: document.getElementById('videoWrap').hidden, videoDur: (document.getElementById('video')||{}).duration || null, waveSize: (() => { const cv = document.getElementById('wave'); return cv.width + 'x' + cv.height; })()})"));
  await checkObservation('视频-提示', () => cdp.evalJs("document.getElementById('waveHint').innerText.trim()"));
  await screenshot('shot_video_import.png');

  // 手动 BPM 120 → 确认网格
  await cdp.click('#btnSettings');
  await cdp.waitFor("(() => { const el = document.getElementById('modalOverlay'); return el && !el.hidden; })()", 5000, '设置弹窗');
  await cdp.evalJs("document.querySelector('.seg-bpm').value = '120'; document.querySelector('.seg-bpm').dispatchEvent(new Event('change', {bubbles:true}))");
  await sleep(200);
  await cdp.evalJs("document.getElementById('mOffset').value = '0'; document.getElementById('mOffset').dispatchEvent(new Event('change', {bubbles:true}))");
  await sleep(200);
  await cdp.click('#mOk');
  await cdp.waitFor("document.getElementById('quickBar').hidden === false", 8000, '网格应用');
  await checkObservation('视频-手动BPM网格', () => cdp.evalJs("document.getElementById('qBpmVal').textContent"));

  // 双击选中一段
  const dur = await cdp.evalJs("(document.getElementById('video')||{}).duration || 4");
  const p = await waveXYOf(1 / Math.max(dur, 1));
  await cdp.mouse('dbl', p.x, p.y);
  await sleep(300);
  await checkObservation('视频-双击选中', () => cdp.evalJs("document.getElementById('statusBar').textContent"));
  await cdp.click('#btnAddSelection');
  await sleep(300);
  await checkObservation('视频-序列卡片', () => cdp.evalJs("document.querySelectorAll('#seqList .seq-card').length"));

  // 带音轨成功与 AAC 能力受限走不同的判定路径。
  const dlBefore = Date.now();
  await openExport();
  await checkObservation('导出弹窗-默认Tab(视频)', () => cdp.evalJs("document.querySelector('#exportOverlay .exp-tab.active').dataset.tab"));
  await checkObservation('视频Tab-包含音轨默认开', () => cdp.evalJs("document.getElementById('vAudio').checked"));
  await checkObservation('视频Tab-AAC码率选项', () => cdp.evalJs("[...document.getElementById('vAudioBitrate').options].map(o => o.value)"));
  // AAC 能力先探测：探测可用时带音轨导出必须是硬断言，探测确实不可用才记 UNSUPPORTED。
  const sourceAudioRate = audioTrackSampleRate(fs.readFileSync(VID));
  const aacProbe = await cdp.evalJs(`(async () => {
    const sampleRate = ${sourceAudioRate};
    const bitrate = parseInt(document.getElementById('vAudioBitrate').value, 10) * 1000;
    try { await MC.probeAacEncode(sampleRate, bitrate); return { sampleRate, bitrate, support: true, code: null, message: '' }; }
    catch (e) { return { sampleRate, bitrate, support: false, code: (e && e.code) || null, message: String((e && e.message) || e) }; }
  })()`);
  check('AAC探测-结果与参数', aacProbe, v => (v.support === true || v.code === 'AAC_ENCODER_UNSUPPORTED') && v.sampleRate === sourceAudioRate && v.bitrate > 0);
  const aacUnsupported = aacProbe.code === 'AAC_ENCODER_UNSUPPORTED';
  // 独立 AAC 探测：不经过 MC.probeAacEncode、不复用应用内 codec 常量。
  // 若探针与编码同时坏掉，应用侧会自洽地报「不支持」而骗过门禁，故此处直连 WebCodecs。
  const independentAac = await cdp.evalJs(`(async () => {
    if (typeof AudioEncoder !== 'function' || typeof AudioData !== 'function') return { support: false, chunks: 0, reason: 'WebCodecs AudioEncoder/AudioData 不可用' };
    let chunks = 0;
    let asyncError = null;
    let encoder = null;
    try {
      encoder = new AudioEncoder({ output: () => { chunks++; }, error: e => { asyncError = String((e && e.message) || e); } });
      encoder.configure({ codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, bitrate: 192000 });
      encoder.encode(new AudioData({ format: 'f32-planar', sampleRate: 48000, numberOfFrames: 1024, numberOfChannels: 2, timestamp: 0, data: new Float32Array(2048) }));
      await encoder.flush();
      return { support: chunks > 0, chunks, reason: chunks > 0 ? '' : (asyncError || 'flush 后无输出 chunk') };
    } catch (e) { return { support: false, chunks, reason: String((e && e.message) || e) }; }
    finally { try { if (encoder) encoder.close(); } catch (e) {} }
  })()`);
  check('AAC独立探测-WebCodecs直编', independentAac, v => !!v && typeof v.support === 'boolean' && typeof v.chunks === 'number' && typeof v.reason === 'string' && (v.support === false || v.chunks > 0));
  const independentSupported = independentAac.support === true;
  if (!independentSupported) console.warn('[WARN] 独立 AAC 探测在本环境不可用（' + (independentAac.reason || '未知原因') + '）：video 阶段的反伪造能力失效，AAC 相关结论只能记为 UNSUPPORTED');
  // 独立探测支持而应用侧报不支持/编码失败，即能力丢失或 codec 常量写错——必须 FAIL。
  check('AAC独立探测-与应用能力一致', { independent: independentSupported ? 'supported' : 'unsupported', app: aacProbe.support === true ? 'supported' : (aacUnsupported ? 'unsupported' : 'error') }, v => !(v.independent === 'supported' && v.app !== 'supported'));
  // 只有独立探测也确认不可用，才允许把这次导出记成 UNSUPPORTED。
  const aacUnavailable = aacUnsupported && !independentSupported;
  await cdp.evalJs("document.getElementById('vName').value = 'e2e_v_audio'");
  await cdp.trustedClick('#xOk');
  const audioStatus = await waitExportStatus(120000);
  const encodeUnsupported = /当前环境不支持 AAC 音频编码/.test(audioStatus);
  // 探测结论必须与真实编码结果一致：探到支持却编码失败即 FAIL，能力丢失不能被记成「不支持」。
  check('AAC能力-探测与实际编码一致', { probe: aacUnsupported ? 'unsupported' : (aacProbe.support === true ? 'supported' : 'error'), encode: encodeUnsupported ? 'unsupported' : (exported(audioStatus) ? 'supported' : 'error') }, v => v.probe === v.encode && v.probe !== 'error');
  if (aacUnavailable) {
    record('视频导出带音轨-能力', 'UNSUPPORTED', aacProbe.message + ' ｜ ' + audioStatus);
    check('AAC不支持-可读提示', audioStatus, predicates['AAC不支持-可读提示']);
  } else {
    check('视频导出带音轨-结束状态', audioStatus, predicates['视频导出带音轨-结束状态']);
    if (exported(audioStatus)) {
      const f = await cdp.waitForDownload(OUT, '.mp4', 60000, dlBefore);
      rec('视频导出带音轨-文件', path.basename(f));
      check('视频导出带音轨-结构校验', mp4WithHandlers(fs.readFileSync(f)), predicates['视频导出带音轨-结构校验']);
    }
  }

  // 纯视频导出（关闭音轨）——重开导出弹窗
  const dlBefore2 = Date.now();
  await openExport();
  await cdp.evalJs("document.getElementById('vAudio').checked = false");
  await cdp.evalJs("document.getElementById('vName').value = 'e2e_v_silent'");
  await cdp.trustedClick('#xOk');
  const silentStatus = await waitExportStatus(120000);
  check('视频导出纯视频-状态', silentStatus, exported);
  if (aacUnsupported) check('AAC不支持-恢复纯视频导出', silentStatus, exported);
  const vf = await cdp.waitForDownload(OUT, '.mp4', 60000, dlBefore2);
  rec('视频导出纯视频-文件', path.basename(vf) + ' (' + fs.statSync(vf).size + 'B)');
  check('视频导出纯视频-结构校验', mp4Info(fs.readFileSync(vf)), predicates['视频导出纯视频-结构校验']);
  check('视频导出纯视频-不含音轨', mp4WithHandlers(fs.readFileSync(vf)), v => !v.handlers.includes('soun'));

  // Majdata 导出
  const dlBefore3 = Date.now();
  await openExport();
  await cdp.evalJs("[...document.querySelectorAll('#exportOverlay .exp-tab')].find(b => b.dataset.tab === 'majdata').click()");
  await sleep(200);
  await cdp.trustedClick('#xOk');
  await checkObservation('Majdata-结束状态', async () => await waitExportStatus(120000));
  const bgFile = await cdp.waitForDownload(OUT, '.mp4', 60000, dlBefore3);
  const trFile = await cdp.waitForDownload(OUT, '.mp3', 60000, dlBefore3);
  rec('Majdata-文件', path.basename(bgFile) + ' + ' + path.basename(trFile));
  check('Majdata-bg.mp4校验', mp4Info(fs.readFileSync(bgFile)), predicates['Majdata-bg.mp4校验']);
  check('Majdata-track.mp3校验', mp3Info(fs.readFileSync(trFile)), predicates['Majdata-track.mp3校验']);
  await checkObservation('VIDEO-页面错误', () => cdp.pageErrs());
}

// ---------------- crossfade：非整数交叉淡化回归（22050 Hz × 30 ms = 661.5 样本） ----------------
async function stageCrossfade() {
  console.log('\n===== STAGE CROSSFADE：22050 Hz 非整数交叉淡化 =====');
  const wav22 = path.resolve(process.env.TEMPOKIRI_TEST_TRACK_22K || path.join(OUT, 'test_track_22k.wav'));
  if (!fs.existsSync(wav22)) {
    const made = spawnSync(process.execPath, ['examples/make_test_track.js', wav22, '22050'], { cwd: process.cwd(), encoding: 'utf8' });
    if (made.status !== 0) throw new Error('生成 22050 Hz 素材失败：' + (made.stderr || made.status));
  }
  rec('22050-素材', path.basename(wav22) + ' (' + fs.statSync(wav22).size + 'B)');
  check('22050-素材采样率', wavInfo(fs.readFileSync(wav22)), v => v.sr === 22050);

  await cdp.navigate(pathToFileURL(DIST).href);
  await cdp.evalJs('localStorage.clear()');
  await cdp.navigate(pathToFileURL(DIST).href);
  await cdp.injectFile(wav22);
  await cdp.waitFor("document.getElementById('statusBar').textContent.indexOf('就绪') !== -1", 20000, '22050 音频就绪');

  // 手动 BPM 120 → 确认网格，使两段 2 s 区间落在小节语义上
  await cdp.click('#btnSettings');
  await cdp.waitFor("(() => { const el = document.getElementById('modalOverlay'); return el && !el.hidden; })()", 5000, '设置弹窗');
  await cdp.evalJs("document.querySelector('.seg-bpm').value = '120'; document.querySelector('.seg-bpm').dispatchEvent(new Event('change', {bubbles:true}))");
  await sleep(200);
  await cdp.evalJs("document.getElementById('mOffset').value = '0'; document.getElementById('mOffset').dispatchEvent(new Event('change', {bubbles:true}))");
  await sleep(200);
  await cdp.click('#mOk');
  await cdp.waitFor("document.getElementById('quickBar').hidden === false", 8000, '网格应用');

  for (const [start, end] of [[0, 2], [2, 4]]) {
    await cdp.click('#btnManualAdd');
    await sleep(250);
    // 每次展开都会新建一个 range-input 实例，取最后一个才是本次绑定给 #btnManualOk 的组件
    await cdp.evalJs(`(() => {
      const root = [...document.querySelectorAll('#maRange .range-input')].pop();
      const radio = root.querySelector('.ri-block-time input[type=radio]');
      radio.checked = true;
      radio.dispatchEvent(new Event('change', { bubbles: true }));
      const ts = root.querySelector('.ri-ts'), te = root.querySelector('.ri-te');
      ts.value = '${start}'; te.value = '${end}';
      te.dispatchEvent(new Event('change', { bubbles: true }));
      return { ts: ts.value, te: te.value };
    })()`);
    await sleep(200);
    await cdp.click('#btnManualOk');
    await sleep(400);
  }
  await checkObservation('22050-两段序列', () => cdp.evalJs("document.querySelectorAll('#seqList .seq-card').length"));
  await checkObservation('22050-序列信息', () => cdp.evalJs("document.getElementById('seqInfo').textContent"));

  const dlBefore = Date.now();
  await openExport();
  const inherit = await cdp.evalJs(`(() => {
    const nodes = [...document.querySelectorAll('#exportOverlay .exp-inherit-ms')];
    return { ms: nodes.map((n) => n.textContent.trim()), editable: !!document.getElementById('aCrossfade') };
  })()`);
  check('22050-交叉淡化只读继承工作台30ms', inherit, v => !v.editable && v.ms.length === 3 && v.ms.every(ms => ms === '30'));
  await cdp.evalJs("document.getElementById('aName').value = 'e2e_crossfade_22050'");
  await cdp.trustedClick('#xOk');
  const status = await waitExportStatus(120000);
  check('22050-导出无失败', status, exported);
  let file = null;
  try { file = await cdp.waitForDownload(OUT, '.wav', exported(status) ? 60000 : 3000, dlBefore); }
  catch (e) { file = null; }
  check('22050-发生下载', file ? path.basename(file) : null, v => typeof v === 'string' && v.endsWith('.wav'));
  if (file) {
    rec('22050-导出文件', path.basename(file) + ' (' + fs.statSync(file).size + 'B)');
    const info = wavInfo(fs.readFileSync(file));
    check('22050-导出WAV采样率', info, v => v.sr === 22050);
    // 两段各 2 s（44100 样本）减去 round(30 ms × 22050) = 662 样本，容差 ±1 样本。
    check('22050-交叉淡化时长', info, v => Math.abs(v.dur * 22050 - (4 * 22050 - 662)) <= 1);
  }
  const setCrossfade = async (ms) => {
    await cdp.click('#btnAdvanced');
    await cdp.waitFor("(() => { const el = document.getElementById('asOverlay'); return el && !el.hidden; })()", 5000, '高级设置弹窗');
    const val = await cdp.evalJs(`(() => {
      const el = document.getElementById('as-crossfadeMs-num');
      el.value = '${ms}';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return el.value;
    })()`);
    await sleep(150);
    return val;
  };
  const set55 = await setCrossfade(55);
  const stored55 = await cdp.evalJs("JSON.parse(localStorage.getItem('tempokiri.remix.global.v1')).crossfadeMs");
  check('22050-高级设置可见控件调整到55ms', { input: set55, stored: stored55 }, v => v.input === '55' && Number(v.stored) === 55);
  await cdp.click('#asClose');
  await cdp.waitFor("(() => { const el = document.getElementById('asOverlay'); return !el || el.hidden; })()", 5000, '高级设置关闭');

  await cdp.navigate(pathToFileURL(DIST).href);
  await cdp.click('#btnAdvanced');
  await cdp.waitFor("(() => { const el = document.getElementById('asOverlay'); return el && !el.hidden; })()", 5000, '高级设置重开');
  const persisted55 = await cdp.evalJs("document.getElementById('as-crossfadeMs-num').value");
  check('22050-重开后交叉淡化保持55ms', persisted55, v => v === '55');
  await cdp.click('#asClose');
  await cdp.waitFor("(() => { const el = document.getElementById('asOverlay'); return !el || el.hidden; })()", 5000, '高级设置关闭2');

  await cdp.injectFile(wav22);
  await cdp.waitFor(`document.getElementById('statusBar').textContent === ${JSON.stringify(restoreText(path.basename(wav22)))}`, 20000, '22050 恢复');
  await cdp.waitFor("document.querySelectorAll('#seqList .seq-card').length === 2", 8000, '22050 两段恢复');
  const ruler55 = await cdp.evalJs(`(() => {
    const ticks = document.querySelector('.mix-ruler .rail-ticks');
    const seam = ticks.querySelector('.rail-tick.is-seam');
    return {
      ratio: seam ? parseFloat(seam.style.left) / ticks.clientWidth * 100 : null,
      summary: document.querySelector('.mv-summary').textContent,
      info: document.getElementById('seqInfo').textContent,
    };
  })()`);
  const expectSeam55 = (44100 - Math.round(0.055 * 22050)) / (2 * 44100 - Math.round(0.055 * 22050)) * 100;
  check('22050-重开后成片尺按55ms重算', ruler55, v => v.ratio !== null && Math.abs(v.ratio - expectSeam55) <= 0.5 && v.summary.includes('0:03.9'));

  await openExport();
  const inherit55 = await cdp.evalJs(`(() => {
    const nodes = [...document.querySelectorAll('#exportOverlay .exp-inherit-ms')];
    return { ms: nodes.map((n) => n.textContent.trim()), editable: !!document.getElementById('aCrossfade') };
  })()`);
  check('22050-导出只读继承55ms', inherit55, v => !v.editable && v.ms.length === 3 && v.ms.every(ms => ms === '55'));
  await cdp.click('#xCancel');
  await sleep(100);

  const set30 = await setCrossfade(30);
  const stored30 = await cdp.evalJs("JSON.parse(localStorage.getItem('tempokiri.remix.global.v1')).crossfadeMs");
  check('22050-可见控件恢复30ms', { input: set30, stored: stored30 }, v => v.input === '30' && Number(v.stored) === 30);
  await cdp.click('#asClose');
  await cdp.waitFor("(() => { const el = document.getElementById('asOverlay'); return !el || el.hidden; })()", 5000, '高级设置关闭3');
  await checkObservation('CROSSFADE-页面错误', () => cdp.pageErrs());
}

// ---------------- ui：主题/设置/元数据/页脚/窄屏 ----------------
async function stageUi() {
  console.log('\n===== STAGE UI：主题/高级设置/元数据/页脚/窄屏 =====');
  await cdp.navigate(pathToFileURL(DIST).href);
  await cdp.evalJs('localStorage.clear()');
  await cdp.navigate(pathToFileURL(DIST).href);
  await cdp.injectFile(WAV);
  await cdp.waitFor("document.getElementById('statusBar').textContent.indexOf('就绪') !== -1", 20000, '就绪');

  await cdp.click('#btnAdvanced');
  await cdp.waitFor("(() => { const el = document.getElementById('asOverlay'); return el && !el.hidden; })()", 5000, '高级设置弹窗');
  await checkObservation('高级设置-主题默认', () => cdp.evalJs("document.documentElement.dataset.theme"));
  for (const th of ['nebula', 'paper', 'aurora']) {
    await checkObservation('切换主题 ' + th, async () => {
      await cdp.evalJs("document.getElementById('as-theme-sel').value = '" + th + "'; document.getElementById('as-theme-sel').dispatchEvent(new Event('change', {bubbles:true})); true");
      await sleep(400);
      return await cdp.evalJs("JSON.stringify({theme: document.documentElement.dataset.theme, stored: (() => { try { return JSON.parse(localStorage.getItem('tempokiri.remix.global.v1')).theme; } catch (e) { return null; } })()})");
    });
  }

  await checkObservation('高级设置-sensitivity修改', async () => {
    await cdp.evalJs("document.getElementById('as-sensitivity-num').value = '0.7'; document.getElementById('as-sensitivity-num').dispatchEvent(new Event('input', {bubbles:true})); document.getElementById('as-sensitivity-num').dispatchEvent(new Event('change', {bubbles:true})); true");
    await sleep(400);
    return await cdp.evalJs("localStorage.getItem('tempokiri.remix.global.v1')");
  });
  await screenshot('shot_ui_advanced.png');
  await cdp.click('#asClose');
  await cdp.waitFor("(() => { const el = document.getElementById('asOverlay'); return !el || el.hidden; })()", 5000, '高级设置关闭');

  // 元数据
  await cdp.click('#btnMeta');
  await cdp.waitFor("(() => { const el = document.getElementById('metaOverlay'); return el && !el.hidden; })()", 5000, '元数据弹窗');
  await checkObservation('元数据-来源文件', () => cdp.evalJs("document.getElementById('metaFileName').textContent"));
  await screenshot('shot_ui_meta.png');
  await cdp.evalJs("document.getElementById('meta-title').value = 'E2E标题测试'; document.getElementById('meta-title').dispatchEvent(new Event('input', {bubbles:true})); document.getElementById('meta-title').dispatchEvent(new Event('change', {bubbles:true})); true");
  await sleep(300);
  await cdp.click('#metaClose');
  await sleep(500);
  await cdp.click('#btnMeta');
  await cdp.waitFor("(() => { const el = document.getElementById('metaOverlay'); return el && !el.hidden; })()", 5000, '元数据弹窗2');
  await checkObservation('元数据-编辑持久化', () => cdp.evalJs("document.getElementById('meta-title').value"));
  await cdp.click('#metaClose');
  await sleep(400);

  // README 弹窗 + Esc
  await cdp.click('#btnReadme');
  await sleep(500);
  await checkObservation('README弹窗-标题', () => cdp.evalJs("(() => { const el = document.getElementById('readmeOverlay'); return el ? el.querySelector('h2,h3,.modal-title')?.textContent || el.textContent.slice(0, 60) : null; })()"));
  await pressKey('Escape', 'Escape', 27);
  await checkObservation('README-Esc关闭', () => cdp.evalJs("!document.getElementById('readmeOverlay') || document.getElementById('readmeOverlay').hidden"));

  // 固定离线失败响应，仍由真实更新按钮处理与恢复，门禁不访问在线服务。
  await cdp.evalJs("window.__originalFetch = window.fetch; window.fetch = async () => { throw new Error('E2E 离线测试'); }");
  try {
    await cdp.click('#btnCheckUpdate');
    await cdp.waitFor("!document.getElementById('btnCheckUpdate').disabled && !document.getElementById('updateToast').hidden", 5000, '更新失败后恢复');
    await checkObservation('检查更新-离线反馈', () => cdp.evalJs("document.getElementById('updateToast').textContent"));
  } finally {
    await cdp.evalJs('window.fetch = window.__originalFetch; delete window.__originalFetch');
  }

  // 建序列：先设网格（手动 120 BPM 确认制），再双击选第一小节
  await cdp.click('#btnSettings');
  await cdp.waitFor("(() => { const el = document.getElementById('modalOverlay'); return el && !el.hidden; })()", 5000, '设置弹窗');
  await cdp.evalJs("document.querySelector('.seg-bpm').value = '120'; document.querySelector('.seg-bpm').dispatchEvent(new Event('change', {bubbles:true})); document.getElementById('mOffset').value = '0'; document.getElementById('mOffset').dispatchEvent(new Event('change', {bubbles:true})); true");
  await sleep(200);
  await cdp.click('#mOk');
  await cdp.waitFor("document.getElementById('quickBar').hidden === false", 8000, '网格应用');
  const p0 = await waveXYOf(1 / 16);
  await cdp.mouse('dbl', p0.x, p0.y);
  await sleep(300);
  await cdp.click('#btnAddSelection');
  await sleep(300);
  await cdp.click('#btnExport');
  await cdp.waitFor("(() => { const el = document.getElementById('exportOverlay'); return el && !el.hidden; })()", 8000, '导出弹窗');

  // 空文件名校验
  await cdp.evalJs("document.getElementById('aName').value = ''");
  await cdp.click('#xOk');
  await sleep(300);
  await checkObservation('空文件名-校验提示', () => cdp.evalJs("(() => { const s = document.getElementById('xStatus'); return s && !s.hidden ? s.textContent : null; })()"));
  await cdp.evalJs("document.getElementById('xCancel').click()");
  await sleep(300);

  // 窄屏 360px
  await cdp.setViewport(360, 800);
  await sleep(600);
  await checkObservation('窄屏360-横向溢出', () => cdp.evalJs("JSON.stringify({innerW: window.innerWidth, scrollW: document.documentElement.scrollWidth, overflow: document.documentElement.scrollWidth > window.innerWidth})"));
  await screenshot('shot_ui_360.png');
  await cdp.setViewport(1440, 900);

  // Esc 关闭设置弹窗
  await cdp.click('#btnSettings');
  await cdp.waitFor("(() => { const el = document.getElementById('modalOverlay'); return el && !el.hidden; })()", 5000, '设置弹窗');
  await pressKey('Escape', 'Escape', 27);
  await checkObservation('设置弹窗-Esc关闭', () => cdp.evalJs("(() => { const el = document.getElementById('modalOverlay'); return !el || el.hidden; })()"));
  await checkObservation('UI-页面错误', () => cdp.pageErrs());
}

// ---------------- perf：性能测量 ----------------
async function stagePerf() {
  console.log('\n===== STAGE PERF：性能测量 =====');
  await cdp.navigate(pathToFileURL(DIST).href);
  await cdp.evalJs('localStorage.clear()');
  await cdp.navigate(pathToFileURL(DIST).href);

  // 1）已跟踪的小样本视频导入与音轨提取，不代表大素材性能。
  await cdp.evalJs("localStorage.setItem('tempokiri.remix.global.v1', JSON.stringify({videoExtract: 'webcodecs'}))");
  const t0 = Date.now();
  await cdp.injectFile(VID);
  await cdp.waitFor("['就绪','已应用','已恢复','提取失败'].some(k => document.getElementById('statusBar').textContent.indexOf(k) !== -1)", 90000, '样本视频就绪');
  rec('样本视频导入+提取耗时(ms)', Date.now() - t0);
  await checkObservation('样本视频-状态', () => cdp.evalJs("document.getElementById('statusBar').textContent"));
  await checkObservation('样本视频-提示', () => cdp.evalJs("document.getElementById('waveHint').innerText.trim()"));

  // 2）短样本识别必须完成或给出明确的无节拍反馈。
  await cdp.click('#btnSettings');
  await cdp.waitFor("(() => { const el = document.getElementById('modalOverlay'); return el && !el.hidden; })()", 5000, '设置弹窗');
  await cdp.evalJs('window.__t0 = performance.now()');
  await cdp.click('.seg-auto');
  await checkObservation('样本音轨-识别反馈', async () => {
    await cdp.waitFor("document.getElementById('mAutoStatus').textContent.indexOf('识别完成') !== -1 || document.getElementById('mAutoStatus').textContent.indexOf('识别失败') !== -1 || document.getElementById('mAutoStatus').textContent.indexOf('未能识别') !== -1 || document.getElementById('mAutoStatus').textContent.indexOf('未检测到节拍') !== -1", 60000, '识别结束');
    rec('样本音轨-识别耗时(ms)', await cdp.evalJs('Math.round(performance.now() - window.__t0)'));
    return await cdp.evalJs("({status: document.getElementById('mAutoStatus').textContent})");
  });
  // 短样本可以没有足够 onset，但后续播放必须在明确的 120 BPM 网格上验收。
  await cdp.evalJs("document.querySelector('.seg-bpm').value = '120'; document.getElementById('mOffset').value = '0'");
  await cdp.click('#mOk');
  await cdp.waitFor("document.getElementById('quickBar').hidden === false", 8000, '样本网格应用');
  await sleep(500);

  // 3) 波形平移帧率
  await cdp.evalJs("window.__raf = {n: 0, t0: performance.now()}; (function loop() { window.__raf.n++; requestAnimationFrame(loop); })()");
  const c0 = await cdp.center('#wave');
  await cdp.wheel(c0.x, c0.y, -400);
  await cdp.wheel(c0.x, c0.y, -400);
  await cdp.wheel(c0.x, c0.y, -400);
  await sleep(1200);
  rec('波形滚轮平移-fps', await cdp.evalJs("(() => { const d = (performance.now() - window.__raf.t0) / 1000; return JSON.stringify({frames: window.__raf.n, fps: +(window.__raf.n / d).toFixed(1)}); })()"));
  await cdp.wheel(c0.x, c0.y, -400, true);
  await cdp.wheel(c0.x, c0.y, 400, true);
  await sleep(600);
  await checkObservation('Ctrl滚轮缩放-无异常', () => cdp.evalJs("(window.__e2eErr || '') === '' ? 'OK' : (window.__e2eErr || '').slice(0, 120)"));

  // 4) 拼接播放
  const dur = await cdp.evalJs("(document.getElementById('video') || {}).duration || 4");
  const p = await waveXYOf(1 / dur);
  await cdp.mouse('dbl', p.x, p.y);
  await sleep(300);
  await cdp.click('#btnAddSelection');
  await sleep(200);
  await cdp.click('#btnPlaySeq');
  await sleep(1200);
  await cdp.click('#btnStop');
  await checkObservation('拼接播放-无异常', () => cdp.evalJs("(window.__e2eErr || '') === '' ? 'OK' : (window.__e2eErr || '').slice(0, 120)"));

  await checkObservation('PERF-页面错误', () => cdp.pageErrs());
}

// ---------------- autocut：自动剪辑补充场景 ----------------
async function stageAutoCut() {
  console.log('\n===== STAGE AUTOCUT：自动剪辑补充场景 =====');
  // 生成 2s 近静音 WAV（无节拍 → 期望无方案提示）
  const sr = 44100, secs = 2;
  const pcm = new Float32Array(sr * secs);
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.sin(2 * Math.PI * 55 * i / sr) * 0.001;
  const wav = Buffer.alloc(44 + pcm.length * 2);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + pcm.length * 2, 4); wav.write('WAVE', 8);
  wav.write('fmt ', 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sr, 24); wav.writeUInt32LE(sr * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(pcm.length * 2, 40);
  for (let i = 0; i < pcm.length; i++) wav.writeInt16LE(Math.round(pcm[i] * 32767), 44 + i * 2);
  const silent = path.join(OUT, 'no_beat.wav');
  fs.writeFileSync(silent, wav);

  await cdp.navigate(pathToFileURL(DIST).href);
  await cdp.evalJs('localStorage.clear()');
  await cdp.navigate(pathToFileURL(DIST).href);
  await cdp.injectFile(silent);
  await cdp.waitFor("document.getElementById('statusBar').textContent.indexOf('就绪') !== -1", 20000, '就绪');
  await cdp.click('#btnAutoCut');
  await sleep(2500);
  await checkObservation('无方案-反馈(状态栏提示)', () => cdp.evalJs("document.getElementById('statusBar').textContent"));
  await checkObservation('无方案-弹窗打开(1.9.1修复)', () => cdp.evalJs("(() => { const el = document.getElementById('autoCutOverlay'); return el ? !el.hidden : false; })()"));
  await checkObservation('无方案-导入按钮禁用', () => cdp.evalJs("(() => { const el = document.getElementById('acImport'); return el ? el.disabled : 'n/a'; })()"));
  await screenshot('shot_autocut_empty.png');
  await cdp.evalJs("document.getElementById('acCancel')?.click()");
  await sleep(400);

  // 有节拍素材 + 网格：对齐开关重分析
  await cdp.injectFile(WAV);
  await cdp.waitFor("document.getElementById('statusBar').textContent.indexOf('就绪') !== -1", 20000, '就绪2');
  await cdp.click('#btnSettings');
  await cdp.waitFor("(() => { const el = document.getElementById('modalOverlay'); return el && !el.hidden; })()", 5000, '设置弹窗');
  await cdp.click('.seg-auto');
  await cdp.waitFor("document.getElementById('mAutoStatus').textContent.indexOf('识别完成') !== -1", 30000, '识别');
  await cdp.click('#mOk');
  await cdp.waitFor("document.getElementById('quickBar').hidden === false", 8000, '网格');
  await cdp.click('#btnAutoCut');
  await cdp.waitFor("(() => { const el = document.getElementById('autoCutOverlay'); return el && !el.hidden && document.querySelectorAll('#acSegsBody tr:not(.ac-cand-row)').length > 0; })()", 15000, '方案弹窗');
  await checkObservation('有网格-方案摘要', () => cdp.evalJs("document.getElementById('acSummary').textContent"));
  await checkObservation('有网格-对齐开关可见', () => cdp.evalJs("!!document.getElementById('acAlignWrap') && !document.getElementById('acAlignWrap').hidden"));
  await checkObservation('有网格-剪切点依据', () => cdp.evalJs("JSON.stringify([...document.querySelectorAll('#acCutsBody tr')].slice(0, 5).map(tr => tr.innerText.replace(/\\s+/g, ' ').slice(0, 80)))"));
  await cdp.evalJs(`(() => {
    const service = MC.analysisTasks;
    window.__e2eAutoCut = { original: service.submit, calls: [], row: document.querySelector('#acSegsBody tr') };
    service.submit = function (req) {
      const task = window.__e2eAutoCut.original.call(this, req);
      if (req && req.kind === 'autocut') {
        task.promise.then((res) => {
          const plan = res && res.value;
          if (!plan || !plan.segments) return;
          setTimeout(() => {
            window.__e2eAutoCut.calls.push({
              grid: !!(req.payload && req.payload.opts && req.payload.opts.grid),
              segments: plan.segments.length,
              cuts: plan.cuts.length,
            });
          }, 0);
        });
      }
      return task;
    };
  })()`);
  try {
    await cdp.evalJs("document.getElementById('acAlign').click()");
    await checkObservation('关闭对齐-重分析', async () => {
      await cdp.waitFor('window.__e2eAutoCut.calls.length > 0', 5000, '关闭对齐触发实际重分析');
      return await cdp.evalJs("({segs: document.querySelectorAll('#acSegsBody tr:not(.ac-cand-row)').length, cuts: document.querySelectorAll('#acCutsBody tr').length, summary: document.getElementById('acSummary').textContent, aligned: document.getElementById('acAlign').checked, calls: window.__e2eAutoCut.calls, replaced: !window.__e2eAutoCut.row.isConnected})");
    });
  } finally {
    await cdp.evalJs('MC.analysisTasks.submit = window.__e2eAutoCut.original; delete window.__e2eAutoCut');
  }
  await screenshot('shot_autocut_align_off.png');
  await cdp.evalJs("document.getElementById('acCancel').click()");
  await sleep(400);
  await checkObservation('AUTOCUT-页面错误', () => cdp.pageErrs());
}

// ---------------- main ----------------
async function injectionStage(assertionFailure, pageError) {
  await cdp.navigate(pathToFileURL(DIST).href);
  await cdp.evalJs('localStorage.clear()');
  await cdp.navigate(pathToFileURL(DIST).href);
  if (assertionFailure) {
    await cdp.evalJs("document.getElementById('btnExport').disabled = false");
    await checkObservation('空状态-按钮禁用', () => cdp.evalJs("({settings: document.getElementById('btnSettings').disabled, autoCut: document.getElementById('btnAutoCut').disabled, export: document.getElementById('btnExport').disabled, play: document.getElementById('btnPlay').disabled})"));
  }
  if (pageError) {
    await cdp.evalJs("setTimeout(() => { throw new Error('E2E 注入页面异常'); }, 0)");
    await cdp.waitFor("String(window.__e2eErr).includes('E2E 注入页面异常')", 5000, '注入页面异常被监听');
  }
}

async function main() {
  try {
    const args = process.argv.slice(2);
    const assertionFailure = args.includes('--inject-assertion-failure');
    const pageError = args.includes('--inject-page-error');
    const stages = { core: stageCore, video: stageVideo, crossfade: stageCrossfade, ui: stageUi, perf: stagePerf, autocut: stageAutoCut };
    const requested = args.filter(a => !a.startsWith('--'));
    const selectedStages = requested.length === 0 || requested.includes('all') ? Object.keys(stages) : [...new Set(requested)];
    for (const arg of args) {
      if (!Object.hasOwn(stages, arg) && !['all', '--inject-assertion-failure', '--inject-page-error'].includes(arg)) throw new Error('未知参数：' + arg);
    }
    cdp = await Cdp.connect();
    if (assertionFailure || pageError) {
      await injectionStage(assertionFailure, pageError);
    } else {
      await cdp.prepareDownloads(OUT);
      for (const name of selectedStages) {
        try { await stages[name](); }
        catch (e) { record('STAGE_' + name, 'FAIL', e.stack || e.message); }
      }
    }
  } catch (e) {
    record('E2E-运行异常', 'FAIL', e.stack || e.message);
  } finally {
    if (cdp) {
      try { await checkObservation('E2E-页面错误汇总', () => cdp.pageErrs()); }
      finally {
        try { await cdp.close(); }
        catch (e) { record('E2E-释放连接', 'FAIL', e.message); }
      }
    }
    const counts = { PASS: 0, FAIL: 0, REC: 0, UNSUPPORTED: 0 };
    for (const result of Object.values(RESULTS)) counts[result.status]++;
    console.log('\n===== 汇总 =====');
    console.log(Object.entries(counts).map(([status, n]) => status + ': ' + n).join(' / '));
    fs.writeFileSync(path.join(OUT, 'e2e_results.json'), JSON.stringify({ counts, results: RESULTS }, null, 2));
    process.exitCode = counts.FAIL > 0 ? 1 : 0;
  }
}

main().catch(e => { console.error('E2E ERROR:', e.message); process.exitCode = 1; });
