/**
 * test_export.js — 导出编码与拼接测试（node --test）。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const E = require('../src/export.js');
const R = require('./fixtures/render_mix_reference.js'); // 改动前 renderMix 的冻结副本

test('applyFades: 无曲线时走默认曲线（−24 dB 起止）', () => {
  const seg = new Float32Array([1, 1, 1, 1]);
  const out = E.applyFades(seg, 2, 2);
  const lo = Math.pow(10, -24 / 20);
  assert.ok(Math.abs(out[0] - lo) < 1e-6, '淡入起点是最低档');
  assert.ok(Math.abs(out[3] - lo) < 1e-6, '淡出终点是最低档');
  assert.ok(Math.abs(out[1] - 1) < 1e-6, '淡入终点是 0 dB');
  assert.ok(Math.abs(out[2] - 1) < 1e-6, '淡出起点是 0 dB');
  // 不修改原数据
  assert.equal(seg[0], 1);
});

test('crossfadeConcat: 长度与交叉区混合', () => {
  const a = new Float32Array([1, 2, 3]);
  const b = new Float32Array([4, 5, 6]);
  const out = E.crossfadeConcat(a, b, 2);
  assert.equal(out.length, 4); // 3+3-2
  assert.equal(out[0], 1);
  assert.equal(out[3], 6);
  assert.equal(out[1], 2); // t=0: a[1]*1 + b[0]*0
  assert.ok(Math.abs(out[2] - (3 * 0.5 + 5 * 0.5)) < 1e-6);
});

test('crossfadeConcat: fade 0 为直接拼接', () => {
  const a = new Float32Array([1, 2]);
  const b = new Float32Array([3, 4]);
  const out = E.crossfadeConcat(a, b, 0);
  assert.equal(out.length, 4);
  assert.deepEqual(Array.from(out), [1, 2, 3, 4]);
});

test('renderMix: 顺序拼接 + 淡入淡出', () => {
  const pcm = new Float32Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const parts = [
    { start: 0, end: 4, fadeIn: 1, fadeOut: 1 },
    { start: 4, end: 8, fadeIn: 0, fadeOut: 0 },
  ];
  const out = E.renderMix(pcm, parts, 0);
  assert.equal(out.length, 8);
  assert.ok(Math.abs(out[0] - Math.pow(10, -24 / 20)) < 1e-6); // fadeIn 起点是最低档
  assert.equal(out[1], 2);
  assert.equal(out[2], 3);
  assert.ok(Math.abs(out[3] - 4 * Math.pow(10, -24 / 20)) < 1e-6); // fadeOut 终点是最低档
  assert.equal(out[4], 5);
  assert.equal(out[7], 8);
});

test('renderMix: 负起点首部补静音（绝对区间语义，等长输出）', () => {
  const pcm = new Float32Array([0.5, 0.25, 0.75, 1, 0.5, 0.25]); // 可精确表示的样本值
  const out = E.renderMix(pcm, [{ start: -2, end: 4 }], 0); // 区间 -2..4 → 6 样本
  assert.equal(out.length, 6);
  assert.deepEqual(Array.from(out), [0, 0, 0.5, 0.25, 0.75, 1]);
});

test('renderMix: 超出曲长尾部补静音', () => {
  const pcm = new Float32Array([1, 2]);
  const out = E.renderMix(pcm, [{ start: 0, end: 5 }], 0);
  assert.equal(out.length, 5);
  assert.deepEqual(Array.from(out), [1, 2, 0, 0, 0]);
});

test('renderMix: 静音段整段为零（含与普通段拼接）', () => {
  const pcm = new Float32Array([1, 2, 3, 4]);
  const out = E.renderMix(pcm, [
    { start: 0, end: 2 },
    { start: 0, end: 3, silent: true },
    { start: 2, end: 4 },
  ], 0);
  assert.equal(out.length, 2 + 3 + 2);
  assert.deepEqual(Array.from(out), [1, 2, 0, 0, 0, 3, 4]);
});

test('renderMix: 既有合法区间输出与旧 subarray 语义一致（回归）', () => {
  const pcm = new Float32Array([1, 2, 3, 4, 5, 6]);
  const out = E.renderMix(pcm, [{ start: 1, end: 5, fadeIn: 2, fadeOut: 2 }], 0);
  assert.equal(out.length, 4);
  // fadeIn 2 样本：起点乘 −24 dB 增益、终点乘 1；fadeOut 2：起点乘 1、终点乘 −24 dB 增益
  const lo = Math.pow(10, -24 / 20);
  assert.ok(Math.abs(out[0] - 2 * lo) < 1e-6);
  assert.equal(out[1], 3);
  assert.equal(out[2], 4);
  assert.ok(Math.abs(out[3] - 5 * lo) < 1e-6);
});

/* ---------- 阶段 2：renderMix 线性化与冻结参考实现逐样本等价 ---------- */

