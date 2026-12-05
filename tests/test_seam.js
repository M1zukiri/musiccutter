/**
 * test_seam.js — 接缝重构核心（seamGains / computeMixLayout2 / renderMix2）。
 *
 * 语义：相邻两段 A、B 的接缝时长 t 表示「总长 2t 的交叉块」——A 播到 a1+t、
 * B 从 b0−t 开始，输出总长恒为 ΣTi（旧布局会扣掉 t）。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const E = require('../src/export.js');

const RAMP = (n) => Float32Array.from({ length: n }, (_, i) => i / n);

test('seamGains: r=1 退化为等幅和 1', () => {
  for (const u of [0, 0.1, 0.25, 0.5, 0.75, 0.9, 1]) {
    const g = E.seamGains(u, 1);
    assert.ok(Math.abs(g.a + g.b - 1) < 1e-12, 'a+b=' + (g.a + g.b));
  }
  const mid = E.seamGains(0.5, 1);
  assert.equal(mid.a, 0.5);
  assert.equal(mid.b, 0.5);
});

test('seamGains: r=0 为等功率（中点 √½）', () => {
  const mid = E.seamGains(0.5, 0);
  assert.ok(Math.abs(mid.a - Math.SQRT1_2) < 1e-12);
  assert.ok(Math.abs(mid.b - Math.SQRT1_2) < 1e-12);
  for (const u of [0, 0.2, 0.5, 0.8, 1]) {
    const g = E.seamGains(u, 0);
    assert.ok(Math.abs(g.a * g.a + g.b * g.b - 1) < 1e-12);
  }
});

test('seamGains: 任意 r 满足 gA²+gB²+2r·gA·gB = 1', () => {
  for (const r of [0, 0.25, 0.5, 0.75, 1]) {
    for (const u of [0, 0.15, 0.4, 0.5, 0.6, 0.85, 1]) {
      const g = E.seamGains(u, r);
      const power = g.a * g.a + g.b * g.b + 2 * r * g.a * g.b;
      assert.ok(Math.abs(power - 1) < 1e-12, 'r=' + r + ' u=' + u + ' power=' + power);
    }
  }
});

test('seamGains: 端点与非法输入', () => {
  assert.deepEqual(E.seamGains(0, 0.5), { a: 1, b: 0 });
  const end = E.seamGains(1, 0.5);
  assert.equal(end.a, 0);
  assert.equal(end.b, 1);
  // 越界 u 夹取；非法 r 当 0；非数字 u 当 0
  assert.equal(E.seamGains(-1, 0.5).a, 1);
  assert.equal(E.seamGains(2, 0.5).b, 1);
  const bad = E.seamGains(NaN, NaN);
  assert.equal(bad.a, 1);
  assert.equal(bad.b, 0);
});

test('computeMixLayout2: 两段等价长，接缝块占 2t、总长 = ΣTi', () => {
  const parts = [{ start: 0, end: 1000, joinSamples: 100 }, { start: 5000, end: 6000, joinSamples: 100 }];
  const L = E.computeMixLayout2(parts, 100);
  assert.equal(L.totalSamples, 2000);
  assert.equal(L.spans.length, 2);
  assert.deepEqual([L.spans[0].at, L.spans[0].len], [0, 900]);
  assert.deepEqual([L.spans[1].at, L.spans[1].len], [1100, 900]);
  assert.equal(L.seams.length, 1);
  assert.deepEqual([L.seams[0].at, L.seams[0].len, L.seams[0].tA, L.seams[0].tB], [900, 200, 100, 100]);
  assert.equal(L.seams[0].at + L.seams[0].len, L.spans[1].at);
});

test('computeMixLayout2: t=0 硬切无接缝块、总长 = ΣTi', () => {
  const parts = [{ start: 0, end: 800 }, { start: 2000, end: 2800 }];
  const L = E.computeMixLayout2(parts, 0);
  assert.equal(L.totalSamples, 1600);
  assert.equal(L.seams.length, 1);
  assert.equal(L.seams[0].len, 0, '硬切也占位，len 为 0');
  assert.deepEqual([L.spans[0].at, L.spans[0].len], [0, 800]);
  assert.deepEqual([L.spans[1].at, L.spans[1].len], [800, 800]);
});

test('computeMixLayout2: 两侧接缝按段长夹取，body 不为负', () => {
  const parts = [
    { start: 0, end: 100 },
    { start: 500, end: 600, joinSamples: 80 },
    { start: 900, end: 1000, joinSamples: 80 },
  ];
  const L = E.computeMixLayout2(parts, 0);
  assert.equal(L.totalSamples, 300);
  // 段 0 出 80；段 1 入 80、剩余 20 给淡出；段 2 入 80
  assert.deepEqual(L.spans.map((s) => s.len), [20, 0, 20]);
  assert.deepEqual(L.spans.map((s) => s.seamIn), [0, 80, 80]);
  assert.deepEqual(L.spans.map((s) => s.seamOut), [80, 20, 0]);
  assert.deepEqual(L.seams.map((s) => s.tA), [80, 20]);
  assert.deepEqual(L.seams.map((s) => s.tB), [80, 80]);
  // 总长守恒：Σbody + Σ接缝块 = Σ段长
  assert.equal(L.seams.reduce((a, s) => a + s.len, 0) + L.spans.reduce((a, s) => a + s.len, 0), 300);
  for (const s of L.spans) assert.ok(s.len >= 0);
});

test('computeMixLayout2: 两侧接缝各自不超过本段长度', () => {
  const parts = [{ start: 0, end: 300 }, { start: 900, end: 1000, joinSamples: 500 }];
  const L = E.computeMixLayout2(parts, 0);
  // 前段淡出吃满 300；后段淡入吃满 100，两段 body 均为 0，接缝块 400
  assert.equal(L.seams[0].tA, 300);
  assert.equal(L.seams[0].tB, 100);
  assert.equal(L.seams[0].len, 400);
  assert.equal(L.totalSamples, 400);
});

test('computeMixLayout2: 非整数接缝抛 RangeError，无效段被跳过', () => {
  assert.throws(() => E.computeMixLayout2([{ start: 0, end: 100 }, { start: 200, end: 300, joinSamples: 10.5 }], 0), /offset is out of bounds/);
  const L = E.computeMixLayout2([{ start: 0, end: 100 }, { start: 100, end: 100 }, { start: 200, end: 300 }], 10);
  assert.equal(L.spans.length, 2);
  assert.equal(L.totalSamples, 200);
});

test('renderMix2: 无接缝时与 renderMix 逐样本一致', () => {
  const pcm = RAMP(2000);
  const parts = [
    { start: 0, end: 600, fadeIn: 20, fadeOut: 20 },
    { start: 300, end: 900, joinSamples: 0 },
    { start: 1500, end: 1900, fadeIn: 10 },
  ];
  const a = E.renderMix2(pcm, parts, 0, 1000);
  const b = E.renderMix(pcm, parts, 0, 1000);
  assert.equal(a.length, b.length);
  for (let i = 0; i < a.length; i++) assert.equal(a[i], b[i], 'sample ' + i);
});

test('renderMix2: 相邻剪辑（b0=a1）在 r=1 下拼回原曲连续音频', () => {
  const n = 1200;
  const pcm = Float32Array.from({ length: n }, (_, i) => Math.sin((2 * Math.PI * 5 * i) / n));
  const t = 60;
  const parts = [{ start: 0, end: 600, joinSamples: t }, { start: 600, end: 1200, joinSamples: t }];
  const out = E.renderMix2(pcm, parts, t, 1000);
  assert.equal(out.length, 1200);
  // A 前 540 段 + 接缝块（A 后 60 与 B 前 60 同源）+ B 后 540 段 = 原曲整体
  for (let i = 0; i < 1200; i++) {
    const expected = pcm[i];
    assert.ok(Math.abs(out[i] - expected) < 1e-5, 'sample ' + i + ' got ' + out[i] + ' want ' + expected);
  }
});

for (const [tA, tB] of [[0, 10], [10, 0]]) {
  test(`renderMix2: 不对称接缝 ${tA}/${tB} 仍可连续拼回原曲`, () => {
    const pcm = Float32Array.from({ length: 160 }, (_, i) => (i + 1) / 256);
    const parts = [
      { start: 10, end: 80, joinOutSamples: tA },
      { start: 80, end: 150, joinInSamples: tB },
    ];
    assert.deepEqual(E.renderMix2(pcm, parts, 0, 1000), pcm.subarray(10, 150));
  });
}

test('renderMix2: 不相邻两段，接缝块两端各归一侧、中点为等功率和', () => {
  const pcm = new Float32Array(4000);
  pcm.fill(0.25, 1000, 1500); // A 区间 [1000,1400) + 后随 100 样本
  pcm.fill(0.5, 3000, 3400); // B 区间 [3000,3400)
  const parts = [{ start: 1000, end: 1400, joinSamples: 100 }, { start: 3000, end: 3400, joinSamples: 100 }];
  const out = E.renderMix2(pcm, parts, 100, 1000);
  assert.equal(out.length, 800);
  // A body [0,300) 全 0.25
  assert.equal(out[0], 0.25);
  assert.equal(out[299], 0.25);
  // 接缝块 [300,500)：j=0 → A 侧 0.25；j=199 → B 侧 0.5
  assert.ok(Math.abs(out[300] - 0.25) < 1e-6);
  const tail = E.seamGains(199 / 200, 0);
  assert.ok(Math.abs(out[499] - (tail.a * 0.25 + tail.b * 0.5)) < 1e-6, 'tail=' + out[499]);
  // 中点 j=100 → u=0.5，r=0（区间不重合）→ 0.25·√½ + 0.5·√½
  const mid = (0.25 + 0.5) * Math.SQRT1_2;
  assert.ok(Math.abs(out[400] - mid) < 1e-5, 'mid=' + out[400]);
  // B body 全 0.5
  assert.equal(out[500], 0.5);
  assert.equal(out[799], 0.5);
});

test('renderMix2: 素材不足时接缝块补零且长度不变', () => {
  const pcm = new Float32Array(1000);
  pcm.fill(0.4, 0, 1000);
  // B 完全越界（start=2000 > pcm.length）：接缝块末尾由 B 主导 → 趋近 0
  const parts = [{ start: 900, end: 1000, joinSamples: 50 }, { start: 2000, end: 2100, joinSamples: 50 }];
  const out = E.renderMix2(pcm, parts, 50, 1000);
  assert.equal(out.length, 200);
  assert.ok(Math.abs(out[50] - 0.4) < 1e-6, 'seam head=' + out[50]);
  assert.ok(out[149] < 0.01, 'seam tail=' + out[149]);
});

test('renderMix2: 静音段整段为零，参与接缝时不产生噪声', () => {
  const pcm = new Float32Array(1000);
  pcm.fill(1, 0, 1000);
  const parts = [
    { start: 0, end: 400 },
    { start: 0, end: 300, silent: true, joinSamples: 50 },
    { start: 600, end: 1000, joinSamples: 50 },
  ];
  const out = E.renderMix2(pcm, parts, 50, 1000);
  assert.equal(out.length, 1100);
  // 段 0 body [0,350)、接缝 [350,450)、静音段 body [450,650)、接缝 [650,750)、段 2 body [750,1100)
  assert.equal(out[0], 1);
  assert.equal(out[450], 0);
  assert.equal(out[649], 0);
  // 静音段与后一段的接缝：j=0 时 A（静音）主导 → 0
  assert.equal(out[650], 0);
  assert.equal(out[750], 1);
});


test('computeMixLayout2: joinMode 强制等幅 / 等功率 / 自适应', () => {
  const parts = [
    { start: 0, end: 2000 },
    { start: 2500, end: 4500, joinMode: 'equal' },
    { start: 5000, end: 7000, joinMode: 'power' },
  ];
  const l = E.computeMixLayout2(parts, 150);
  assert.strictEqual(l.seams.length, 2);
  assert.strictEqual(l.seams[0].r, 1, '相邻剪辑 + equal → r=1');
  assert.strictEqual(l.seams[1].r, 0, 'power → r=0');
  const auto = E.computeMixLayout2([
    { start: 0, end: 2000 },
    { start: 1900, end: 3900 },
  ], 150);
  assert.ok(auto.seams[0].r > 0 && auto.seams[0].r < 1, 'auto 按重合度落在 (0,1)');
});
test('变速布局使用各片段成片长度，接缝不扣时长且静音忽略倍速', () => {
  const parts = [{ start: 1000, end: 5000, speed: 2, joinOutSamples: 200 },
    { start: 5200, end: 6201, speed: 0.75, joinInSamples: 100 },
    { start: 0, end: 300, silent: true, speed: 2, joinInSamples: 0 }];
  const layout = E.layoutMix(parts, 0);
  assert.deepEqual(layout.spans.map(({ visAt, visLen }) => [visAt, visLen]), [[0, 2000], [2000, 1335], [3335, 300]]);
  assert.deepEqual(layout.seams.map(({ tA, tB }) => [tA, tB]), [[200, 100], [0, 0]]);
  assert.equal(layout.totalSamples, 3635);
  assert.equal(parts[0].end, 5000);
});

test('变速接缝按源/成片比例取延伸，淡化在 DSP 输出后应用', (t) => {
  const dsp = require('../src/clipDsp.js');
  const calls = [];
  t.mock.method(dsp, 'processClip', (pcm, sr, opts) => {
    calls.push([pcm.length, pcm[0], pcm[pcm.length - 1], opts.speed, opts.outputLength]);
    return new Float32Array(opts.outputLength).fill(1);
  });
  const pcm = Float32Array.from({ length: 9000 }, (_, i) => i);
  const parts = [{ start: 1000, end: 5000, speed: 2, fadeIn: 200, joinOutSamples: 200 },
    { start: 6500, end: 7000, speed: 0.5, joinInSamples: 100 }];
  const mix = E.renderMix2(pcm, parts, 0, 1000);
  assert.deepEqual(calls, [[4200, 1000, 5199, 2, 2100], [600, 6400, 6999, 0.5, 1200]]);
  assert.equal(mix.length, 3000);
  assert.ok(mix[0] < mix[99]);
  assert.ok(mix[99] < mix[199]);
  assert.equal(mix[199], 1);
  assert.equal(mix[200], 1);
});
