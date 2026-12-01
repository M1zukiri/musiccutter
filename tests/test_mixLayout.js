/**
 * test_mixLayout.js — 采样点布局 API（接缝重构 2.1，node --test）。
 *
 * 布局不变量：总长恒等于 Σ段长；body 为 T−t_in−t_out，相邻段之间插长 2t 的接缝块；
 * 接缝长度先按 min(本段, 下段) 夹取，再从左到右保证 t_in+t_out ≤ 段长。
 * 另含 renderMix2 与布局一致、Parts 不被改写、Node 渲染 WAV 读回的集成检查。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const E = require('../src/export.js');

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('layoutMix: 两段默认接缝，总长 = Σ段长且接缝块占 2t', () => {
  const parts = [{ start: 0, end: 1000 }, { start: 1200, end: 2200 }];
  const layout = E.layoutMix(parts, 100);
  assert.equal(layout.totalSamples, 2000);
  assert.deepEqual(layout.spans.map((s) => [s.at, s.len]), [[0, 900], [1100, 900]]);
  assert.deepEqual(layout.spans.map((s) => s.overlap), [0, 100]);
  assert.equal(layout.seams.length, 1);
  assert.deepEqual(
    [layout.seams[0].at, layout.seams[0].len, layout.seams[0].tA, layout.seams[0].tB],
    [900, 200, 100, 100]
  );
});

test('layoutMix: 接缝块首尾与相邻段 body 恰好相接', () => {
  const parts = [
    { start: 0, end: 500 },
    { start: 600, end: 1100, joinSamples: 40 },
    { start: 1200, end: 1700, joinSamples: 20 },
  ];
  const layout = E.layoutMix(parts, 30);
  for (let k = 0; k < layout.seams.length; k++) {
    const seam = layout.seams[k];
    const prev = layout.spans[k];
    const next = layout.spans[k + 1];
    assert.equal(seam.at, prev.at + prev.len, '接缝块紧接前一段 body');
    assert.equal(next.at, seam.at + seam.len, '下一段 body 紧接接缝块');
    assert.equal(seam.len, seam.tA + seam.tB);
  }
  assert.equal(layout.totalSamples, 1500);
});

test('layoutMix: joinSamples 属于进入该段的接缝，两侧等长，首段忽略、0 为硬切', () => {
  const layout = E.layoutMix([
    { start: 0, end: 400, joinSamples: 999 },
    { start: 0, end: 400, joinSamples: 0 },
    { start: 0, end: 400, joinSamples: 30 },
  ], 50);
  assert.deepEqual(layout.spans.map((s) => s.seamIn), [0, 0, 30]);
  assert.deepEqual(layout.spans.map((s) => s.seamOut), [0, 30, 0]);
  assert.equal(layout.seams[1].tA, 30, '前一段的淡出接缝取后一段的进入接缝');
  assert.equal(layout.seams[1].tB, 30);
  assert.equal(layout.seams.length, 2, 'seams 与相邻段一一对应，硬切占位 len 0');
  assert.equal(layout.seams[0].len, 0, '硬切块长度为 0');
  assert.equal(layout.totalSamples, 1200);
});

test('layoutMix: 两侧接缝各自受本段长度夹取', () => {
  const layout = E.layoutMix([{ start: 0, end: 100 }, { start: 0, end: 40 }], 999);
  assert.equal(layout.seams[0].tA, 100, '前段淡出吃满整段');
  assert.equal(layout.seams[0].tB, 40, '后段淡入吃满整段');
  assert.equal(layout.totalSamples, 140);
  const zero = E.layoutMix([{ start: 0, end: 10 }, { start: 0, end: 10 }], 999);
  assert.equal(zero.seams[0].tA, 10);
  assert.equal(zero.seams[0].tB, 10);
  assert.deepEqual(zero.spans.map((s) => s.len), [0, 0]);
});

test('layoutMix: 同一段两侧接缝之和不超过段长', () => {
  const parts = [
    { start: 0, end: 900 },
    { start: 0, end: 100, joinInSamples: 60, joinOutSamples: 60 },
    { start: 0, end: 900, joinInSamples: 60 },
  ];
  const layout = E.layoutMix(parts, 0);
  const mid = layout.spans[1];
  assert.equal(mid.seamIn + mid.seamOut, 100, '两侧接缝被夹到段长');
  assert.ok(mid.len >= 0);
  assert.equal(layout.totalSamples, 1900);
});

test('layoutMix: 空 / 无效段被跳过，非法接缝长度抛错', () => {
  const layout = E.layoutMix([
    { start: 0, end: 0 },
    { start: 5, end: 5 },
    { start: 0, end: 10 },
    { start: 0, end: NaN },
  ], 4);
  assert.equal(layout.spans.length, 1);
  assert.equal(layout.totalSamples, 10);
  assert.throws(
    () => E.layoutMix([{ start: 0, end: 4 }, { start: 4, end: 8, joinSamples: 2.5 }], 0),
    /offset is out of bounds/,
    '非整数 joinSamples 应报 RangeError'
  );
  assert.equal(E.layoutMix([{ start: 0, end: 4, joinSamples: 2.5 }], 2.5).totalSamples, 4);
});

test('layoutMix: 不改写 parts，每次返回独立对象', () => {
  const parts = [
    { start: 0, end: 4, fadeIn: 1, fadeOut: 1 },
    { start: 2, end: 9, silent: true, joinSamples: 2 },
  ];
  const snapshot = JSON.stringify(parts);
  const a = E.layoutMix(parts, 3);
  const b = E.layoutMix(parts, 3);
  assert.equal(JSON.stringify(parts), snapshot, 'parts 被改写');
  assert.deepEqual(a, b);
  assert.notEqual(a.spans, b.spans);
  assert.notEqual(a.spans[0], b.spans[0]);
  a.spans[0].at = 99;
  assert.equal(b.spans[0].at, 0);
});

test('renderMix2: 输出长度等于布局总长，且段间不与旧实现重复扣减', () => {
  const sr = 22050;
  const pcm = new Float32Array(sr * 3);
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.sin(i / 40) * 0.4;
  const parts = [
    { start: 0, end: sr },
    { start: sr, end: sr * 2 },
    { start: sr * 2, end: sr * 3, joinSamples: 441 },
  ];
  const crossfade = 220;
  const layout = E.layoutMix(parts, crossfade);
  const mix = E.renderMix2(pcm, parts, crossfade);
  assert.equal(layout.totalSamples, sr * 3);
  assert.equal(mix.length, layout.totalSamples);
});

/* ---------- Node 渲染 WAV 读回 ---------- */