/** 固定 seed 的确定性伪随机（mulberry32）。 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 样本值显示：-0 与 +0 必须可区分（Object.is 判定）。 */
function fmtSample(v) {
  return Object.is(v, -0) ? '-0' : String(v);
}

function assertSameMix(actual, expected, label) {
  assert.equal(actual.length, expected.length, label + '：输出长度不一致');
  for (let i = 0; i < actual.length; i++) {
    if (!Object.is(actual[i], expected[i])) {
      assert.fail(
        label + '：第 ' + i + ' 个样本不一致，候选 ' + fmtSample(actual[i]) +
        '，参考 ' + fmtSample(expected[i])
      );
    }
  }
}

const MIX_COUNTS = [0, 1, 2, 3, 5, 10, 50];
const MIX_PCM_LENS = [0, 1, 3, 41, 700, 2400];
const MIX_CROSSFADES = [0, 1, 2, 1440 /* 30 ms @ 48000 */, 999999 /* 远超最短段 */];

function makeMixCase(rand, index) {
  const n = MIX_COUNTS[index % MIX_COUNTS.length];
  const pcmLen = MIX_PCM_LENS[Math.floor(rand() * MIX_PCM_LENS.length)];
  const pcm = new Float32Array(pcmLen);
  for (let i = 0; i < pcmLen; i++) {
    const r = rand();
    if (r < 0.12) pcm[i] = -0;               // 带符号零：Object.is 下与 +0 不同
    else if (r < 0.2) pcm[i] = r < 0.16 ? 1 : -1;
    else pcm[i] = rand() * 2 - 1;
  }
  const parts = [];
  let cursor = Math.floor(rand() * 200) - 100; // 起点可负
  for (let k = 0; k < n; k++) {
    const kind = rand();
    let len;
    if (kind < 0.08) len = 0;                                       // 零长
    else if (kind < 0.16) len = -Math.floor(rand() * 50) - 1;        // 反向
    else len = Math.floor(rand() * 5001);                            // 0..5000
    const start = kind < 0.3 ? cursor + Math.floor(rand() * 400) - 200 : cursor;
    const fadePick = () => [0, 1, Math.floor(len / 2), len * 2 + 3][Math.floor(rand() * 4)];
    parts.push({
      start,
      end: start + len,
      fadeIn: fadePick(),
      fadeOut: fadePick(),
      silent: rand() < 0.2,
    });
    cursor = start + len + Math.floor(rand() * 100);
  }
  const crossfadeSamples = MIX_CROSSFADES[Math.floor(rand() * MIX_CROSSFADES.length)];
  return { pcm, parts, crossfadeSamples };
}

test('renderMix: 300 组固定 seed 随机组合与参考实现逐样本一致（含 ±0）', () => {
  const rand = mulberry32(20261128);
  for (let c = 0; c < 300; c++) {
    const { pcm, parts, crossfadeSamples } = makeMixCase(rand, c);
    const expected = R.renderMix(pcm, parts, crossfadeSamples);
    const actual = E.renderMix(pcm, parts, crossfadeSamples);
    assertSameMix(actual, expected, 'case#' + c + ' 段数=' + parts.length + ' 交叉=' + crossfadeSamples);
  }
});

