/**
 * export.js — 拼接渲染与 WAV/MP3 编码（纯函数为主，Node 可测）。
 *
 * 不依赖 OfflineAudioContext：交叉淡化、淡入淡出、拼接全部在 Float32Array
 * 层面完成，WAV/MP3 编码输出 ArrayBuffer，浏览器侧只负责触发下载。
 */
(function (global, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./analysis.js'), require('./clipDsp.js'), require('./fadeCurve.js'));
  } else {
    global.MC = global.MC || {};
    Object.assign(global.MC, factory(global.MC, global.MC, global.MC));
  }
})(typeof self !== 'undefined' ? self : this, function (analysis, clipDsp, fadeCurveLib) {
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
   * 单段淡入淡出（就地复制后修改，不改原数据）。
   * 传入曲线（`[[t,dB],…]`）时按曲线增益表渲染，否则保持线性斜坡。
   * @param {Float32Array} seg
   * @param {number} fadeInSamples
   * @param {number} fadeOutSamples
   * @param {Array<[number, number]>} [fadeInCurve]
   * @param {Array<[number, number]>} [fadeOutCurve]
   * @returns {Float32Array}
   */
  function applyFades(seg, fadeInSamples, fadeOutSamples, fadeInCurve, fadeOutCurve) {
    const out = seg.slice();
    const n = out.length;
    const fi = Math.min(fadeInSamples, n);
    const fo = Math.min(fadeOutSamples, n);
    const sample = fadeCurveLib && fadeCurveLib.sampleGains ? fadeCurveLib.sampleGains : null;
    const gainAt = fadeCurveLib && fadeCurveLib.gainAt ? fadeCurveLib.gainAt : null;
    const defaults = fadeCurveLib && fadeCurveLib.defaultCurve ? fadeCurveLib.defaultCurve : null;
    const inCurve = fadeInCurve || (defaults ? defaults('in') : null);
    const outCurve = fadeOutCurve || (defaults ? defaults('out') : null);
    const inTable = fi > 0 && sample && inCurve ? sample(inCurve, fi) : null;
    if (inTable) {
      for (let i = 0; i < fi; i++) out[i] *= inTable[i];
    } else {
      for (let i = 0; i < fi; i++) out[i] *= i / fi;
    }
    // 单个样本的淡出取区间终点增益：sampleGains 在 n=1 时只能均匀采样到 t=0
    const outTable = fo > 0 && sample && outCurve
      ? (fo === 1 && gainAt ? Float32Array.from([gainAt(outCurve, 1)]) : sample(outCurve, fo))
      : null;
    if (outTable) {
      for (let k = 0; k < fo; k++) out[n - fo + k] *= outTable[k];
    } else {
      for (let i = 0; i < fo; i++) out[n - 1 - i] *= i / fo;
    }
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
   * 段间接缝长度默认取 crossfadeSamples；段自带 joinSamples 时以它为进入该段的接缝
   * （已按源采样率取整，0 表示硬切），首段忽略。接缝占输出 2t（前后各 t 与相邻段
   * 交错），因此总长恒为 Σ段长；每段 body 占 T−t_in−t_out，spans 的 at 是 body 起点，
   * overlap 是进入该段的接缝样本数（旧字段名，等价 seamIn）。seams 给出接缝块位置。
   *
   * @param {Array<{start:number,end:number,joinSamples?:number}>} parts 已排序、按样本索引
   * @param {number} crossfadeSamples 全局默认接缝长度（样本）
   * @returns {{totalSamples:number,
   *   spans:Array<{at:number,len:number,overlap:number,seamIn:number,seamOut:number}>,
   *   seams:Array<{at:number,len:number,t:number,r:number,prev:number,next:number}>}}
   */
  function layoutMix(parts, crossfadeSamples) {
    const layout = computeMixLayout2(parts, crossfadeSamples);
    return {
      totalSamples: layout.totalSamples,
      spans: layout.spans.map((s) => ({
        at: s.at,
        len: s.len,
        visAt: s.visAt,
        visLen: s.visLen,
        overlap: s.seamIn,
        seamIn: s.seamIn,
        seamOut: s.seamOut,
      })),
      seams: layout.seams.map((s) => ({
        at: s.at,
        len: s.len,
        tA: s.tA,
        tB: s.tB,
        t: s.tA + s.tB,
        r: s.r,
        prev: s.prev,
        next: s.next,
      })),
    };
  }

  function partSpeed(part) {
    return !part.silent && Number.isFinite(part.speed) && part.speed > 0 ? part.speed : 1;
  }

  function partOutputLength(part) {
    const speed = partSpeed(part);
    const len = Math.max(0, part.end - part.start) || 0;
    return speed === 1 ? Math.floor(len) : Math.round(len / speed);
  }

  function partSourceRatio(part, outputLength) {
    return partSpeed(part) === 1 || outputLength <= 0 ? 1 : (part.end - part.start) / outputLength;
  }

  /** 布局与渲染共用的内部形式：spans 保留 part 引用，供第二遍写入。 */
  function computeMixLayout(parts, crossfadeSamples) {
    const spans = [];
    let totalSamples = 0;
    for (const p of parts) {
      if (!(p.end > p.start)) continue;
      const len = partOutputLength(p);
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
   * 接缝增益（接缝重构：交叉总长 2t，前后各 t）。
   *
   * u 为交叉进程 0→1，r 为两段素材在接缝区的重合度（0 = 互不相干、1 = 同一区间）。
   *   gA = (1−v) / √(1 − 2(1−r)·v(1−v))
   *   gB =    v  / √(1 − 2(1−r)·v(1−v))
   * 恒等式 gA² + gB² + 2r·gA·gB ≡ 1：输出功率期望不随 r 漂移。
   * r=1 退化为等幅（gA+gB=1，同源信号不被染色）；r=0 在 v=0.5 处 gA=gB=√½（等功率）。
   * @param {number} u 交叉进程 0→1
   * @param {number} r 重合度 0→1
   * @returns {{a:number,b:number}}
   */
  function seamGains(u, r) {
    const v = Math.min(1, Math.max(0, Number(u) || 0));
    const rr = Math.min(1, Math.max(0, Number.isFinite(Number(r)) ? Number(r) : 0));
    const denom = Math.sqrt(Math.max(0, 1 - 2 * (1 - rr) * v * (1 - v)));
    if (!(denom > 0)) return { a: 0, b: 0 };
    return { a: (1 - v) / denom, b: v / denom };
  }

  /** 两个样本区间的重合长度（允许负坐标，越界由调用方补零）。 */
  function overlapSamples(a0, a1, b0, b1) {
    return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
  }

  /**
   * 接缝布局：每段 = body（Ti − t_in − t_out）+ 相邻段之间长 2t 的接缝块。
   *
   * 与 layoutMix 的区别：总长恒为 ΣTi（旧布局会扣掉接缝），且接缝区由两段各自
   * 延伸到「原曲里本被剪掉」的部分组成——A 播到 a1+t、B 从前导 b0−t 开始，
   * 因此接缝里听到的是原始连续音频，而不是两段已被裁短的边缘。
   *
   * 约束（从左到右顺序夹取，绝不产生负 body）：
   *   t ≤ min(T上一段, T下一段)；某段被两侧接缝夹住时 t_in + t_out ≤ Ti。
   * @param {Array<{start:number,end:number,joinSamples?:number}>} parts 已排序、样本索引
   * @param {number} crossfadeSamples 未单段设置的接缝时长（样本）
   * @returns {{totalSamples:number,
   *   spans:Array<{part:object,at:number,len:number,seamIn:number,seamOut:number}>,
   *   seams:Array<{at:number,len:number,t:number,r:number,prev:number,next:number}>}}
   */
  function computeMixLayout2(parts, crossfadeSamples) {
    const list = [];
    for (const p of parts) if (p.end > p.start) list.push(p);
    const n = list.length;
    const lens = list.map(partOutputLength);
    const fallback = Math.max(0, Number.isFinite(crossfadeSamples) ? crossfadeSamples : 0);
    function want(v) {
      const raw = v == null ? fallback : v;
      const w = Math.max(0, Number.isFinite(raw) ? raw : 0);
      if (Math.floor(w) !== w) throw new RangeError('offset is out of bounds');
      return w;
    }
    // 每段两侧各有一个接缝：tIn = 与前一段的接缝（本段的淡入接缝）、
    // tOut = 与后一段的接缝（本段的淡出接缝）。旧数据只有 joinSamples
    // （语义是「进入该段的接缝」），回退成两侧等长以保持既有听感。
    const tIns = new Array(n).fill(0);
    const tOuts = new Array(n).fill(0);
    for (let i = 0; i < n; i++) {
      const wantIn = i > 0
        ? want(list[i].joinInSamples != null ? list[i].joinInSamples : list[i].joinSamples)
        : 0;
      const next = i + 1 < n ? list[i + 1] : null;
      const wantOut = next
        ? want(list[i].joinOutSamples != null
          ? list[i].joinOutSamples
          : (next.joinInSamples != null ? next.joinInSamples : next.joinSamples))
        : 0;
      // 两侧共享段长：先夹淡入、再用剩余空间夹淡出，最后回夹一次保证 body 不为负
      let tIn = Math.min(wantIn, lens[i]);
      let tOut = Math.min(wantOut, lens[i] - tIn);
      tIn = Math.min(tIn, lens[i] - tOut);
      tIns[i] = tIn;
      tOuts[i] = tOut;
    }
    const spans = [];
    const seams = [];
    let cursor = 0;
    for (let i = 0; i < n; i++) {
      const len = lens[i] - tIns[i] - tOuts[i];
      // visAt / visLen 是该段在成片尺上的真实可视区间：左侧接缝块的「进入段半边」属于本段，
      // 右侧接缝块的「前段半边」也属于本段，因此长度恰为成片段长 T。
      spans.push({
        part: list[i], at: cursor, len: len, seamIn: tIns[i], seamOut: tOuts[i],
        visAt: cursor - tIns[i], visLen: lens[i],
      });
      cursor += len;
      if (i + 1 < n) {
        const tA = tOuts[i];
        const tB = tIns[i + 1];
        const total = tA + tB;
        // 即使接缝长度为 0 也占一个 seam，保证 seams[i] 恒对应「段 i 与段 i+1 之间」；
        // renderMix2 在 len 为 0 时不写任何样本。
        {
          const a1 = list[i].end;
          const b0 = list[i + 1].start;
          const ratioA = partSourceRatio(list[i], lens[i]);
          const ratioB = partSourceRatio(list[i + 1], lens[i + 1]);
          const overlap = overlapSamples(a1 - tA * ratioA, a1 + tB * ratioA,
            b0 - tA * ratioB, b0 + tB * ratioB);
          // 接缝策略属于进入段：equal 强制等幅（同源不染色）、power 强制等功率、auto 按区间重合度
          const mode = list[i + 1].joinMode;
          const r = total > 0
            ? (mode === 'equal' ? 1
              : mode === 'power' ? 0
                : overlap / (total * Math.max(ratioA, ratioB)))
            : 0;
          seams.push({ at: cursor, len: total, tA: tA, tB: tB, r: r, prev: i, next: i + 1 });
          cursor += total;
        }
      }
    }
    return { totalSamples: cursor, spans: spans, seams: seams };
  }
  /** 读取源区间，越界部分补零。 */
  function readSource(pcm, from, length, to = from + length) {
    const seg = new Float32Array(length);
    const s0 = Math.max(0, Math.min(pcm.length, from));
    const s1 = Math.max(0, Math.min(pcm.length, to));
    if (s1 > s0) seg.set(pcm.subarray(s0, s1), s0 - from);
    return seg;
  }

  function processSegment(channels, part, sampleRate, outputLength) {
    const opts = {
      semitones: Number(part.semitones) || 0,
      gainDb: Number(part.gainDb) || 0,
      lowDb: Number(part.lowDb) || 0,
      highDb: Number(part.highDb) || 0,
      speed: partSpeed(part),
      outputLength,
    };
    if (opts.speed === 1 && !opts.semitones && !opts.gainDb && !opts.lowDb && !opts.highDb) return channels;
    const rendered = channels.length === 1
      ? [clipDsp.processClip(channels[0], sampleRate, opts)]
      : clipDsp.processClipChannels(channels, sampleRate, opts);
    if (rendered.some(ch => ch.length !== outputLength)) throw new Error('片段渲染长度与成片布局不一致');
    return rendered;
  }

  /** 完整成片段及其前后延伸：按源样本 / 成片样本比率换算区间，再对成片施加淡化。 */
  function buildSeamSegment(channels, span, lead, tail, sampleRate) {
    const p = span.part;
    const len = span.visLen + lead + tail;
    if (p.silent || len === 0) return channels.map(() => new Float32Array(len));
    const ratio = partSourceRatio(p, span.visLen);
    const before = Math.round(lead * ratio);
    const after = Math.round(tail * ratio);
    const sourceLength = partSpeed(p) === 1 ? len : p.end - p.start + before + after;
    const source = channels.map(pcm => readSource(pcm, p.start - before, sourceLength));
    const rendered = processSegment(source, p, sampleRate, len);
    return rendered.map(seg => applyFades(seg, p.fadeIn || 0, p.fadeOut || 0, p.fadeInCurve, p.fadeOutCurve));
  }

  /**
   * 按接缝布局渲染：body 直接写入，接缝块按 seamGains 混合两段素材。
   * 输出长度 = ΣTi；t=0 时与 renderMix 逐样本等价。
   * @param {Float32Array} pcm 完整 mono PCM
   * @param {Array} parts 同 computeMixLayout2
   * @param {number} crossfadeSamples
   * @param {number} [sampleRate] 片段 DSP 采样率；缺省时跳过增益 / EQ
   * @returns {Float32Array}
   */
  function renderMix2(pcm, parts, crossfadeSamples, sampleRate) {
    return renderMixChannels([pcm], parts, crossfadeSamples, sampleRate)[0];
  }

  function renderMixChannels(channels, parts, crossfadeSamples, sampleRate) {
    const layout = computeMixLayout2(parts, crossfadeSamples);
    const out = channels.map(() => new Float32Array(layout.totalSamples));
    const fulls = layout.spans.map((s, i) => {
      const lead = layout.seams[i - 1]?.tA || 0;
      const tail = layout.seams[i]?.tB || 0;
      return { lead, channels: buildSeamSegment(channels, s, lead, tail, sampleRate) };
    });
    for (let i = 0; i < layout.spans.length; i++) {
      const s = layout.spans[i];
      const full = fulls[i];
      const bodyStart = full.lead + s.seamIn;
      for (let c = 0; c < channels.length; c++) {
        out[c].set(full.channels[c].subarray(bodyStart, bodyStart + s.len), s.at);
      }
    }
    for (const seam of layout.seams) {
      const a = fulls[seam.prev], b = fulls[seam.next];
      const aStart = a.lead + layout.spans[seam.prev].visLen - seam.tA;
      for (let j = 0; j < seam.len; j++) {
        const g = seamGains(j / seam.len, seam.r);
        for (let c = 0; c < channels.length; c++) {
          out[c][seam.at + j] = g.a * a.channels[c][aStart + j] + g.b * b.channels[c][j];
        }
      }
    }
    return out;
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
      const seg = p.silent || s.len === 0 ? new Float32Array(s.len) : processSegment(
        [readSource(pcm, p.start, partSpeed(p) === 1 ? s.len : p.end - p.start, p.end)], p, sampleRate, s.len)[0];
      const faded = applyFades(seg, p.fadeIn || 0, p.fadeOut || 0, p.fadeInCurve, p.fadeOutCurve);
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
    partOutputLength,
    partSourceRatio,
    renderMix,
    seamGains,
    computeMixLayout2,
    renderMix2,
    renderMixChannels,
    encodeWav,
    encodeMp3,
    peakNormalize,
    padSilenceStart,
    applyEdgeFades,
    toInt16,
    downloadBlob,
  };
});