function parseWav(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const str = (off, len) => {
    let s = '';
    for (let i = 0; i < len; i++) s += String.fromCharCode(view.getUint8(off + i));
    return s;
  };
  assert.equal(str(0, 4), 'RIFF');
  assert.equal(str(8, 4), 'WAVE');
  let fmt = null;
  let data = null;
  let off = 12;
  while (off + 8 <= view.byteLength) {
    const id = str(off, 4);
    const size = view.getUint32(off + 4, true);
    const body = off + 8;
    if (id === 'fmt ') {
      fmt = {
        format: view.getUint16(body, true),
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        bitsPerSample: view.getUint16(body + 14, true),
      };
    } else if (id === 'data') {
      data = { offset: body, length: size };
      break;
    }
    off = body + size + (size % 2);
  }
  assert.ok(fmt, '缺少 fmt chunk');
  assert.ok(data, '缺少 data chunk');
  return { fmt, data, view };
}

test('Node 渲染 WAV 读回：2×2 秒@22050 → 88200 样本', () => {
  const sr = 22050;
  const rand = mulberry32(20261202);
  const pcm = new Float32Array(sr * 4);
  for (let i = 0; i < pcm.length; i++) pcm[i] = rand() * 1.6 - 0.8;
  const parts = [
    { start: 0, end: sr * 2 },
    { start: sr * 2, end: sr * 4, fadeIn: 0, fadeOut: 0 },
  ];
  const crossfadeSamples = 662; // 30 ms @ 22050
  const layout = E.layoutMix(parts, crossfadeSamples);
  const mix = E.renderMix2(pcm, parts, crossfadeSamples);
  assert.equal(layout.totalSamples, sr * 4);
  assert.equal(mix.length, layout.totalSamples);

  const tmp = path.join(os.tmpdir(), 'tempokiri-mixlayout-' + process.pid + '-' + Date.now());
  try {
    fs.writeFileSync(tmp + '.f32.wav', Buffer.from(E.encodeWav(mix, sr, 32)));
    const back32 = parseWav(fs.readFileSync(tmp + '.f32.wav'));
    assert.deepEqual(back32.fmt, { format: 3, channels: 1, sampleRate: sr, bitsPerSample: 32 });
    assert.equal(back32.data.length, layout.totalSamples * 4, 'WAV 数据长度应等于布局总样本数 × 4');
    for (let i = 0; i < mix.length; i++) {
      const got = back32.view.getFloat32(back32.data.offset + i * 4, true);
      assert.ok(Object.is(got, mix[i]), '32-bit 第 ' + i + ' 个样本不一致');
    }

    const q16 = E.toInt16(mix);
    fs.writeFileSync(tmp + '.i16.wav', Buffer.from(E.encodeWav(mix, sr, 16)));
    const back16 = parseWav(fs.readFileSync(tmp + '.i16.wav'));
    assert.equal(back16.fmt.format, 1);
    assert.equal(back16.fmt.bitsPerSample, 16);
    assert.equal(back16.data.length, layout.totalSamples * 2);
    for (let i = 0; i < q16.length; i++) {
      assert.equal(back16.view.getInt16(back16.data.offset + i * 2, true), q16[i],
        '16-bit 第 ' + i + ' 个量化样本不一致');
    }
  } finally {
    try { fs.unlinkSync(tmp + '.f32.wav'); } catch (e) { /* 已删除 */ }
    try { fs.unlinkSync(tmp + '.i16.wav'); } catch (e) { /* 已删除 */ }
  }
});

test('短段被边接缝吃满：body 为 0 时布局仍自洽', () => {
  // 两段各 220 样本（10 ms @22050），全局交叉 661 样本（30 ms）→ 每段接缝吃满整段
  const parts = [{ start: 0, end: 220 }, { start: 1000, end: 1220 }];
  const layout = E.layoutMix(parts, 661);
  assert.equal(layout.spans[0].len, 0, '首段 body 被 30ms 接缝吃满');
  assert.equal(layout.spans[0].seamOut, 220);
  assert.equal(layout.spans[1].len, 0, '次段 body 同样为 0');
  assert.equal(layout.spans[1].seamIn, 220);
  assert.equal(layout.seams.length, 1);
  assert.equal(layout.seams[0].len, 440, '两侧各 220 样本');
  assert.equal(layout.totalSamples, 440, '总长仍是 Σ段长');
  const pcm = new Float32Array(1220).fill(0.25);
  const out = E.renderMix2(pcm, parts, 661, 22050);
  assert.equal(out.length, 440, '输出长度 = totalSamples');
  assert.ok(out.every((v) => Number.isFinite(v) && Math.abs(v) <= 1), '输出无 NaN/溢出');
});