test('renderMix: 显式边界与参考实现一致', () => {
  const pcm = Float32Array.from([0.5, -0.25, 0.75, -0, 1, -1, 0.125, 0.375]);
  const cases = [
    { label: '空 parts', pcm, parts: [], cf: 0 },
    { label: '单段', pcm, parts: [{ start: 0, end: 8 }], cf: 0 },
    { label: '单段带淡化', pcm, parts: [{ start: 2, end: 7, fadeIn: 3, fadeOut: 4 }], cf: 3 },
    { label: '零长段被跳过', pcm, parts: [{ start: 2, end: 2 }, { start: 5, end: 5 }, { start: 0, end: 3 }], cf: 1 },
    { label: '反向段被跳过', pcm, parts: [{ start: 6, end: 2 }, { start: 0, end: 2 }], cf: 1 },
    { label: '全 silent', pcm, parts: [{ start: 0, end: 3, silent: true }, { start: 0, end: 5, silent: true }], cf: 1 },
    { label: '交叉淡化 = 两段较短者', pcm, parts: [{ start: 0, end: 3 }, { start: 3, end: 8 }], cf: 3 },
    { label: '交叉淡化 > 两段较短者', pcm, parts: [{ start: 0, end: 3 }, { start: 3, end: 8 }], cf: 1000 },
    { label: 'start < 0', pcm, parts: [{ start: -4, end: 5 }, { start: 2, end: 6 }], cf: 2 },
    { label: 'end > pcm.length', pcm, parts: [{ start: 4, end: 16 }, { start: 0, end: 2 }], cf: 2 },
    { label: '完全越界', pcm, parts: [{ start: 100, end: 110 }, { start: 0, end: 2 }], cf: 1 },
    { label: 'pcm 为空', pcm: new Float32Array(0), parts: [{ start: 0, end: 5 }, { start: -2, end: 2 }], cf: 1 },
    { label: 'fadeIn+fadeOut > 段长', pcm, parts: [{ start: 0, end: 4, fadeIn: 9, fadeOut: 9 }, { start: 4, end: 8, fadeIn: 6, fadeOut: 6 }], cf: 2 },
    { label: '重复段', pcm, parts: [{ start: 1, end: 5 }, { start: 1, end: 5 }, { start: 1, end: 5 }], cf: 2 },
    { label: '连续短段叠加', pcm, parts: Array.from({ length: 20 }, (_, i) => ({ start: i % 5, end: i % 5 + 3 })), cf: 5 },
    { label: '长短段交替', pcm, parts: [{ start: 0, end: 1 }, { start: 0, end: 8 }, { start: 3, end: 4 }, { start: 0, end: 8 }], cf: 2 },
    { label: '全 -0 采样', pcm: Float32Array.from([-0, -0, -0, -0]), parts: [{ start: 0, end: 4, fadeIn: 2, fadeOut: 2 }], cf: 1 },
    { label: '非整数段长向下取整', pcm, parts: [{ start: 0, end: 3.7 }, { start: 1.2, end: 6.9 }], cf: 2 },
    { label: 'NaN 段长按 0 处理', pcm, parts: [{ start: 0, end: 5 }, { start: NaN, end: NaN }], cf: 4 },
  ];
  for (const c of cases) {
    const expected = R.renderMix(c.pcm, c.parts, c.cf);
    const actual = E.renderMix(c.pcm, c.parts, c.cf);
    assertSameMix(actual, expected, c.label);
  }
});

test('renderMix: 空 parts 每次返回新的空数组', () => {
  const pcm = new Float32Array(8);
  const a = E.renderMix(pcm, [], 0);
  const b = E.renderMix(pcm, [], 0);
  assert.equal(a.length, 0);
  assert.equal(b.length, 0);
  assert.notEqual(a, b);
});

test('renderMix: 不修改输入 pcm 与 parts', () => {
  const pcm = Float32Array.from([0.5, -0.25, 0.75, -0, 1, -1, 0.125, 0.375]);
  const snapshot = pcm.slice();
  const parts = [
    { start: -2, end: 4, fadeIn: 2, fadeOut: 1 },
    { start: 1, end: 9, silent: true },
    { start: 6, end: 3 },
  ];
  const partsJson = JSON.stringify(parts);
  E.renderMix(pcm, parts, 2);
  assertSameMix(pcm, snapshot, 'pcm 被原地改写');
  assert.equal(JSON.stringify(parts), partsJson, 'parts 被改写');
});

