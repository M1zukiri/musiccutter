/**
 * test_mixLayout.js — 采样点布局 API 与渲染等价性（PR01，node --test）。
 *
 * 覆盖三框：默认逐样本等价与短重叠边界；Node 渲染 WAV 读回（2×2 秒@22050
 * → 87538 样本）；同长 fixture 中位耗时不超过直接父版 1.2 倍。性能项默认跳过，
 * 设 MIX_LAYOUT_PERF=1 显式运行。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const E = require('../src/export.js');
const R = require('./fixtures/render_mix_reference.js');

/* ---------- 第三框：同长 fixture 中位耗时（默认跳过，显式运行） ---------- */

// 性能项必须排在文件最前：先跑它，两个实现的 inline cache 才都只见过 bench 段形状；
// 若先跑默认等价测试，E.renderMix 会因多态形状被误判为比父版慢。

/**
 * 26a35f8:src/export.js 的直接父版 renderMix 冻结副本（阶段 2 线性混音）。
 * 性能对照用它，逐位等价 oracle 仍用 60fa5bf 的 R.renderMix。父版 applyFades
 * 与 60fa5bf 逐字一致，故复用 R.applyFades。
 */
function renderMixParent(pcm, parts, crossfadeSamples) {
  const spans = [];
  let total = 0;
  for (const p of parts) {
    if (p.end <= p.start) continue;
    const len = Math.floor(p.end - p.start) || 0;
    const fl = spans.length === 0 ? 0 : Math.max(0, Math.min(crossfadeSamples, total, len));
    if (Math.floor(fl) !== fl) throw new RangeError('offset is out of bounds');
    spans.push({ part: p, len, fl, at: total - fl });
    total += len - fl;
  }
  if (spans.length === 0) return new Float32Array(0);
  const out = new Float32Array(total);
  for (const s of spans) {
    const p = s.part;
    const seg = new Float32Array(s.len);
    if (!p.silent) {
      const s0 = Math.max(0, Math.min(pcm.length, p.start));
      const s1 = Math.max(0, Math.min(pcm.length, p.end));
      if (s1 > s0) seg.set(pcm.subarray(s0, s1), s0 - p.start);
    }
    const faded = R.applyFades(seg, p.fadeIn || 0, p.fadeOut || 0);
    if (s.fl > 0) {
      out.set(faded.subarray(s.fl), s.at + s.fl);
      for (let i = 0; i < s.fl; i++) {
        const t = i / s.fl;
        const w = (1 - Math.cos(Math.PI * t)) / 2;
        out[s.at + i] = out[s.at + i] * (1 - w) + faded[i] * w;
      }
    } else {
      out.set(faded, s.at);
    }
  }
  return out;
}

function makeBenchPcm(n) {
  const rand = mulberry32(20261203);
  const pcm = new Float32Array(n);
  for (let i = 0; i < n; i++) pcm[i] = rand() * 1.8 - 0.9;
  return pcm;
}

function makeBenchParts(total, count) {
  const parts = [];
  for (let i = 0; i < count; i++) {
    parts.push({
      start: Math.round((i * total) / count),
      end: Math.round(((i + 1) * total) / count),
      fadeIn: 0,
      fadeOut: 0,
    });
  }
  return parts;
}

function timeCallMs(fn, pcm, parts, crossfadeSamples) {
  const t0 = process.hrtime.bigint();
  fn(pcm, parts, crossfadeSamples);
  const t1 = process.hrtime.bigint();
  return Number(t1 - t0) / 1e6;
}

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

