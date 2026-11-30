/**
 * export.js — 拼接渲染与 WAV/MP3 编码（纯函数为主，Node 可测）。
 *
 * 不依赖 OfflineAudioContext：交叉淡化、淡入淡出、拼接全部在 Float32Array
 * 层面完成，WAV/MP3 编码输出 ArrayBuffer，浏览器侧只负责触发下载。
 */
(function (global, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./analysis.js'), require('./clipDsp.js'));
  } else {
    global.MC = global.MC || {};
    Object.assign(global.MC, factory(global.MC, global.MC));
  }
})(typeof self !== 'undefined' ? self : this, function (analysis, clipDsp) {
  'use strict';

  /** 获取 lamejs（浏览器全局 / Node require，二选一）。 */
  function getLame() {
    if (typeof lamejs !== 'undefined') return lamejs;
    if (typeof require === 'function') {
      try {
        // lamejs 在 lib/lame.min.js（UMD 包装版），Node 下可用 require 拿到
        const mod = require('../lib/lame.min.js');
        return mod && mod.Mp3Encoder ? mod : null;
      } catch (e) {
        return null;
      }
    }
    return null;
  }

  /**
   * 单段线性淡入淡出（就地复制后修改，不改原数据）。
   * @param {Float32Array} seg
   * @param {number} fadeInSamples
   * @param {number} fadeOutSamples
   * @returns {Float32Array}
   */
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
    // 交叉区：等功率余弦曲线（两端斜率平缓），避免线性交叉在段边界处
    // 的相位跳变产生爆音/锯齿音（段衔接处样本跳变可达全曲平均的 35 倍）
    for (let i = 0; i < fl; i++) {
      const t = i / fl;
      const w = (1 - Math.cos(Math.PI * t)) / 2;
      out[a.length - fl + i] = a[a.length - fl + i] * (1 - w) + b[i] * w;
    }
    // b 的剩余部分
    out.set(b.subarray(fl), a.length);
    return out;
  }

  /**
   * 采样点布局：一次遍历算出输出总长与每段的写入位置。
   *
   * 段间交叉长度默认取 crossfadeSamples；段自带 joinSamples 时以它为进入该段的接缝
   * （已按源采样率取整，0 表示硬切），首段忽略。有效交叉长度还会被当前累计输出与
   * 本段长度夹取。返回的 at / len / overlap 全是样本，结束排他；零长、反向与 NaN
   * 段不计入 spans。有效交叉长度为非整数时抛 RangeError，与逐段拼接的历史行为一致。
   *
   * @param {Array<{start:number,end:number,joinSamples?:number}>} parts 已排序、按样本索引
   * @param {number} crossfadeSamples 全局默认交叉长度（样本）
   * @returns {{totalSamples:number, spans:Array<{at:number,len:number,overlap:number}>}}
   */
  function layoutMix(parts, crossfadeSamples) {
    const layout = computeMixLayout(parts, crossfadeSamples);
    return {
      totalSamples: layout.totalSamples,
      spans: layout.spans.map((s) => ({ at: s.at, len: s.len, overlap: s.overlap })),
    };
  }

  /** 布局与渲染共用的内部形式：spans 保留 part 引用，供第二遍写入。 */
  function computeMixLayout(parts, crossfadeSamples) {
    const spans = [];
    let totalSamples = 0;
    for (const p of parts) {
      if (!(p.end > p.start)) continue;
      const len = Math.floor(p.end - p.start) || 0; // NaN 段长按 0 处理，与 Float32Array 构造一致
      let overlap = 0;
      if (spans.length > 0) {
        const join = p.joinSamples == null ? crossfadeSamples : p.joinSamples;
        overlap = Math.max(0, Math.min(join, totalSamples, len));
        // 非整数交叉长度在逐段拼接时报 RangeError（写入位置落在采样点之间），保持该失败行为
        if (Math.floor(overlap) !== overlap) throw new RangeError('offset is out of bounds');
      }
      spans.push({ part: p, at: totalSamples - overlap, len, overlap });
      totalSamples += len - overlap;
    }
    return { totalSamples, spans };
  }

  /**
   * 按 parts 顺序拼接整段音频：布局由 layoutMix 给出，再一次性分配输出并写入。
   *
   * 默认（parts 无 joinSamples / 无片段 DSP）与旧实现逐样本等价；交叉区权重、写入
   * 顺序、淡化步骤均与逐段拼接逐位相同。复制量为 O(总长)。
   * 处理顺序：源 PCM → 片段增益 / 低高架 EQ → 边缘淡化 → 接缝交叉。
   * @param {Float32Array} pcm 完整 mono PCM
   * @param {Array<{start:number,end:number,fadeIn:number,fadeOut:number,silent?:boolean,
   *        joinSamples?:number,gainDb?:number,lowDb?:number,highDb?:number}>} parts
   *        样本索引（end 排他），已按用户排序；索引允许越界——首部负区间/尾部超长
   *        部分以静音（零）填充，保证每段时长 = end − start；silent 段整段为零
   * @param {number} crossfadeSamples
   * @param {number} [sampleRate] 片段 DSP 的采样率；缺省时跳过增益 / EQ（旧调用兼容）
   * @returns {Float32Array}
   */
  function renderMix(pcm, parts, crossfadeSamples, sampleRate) {
    const layout = computeMixLayout(parts, crossfadeSamples);
    if (layout.spans.length === 0) return new Float32Array(0);

    // 整段写入；交叉区在已写入的前缀上做等功率混合
    const out = new Float32Array(layout.totalSamples);
    for (const s of layout.spans) {
      const p = s.part;
      let seg = new Float32Array(s.len);
      if (!p.silent) {
        // 与原曲 [0, pcm.length] 的重叠部分填充；越界区保持零（绝对区间语义）
        const s0 = Math.max(0, Math.min(pcm.length, p.start));
        const s1 = Math.max(0, Math.min(pcm.length, p.end));
        if (s1 > s0) seg.set(pcm.subarray(s0, s1), s0 - p.start);
        const gain = Number(p.gainDb) || 0;
        const low = Number(p.lowDb) || 0;
        const high = Number(p.highDb) || 0;
        if ((gain !== 0 || low !== 0 || high !== 0) && clipDsp && typeof clipDsp.processClip === 'function') {
          seg = clipDsp.processClip(seg, sampleRate, { gainDb: gain, lowDb: low, highDb: high });
        }
      }
      const faded = applyFades(seg, p.fadeIn || 0, p.fadeOut || 0);
      if (s.overlap > 0) {
        out.set(faded.subarray(s.overlap), s.at + s.overlap);
        for (let i = 0; i < s.overlap; i++) {
          const t = i / s.overlap;
          const w = (1 - Math.cos(Math.PI * t)) / 2;
          out[s.at + i] = out[s.at + i] * (1 - w) + faded[i] * w;
        }
      } else {
        out.set(faded, s.at);
      }
    }
    return out;
  }

  /**
   * 编码 PCM WAV，支持单声道/立体声，16/24-bit 整数与 32-bit float。
   * @param {Float32Array|Float32Array[]} input -1..1；数组为逐声道
   * @param {number} sampleRate
   * @param {number} [bitDepth=16] 16 | 24 | 32（32 为 IEEE float），非法值回退 16
   * @returns {ArrayBuffer}
   */
  function encodeWav(input, sampleRate, bitDepth = 16) {
    const channels = Array.isArray(input) ? input : [input];
    if (channels.length < 1 || channels.length > 2) {
      throw new Error('WAV 仅支持单声道/立体声（当前 ' + channels.length + ' 声道）');
    }
    const n = channels[0].length;
    for (const ch of channels) {
      if (ch.length !== n) throw new Error('WAV 各声道长度不一致');
    }
    const chCount = channels.length;
    const bd = bitDepth === 24 || bitDepth === 32 ? bitDepth : 16;
    const bytesPerSample = bd === 32 ? 4 : bd / 8;
    const blockAlign = bytesPerSample * chCount;
    const fmtCode = bd === 32 ? 3 : 1; // IEEE float | PCM
    const dataBytes = n * blockAlign;
    const buf = new ArrayBuffer(44 + dataBytes);
    const view = new DataView(buf);
    const writeStr = (off, s) => {
      for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
    };
    const writeInt24 = (off, q) => {
      const u = q < 0 ? q + 0x1000000 : q;
      view.setUint8(off, u & 0xff);
      view.setUint8(off + 1, (u >> 8) & 0xff);
      view.setUint8(off + 2, (u >> 16) & 0xff);
    };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataBytes, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, fmtCode, true);
    view.setUint16(22, chCount, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * blockAlign, true); // 字节率
    view.setUint16(32, blockAlign, true);              // 块对齐
    view.setUint16(34, bd, true);                      // 位深
    writeStr(36, 'data');
    view.setUint32(40, dataBytes, true);
    let off = 44;
    for (let i = 0; i < n; i++) {
      for (let c = 0; c < chCount; c++) {
        const v = Math.max(-1, Math.min(1, channels[c][i]));
        if (bd === 32) view.setFloat32(off, v, true);
        else if (bd === 24) writeInt24(off, Math.round(v * (v < 0 ? 0x800000 : 0x7fffff)));
        else view.setInt16(off, Math.round(v * (v < 0 ? 0x8000 : 0x7fff)), true);
        off += bytesPerSample;
      }
    }
    return buf;
  }

  /**
   * 峰值归一化：把样本峰值对齐到目标 dBFS（默认 -1）。
   * @param {Float32Array} samples -1..1
   * @param {number} [targetDb=-1] 目标峰值（dBFS，≤0）
   * @returns {Float32Array} 新数组，不改原数据
   */
  /**
   * Majdata 补空小节：在音频开头插入 durSec 秒静音。
   * @param {Float32Array} samples 拼接后 PCM
   * @param {number} durSec 静音时长（秒）；≤0 或采样率非法时返回原引用
   * @param {number} sampleRate 采样率
   * @returns {Float32Array} 新数组（前段为零），不改原数据
   */
  function padSilenceStart(samples, durSec, sampleRate) {
    if (!(durSec > 0) || !(sampleRate > 0)) return samples;
    const pad = Math.max(1, Math.round(durSec * sampleRate));
    const out = new Float32Array(samples.length + pad);
    out.set(samples, pad);
    return out;
  }

  function peakNormalize(samples, targetDb = -1) {
    let peak = 0;
    for (let i = 0; i < samples.length; i++) {
      const a = Math.abs(samples[i]);
      if (a > peak) peak = a;
    }
    if (!isFinite(peak) || peak <= 0) return Float32Array.from(samples); // 全静音/异常不放大
    const gain = Math.pow(10, targetDb / 20) / peak;
    const out = new Float32Array(samples.length);
    for (let i = 0; i < samples.length; i++) {
      out[i] = Math.max(-1, Math.min(1, samples[i] * gain));
    }
    return out;
  }

  /**
   * 导出首尾淡入淡出（整段拼接结果，线性斜率，与段落淡化同一曲线族）。
   * @param {Float32Array} samples
   * @param {number} sampleRate
   * @param {number} fadeInMs 淡入时长（毫秒，≤0 不处理）
   * @param {number} fadeOutMs 淡出时长（毫秒，≤0 不处理）
   * @returns {Float32Array} 新数组；两个时长都 ≤0 时返回原引用
   */
  function applyEdgeFades(samples, sampleRate, fadeInMs, fadeOutMs) {
    const fiMs = Math.max(0, Number(fadeInMs) || 0);
    const foMs = Math.max(0, Number(fadeOutMs) || 0);
    if (!(fiMs > 0) && !(foMs > 0)) return samples;
    const n = samples.length;
    // 两端各最多占一半，避免两个斜坡互相覆盖后整段被压成三角
    const half = Math.floor(n / 2);
    const fi = Math.min(Math.round((fiMs / 1000) * sampleRate), half);
    const fo = Math.min(Math.round((foMs / 1000) * sampleRate), half);
    const out = samples.slice();
    for (let i = 0; i < fi; i++) out[i] *= i / fi;
    for (let i = 0; i < fo; i++) out[n - 1 - i] *= i / fo;
    return out;
  }

  const MP3_SUPPORTED_SR = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000];

  /**
   * 编码 MP3，支持单声道/立体声。lamejs 不支持的目标采样率先重采样到 44100。
   * @param {Float32Array|Float32Array[]} input -1..1；数组为逐声道
   * @param {number} sampleRate
   * @param {number} [kbps=192]
   * @returns {ArrayBuffer}
   * @throws 当 lamejs 不可用时
   */
  /** Float32Array(-1..1) → Int16Array 量化（与 encodeWav 16-bit 同一规则）。 */
  function toInt16(samples) {
    const out = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i++) {
      const v = Math.max(-1, Math.min(1, samples[i]));
      out[i] = Math.round(v * (v < 0 ? 0x8000 : 0x7fff));
    }
    return out;
  }

  function encodeMp3(input, sampleRate, kbps = 192) {
    const lame = getLame();
    if (!lame) throw new Error('MP3 编码器不可用');
    const channels = Array.isArray(input) ? input : [input];
    if (channels.length < 1 || channels.length > 2) {
      throw new Error('MP3 仅支持单声道/立体声（当前 ' + channels.length + ' 声道）');
    }
    const n = channels[0].length;
    for (const ch of channels) {
      if (ch.length !== n) throw new Error('MP3 各声道长度不一致');
    }
    const targetSr = MP3_SUPPORTED_SR.indexOf(sampleRate) >= 0 ? sampleRate : 44100;
    // lamejs 的 encodeBuffer 期望 Int16Array；Float32Array 的 0.x 值会被
    // 截断为 0 导致输出静音，必须显式量化（toInt16）。
    const pcm =
      targetSr === sampleRate
        ? channels.map(toInt16)
        : channels.map((ch) => toInt16(analysis.resample(ch, sampleRate, targetSr)));
    const encoder = new lame.Mp3Encoder(pcm.length, targetSr, kbps);
    const chunks = [];
    const blockSize = 1152;
    for (let i = 0; i < pcm[0].length; i += blockSize) {
      const out =
        pcm.length === 2
          ? encoder.encodeBuffer(pcm[0].subarray(i, i + blockSize), pcm[1].subarray(i, i + blockSize))
          : encoder.encodeBuffer(pcm[0].subarray(i, i + blockSize));
      if (out.length) chunks.push(out);
    }
    const tail = encoder.flush();
    if (tail.length) chunks.push(tail);
    const total = chunks.reduce((s, c) => s + c.length, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.length;
    }
    return out.buffer;
  }

  /** 触发浏览器下载。 */
  function downloadBlob(buffer, filename, mime) {
    const blob = new Blob([buffer], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  return {
    applyFades,
    crossfadeConcat,
    layoutMix,
    renderMix,
    encodeWav,
    encodeMp3,
    peakNormalize,
    padSilenceStart,
    applyEdgeFades,
    toInt16,
    downloadBlob,
  };
});