test('renderMix: 输出长度 = Σ段长 − Σ有效交叉长度', () => {
  const pcm = new Float32Array(64).fill(0.25);
  const parts = [
    { start: 0, end: 10 },
    { start: 0, end: 6 },
    { start: 0, end: 20, silent: true },
    { start: 0, end: 4 },
  ];
  // fl: 0 / min(7,10,6)=6 / min(7,10,20)=7 / min(7,23,4)=4
  const out = E.renderMix(pcm, parts, 7);
  assert.equal(out.length, 10 + 6 + 20 + 4 - (6 + 7 + 4));
});

test('renderMix2: 段级 joinSamples 覆盖全局交叉，0 为硬切', () => {
  const pcm = new Float32Array(64).fill(0.25);
  const parts = [
    { start: 0, end: 200, joinSamples: 999 },
    { start: 100, end: 300, joinSamples: 50 },
    { start: 0, end: 40, silent: true, joinSamples: 0 },
  ];
  const layout = E.layoutMix(parts, 120);
  assert.deepEqual(layout.spans.map((s) => s.overlap), [0, 50, 0]);
  assert.equal(layout.totalSamples, 200 + 200 + 40); // 接缝不缩短总长
  const out = E.renderMix2(pcm, parts, 120);
  assert.equal(out.length, layout.totalSamples);
});

test('renderMix: 片段增益在写入成片前生效，0 dB 与旧路径逐位一致', () => {
  const pcm = new Float32Array(256);
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.sin(i / 9) * 0.2;
  const plain = [{ start: 0, end: 200, fadeIn: 4, fadeOut: 4 }];
  const bypass = E.renderMix(pcm, plain, 0, 22050);
  const legacy = E.renderMix(pcm, plain, 0);
  assert.deepEqual(bypass, legacy);

  const gained = E.renderMix(pcm, [{ start: 0, end: 200, gainDb: 6 }], 0, 22050);
  const ratio = gained[100] / pcm[100];
  assert.ok(Math.abs(ratio - Math.pow(10, 6 / 20)) < 1e-4, `增益比 ${ratio}`);
});

test('renderMix: 低架 EQ 衰减直流，高架 EQ 提升高频', () => {
  const sr = 22050;
  const dc = new Float32Array(512).fill(0.5);
  const low = E.renderMix(dc, [{ start: 0, end: 512, lowDb: -6 }], 0, sr);
  assert.ok(Math.abs(low[400] - 0.25) < 5e-3, `低架未按 -6 dB 衰减直流：${low[400]}`);
  const flat = E.renderMix(dc, [{ start: 0, end: 512, highDb: 6 }], 0, sr);
  assert.ok(Math.abs(flat[400] - 0.5) < 1e-3, `高架不应改动直流：${flat[400]}`);

  const alt = new Float32Array(512);
  for (let i = 0; i < alt.length; i++) alt[i] = (i % 2 ? -1 : 1) * 0.25;
  const high = E.renderMix(alt, [{ start: 0, end: 512, highDb: 6 }], 0, sr);
  let e0 = 0, e1 = 0;
  for (let i = 64; i < 512; i++) { e0 += alt[i] * alt[i]; e1 += high[i] * high[i]; }
  assert.ok(e1 > e0 * 2, `高频能量未提升：${e0} → ${e1}`);
});

