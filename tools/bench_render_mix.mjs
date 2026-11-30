/**
 * bench_render_mix.mjs — renderMix 线性化基准（候选 vs 冻结参考实现）。
 *
 * 参数固定：60 s / 48000 Hz mono = 2,880,000 样本；段数 10 / 100 / 400；
 * 交叉淡化 0 与 1440 样本（30 ms）。每档先预热 2 次，再计时 5 次取中位。
 * 同进程内先后运行参考实现与候选实现。默认只打印、不设置退出码。
 *
 * 用法：
 *   node tools/bench_render_mix.mjs            # 人读表格
 *   node tools/bench_render_mix.mjs --json     # 机器可读 JSON
 *   node tools/bench_render_mix.mjs --gate     # 表格 + 门禁判定（超限时退出码 1）
 */
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const candidate = require('../src/export.js');
const reference = require('../tests/fixtures/render_mix_reference.js');

const SAMPLE_RATE = 48000;
const SECONDS = 60;
const TOTAL = SAMPLE_RATE * SECONDS;
const SEGMENT_COUNTS = [10, 100, 400];
const CROSSFADES = [0, 1440]; // 0 与 30 ms @ 48000
const WARMUP = 2;
const REPS = 5;
const THRESHOLD = 0.5;
const GATED_SEGMENTS = [100, 400];

/** 确定性 PCM：xorshift32 → [-0.9, 0.9]。 */
function makePcm(n) {
  const pcm = new Float32Array(n);
  let x = 0x9e3779b9;
  for (let i = 0; i < n; i++) {
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    pcm[i] = (x / 4294967296) * 1.8 - 0.9;
  }
  return pcm;
}

/** 整条 PCM 的连续等分——总长度固定，段间无缝。 */
function makeParts(n) {
  const parts = [];
  for (let i = 0; i < n; i++) {
    parts.push({
      start: Math.round((i * TOTAL) / n),
      end: Math.round(((i + 1) * TOTAL) / n),
      fadeIn: 0,
      fadeOut: 0,
    });
  }
  return parts;
}

function timeOnce(fn, pcm, parts, crossfade) {
  const t0 = process.hrtime.bigint();
  const out = fn(pcm, parts, crossfade);
  const t1 = process.hrtime.bigint();
  return { ms: Number(t1 - t0) / 1e6, out };
}

/** 输出样本字节摘要（不计入计时）。 */
function digestOf(samples) {
  return 'sha256:' + createHash('sha256')
    .update(Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength))
    .digest('hex');
}

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

const pcm = makePcm(TOTAL);
const digest = 'sha256:' + createHash('sha256').update(Buffer.from(pcm.buffer)).digest('hex');

const rows = [];
for (const segments of SEGMENT_COUNTS) {
  const parts = makeParts(segments);
  for (const crossfade of CROSSFADES) {
    for (let w = 0; w < WARMUP; w++) {
      timeOnce(reference.renderMix, pcm, parts, crossfade);
      timeOnce(candidate.renderMix, pcm, parts, crossfade);
    }
    const refTimes = [];
    const newTimes = [];
    let refOut = null;
    let newOut = null;
    for (let r = 0; r < REPS; r++) {
      const a = timeOnce(reference.renderMix, pcm, parts, crossfade);
      const b = timeOnce(candidate.renderMix, pcm, parts, crossfade);
      refTimes.push(a.ms);
      newTimes.push(b.ms);
      refOut = a.out;
      newOut = b.out;
    }
    const refMedian = median(refTimes);
    const newMedian = median(newTimes);
    const gated = GATED_SEGMENTS.includes(segments);
    const ratio = newMedian / refMedian;
    const refDigest = digestOf(refOut);
    const newDigest = digestOf(newOut);
    const outputMatch = refDigest === newDigest;
    rows.push({
      segments,
      crossfadeSamples: crossfade,
      outputSamples: newOut.length,
      reference: { timesMs: refTimes, medianMs: refMedian, outputSamples: refOut.length, outputSha256: refDigest },
      candidate: { timesMs: newTimes, medianMs: newMedian, outputSamples: newOut.length, outputSha256: newDigest },
      outputMatch,
      ratio,
      gated,
      pass: outputMatch && (!gated || ratio <= THRESHOLD),
    });
  }
}

const gatedRows = rows.filter(r => r.gated);
const failed = gatedRows.filter(r => !r.pass);
const mismatched = rows.filter(r => !r.outputMatch);
const allPass = failed.length === 0 && mismatched.length === 0;

