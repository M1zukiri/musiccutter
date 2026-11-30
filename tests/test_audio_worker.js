/**
 * test_audio_worker.js — 音频导出 Worker 单元测试（阶段 3b）。
 *
 * 覆盖：Worker 与同步回退逐字节一致、编号错配/过期回复/超时/取消、初始化失败按同一
 * 快照回退一次、重复清理幂等、参数快照冻结、输入 PCM 不被改写、renderMix 契约保留。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const AW = require('../src/audioWorker.js');
const TS = require('../src/taskService.js');
const exp = require('../src/export.js');
const analysis = require('../src/analysis.js');
const loudness = require('../src/loudness.js');
const metadata = require('../src/metadata.js');
const zip = require('../src/zip.js');

const SR = 22050;

function tone(seconds) {
  const n = Math.round(SR * (seconds || 0.4));
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = 0.3 * Math.sin((2 * Math.PI * 220 * i) / SR) + 0.1 * (i / n);
  return out;
}

const PARTS = [
  { start: 0, end: Math.floor(SR * 0.2), fadeIn: 0, fadeOut: 0 },
  { start: Math.floor(SR * 0.2), end: Math.floor(SR * 0.4), fadeIn: 0, fadeOut: 0 },
];

function baseOpts(extra) {
  return Object.assign({
    format: 'wav',
    sampleRate: 'src',
    bitDepth: 16,
    lufsTarget: null,
    normalize: false,
    peakDb: -1,
    fadeInMs: 0,
    fadeOutMs: 0,
    mp3Bitrate: 128,
    fileName: 'mix',
    baseName: 'mix',
    meta: {},
  }, extra || {});
}

function singlePayload(extra) {
  const pcm = tone();
  return Object.assign({
    mode: 'single',
    pcm,
    sampleRate: SR,
    parts: PARTS,
    crossfadeSamples: 0,
    opts: baseOpts(),
  }, extra || {});
}

function bytesOf(buf) {
  return Buffer.from(new Uint8Array(buf));
}

/** 手写的单条导出组合（与被测管线使用同一批纯函数）。 */
function manualSingle(payload) {
  const o = payload.opts;
  const sr = o.sampleRate === 'src' ? payload.sampleRate : parseInt(o.sampleRate, 10);
  let mix = exp.renderMix(payload.pcm, payload.parts, payload.crossfadeSamples);
  if (sr !== payload.sampleRate) mix = analysis.resample(mix, payload.sampleRate, sr);
  if (o.lufsTarget) mix = loudness.normalizeToLufs(mix, sr, o.lufsTarget).samples;
  else if (o.normalize) mix = exp.peakNormalize(mix, o.peakDb);
  if (o.fadeInMs > 0 || o.fadeOutMs > 0) mix = exp.applyEdgeFades(mix, sr, o.fadeInMs, o.fadeOutMs);
  const buf = o.format === 'wav'
    ? metadata.attachToWav(exp.encodeWav(mix, sr, o.bitDepth), o.meta)
    : metadata.attachToMp3(exp.encodeMp3(mix, sr, o.mp3Bitrate), o.meta);
  return { buffer: buf, sampleRate: sr };
}

function makeFake() {
  const fake = {
    posted: [],
    terminated: 0,
    released: 0,
    onmessage: null,
    onerror: null,
    postMessage(msg) { fake.posted.push(msg); },
    terminate() { fake.terminated++; },
    ready() { fake.onmessage({ data: { type: 'ready' } }); },
    done(id, value) { fake.onmessage({ data: { type: 'done', id, value } }); },
    fail(id, message) { fake.onmessage({ data: { type: 'error', id, error: { message } } }); },
  };
  return fake;
}

function makeService(extra) {
  const fake = makeFake();
  const fallbackCalls = [];
  const service = TS.createService(Object.assign({
    createWorker: () => ({ worker: fake, release: () => { fake.released++; } }),
    runFallback: (kind, payload, snapshot) => {
      fallbackCalls.push({ kind, payload, snapshot });
      return { fromFallback: true, kind };
    },
    timeoutMs: 400,
  }, extra || {}));
  return { service, fake, fallbackCalls };
}