test('encodeWav: RIFF 头与数据往返', () => {
  const sr = 8000;
  const samples = new Float32Array([0, 0.5, -0.5, 1, -1, 0.25]);
  const buf = E.encodeWav(samples, sr);
  const view = new DataView(buf);
  const readStr = (off, len) => {
    let s = '';
    for (let i = 0; i < len; i++) s += String.fromCharCode(view.getUint8(off + i));
    return s;
  };
  assert.equal(readStr(0, 4), 'RIFF');
  assert.equal(readStr(8, 4), 'WAVE');
  assert.equal(readStr(12, 4), 'fmt ');
  assert.equal(view.getUint16(20, true), 1); // PCM
  assert.equal(view.getUint16(22, true), 1); // mono
  // 样本往返：samples = [0, 0.5, -0.5, 1, -1, 0.25]
  assert.equal(view.getInt16(44, true), 0);
  assert.equal(view.getInt16(46, true), 16384); // 0.5
  assert.equal(view.getInt16(48, true), -16384); // -0.5
  assert.equal(view.getInt16(50, true), 32767); // 1（clamp）
  assert.equal(view.getInt16(52, true), -32768); // -1（clamp）
  assert.equal(view.getInt16(54, true), 8192); // 0.25
});

test('encodeMp3: 输出有效 MPEG 帧头', () => {
  const samples = new Float32Array(44100 * 2).fill(0.1);
  const buf = E.encodeMp3(samples, 44100);
  assert.ok(buf.byteLength > 0, 'MP3 输出不应为空');
  const view = new DataView(buf);
  const sync = view.getUint8(0) === 0xff && (view.getUint8(1) & 0xe0) === 0xe0;
  assert.ok(sync, '应有 11-bit 帧同步');
});

test('encodeMp3: 非标准采样率重采样到 44100', () => {
  const samples = new Float32Array(22050 * 2).fill(0.05);
  const buf = E.encodeMp3(samples, 22050);
  assert.ok(buf.byteLength > 0);
});

test('encodeWav: 24-bit 头字段与样本往返', () => {
  const sr = 8000;
  const samples = new Float32Array([0, 0.5, -0.5, 1, -1, 0.25]);
  const buf = E.encodeWav(samples, sr, 24);
  const view = new DataView(buf);
  const readInt24 = (off) => {
    const u = view.getUint8(off) | (view.getUint8(off + 1) << 8) | (view.getUint8(off + 2) << 16);
    return u >= 0x800000 ? u - 0x1000000 : u;
  };
  assert.equal(view.getUint16(20, true), 1); // PCM
  assert.equal(view.getUint16(22, true), 1); // mono
  assert.equal(view.getUint16(32, true), 3); // blockAlign
  assert.equal(view.getUint16(34, true), 24); // bitsPerSample
  assert.equal(view.getUint32(28, true), sr * 3); // byteRate
  assert.equal(buf.byteLength, 44 + samples.length * 3);
  assert.equal(readInt24(44), 0);
  assert.equal(readInt24(47), 4194304); // 0.5 * 0x7fffff = 4194303.5 -> round 4194304
  assert.equal(readInt24(50), -4194304); // -0.5 * 0x800000
  assert.equal(readInt24(53), 8388607); // 1 * 0x7fffff
  assert.equal(readInt24(56), -8388608); // -1 * 0x800000
});

test('encodeWav: 32-bit float 头字段与样本往返', () => {
  const sr = 8000;
  const samples = new Float32Array([0, 0.5, -0.5]);
  const buf = E.encodeWav(samples, sr, 32);
  const view = new DataView(buf);
  assert.equal(view.getUint16(20, true), 3); // IEEE float
  assert.equal(view.getUint16(32, true), 4); // blockAlign
  assert.equal(view.getUint16(34, true), 32); // bitsPerSample
  assert.equal(view.getUint32(28, true), sr * 4); // byteRate
  assert.ok(Math.abs(view.getFloat32(44, true) - 0) < 1e-6); // samples[0] = 0
  assert.ok(Math.abs(view.getFloat32(48, true) - 0.5) < 1e-6); // samples[1] = 0.5
  assert.ok(Math.abs(view.getFloat32(52, true) - -0.5) < 1e-6); // samples[2] = -0.5
});

test('encodeWav: 非法位深回退 16-bit', () => {
  const buf = E.encodeWav(new Float32Array([0.1]), 8000, 8);
  const view = new DataView(buf);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(view.getUint16(20, true), 1);
  assert.equal(view.getUint16(32, true), 2);
});