const report = {
  tool: 'bench_render_mix',
  meta: {
    node: process.version,
    v8: process.versions.v8,
    platform: process.platform,
    arch: process.arch,
    seconds: SECONDS,
    sampleRate: SAMPLE_RATE,
    samples: TOTAL,
    segments: SEGMENT_COUNTS,
    crossfades: CROSSFADES,
    warmup: WARMUP,
    reps: REPS,
    fadesSamples: 0,
    digest,
    threshold: THRESHOLD,
  },
  rows,
  verdict: {
    threshold: THRESHOLD,
    gatedSegments: GATED_SEGMENTS,
    gatedRows: gatedRows.length,
    failedRows: failed.map(r => ({ segments: r.segments, crossfadeSamples: r.crossfadeSamples, ratio: r.ratio })),
    outputDigestMismatch: mismatched.map(r => ({ segments: r.segments, crossfadeSamples: r.crossfadeSamples })),
    pass: allPass,
  },
};

const gate = process.argv.includes('--gate');

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(report, null, 2));
  if (gate) console.error(allPass ? '[PASS] 性能门禁' : '[FAIL] 性能门禁');
} else {
  const ms = v => v.toFixed(2).padStart(11);
  console.log('renderMix 基准 — ' + SECONDS + ' s @ ' + SAMPLE_RATE + ' Hz mono（' +
    TOTAL.toLocaleString('en-US') + ' 样本），段数 ' + SEGMENT_COUNTS.join('/') +
    '，交叉淡化 ' + CROSSFADES.map(c => c + ' 样本（' + (c / SAMPLE_RATE * 1000).toFixed(0) + ' ms）').join(' / '));
  console.log('段内淡入淡出 0 样本（两列同参，不参与判定）；预热 ' + WARMUP + ' 次，计时 ' + REPS + ' 次取中位');
  console.log(process.version + ' / V8 ' + process.versions.v8 + ' / ' + process.platform + ' ' + process.arch);
  console.log('输入摘要 ' + digest);
  console.log('');
  console.log(' 段数  交叉(样本)  参考中位(ms)  候选中位(ms)   比值(候选/参考)  判定');
  for (const r of rows) {
    const verdict = !r.gated ? '记录' : (r.pass ? 'PASS' : 'FAIL');
    console.log(
      String(r.segments).padStart(5) +
      String(r.crossfadeSamples).padStart(12) +
      ms(r.reference.medianMs) +
      ms(r.candidate.medianMs) +
      r.ratio.toFixed(3).padStart(16) +
      '  ' + verdict
    );
    if (!r.outputMatch) {
      console.log('      [输出摘要不一致] 参考 ' + r.reference.outputSha256.slice(0, 23) +
        '… / 候选 ' + r.candidate.outputSha256.slice(0, 23) + '…');
    }
  }
  console.log('');
  for (const r of rows) {
    console.log(
      '  ' + String(r.segments).padStart(3) + ' 段 × 交叉 ' + String(r.crossfadeSamples).padStart(4) +
      '：参考 [' + r.reference.timesMs.map(v => v.toFixed(2)).join(', ') + '] ms，' +
      '候选 [' + r.candidate.timesMs.map(v => v.toFixed(2)).join(', ') + '] ms，输出 ' + r.candidate.outputSamples +
      ' 样本，摘要 ' + (r.outputMatch ? '一致 ' : '不一致 ') + r.candidate.outputSha256.slice(0, 17) + '…'
    );
  }
  console.log('');
  console.log('判定（' + (gate ? '--gate：超限时设置退出码' : '仅打印，不设置退出码') + '）：' + GATED_SEGMENTS.join(' 与 ') + ' 段两档 × 交叉 ' +
    CROSSFADES.join('/') + ' 共 ' + gatedRows.length + ' 行要求候选 ≤ ' + (THRESHOLD * 100) +
    '% 参考' + (allPass ? ' —— 全部 PASS' : ' —— FAIL ' + failed.length + ' 行'));
  for (const r of failed) {
    console.log('  FAIL：' + r.segments + ' 段 × 交叉 ' + r.crossfadeSamples + '，比值 ' + r.ratio.toFixed(3));
  }
  if (gate) {
    if (allPass) {
      console.log('[PASS] 性能门禁');
    } else {
      console.log('[FAIL] 性能门禁：' + failed.length + ' 行超限，' + mismatched.length + ' 行输出摘要不一致');
    }
  }
}

if (gate) process.exitCode = allPass ? 0 : 1;