test('同长 fixture：renderMix 中位耗时不超过直接父版 1.2 倍', {
  skip: process.env.MIX_LAYOUT_PERF === '1'
    ? false
    : '墙钟基准：设置 MIX_LAYOUT_PERF=1 后显式运行 node --test tests/test_mixLayout.js',
}, () => {
  const SR = 48000;
  const TOTAL = SR * 60;
  const pcm = makeBenchPcm(TOTAL);
  const parts = makeBenchParts(TOTAL, 128);
  const crossfadeSamples = 1440; // 30 ms
  const WARMUP = 2;
  // 单次调用约 10–15 ms；201 个交替样本各取中位，配对中位仅作漂移诊断
  const REPS = 201;

  // 预热也交替执行，避免先跑一方吃满冷启动与 JIT
  for (let i = 0; i < WARMUP; i++) {
    renderMixParent(pcm, parts, crossfadeSamples);
    E.renderMix(pcm, parts, crossfadeSamples);
  }

  const parentTimes = [];
  const newTimes = [];
  // 每对相邻调用共享同一瞬时负载，比值中位比两侧独立中位更抗同机漂移
  const pairRatios = [];
  for (let i = 0; i < REPS; i++) {
    let parentMs;
    let newMs;
    if (i % 2 === 0) {
      parentMs = timeCallMs(renderMixParent, pcm, parts, crossfadeSamples);
      newMs = timeCallMs(E.renderMix, pcm, parts, crossfadeSamples);
    } else {
      newMs = timeCallMs(E.renderMix, pcm, parts, crossfadeSamples);
      parentMs = timeCallMs(renderMixParent, pcm, parts, crossfadeSamples);
    }
    parentTimes.push(parentMs);
    newTimes.push(newMs);
    pairRatios.push(newMs / parentMs);
  }

  // 计时之外验证两边输出逐位一致，保证计时比较的是同一份工作
  assertSameSamples(
    E.renderMix(pcm, parts, crossfadeSamples),
    renderMixParent(pcm, parts, crossfadeSamples),
    '性能 fixture：候选与直接父版'
  );

  const parentMedian = median(parentTimes);
  const newMedian = median(newTimes);
  const ratio = newMedian / parentMedian;
  const pairMedian = median(pairRatios);
  console.log(
    '性能门禁：父版中位 ' + parentMedian.toFixed(2) + ' ms，候选中位 ' + newMedian.toFixed(2) +
    ' ms，中位比 ' + ratio.toFixed(3) + '；配对中位比 ' + pairMedian.toFixed(3) +
    '（' + REPS + ' 个交替样本）'
  );
  assert.ok(
    ratio <= 1.2,
    '中位耗时超直接父版 1.2 倍：父版中位 ' + parentMedian.toFixed(2) + ' ms，候选中位 ' +
    newMedian.toFixed(2) + ' ms，中位比 ' + ratio.toFixed(3) + '，配对中位比 ' + pairMedian.toFixed(3)
  );
});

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

function fmtSample(v) {
  return Object.is(v, -0) ? '-0' : String(v);
}