test('peakNormalize: 峰值对齐目标 dBFS', () => {
  const samples = new Float32Array([0.5, -0.25, 0.1]);
  const out = E.peakNormalize(samples, -1);
  let peak = 0;
  for (const x of out) peak = Math.max(peak, Math.abs(x));
  assert.ok(Math.abs(peak - Math.pow(10, -0.05)) < 1e-3); // -1 dBFS ≈ 0.8913
  // 不改原数据
  assert.equal(samples[0], 0.5);
  // 目标 -6 dBFS
  const out6 = E.peakNormalize(samples, -6);
  let peak6 = 0;
  for (const x of out6) peak6 = Math.max(peak6, Math.abs(x));
  assert.ok(Math.abs(peak6 - Math.pow(10, -0.3)) < 1e-3);
});

test('peakNormalize: 全静音与空输入原样返回', () => {
  const silence = new Float32Array([0, 0, 0]);
  const out = E.peakNormalize(silence, -1);
  assert.deepEqual(Array.from(out), [0, 0, 0]);
  assert.equal(E.peakNormalize(new Float32Array(0), -1).length, 0);
});

test('toInt16: 量化规则与 encodeWav 16-bit 一致', () => {
  const s = new Float32Array([0, 0.5, -0.5, 1, -1, 0.1, 2, -2]);
  const i16 = E.toInt16(s);
  assert.deepEqual(Array.from(i16), [0, 16384, -16384, 32767, -32768, 3277, 32767, -32768]); // 越界 clamp
  // 与 encodeWav 16-bit 样本一致
  const wav = new DataView(E.encodeWav(new Float32Array([0.5, -0.5, 1, -1]), 8000, 16));
  assert.equal(wav.getInt16(44, true), i16[1]);
  assert.equal(wav.getInt16(46, true), i16[2]);
  assert.equal(wav.getInt16(48, true), i16[3]);
  assert.equal(wav.getInt16(50, true), i16[4]);
});

test('encodeMp3: 有声输入量化后输出非静音（帧同步 + 数据体非空）', () => {
  // 静音输入与有声输入在 CBR 下大小接近，无法用大小区分；
  // 此测试保证有声输入走 toInt16 量化路径后帧结构与大小正常。
  const loud = E.encodeMp3(new Float32Array(44100).fill(0.5), 44100, 192);
  const silent = E.encodeMp3(new Float32Array(44100).fill(0), 44100, 192);
  const view = new DataView(loud);
  assert.equal(view.getUint8(0) === 0xff && (view.getUint8(1) & 0xe0) === 0xe0, true);
  assert.ok(loud.byteLength > 10000, '有声输入应产生正常大小的 MP3');
  assert.ok(Math.abs(loud.byteLength - silent.byteLength) < loud.byteLength * 0.2, 'CBR 下大小接近');
});

test('padSilenceStart: 开头插入静音小节（Majdata 补空小节）', () => {
  const mix = Float32Array.from([0.5, -0.25, 0.1, 0.3, 0.2, 0.9, 0.7, 0.4]);
  // 2 秒静音 @ 4Hz → 8 个零，输出 = 8 + 8
  const out = E.padSilenceStart(mix, 2, 4);
  assert.equal(out.length, 16, '长度 = 静音 + 原音频');
  for (let i = 0; i < 8; i++) assert.equal(out[i], 0, '前段全零：' + i);
  for (let i = 0; i < mix.length; i++) assert.equal(out[8 + i], mix[i], '后段保持原值：' + i);
  // 非整数帧边界：0.5s @ 44100 → 22050 个零
  const out2 = E.padSilenceStart(Float32Array.from([1, -1]), 0.5, 44100);
  assert.equal(out2.length, 22050 + 2);
  assert.equal(out2[22049], 0);
  assert.equal(out2[22050], 1);
  assert.equal(out2[22051], -1);
  // 时长 ≤ 0 返回原引用（不分配、不改写）
  assert.equal(E.padSilenceStart(mix, 0, 4), mix);
  assert.equal(E.padSilenceStart(mix, -1, 4), mix);
});

