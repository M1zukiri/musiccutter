/**
 * clipDsp.js — 片段变调、增益与低 / 高架 EQ 的纯 PCM 核心。
 *
 * 对单声道片段依次施加变调、线性增益、低架滤波、高架滤波，返回新数组。滤波器按
 * Audio EQ Cookbook（RBJ）的双二次架式结构实现，斜率参数 Q = 1/√2。
 *
 * 参数（缺省全为 0，即完全旁路）：
 *   semitones 变调（半音）   −12 … +12，整数
 *   gainDb  线性增益        −24 … +24 dB
 *   lowDb   低架增益         −12 … +12 dB，转折频率 200 Hz
 *   highDb  高架增益         −12 … +12 dB，转折频率 4000 Hz
 *
 * 转折频率是半增益点：设定 +6 dB 时，200 Hz（低架）/ 4000 Hz（高架）处实测
 * +3 dB，直流与奈奎斯特端分别逼近 0 dB 或满增益。参数超界按边界夹取，非有限
 * 值按 0 处理；这些范围是产品滑块边界，DSP 本身对任意有限增益稳定。
 *
 * 变调是「变调不变速」：WSOLA 时间拉伸 + 线性重采样，输出长度恒等于输入长度，
 * 片段在成片时间轴上的位置与时长都不变。顺序是先变调后增益/EQ，滤波器转折点
 * 因此落在变调后的音高上。WSOLA 是时域波形相似重叠相加：对 ±2 半音几乎不可闻，
 * ±5 起瞬态变软，±12 会有明显金属感——这是算法的固有局限，界面文案需提示。
 *
 * 契约：
 * - 效果全部为 0（含缺省、非有限参数、sampleRate ≤ 0、空片段）⇒ 原样返回传入
 *   的 pcm 对象，不复制、不分配。
 * - 任一效果生效 ⇒ 返回新数组，输入 pcm 不被修改；Float64Array 输入保持
 *   Float64Array，其余按 Float32Array 输出。
 * - 变调后输出长度恒等于输入长度（逐样本对齐成片区间）。
 * - 短于两个 WSOLA 帧（2048 样本）的片段无法变调，按旁路处理。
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
  const SEMITONE_MIN = -12;
  const SEMITONE_MAX = 12;
  const PITCH_FRAME = 1024;   // WSOLA 帧长（样本），约 23 ms @44.1 kHz
  const PITCH_TOL = 128;      // 对齐搜索半径（样本）
  const PITCH_CORR_STEP = 2;  // 互相关降采样步长

  /** 夹取到 [lo, hi]；非有限值取 0。 */
  function clampDb(value, lo, hi) {
    const v = Number(value);
    if (!isFinite(v)) return 0;
    return v < lo ? lo : v > hi ? hi : v;
  }

  /** 半音取整并夹取；非有限值取 0。 */
  function clampSemitone(value) {
    const v = Number(value);
    if (!isFinite(v)) return 0;
    const r = Math.round(v);
    return r < SEMITONE_MIN ? SEMITONE_MIN : r > SEMITONE_MAX ? SEMITONE_MAX : r;
  }

  /** 周期 Hann 窗：50% 重叠时相加恒为 1，无需幅度补偿。 */
  function hannWindow(n) {
    const w = new Float32Array(n);
    for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
    return w;
  }

  /** 线性插值重采样到指定长度（保持数组类型）。 */
  function resampleTo(pcm, outLen) {
    const out = pcm instanceof Float64Array ? new Float64Array(outLen) : new Float32Array(outLen);
    const ratio = pcm.length / outLen;
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const idx = Math.min(Math.floor(pos), pcm.length - 1);
      const frac = pos - idx;
      const a = pcm[idx];
      const b = idx + 1 < pcm.length ? pcm[idx + 1] : a;
      out[i] = a + (b - a) * frac;
    }
    return out;
  }

  /**
   * WSOLA 时间拉伸：把 x 拉伸成 outLen 个样本（rate = x.length / outLen）。
   * 合成窗只有一层 Hann，50% 重叠时窗口和恒为 1；末尾不足一帧的区间用实际
   * 窗和归一化，避免尾部落差。
   */
  function wsolaStretch(x, outLen) {
    const n = x.length;
    const frame = Math.min(PITCH_FRAME, n);
    const hopOut = Math.max(1, frame >> 1);
    const overlap = frame - hopOut;
    const win = hannWindow(frame);
    const out = x instanceof Float64Array ? new Float64Array(outLen) : new Float32Array(outLen);
    const norm = new Float32Array(outLen + frame);
    const hopIn = Math.max(1, Math.round((hopOut * n) / outLen));
    const tol = Math.min(PITCH_TOL, Math.max(0, hopIn >> 1));
    let prevPos = 0;
    for (let i = 0; i * hopOut < outLen; i++) {
      const target = Math.round(i * hopIn);
      let pos = Math.min(Math.max(0, target), Math.max(0, n - frame));
      if (i > 0 && tol > 0) {
        // 在上一帧的重叠段上找波形最连续的起点（降采样互相关即可分辨）
        const lo = Math.max(0, pos - tol);
        const hi = Math.min(n - frame, pos + tol);
        const ref = prevPos + hopOut;
        let best = -Infinity;
        let bestPos = pos;
        for (let p = lo; p <= hi; p++) {
          let acc = 0;
          for (let k = 0; k < overlap; k += PITCH_CORR_STEP) acc += x[p + k] * x[ref + k];
          if (acc > best) { best = acc; bestPos = p; }
        }
        pos = bestPos;
      }
      const start = i * hopOut;
      const limit = Math.min(frame, outLen - start);
      for (let k = 0; k < limit; k++) {
        out[start + k] += x[pos + k] * win[k];
        norm[start + k] += win[k];
      }
      prevPos = pos;
    }
    for (let i = 0; i < outLen; i++) {
      if (norm[i] > 1e-3 && Math.abs(norm[i] - 1) > 1e-3) out[i] /= norm[i];
    }
    return out;
  }

  /**
   * 变调不变速：先按 1/rate 压缩长度（音高 × rate），再 WSOLA 拉伸回原长。
   * @param {Float32Array|Float64Array} pcm
   * @param {number} sampleRate 采样率（Hz），≤ 0 或非有限时旁路
   * @param {number} semitones 半音数，取整后夹取到 −12 … +12
   * @returns {Float32Array|Float64Array} 生效时为新数组，否则为传入的 pcm
   */
  function pitchShift(pcm, sampleRate, semitones) {
    if (!pcm || typeof pcm.length !== 'number' || pcm.length === 0) return pcm;
    const semi = clampSemitone(semitones);
    if (semi === 0) return pcm;
    const sr = Number(sampleRate);
    if (!isFinite(sr) || sr <= 0) return pcm;
    if (pcm.length < PITCH_FRAME * 2) return pcm;

    const rate = Math.pow(2, semi / 12);
    const compact = resampleTo(pcm, Math.max(1, Math.round(pcm.length / rate)));
    return wsolaStretch(compact, pcm.length);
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
   * @param {{semitones?: number, gainDb?: number, lowDb?: number, highDb?: number}} [opts]
   * @returns {Float32Array|Float64Array} 生效时为新数组，否则为传入的 pcm
   */
  function processClip(pcm, sampleRate, opts) {
    if (!pcm || typeof pcm.length !== 'number' || pcm.length === 0) return pcm;

    const o = opts || {};
    const semitones = clampSemitone(o.semitones);
    const gainDb = clampDb(o.gainDb, GAIN_MIN_DB, GAIN_MAX_DB);
    const lowDb = clampDb(o.lowDb, SHELF_MIN_DB, SHELF_MAX_DB);
    const highDb = clampDb(o.highDb, SHELF_MIN_DB, SHELF_MAX_DB);
    if (semitones === 0 && gainDb === 0 && lowDb === 0 && highDb === 0) return pcm;

    const sr = Number(sampleRate);
    if (!isFinite(sr) || sr <= 0) return pcm;

    const n = pcm.length;
    let out = pcm;
    if (semitones !== 0) {
      const shifted = pitchShift(pcm, sr, semitones);
      if (shifted !== pcm) out = shifted;
    }
    if (gainDb !== 0 || lowDb !== 0 || highDb !== 0) {
      const buf = out === pcm
        ? (pcm instanceof Float64Array ? new Float64Array(n) : new Float32Array(n))
        : out;
      if (gainDb !== 0) {
        const gain = Math.pow(10, gainDb / 20);
        for (let i = 0; i < n; i++) buf[i] = out[i] * gain;
      } else if (out === pcm) {
        buf.set(pcm);
      }
      if (lowDb !== 0) runBiquad(buf, shelfCoeffs(sr, lowDb, LOW_SHELF_HZ, false));
      if (highDb !== 0) runBiquad(buf, shelfCoeffs(sr, highDb, HIGH_SHELF_HZ, true));
      out = buf;
    }
    return out;
  }

  return {
    pitchShift,
    processClip,
    clipDspSpec: {
      semitones: { min: SEMITONE_MIN, max: SEMITONE_MAX, default: 0, step: 1 },
      gainDb: { min: GAIN_MIN_DB, max: GAIN_MAX_DB, default: 0 },
      lowDb: { min: SHELF_MIN_DB, max: SHELF_MAX_DB, default: 0, cornerHz: LOW_SHELF_HZ },
      highDb: { min: SHELF_MIN_DB, max: SHELF_MAX_DB, default: 0, cornerHz: HIGH_SHELF_HZ },
      q: SHELF_Q,
    },
  };
});