test('Worker 管线与手写组合逐字节一致（WAV 重采样 + 峰值归一化 + 淡入淡出）', () => {
  const payload = singlePayload({ opts: baseOpts({ format: 'wav', sampleRate: '44100', normalize: true, fadeInMs: 10, fadeOutMs: 15 }) });
  const got = AW.runExport(payload);
  const want = manualSingle(payload);
  assert.equal(got.sampleRate, 44100);
  assert.deepEqual(bytesOf(got.buffer), bytesOf(want.buffer));
});

test('Worker 管线与手写组合逐字节一致（MP3 + LUFS + 元数据）', () => {
  const meta = { title: '测试标题', artist: '测试艺术家' };
  const payload = singlePayload({ opts: baseOpts({ format: 'mp3', lufsTarget: -16, fadeInMs: 5, meta }) });
  const got = AW.runExport(payload);
  const want = manualSingle(payload);
  assert.deepEqual(bytesOf(got.buffer), bytesOf(want.buffer));
});

test('分段导出：逐段编码后打包 ZIP，与手写组合逐字节一致', () => {
  const pcm = tone();
  const items = [[PARTS[0]], [PARTS[1]]];
  const opts = baseOpts({ format: 'mp3', sampleRate: '44100', normalize: true, baseName: '分段内容' });
  const got = AW.runExport({ mode: 'split', pcm, sampleRate: SR, items, opts });
  assert.equal(got.count, 2);
  assert.equal(got.baseName, '分段内容');
  const files = items.map((parts, i) => {
    let seg = exp.renderMix(pcm, parts, 0);
    seg = analysis.resample(seg, SR, 44100);
    seg = exp.peakNormalize(seg, -1);
    const num = String(i + 1).padStart(2, '0');
    return { name: '分段内容_' + num + '.mp3', data: new Uint8Array(metadata.attachToMp3(exp.encodeMp3(seg, 44100, 128), opts.meta)) };
  });
  assert.deepEqual(Buffer.from(got.zip), Buffer.from(zip.createZip(files)));
});

test('Majdata 导出：补静音 + 44100 重采样 + MP3，与手写组合逐字节一致', () => {
  const payload = {
    mode: 'maj',
    pcm: tone(),
    sampleRate: SR,
    parts: PARTS,
    crossfadeSamples: 0,
    padDur: 0.15,
    wantMix: true,
    opts: baseOpts({ format: 'mp3', lufsTarget: -14, fadeInMs: 5 }),
  };
  const got = AW.runExport(payload);
  let mix = exp.renderMix(payload.pcm, PARTS, 0);
  const padded = exp.padSilenceStart(mix, 0.15, SR);
  let tMix = analysis.resample(padded, SR, 44100);
  tMix = loudness.normalizeToLufs(tMix, 44100, -14).samples;
  tMix = exp.applyEdgeFades(tMix, 44100, 5, 0);
  assert.deepEqual(bytesOf(got.buffer), bytesOf(metadata.attachToMp3(exp.encodeMp3(tMix, 44100, 128), {})));
  assert.equal(got.fileName, 'track.mp3');
  assert.equal(got.channelCount, 1);
  assert.deepEqual(Array.from(got.mix[0]), Array.from(mix), 'wantMix 回传未补静音的原始混音（供视频编码）');
});

test('renderMix 调用方契约保留：非整数交叉长度抛 RangeError("offset is out of bounds")', () => {
  const payload = singlePayload({ crossfadeSamples: 0.5 });
  assert.throws(() => AW.runExport(payload), (e) => e instanceof RangeError && e.message === 'offset is out of bounds');
});

test('未知模式/未知任务类型报错，不静默吞掉', () => {
  assert.throws(() => AW.runExport(singlePayload({ mode: 'nope' })), /未知导出模式/);
  const posted = [];
  const scope = { postMessage: (m) => posted.push(m) };
  AW.install(scope);
  scope.onmessage({ data: { type: 'run', id: 3, kind: 'bpm', payload: { pcm: tone() } } });
  assert.equal(posted[1].type, 'error');
  assert.match(posted[1].error.message, /未知导出任务类型/);
});