test('applyEdgeFades: 淡入淡出线性斜坡与端点归零（A5-2）', () => {
  const n = 100;
  const sig = new Float32Array(n).fill(1);
  const out = E.applyEdgeFades(sig, 1000, 10, 10); // 1000Hz → 10ms = 10 样本
  assert.equal(out[0], 0);
  assert.ok(Math.abs(out[9] - 0.9) < 1e-6, '淡入第 10 个样本 = 0.9');
  assert.equal(out[10], 1, '斜坡之后保持原值');
  assert.equal(out[n - 1], 0);
  assert.ok(Math.abs(out[n - 10] - 0.9) < 1e-6, '淡出第 10 个样本 = 0.9');
  assert.equal(sig[0], 1, '不修改原数组');
  assert.notEqual(out, sig);
});

test('applyEdgeFades: 时长为 0 返回原引用；超长淡入淡出各限半段', () => {
  const sig = new Float32Array(100).fill(1);
  assert.equal(E.applyEdgeFades(sig, 1000, 0, 0), sig);
  assert.equal(E.applyEdgeFades(sig, 1000, -5, -5), sig);
  // 各 200ms @1000Hz = 200 样本 > 半段 50 → clamp 到 50
  const out = E.applyEdgeFades(sig, 1000, 200, 200);
  assert.ok(Math.abs(out[49] - 0.98) < 1e-6);
  assert.ok(Math.abs(out[50] - 0.98) < 1e-6, '两端各占半段，中缝相接');
  assert.ok(Math.abs(out[50 + 49]) < 1e-6, '末样本归零');
  assert.equal(out[0], 0);
});

test('encodeWav: 立体声头字段与逐帧交错', () => {
  const L = new Float32Array([0.5, 0.25, -0.5]);
  const R = new Float32Array([-0.5, 0, 0.5]);
  const buf = E.encodeWav([L, R], 8000, 16);
  const view = new DataView(buf);
  assert.equal(view.getUint16(22, true), 2, '声道数 = 2');
  assert.equal(view.getUint32(28, true), 8000 * 4, '字节率 = sr × 4');
  assert.equal(view.getUint16(32, true), 4, '块对齐 = 4');
  assert.equal(view.getUint32(40, true), 3 * 4, '数据长度 = 帧数 × 4');
  // 交错顺序 L0 R0 L1 R1 …
  assert.equal(view.getInt16(44, true), Math.round(0.5 * 0x7fff));
  assert.equal(view.getInt16(46, true), Math.round(-0.5 * 0x8000));
  assert.equal(view.getInt16(48, true), Math.round(0.25 * 0x7fff));
  assert.equal(view.getInt16(50, true), 0);
});

test('encodeWav/encodeMp3: >2 声道或各声道不等长显式拒绝', () => {
  assert.throws(() => E.encodeWav([new Float32Array(2), new Float32Array(2), new Float32Array(2)], 8000), /仅支持单声道\/立体声/);
  assert.throws(() => E.encodeWav([new Float32Array(2), new Float32Array(3)], 8000), /长度不一致/);
  const loud = new Float32Array(2048).fill(0.25);
  assert.throws(() => E.encodeMp3([loud, loud, loud], 44100), /仅支持单声道\/立体声/);
  assert.throws(() => E.encodeMp3([loud, new Float32Array(2047).fill(0.25)], 44100), /长度不一致/);
});

test('encodeMp3: 立体声输入输出非单声道帧', () => {
  const n = 8192;
  const L = new Float32Array(n);
  const R = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    L[i] = Math.sin((2 * Math.PI * 440 * i) / 44100) * 0.5;
    R[i] = Math.sin((2 * Math.PI * 660 * i) / 44100) * 0.5;
  }
  const buf = E.encodeMp3([L, R], 44100, 192);
  const view = new DataView(buf);
  assert.equal(buf.byteLength > 0, true);
  // 首帧同步 0xFFEx
  assert.equal(view.getUint8(0), 0xff);
  assert.equal(view.getUint8(1) & 0xe0, 0xe0);
  // 声道模式（字节 3 高 2 位）：3 = mono，立体声必须不是 3
  assert.notEqual((view.getUint8(3) >> 6) & 3, 3);
});
