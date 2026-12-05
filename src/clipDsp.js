/**
 * 片段 DSP：保音高变速及独立变调 → 线性增益 → 低架 → 高架。
 * 非原地处理；无效果时返回原引用。滤波器状态不在片段之间共享，不做削波。
 */
(function (global, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(() => require('../lib/signalsmithStretch.js'));
  } else {
    global.MC = global.MC || {};
    Object.assign(global.MC, factory(() => global.MC.signalsmithStretch));
  }
})(typeof self !== 'undefined' ? self : this, function (getStretch) {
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
  const SPEED_MIN = 0.5;
  const SPEED_MAX = 2;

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
   * 同步处理各平面声道。outputLength 非负整数时优先，否则按输入长度 / speed 取整。
   * 变速与变调共用一次多声道分析；增益和 EQ 再分别施加到输出声道。
   */
  function processClipChannels(channels, sampleRate, opts) {
    if (!channels || !channels.length || !channels[0].length) return channels;
    const sr = Number(sampleRate);
    if (!isFinite(sr) || sr <= 0) return channels;
    const n = channels[0].length;
    if (channels.some(ch => ch.length !== n)) throw new RangeError('片段各声道长度不一致');
    const o = opts || {};
    const semitones = clampDb(o.semitones, SEMITONE_MIN, SEMITONE_MAX);
    const gainDb = clampDb(o.gainDb, GAIN_MIN_DB, GAIN_MAX_DB);
    const lowDb = clampDb(o.lowDb, SHELF_MIN_DB, SHELF_MAX_DB);
    const highDb = clampDb(o.highDb, SHELF_MIN_DB, SHELF_MAX_DB);
    const rawSpeed = Number(o.speed);
    const speed = Number.isFinite(rawSpeed) && rawSpeed > 0
      ? Math.max(SPEED_MIN, Math.min(SPEED_MAX, rawSpeed)) : 1;
    const len = Number.isSafeInteger(o.outputLength) && o.outputLength >= 0
      ? o.outputLength : Math.round(n / speed);
    const spectral = 2 ** (semitones / 12) !== 1 || len !== n;
    const filtered = gainDb !== 0 || lowDb !== 0 || highDb !== 0;
    if (!spectral && !filtered) return channels;
    if (len === 0) return channels.map(ch => ch.slice(0, 0));

    let output = channels;
    if (spectral) {
      const stretch = getStretch();
      if (!stretch) throw new Error('Signalsmith Stretch WASM 引擎不可用');
      output = stretch(channels, len, sr, semitones);
    }
    if (!filtered) return output;
    const gain = Math.pow(10, gainDb / 20);
    const low = lowDb === 0 ? null : shelfCoeffs(sr, lowDb, LOW_SHELF_HZ, false);
    const high = highDb === 0 ? null : shelfCoeffs(sr, highDb, HIGH_SHELF_HZ, true);
    return output.map(ch => {
      const buf = spectral ? ch : (ch instanceof Float64Array ? Float64Array.from(ch) : Float32Array.from(ch));
      if (gain !== 1) for (let i = 0; i < buf.length; i++) buf[i] *= gain;
      if (low) runBiquad(buf, low);
      if (high) runBiquad(buf, high);
      return buf;
    });
  }

  function processClip(pcm, sampleRate, opts) {
    if (!pcm || !pcm.length) return pcm;
    return processClipChannels([pcm], sampleRate, opts)[0];
  }

  function pitchShift(pcm, sampleRate, semitones) {
    return processClip(pcm, sampleRate, { semitones });
  }

  return {
    pitchShift,
    processClip,
    processClipChannels,
    clipDspSpec: {
      semitones: { min: SEMITONE_MIN, max: SEMITONE_MAX, default: 0, step: 0.1, inputStep: 0.01 },
      speed: { min: SPEED_MIN, max: SPEED_MAX, default: 1 },
      gainDb: { min: GAIN_MIN_DB, max: GAIN_MAX_DB, default: 0 },
      lowDb: { min: SHELF_MIN_DB, max: SHELF_MAX_DB, default: 0, cornerHz: LOW_SHELF_HZ },
      highDb: { min: SHELF_MIN_DB, max: SHELF_MAX_DB, default: 0, cornerHz: HIGH_SHELF_HZ },
      q: SHELF_Q,
    },
  };
});