test('Worker 侧安装：ready → run → done，done 带可 transfer 的产物', () => {
  const posted = [];
  const scope = { postMessage: (m) => posted.push(m) };
  AW.install(scope);
  assert.deepEqual(posted[0], { type: 'ready' });
  scope.onmessage({ data: { type: 'run', id: 7, kind: 'export', payload: singlePayload() } });
  const done = posted[1];
  assert.equal(done.type, 'done');
  assert.equal(done.id, 7);
  assert.ok(done.value.buffer instanceof ArrayBuffer);
  assert.ok(bytesOf(done.value.buffer).length > 44, 'WAV 头之后应有样本数据');
});

test('编号错配：与在途任务编号不符的回复被丢弃', async () => {
  const { service, fake } = makeService();
  const handle = service.submit({ kind: 'export', payload: singlePayload(), snapshot: { mode: 'single' } });
  fake.ready();
  fake.done(handle.id + 1, { bmp: true });
  assert.equal(handle.state, 'running');
  fake.done(handle.id, { buffer: 'ok' });
  const res = await handle.promise;
  assert.equal(res.status, 'done');
  assert.equal(res.value.buffer, 'ok');
  service.dispose();
});

test('过期回复：取消后的迟到 done 不二次解析，在途任务终止 Worker', async () => {
  const { service, fake } = makeService();
  const handle = service.submit({ kind: 'export', payload: singlePayload(), snapshot: {} });
  fake.ready();
  service.cancel(handle.id, 'cancelled', 'user');
  const res = await handle.promise;
  assert.equal(res.status, 'cancelled');
  let settled = 0;
  handle.promise.then(() => { settled++; });
  fake.done(handle.id, { buffer: 'late' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(settled, 1);
  assert.equal(fake.terminated, 1);
  service.dispose();
});

test('超时：不回复走失败路径并终止 Worker，不回退', async () => {
  const { service, fake, fallbackCalls } = makeService({ timeoutMs: 60 });
  const handle = service.submit({ kind: 'export', payload: singlePayload(), snapshot: {} });
  fake.ready();
  const res = await handle.promise;
  assert.equal(res.status, 'failed');
  assert.equal(res.error.timeout, true);
  assert.equal(fallbackCalls.length, 0, '超时是业务失败，不得回退');
  assert.equal(fake.terminated, 1);
  service.dispose();
});

test('构造失败：按同一快照同步回退一次，产物与直接调用逐字节一致', async () => {
  const payload = singlePayload({ opts: baseOpts({ sampleRate: '44100', normalize: true, fadeInMs: 10 }) });
  const direct = AW.runExport(payload);
  let attempts = 0;
  const service = TS.createService({
    createWorker: () => { attempts++; throw new Error('Worker 构造失败'); },
    runFallback: (kind, p) => { assert.equal(kind, 'export'); return AW.runExport(p); },
    timeoutMs: 1000,
  });
  const first = service.submit({ kind: 'export', payload, snapshot: { mode: 'single' } });
  const res1 = await first.promise;
  assert.equal(res1.status, 'done');
  assert.equal(res1.fallback, true);
  assert.deepEqual(bytesOf(res1.value.buffer), bytesOf(direct.buffer));
  const res2 = await service.submit({ kind: 'export', payload, snapshot: { mode: 'single' } }).promise;
  assert.equal(res2.fallback, true);
  assert.equal(attempts, 1, '基础设施判死前只尝试一次构造');
  assert.equal(service.stats().fallbacks, 2);
  service.dispose();
});

test('参数快照：提交时冻结，回调里改调用方对象不污染已提交任务', async () => {
  const snapshot = { format: 'wav', nested: { fadeInMs: 0 } };
  let captured = null;
  const service = TS.createService({
    // 构造 Worker 的瞬间篡改调用方快照：没有冻结就会漏进回退实现
    createWorker: () => { snapshot.format = 'mp3'; snapshot.nested.fadeInMs = 9999; throw new Error('boom'); },
    runFallback: (kind, payload, snap) => { captured = snap; return 'ok'; },
  });
  const res = await service.submit({ kind: 'export', payload: { mode: 'single' }, snapshot }).promise;
  assert.equal(res.status, 'done');
  assert.equal(captured.format, 'wav');
  assert.equal(captured.nested.fadeInMs, 0);
  assert.ok(Object.isFrozen(captured));
  assert.ok(Object.isFrozen(captured.nested));
  service.dispose();
});

test('输入不可变：runExport 不改写调用方 PCM/parts，也不 detach', () => {
  const payload = singlePayload({ opts: baseOpts({ format: 'mp3' }) });
  const before = Float32Array.from(payload.pcm);
  const partsJson = JSON.stringify(PARTS);
  AW.runExport(payload);
  assert.equal(payload.pcm.length, before.length);
  assert.deepEqual(Array.from(payload.pcm), Array.from(before));
  assert.equal(JSON.stringify(PARTS), partsJson);
});

test('切文件：代次变使在途导出过期；已过期代次提交不入队', async () => {
  const { service, fake } = makeService({ generation: 1 });
  const handle = service.submit({ kind: 'export', payload: singlePayload(), snapshot: {} });
  fake.ready();
  service.setGeneration(2);
  const res = await handle.promise;
  assert.equal(res.status, 'stale');
  const late = service.submit({ kind: 'export', payload: singlePayload(), snapshot: {}, generation: 1 });
  const lateRes = await late.promise;
  assert.equal(lateRes.status, 'stale');
  service.dispose();
});

test('重复清理：dispose/cancelAll 重复调用不抛，Worker 只终止一次', () => {
  const { service, fake } = makeService();
  const handle = service.submit({ kind: 'export', payload: singlePayload(), snapshot: {} });
  fake.ready();
  service.cancelAll('manual');
  service.cancelAll('manual');
  service.dispose();
  service.dispose();
  assert.doesNotThrow(() => service.cancel(handle.id, 'cancelled', 'again'));
  assert.equal(fake.terminated, 1);
});

test('立体声导出：逐声道渲染与增益后 WAV 头为 2 声道且不静默降混', () => {
  const n = Math.floor(SR * 0.2);
  const L = new Float32Array(n);
  const R = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    L[i] = i < 100 ? 0.5 : 0;
    R[i] = i >= 100 && i < 200 ? -0.5 : 0;
  }
  const tracks = [
    { id: 'L', channels: [L, new Float32Array(n)], gainDb: 0 },
    { id: 'R', channels: [new Float32Array(n), R], gainDb: -6 },
  ];
  const parts = [{ start: 0, end: n, fadeIn: 0, fadeOut: 0 }];
  const got = AW.runExport({
    mode: 'single',
    tracks,
    sampleRate: SR,
    parts,
    crossfadeSamples: 0,
    opts: baseOpts({ format: 'wav' }),
  });
  const view = new DataView(got.buffer);
  assert.equal(got.channelCount, 2);
  assert.equal(view.getUint16(22, true), 2, 'WAV 声道数 = 2');
  assert.equal(view.getUint16(32, true), 4, '块对齐 = 4');
  // 左轨道脉冲只在左声道，右轨道（-6 dB）只在右声道
  const g = Math.pow(10, -6 / 20);
  assert.equal(view.getInt16(44, true), Math.round(0.5 * 0x7fff));
  assert.equal(view.getInt16(46, true), 0, '第 0 帧右声道应为零');
  assert.equal(view.getInt16(44 + 100 * 4, true), 0, '左脉冲结束后左声道为零');
  assert.equal(view.getInt16(46 + 100 * 4, true), Math.round(-0.5 * g * 0x8000));
});

test('video 模式回传逐声道混音数组，并带可 transfer 的各声道 buffer', () => {
  const posted = [];
  const scope = { postMessage: (m) => posted.push(m) };
  AW.install(scope);
  const n = 64;
  scope.onmessage({
    data: {
      type: 'run',
      id: 9,
      kind: 'export',
      payload: {
        mode: 'video',
        tracks: [
          { channels: [new Float32Array(n).fill(0.1), new Float32Array(n)] },
          { channels: [new Float32Array(n), new Float32Array(n).fill(-0.1)] },
        ],
        sampleRate: SR,
        parts: [{ start: 0, end: n }],
        crossfadeSamples: 0,
        opts: baseOpts({ format: 'wav' }),
      },
    },
  });
  const done = posted[1];
  assert.equal(done.value.channelCount, 2);
  assert.equal(done.value.mix.length, 2);
  assert.equal(done.value.mix[0].length, n);
});
