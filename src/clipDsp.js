/**
 * clipDsp.js — 片段增益与低 / 高架 EQ 的纯 PCM 核心。
 *
 * 对单声道片段依次施加线性增益、低架滤波、高架滤波，返回新数组。滤波器按
 * Audio EQ Cookbook（RBJ）的双二次架式结构实现，斜率参数 Q = 1/√2。
 *
 * 参数（缺省全为 0，即完全旁路）：
 *   gainDb  线性增益        −24 … +24 dB
 *   lowDb   低架增益         −12 … +12 dB，转折频率 200 Hz
 *   highDb  高架增益         −12 … +12 dB，转折频率 4000 Hz
 *
 * 转折频率是半增益点：设定 +6 dB 时，200 Hz（低架）/ 4000 Hz（高架）处实测
 * +3 dB，直流与奈奎斯特端分别逼近 0 dB 或满增益。参数超界按边界夹取，非有限
 * 值按 0 处理；这些范围是产品滑块边界，DSP 本身对任意有限增益稳定。
 *
 * 契约：
 * - 效果全部为 0（含缺省、非有限参数、sampleRate ≤ 0、空片段）⇒ 原样返回传入
 *   的 pcm 对象，不复制、不分配。
 * - 任一效果生效 ⇒ 返回新数组，输入 pcm 不被修改；Float64Array 输入保持
 *   Float64Array，其余按 Float32Array 输出。
 * - 滤波器状态每次调用从零开始，片段之间不携带历史。
 * - 输出不做削波：增益/EQ 是线性运算，削波留给导出归一化。
 */
(function (global, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    global.MC = global.MC || {};
    Object.assign(global.MC, factory());
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const GAIN_MIN_DB = -24;
  const GAIN_MAX_DB = 24;
  const SHELF_MIN_DB = -12;
  const SHELF_MAX_DB = 12;
  const LOW_SHELF_HZ = 200;
  const HIGH_SHELF_HZ = 4000;
  const SHELF_Q = Math.SQRT1_2;

  /** 夹取到 [lo, hi]；非有限值取 0。 */
  function clampDb(value, lo, hi) {
    const v = Number(value);
    if (!isFinite(v)) return 0;
    return v < lo ? lo : v > hi ? hi : v;
  }

  /**
   * 架式滤波器系数。f0 超过 0.45·sampleRate 时按上限取，避免低采样率下
   * 转折点越过奈奎斯特。
   */
  function shelfCoeffs(sampleRate, gainDb, cornerHz, high) {
    const A = Math.pow(10, gainDb / 40);
    const f0 = Math.min(cornerHz, sampleRate * 0.45);
    const w0 = 2 * Math.PI * f0 / sampleRate;
    const cw = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * SHELF_Q);
    const ap1 = A + 1;
    const am1 = A - 1;
    const sa = 2 * Math.sqrt(A) * alpha;
    const den = high
      ? ap1 - am1 * cw + sa
      : ap1 + am1 * cw + sa;
    if (high) {
      return {
        b0: A * (ap1 + am1 * cw + sa) / den,
        b1: -2 * A * (am1 + ap1 * cw) / den,
        b2: A * (ap1 + am1 * cw - sa) / den,
        a1: 2 * (am1 - ap1 * cw) / den,
        a2: (ap1 - am1 * cw - sa) / den,
      };
    }
    return {
      b0: A * (ap1 - am1 * cw + sa) / den,
      b1: 2 * A * (am1 - ap1 * cw) / den,
      b2: A * (ap1 - am1 * cw - sa) / den,
      a1: -2 * (am1 + ap1 * cw) / den,
      a2: (ap1 + am1 * cw - sa) / den,
    };
  }

  /** 就地单级双二次（直接 II 型转置）。 */
  function runBiquad(buf, c) {
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < buf.length; i++) {
      const x = buf[i];
      const y = c.b0 * x + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
      x2 = x1; x1 = x;
      y2 = y1; y1 = y;
      buf[i] = y;
    }
  }

  /**
   * 处理一个片段。
   * @param {Float32Array|Float64Array} pcm 单声道样本，长度任意（含 0 / 1）
   * @param {number} sampleRate 采样率（Hz），≤ 0 或非有限时旁路
   * @param {{gainDb?: number, lowDb?: number, highDb?: number}} [opts]
   * @returns {Float32Array|Float64Array} 生效时为新数组，否则为传入的 pcm
   */
  function processClip(pcm, sampleRate, opts) {
    if (!pcm || typeof pcm.length !== 'number' || pcm.length === 0) return pcm;

    const o = opts || {};
    const gainDb = clampDb(o.gainDb, GAIN_MIN_DB, GAIN_MAX_DB);
    const lowDb = clampDb(o.lowDb, SHELF_MIN_DB, SHELF_MAX_DB);
    const highDb = clampDb(o.highDb, SHELF_MIN_DB, SHELF_MAX_DB);
    if (gainDb === 0 && lowDb === 0 && highDb === 0) return pcm;

    const sr = Number(sampleRate);
    if (!isFinite(sr) || sr <= 0) return pcm;

    const n = pcm.length;
    const out = pcm instanceof Float64Array ? new Float64Array(n) : new Float32Array(n);
    if (gainDb !== 0) {
      const gain = Math.pow(10, gainDb / 20);
      for (let i = 0; i < n; i++) out[i] = pcm[i] * gain;
    } else {
      out.set(pcm);
    }

    if (lowDb !== 0) runBiquad(out, shelfCoeffs(sr, lowDb, LOW_SHELF_HZ, false));
    if (highDb !== 0) runBiquad(out, shelfCoeffs(sr, highDb, HIGH_SHELF_HZ, true));
    return out;
  }

  return {
    processClip,
    clipDspSpec: {
      gainDb: { min: GAIN_MIN_DB, max: GAIN_MAX_DB, default: 0 },
      lowDb: { min: SHELF_MIN_DB, max: SHELF_MAX_DB, default: 0, cornerHz: LOW_SHELF_HZ },
      highDb: { min: SHELF_MIN_DB, max: SHELF_MAX_DB, default: 0, cornerHz: HIGH_SHELF_HZ },
      q: SHELF_Q,
    },
  };
});
