/**
 * test_clipDsp.js — 片段增益与低 / 高架 EQ 的纯 PCM 核心测试（PR02）。
 *
 * 覆盖三框：
 * - unit：多频正弦、直流、极短段、浮点有限；
 * - live：离线 fixture 的逐频段增益对照（48 kHz，Q = 1/√2）；
 * - perf：全旁路返回原对象，不复制 PCM。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { processClip, clipDspSpec } = require('../src/clipDsp.js');

const SR = 48000;

function sine(freq, amp, sr, dur) {
  const n = Math.round(dur * sr);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amp * Math.sin(2 * Math.PI * freq * i / sr);
  return out;
}

function dc(value, sr, dur) {
  return new Float32Array(Math.round(dur * sr)).fill(value);
}

function nyquist(amp, sr, dur) {
  const n = Math.round(dur * sr);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = i % 2 ? -amp : amp;
  return out;
}

function rms(buf, from) {
  let sum = 0;
  for (let i = from; i < buf.length; i++) sum += buf[i] * buf[i];
  return Math.sqrt(sum / (buf.length - from));
}

/** 已知输入是幅度 amp 的正弦，返回输出相对输入的增益（dB）。 */
function measuredGainDb(out, amp, from) {
  return 20 * Math.log10(rms(out, from) / (amp / Math.SQRT2));
}

function maxAbsDiff(a, b) {
  let m = 0;
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
  return m;
}

// 离线 fixture：Python / numpy 按 Audio EQ Cookbook 独立实现，48 kHz、Q = 1/√2，
// 低架 200 Hz +6 dB、高架 4000 Hz +6 dB 的稳态幅频增益（dB）。改动 DSP 时
// 这些数字作为外部基准，不随实现重算。
const BAND_FIXTURE = [
  { freq: 50, lowDb: 5.9748, highDb: 0.0 },
  { freq: 100, lowDb: 5.6236, highDb: 0.0 },
  { freq: 200, lowDb: 3.0, highDb: 0.0 },
  { freq: 400, lowDb: 0.3762, highDb: 0.0006 },
  { freq: 1000, lowDb: 0.0103, highDb: 0.0231 },
  { freq: 4000, lowDb: 0.0, highDb: 3.0 },
  { freq: 8000, lowDb: 0.0, highDb: 5.7153 },
  { freq: 12000, lowDb: 0.0, highDb: 5.9668 },
];

test('clipDspSpec: 参数范围与转折频率是产品契约', () => {
  assert.deepEqual(clipDspSpec.gainDb, { min: -24, max: 24, default: 0 });
  assert.deepEqual(clipDspSpec.lowDb, { min: -12, max: 12, default: 0, cornerHz: 200 });
  assert.deepEqual(clipDspSpec.highDb, { min: -12, max: 12, default: 0, cornerHz: 4000 });
  assert.ok(Math.abs(clipDspSpec.q - Math.SQRT1_2) < 1e-15);
});

test('旁路：缺省、全零与非有限参数返回原对象，不复制 PCM', () => {
  const pcm = sine(440, 0.25, SR, 0.1);
  assert.equal(processClip(pcm, SR), pcm);
  assert.equal(processClip(pcm, SR, {}), pcm);
  assert.equal(processClip(pcm, SR, { gainDb: 0, lowDb: 0, highDb: 0 }), pcm);
  assert.equal(processClip(pcm, SR, { gainDb: NaN, lowDb: Infinity, highDb: -Infinity }), pcm);
  assert.equal(processClip(pcm, 0, { gainDb: 6 }), pcm, '采样率非正时旁路');
  assert.equal(processClip(pcm, NaN, { gainDb: 6 }), pcm, '采样率非有限时旁路');
});

test('空片段与极短段：长度保持，输出有限', () => {
  const empty = new Float32Array(0);
  assert.equal(processClip(empty, SR, { gainDb: 6 }), empty);

  const opts = { gainDb: 6, lowDb: 6, highDb: -6 };
  for (const len of [1, 2, 3]) {
    const pcm = new Float32Array(len);
    for (let i = 0; i < len; i++) pcm[i] = 0.5 - i * 0.1;
    const before = Array.from(pcm);
    const out = processClip(pcm, SR, opts);
    assert.equal(out.length, len);
    assert.notEqual(out, pcm);
    assert.deepEqual(Array.from(pcm), before, '输入不被修改');
    for (let i = 0; i < out.length; i++) assert.ok(Number.isFinite(out[i]), `${len} 样本 @ ${i}`);
  }
});

test('效果开启：返回新数组、输入不变、类型与长度保持', () => {
  const pcm = sine(1000, 0.25, SR, 0.2);
  const before = Float32Array.from(pcm);
  const out = processClip(pcm, SR, { gainDb: 3, lowDb: -3, highDb: 3 });
  assert.notEqual(out, pcm);
  assert.ok(out instanceof Float32Array);
  assert.equal(out.length, pcm.length);
  assert.deepEqual(Array.from(pcm), Array.from(before), '输入不被修改');
});

test('线性增益：±6 dB 对应 2 倍与半幅，且不削波', () => {
  const pcm = sine(1000, 0.25, SR, 0.2);
  const up = processClip(pcm, SR, { gainDb: 6 });
  const down = processClip(pcm, SR, { gainDb: -6 });
  assert.ok(Math.abs(measuredGainDb(up, 0.25, 4800) - 6) < 0.01);
  assert.ok(Math.abs(measuredGainDb(down, 0.25, 4800) + 6) < 0.01);
  const loud = processClip(sine(1000, 0.9, SR, 0.2), SR, { gainDb: 24 });
  assert.ok(Math.max(...loud) > 1, '增益是线性运算，不在此处削波');
  for (let i = 0; i < loud.length; i++) assert.ok(Number.isFinite(loud[i]));
});