function assertSameSamples(actual, expected, label) {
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

/**
 * 独立消费者：只依赖 layoutMix 给出的 at/len/overlap，自己填段并混合。
 * 用它对照冻结参考实现，证明布局信息足以还原渲染。
 */
function renderFromLayout(pcm, parts, crossfadeSamples) {
  const layout = E.layoutMix(parts, crossfadeSamples);
  const kept = parts.filter((p) => p.end > p.start);
  assert.equal(layout.spans.length, kept.length, '有效段数与 spans 数不一致');
  const out = new Float32Array(layout.totalSamples);
  for (let i = 0; i < kept.length; i++) {
    const p = kept[i];
    const s = layout.spans[i];
    const seg = new Float32Array(s.len);
    if (!p.silent) {
      const s0 = Math.max(0, Math.min(pcm.length, p.start));
      const s1 = Math.max(0, Math.min(pcm.length, p.end));
      if (s1 > s0) seg.set(pcm.subarray(s0, s1), s0 - p.start);
    }
    const faded = E.applyFades(seg, p.fadeIn || 0, p.fadeOut || 0);
    if (s.overlap > 0) {
      out.set(faded.subarray(s.overlap), s.at + s.overlap);
      for (let k = 0; k < s.overlap; k++) {
        const t = k / s.overlap;
        const w = (1 - Math.cos(Math.PI * t)) / 2;
        out[s.at + k] = out[s.at + k] * (1 - w) + faded[k] * w;
      }
    } else {
      out.set(faded, s.at);
    }
  }
  return { out, layout };
}

/**
 * 独立 oracle：按段顺序调用冻结的 crossfadeConcat，逐接缝取 joinSamples。
 * 不经过 layoutMix，也不经过候选 renderMix，供 joinSamples 语义对照。
 */
function renderSequential(pcm, parts, crossfadeSamples) {
  let result = null;
  for (const p of parts) {
    if (!(p.end > p.start)) continue;
    const len = Math.floor(p.end - p.start) || 0;
    const seg = new Float32Array(len);
    if (!p.silent) {
      const s0 = Math.max(0, Math.min(pcm.length, p.start));
      const s1 = Math.max(0, Math.min(pcm.length, p.end));
      if (s1 > s0) seg.set(pcm.subarray(s0, s1), s0 - p.start);
    }
    const faded = R.applyFades(seg, p.fadeIn || 0, p.fadeOut || 0);
    if (result === null) {
      result = faded;
    } else {
      const join = p.joinSamples == null ? crossfadeSamples : p.joinSamples;
      result = R.crossfadeConcat(result, faded, join);
    }
  }
  return result || new Float32Array(0);
}

/** 按约定公式逐项核对布局，并检查样本级整数与连续性。 */
function assertLayoutMatchesFormula(layout, parts, crossfadeSamples) {
  const kept = parts.filter((p) => p.end > p.start);
  assert.equal(layout.spans.length, kept.length, '有效段数应与 spans 数一致');
  let total = 0;
  for (let i = 0; i < kept.length; i++) {
    const p = kept[i];
    const s = layout.spans[i];
    const len = Math.floor(p.end - p.start) || 0;
    const join = i === 0 ? 0 : (p.joinSamples == null ? crossfadeSamples : p.joinSamples);
    const overlap = i === 0 ? 0 : Math.max(0, Math.min(join, total, len));
    assert.equal(s.len, len, 'spans[' + i + '].len');
    assert.equal(s.overlap, overlap, 'spans[' + i + '].overlap');
    assert.equal(s.at, total - overlap, 'spans[' + i + '].at');
    assert.ok(Number.isInteger(s.at) && Number.isInteger(s.len) && Number.isInteger(s.overlap),
      'spans[' + i + '] 必须全是整数样本');
    total += len - overlap;
  }
  assert.equal(layout.totalSamples, total, 'totalSamples');
}

const MIX_COUNTS = [0, 1, 2, 3, 5, 10, 50];
const MIX_PCM_LENS = [0, 1, 3, 41, 700, 2400];
const MIX_CROSSFADES = [0, 1, 2, 1440 /* 30 ms @ 48000 */, 999999 /* 远超最短段 */];

function makeDefaultCase(rand, index) {
  const n = MIX_COUNTS[index % MIX_COUNTS.length];
  const pcmLen = MIX_PCM_LENS[Math.floor(rand() * MIX_PCM_LENS.length)];
  const pcm = new Float32Array(pcmLen);
  for (let i = 0; i < pcmLen; i++) {
    const r = rand();
    if (r < 0.12) pcm[i] = -0;
    else if (r < 0.2) pcm[i] = r < 0.16 ? 1 : -1;
    else pcm[i] = rand() * 2 - 1;
  }
  const parts = [];
  let cursor = Math.floor(rand() * 200) - 100;
  for (let k = 0; k < n; k++) {
    const kind = rand();
    let len;
    if (kind < 0.08) len = 0;
    else if (kind < 0.16) len = -Math.floor(rand() * 50) - 1;
    else len = Math.floor(rand() * 5001);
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

test('layoutMix: 200 组默认组合与冻结 renderMix 逐样本等价（含 ±0）', () => {
  const rand = mulberry32(20261130);
  for (let c = 0; c < 200; c++) {
    const { pcm, parts, crossfadeSamples } = makeDefaultCase(rand, c);
    const expected = R.renderMix(pcm, parts, crossfadeSamples);
    const actual = E.renderMix(pcm, parts, crossfadeSamples);
    assertSameSamples(actual, expected, 'renderMix case#' + c);

    const { out, layout } = renderFromLayout(pcm, parts, crossfadeSamples);
    assertSameSamples(out, expected, 'layout 渲染 case#' + c);
    assertLayoutMatchesFormula(layout, parts, crossfadeSamples);
    assert.equal(layout.totalSamples, actual.length, 'totalSamples 与渲染长度不一致');
  }
});

test('layoutMix: 短重叠边界（累计长度 / 段长 / 零段 / 负接缝）', () => {
  const cf = 1000;
  const cases = [
    {
      label: '交叉被前段累计长度夹取',
      parts: [{ start: 0, end: 4 }, { start: 4, end: 14 }],
      crossfadeSamples: cf,
      spans: [{ at: 0, len: 4, overlap: 0 }, { at: 0, len: 10, overlap: 4 }],
      total: 10,
    },
    {
      label: '交叉被本段长度夹取',
      parts: [{ start: 0, end: 10 }, { start: 10, end: 13 }],
      crossfadeSamples: cf,
      spans: [{ at: 0, len: 10, overlap: 0 }, { at: 7, len: 3, overlap: 3 }],
      total: 10,
    },
    {
      label: '零交叉为直接拼接',
      parts: [{ start: 0, end: 4 }, { start: 4, end: 14 }],
      crossfadeSamples: 0,
      spans: [{ at: 0, len: 4, overlap: 0 }, { at: 4, len: 10, overlap: 0 }],
      total: 14,
    },
    {
      label: '单段忽略交叉',
      parts: [{ start: 0, end: 4 }],
      crossfadeSamples: cf,
      spans: [{ at: 0, len: 4, overlap: 0 }],
      total: 4,
    },
    {
      label: '零长段被跳过且不影响累计',
      parts: [{ start: 0, end: 4 }, { start: 2, end: 2 }, { start: 4, end: 14 }],
      crossfadeSamples: 5,
      spans: [{ at: 0, len: 4, overlap: 0 }, { at: 0, len: 10, overlap: 4 }],
      total: 10,
    },
    {
      label: '反向段被跳过',
      parts: [{ start: 0, end: 4 }, { start: 8, end: 6 }, { start: 4, end: 14 }],
      crossfadeSamples: 5,
      spans: [{ at: 0, len: 4, overlap: 0 }, { at: 0, len: 10, overlap: 4 }],
      total: 10,
    },
    {
      label: '负 joinSamples 视作硬切',
      parts: [{ start: 0, end: 4 }, { start: 4, end: 14, joinSamples: -3 }],
      crossfadeSamples: 8,
      spans: [{ at: 0, len: 4, overlap: 0 }, { at: 4, len: 10, overlap: 0 }],
      total: 14,
    },
    {
      label: 'joinSamples 超过可用长度时夹取',
      parts: [{ start: 0, end: 4 }, { start: 4, end: 14, joinSamples: 999 }],
      crossfadeSamples: 0,
      spans: [{ at: 0, len: 4, overlap: 0 }, { at: 0, len: 10, overlap: 4 }],
      total: 10,
    },
  ];
  for (const c of cases) {
    const layout = E.layoutMix(c.parts, c.crossfadeSamples);
    assert.deepEqual(layout.spans, c.spans, c.label);
    assert.equal(layout.totalSamples, c.total, c.label + '：totalSamples');
    assert.equal(E.renderMix(new Float32Array(64), c.parts, c.crossfadeSamples).length, c.total,
      c.label + '：渲染长度');
  }

  // 2 样本段与 2 样本段交叉 2：等功率权重在 i=1 为 0.5
  const pcm = Float32Array.from([0, 0, 1, 1]);
  const out = E.renderMix(pcm, [{ start: 0, end: 2 }, { start: 2, end: 4 }], 2);
  assertSameSamples(out, Float32Array.from([0, 0.5]), '短段交叉权重');
});

test('layoutMix: joinSamples 属于进入该段的接缝（首段忽略、0 为硬切）', () => {
  const base = { start: 0, end: 4 };
  const layout = E.layoutMix([
    { ...base, joinSamples: 7 },
    { start: 4, end: 8, joinSamples: 0 },
    { start: 8, end: 12, joinSamples: 2 },
    { start: 12, end: 16 },
  ], 3);
  assert.deepEqual(layout.spans, [
    { at: 0, len: 4, overlap: 0 },
    { at: 4, len: 4, overlap: 0 },
    { at: 6, len: 4, overlap: 2 },
    { at: 7, len: 4, overlap: 3 },
  ], '首段 joinSamples 忽略、显式 0 硬切、缺省继承全局');
  assert.equal(layout.totalSamples, 11);

  // 硬切与 4 样本交叉的可听差异：前段全 0，后段全 1
  const pcm = Float32Array.from([0, 0, 0, 0, 1, 1, 1, 1]);
  const cut = E.renderMix(pcm, [
    { start: 0, end: 4 },
    { start: 4, end: 8, joinSamples: 0 },
  ], 4);
  assertSameSamples(cut, Float32Array.from([0, 0, 0, 0, 1, 1, 1, 1]), 'joinSamples=0 硬切');
  const fade = E.renderMix(pcm, [
    { start: 0, end: 4 },
    { start: 4, end: 8, joinSamples: 4 },
  ], 0);
  assert.equal(fade.length, 4);
  assert.equal(fade[0], 0);
  assert.ok(Math.abs(fade[1] - 0.1464466) < 1e-6, 'i=1 等功率权重 0.1464');
  assert.ok(Math.abs(fade[2] - 0.5) < 1e-6);
  assert.ok(Math.abs(fade[3] - 0.8535534) < 1e-6);

  // null 与缺省同义；0 不是缺省
  const nullJoin = E.layoutMix([{ start: 0, end: 4 }, { start: 4, end: 8, joinSamples: null }], 3);
  assert.equal(nullJoin.spans[1].overlap, 3);
  const zeroJoin = E.layoutMix([{ start: 0, end: 4 }, { start: 4, end: 8, joinSamples: 0 }], 3);
  assert.equal(zeroJoin.spans[1].overlap, 0);
});

test('layoutMix: joinSamples 随机组合与逐段 crossfadeConcat oracle 逐样本一致', () => {
  const rand = mulberry32(20261201);
  const joins = [undefined, 0, 1, 2, 7, 64, 5000];
  for (let c = 0; c < 120; c++) {
    const pcmLen = Math.floor(rand() * 600);
    const pcm = new Float32Array(pcmLen);
    for (let i = 0; i < pcmLen; i++) pcm[i] = rand() * 2 - 1;
    const parts = [];
    let cursor = -10;
    const n = Math.floor(rand() * 6);
    for (let k = 0; k < n; k++) {
      const len = Math.floor(rand() * 120);
      const start = cursor;
      parts.push({
        start,
        end: start + len,
        fadeIn: rand() < 0.3 ? 1 : 0,
        fadeOut: rand() < 0.3 ? 1 : 0,
        silent: rand() < 0.2,
        joinSamples: joins[Math.floor(rand() * joins.length)],
      });
      cursor = start + len + Math.floor(rand() * 20);
    }
    const crossfadeSamples = [0, 1, 3, 17, 5000][Math.floor(rand() * 5)];
    const expected = renderSequential(pcm, parts, crossfadeSamples);
    const actual = E.renderMix(pcm, parts, crossfadeSamples);
    assertSameSamples(actual, expected, 'join case#' + c);
    const { out, layout } = renderFromLayout(pcm, parts, crossfadeSamples);
    assertSameSamples(out, expected, 'join layout 渲染 case#' + c);
    assertLayoutMatchesFormula(layout, parts, crossfadeSamples);
  }
});

test('layoutMix: 空 / 无效段与非法交叉长度', () => {
  assert.deepEqual(E.layoutMix([], 5), { totalSamples: 0, spans: [] });

  const invalid = E.layoutMix([
    { start: 0, end: 0 },
    { start: 8, end: 2 },
    { start: NaN, end: NaN },
    { start: 1.2, end: 6.9 },
  ], 1000);
  assert.deepEqual(invalid.spans, [{ at: 0, len: 5, overlap: 0 }], '无效段不占 spans，段长向下取整');
  assert.equal(invalid.totalSamples, 5);

  assert.throws(
    () => E.layoutMix([{ start: 0, end: 4 }, { start: 4, end: 8 }], 2.5),
    /offset is out of bounds/,
    '非整数有效交叉长度应报 RangeError'
  );
  assert.throws(
    () => E.layoutMix([{ start: 0, end: 4 }, { start: 4, end: 8, joinSamples: 2.5 }], 0),
    /offset is out of bounds/,
    '非整数 joinSamples 应报 RangeError'
  );
  // 首段忽略 joinSamples，单段不触发交叉检查
  assert.equal(E.layoutMix([{ start: 0, end: 4, joinSamples: 2.5 }], 2.5).totalSamples, 4);
});

test('layoutMix: 不改写 parts，每次返回独立的 spans 对象', () => {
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
  assert.deepEqual(Object.keys(a.spans[0]).sort(), ['at', 'len', 'overlap']);
});

/* ---------- 第二框：Node 渲染 WAV 读回 ---------- */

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

test('Node 渲染 WAV 读回：2×2 秒@22050 → 87538 样本', () => {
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
  const mix = E.renderMix(pcm, parts, crossfadeSamples);
  assert.equal(layout.totalSamples, 87538);
  assert.equal(mix.length, layout.totalSamples);
  assert.equal(mix.length, sr * 4 - 662);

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
    for (const f of [tmp + '.f32.wav', tmp + '.i16.wav']) {
      try { fs.unlinkSync(f); } catch (e) { /* 已删除 */ }
    }
  }
});
