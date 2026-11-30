/**
 * render_mix_reference.js — 阶段 2 改动前 renderMix 及其依赖的冻结副本。
 *
 * `git show 60fa5bf:src/export.js` 中 applyFades / crossfadeConcat / renderMix 的
 * 归一化副本（去掉注释与模块包装，函数体与语义等价），独立可 require，不引用
 * src/export.js，供等价性测试与基准把改动前行为锁成 ground truth。
 * 不得随候选实现修改。
 */
'use strict';

function applyFades(seg, fadeInSamples, fadeOutSamples) {
  const out = seg.slice();
  const n = out.length;
  const fi = Math.min(fadeInSamples, n);
  const fo = Math.min(fadeOutSamples, n);
  for (let i = 0; i < fi; i++) out[i] *= i / fi;
  for (let i = 0; i < fo; i++) out[n - 1 - i] *= i / fo;
  return out;
}

function crossfadeConcat(a, b, fadeSamples) {
  const fl = Math.max(0, Math.min(fadeSamples, a.length, b.length));
  const outLen = a.length + b.length - fl;
  const out = new Float32Array(outLen);
  // a 的前缀（不参与交叉）
  out.set(a.subarray(0, a.length - fl), 0);
  // 交叉区：等功率余弦曲线
  for (let i = 0; i < fl; i++) {
    const t = i / fl;
    const w = (1 - Math.cos(Math.PI * t)) / 2;
    out[a.length - fl + i] = a[a.length - fl + i] * (1 - w) + b[i] * w;
  }
  // b 的剩余部分
  out.set(b.subarray(fl), a.length);
  return out;
}

function renderMix(pcm, parts, crossfadeSamples) {
  let result = null;
  for (const p of parts) {
    if (p.end <= p.start) continue;
    let seg;
    if (p.silent) {
      seg = new Float32Array(p.end - p.start); // 全零静音段
    } else {
      seg = new Float32Array(p.end - p.start);
      // 与原曲 [0, pcm.length] 的重叠部分填充；越界区保持零（绝对区间语义）
      const s0 = Math.max(0, Math.min(pcm.length, p.start));
      const s1 = Math.max(0, Math.min(pcm.length, p.end));
      if (s1 > s0) seg.set(pcm.subarray(s0, s1), s0 - p.start);
    }
    const faded = applyFades(seg, p.fadeIn || 0, p.fadeOut || 0);
    result = result === null ? faded : crossfadeConcat(result, faded, crossfadeSamples);
  }
  return result || new Float32Array(0);
}

module.exports = { applyFades, crossfadeConcat, renderMix };