test('参数夹取：超界值等于边界值', () => {
  const pcm = sine(1000, 0.25, SR, 0.1);
  assert.deepEqual(
    Array.from(processClip(pcm, SR, { gainDb: 100 })),
    Array.from(processClip(pcm, SR, { gainDb: 24 }))
  );
  assert.deepEqual(
    Array.from(processClip(pcm, SR, { lowDb: -100 })),
    Array.from(processClip(pcm, SR, { lowDb: -12 }))
  );
  assert.deepEqual(
    Array.from(processClip(pcm, SR, { highDb: 100 })),
    Array.from(processClip(pcm, SR, { highDb: 12 }))
  );
});

test('直流：低架满增益，高架保持 1 倍', () => {
  const pcm = dc(0.25, SR, 0.2);
  const low = processClip(pcm, SR, { lowDb: 6 });
  assert.ok(Math.abs(low[low.length - 1] - 0.25 * Math.pow(10, 6 / 20)) < 1e-5);

  const high = processClip(pcm, SR, { highDb: 6 });
  assert.ok(Math.abs(high[high.length - 1] - 0.25) < 1e-6);

  const both = processClip(pcm, SR, { lowDb: 6, highDb: 6 });
  assert.ok(Math.abs(both[both.length - 1] - 0.25 * Math.pow(10, 6 / 20)) < 1e-5);
});

test('奈奎斯特端：高架满增益，低架保持 1 倍', () => {
  const pcm = nyquist(0.25, SR, 0.1);
  const high = processClip(pcm, SR, { highDb: 6 });
  assert.ok(Math.abs(Math.abs(high[high.length - 1]) - 0.25 * Math.pow(10, 6 / 20)) < 1e-4);

  const low = processClip(pcm, SR, { lowDb: 6 });
  assert.ok(Math.abs(Math.abs(low[low.length - 1]) - 0.25) < 1e-4);
});

test('转折频率是半增益点（48 kHz 与 22.05 kHz 一致）', () => {
  for (const sr of [48000, 22050]) {
    const lowIn = sine(200, 0.25, sr, 1);
    const lowOut = processClip(lowIn, sr, { lowDb: 6 });
    assert.ok(Math.abs(measuredGainDb(lowOut, 0.25, Math.round(0.25 * sr)) - 3) < 0.01, `低架 ${sr}`);

    const highIn = sine(4000, 0.25, sr, 1);
    const highOut = processClip(highIn, sr, { highDb: 6 });
    assert.ok(Math.abs(measuredGainDb(highOut, 0.25, Math.round(0.25 * sr)) - 3) < 0.01, `高架 ${sr}`);
  }
});

test('离线 fixture：逐频段增益与外部基准一致（48 kHz）', () => {
  const amp = 0.25;
  for (const row of BAND_FIXTURE) {
    const pcm = sine(row.freq, amp, SR, 1);
    const lowOut = processClip(pcm, SR, { lowDb: 6 });
    const highOut = processClip(pcm, SR, { highDb: 6 });
    const lowDb = measuredGainDb(lowOut, amp, Math.round(0.25 * SR));
    const highDb = measuredGainDb(highOut, amp, Math.round(0.25 * SR));
    assert.ok(Math.abs(lowDb - row.lowDb) < 0.05,
      `${row.freq} Hz 低架：实测 ${lowDb.toFixed(4)} dB，基准 ${row.lowDb} dB`);
    assert.ok(Math.abs(highDb - row.highDb) < 0.05,
      `${row.freq} Hz 高架：实测 ${highDb.toFixed(4)} dB，基准 ${row.highDb} dB`);
  }
});

test('多频正弦与直流混合：极值设置输出仍为有限浮点', () => {
  const n = Math.round(0.5 * SR);
  const pcm = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    pcm[i] = 0.2 * Math.sin(2 * Math.PI * 60 * i / SR)
      + 0.2 * Math.sin(2 * Math.PI * 1000 * i / SR)
      + 0.2 * Math.sin(2 * Math.PI * 15000 * i / SR)
      + 0.1;
  }
  const out = processClip(pcm, SR, { gainDb: 24, lowDb: 12, highDb: 12 });
  assert.equal(out.length, pcm.length);
  for (let i = 0; i < out.length; i++) {
    assert.ok(Number.isFinite(out[i]), `样本 ${i} 非有限`);
  }
});

test('低采样率：转折频率受 0.45·sr 保护，输出仍有限', () => {
  const pcm = sine(100, 0.25, 8000, 0.5);
  const out = processClip(pcm, 8000, { gainDb: 6, lowDb: 12, highDb: 12 });
  assert.equal(out.length, pcm.length);
  for (let i = 0; i < out.length; i++) assert.ok(Number.isFinite(out[i]), `样本 ${i} 非有限`);
});

test('Float64Array 输入保持 Float64Array', () => {
  const pcm = new Float64Array(64);
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.sin(i / 5);
  const out = processClip(pcm, SR, { lowDb: 3 });
  assert.ok(out instanceof Float64Array);
  assert.equal(out.length, pcm.length);
});

test('组合顺序：增益在前、低架在高架前，且与分步调用逐样本一致', () => {
  const pcm = sine(1000, 0.25, SR, 0.2);
  const combined = processClip(pcm, SR, { gainDb: 3, lowDb: 6, highDb: -6 });
  const stepwise = processClip(
    processClip(processClip(pcm, SR, { gainDb: 3 }), SR, { lowDb: 6 }),
    SR,
    { highDb: -6 }
  );
  assert.equal(maxAbsDiff(combined, stepwise), 0);
});
