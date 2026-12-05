// 创建时间：2026-08-26 (节拍器纯逻辑模块)
/**
 * metronome.js — 节拍器时间规划纯逻辑（无 WebAudio 依赖，Node 可测）。
 *
 * 拍点语义：
 *   - BPM 固定以四分音符计；音符分母 d 对应间隔为 (60 / bpm) × 4/d。
 *   - 小节起点恒为重音，音符跨小节时在下一小节重新起拍。
 *   - 段参数（bpm/beatsPerBar/beatUnit/barDur）来自网格 segments（buildGrid 产物），
 *     拍点跨段时以段边界（小节线）为边界重新起拍。
 */
(function (global, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./musicTime.js'), require('./export.js'));
  } else {
    global.MC = global.MC || {};
    global.MC.metronome = factory(global.MC.musicTime, global.MC);
  }
})(typeof self !== 'undefined' ? self : this, function (musicTime, mix) {
  'use strict';

  const EPS = 1e-6;

  /** 拍号分母（拍点的音符定义），缺省 4（4/4）。 */
  function unitBeatOf(seg) {
    return (seg && seg.beatUnit > 0) ? seg.beatUnit : 4;
  }

  /** 默认音符单位 = 拍号分母（4/4→4，6/8→8）。 */
  function noteUnitDefault(seg, noteUnit) {
    if (noteUnit > 0) return noteUnit;
    return unitBeatOf(seg);
  }

  /** 拍号分母所指音符的时长。 */
  function beatDurOf(seg) {
    const bpm = seg && seg.bpm > 0 ? seg.bpm : 120;
    return musicTime.beatSeconds(bpm, unitBeatOf(seg));
  }

  /** 拍点间隔（秒）：beatDur × 拍号分母 / 音符单位。 */
  function clickInterval(seg, noteUnit) {
    const nu = noteUnitDefault(seg, noteUnit);
    return musicTime.beatSeconds(seg && seg.bpm > 0 ? seg.bpm : 120, nu);
  }

  /** 小节时长（秒）：barDur = beatDur × beatsPerBar。 */
  function barDurOf(seg) {
    return musicTime.barSeconds(seg && seg.bpm > 0 ? seg.bpm : 120, seg && seg.beatsPerBar > 0 ? seg.beatsPerBar : 4, unitBeatOf(seg));
  }

  /** t 所在的网格段（segments 按时间顺序，段含 startTime/endTime）；无网格返回 null。 */
  function segmentAt(segments, t) {
    if (!segments || !segments.length) return null;
    let hit = null;
    for (const seg of segments) {
      if (t >= seg.startTime && t < seg.endTime) hit = seg; // 段间边界归属下一段
    }
    // 网格前/后：前后取最近段（播放起点可能略早于首个 onset）
    if (!hit && t < segments[0].startTime) return segments[0];
    return hit || segments[segments.length - 1];
  }

  function nextInBar(start, end, t, bar, interval) {
    if (t < start) return start < end ? { t: start, accent: true } : null;
    if (t >= end) return null;
    let barIndex = Math.floor((t - start) / bar);
    if (start + barIndex * bar > t) barIndex--;
    else if (start + (barIndex + 1) * bar <= t) barIndex++;
    const downbeat = start + barIndex * bar;
    const nextBar = start + (barIndex + 1) * bar;
    let k = Math.floor((t - downbeat) / interval);
    if (downbeat + k * interval <= t) k++;
    if (downbeat + k * interval <= t) k++;
    const beat = downbeat + k * interval;
    const tol = 8 * Number.EPSILON * Math.max(1, Math.abs(beat), Math.abs(nextBar));
    const accent = beat >= nextBar - tol;
    const next = accent ? nextBar : beat;
    return next > t && next < end - tol ? { t: next, accent } : null;
  }

  /**
   * t 之后的下一拍：返回 { t, accent }（accent = 该拍是否小节首拍）。
   * 拍点序列从段起点（小节线）起，步长 clickInterval；跨段时下一拍 = 段边界。
   * t 恰在拍点上时按「返回下一拍」（调用方需传入 t - ε 以命中当前拍）。
   */
  function nextClick(segments, t, noteUnit) {
    if (!segments || !segments.length) return null;
    const seg = segmentAt(segments, t);
    const click = nextInBar(seg.startTime, seg.endTime, t, barDurOf(seg), clickInterval(seg, noteUnit));
    if (click) return click;
    // 拍点跨出段尾 → 下一段起点（小节线，重音）
    const nxt = segments[segments.indexOf(seg) + 1];
    return nxt ? { t: nxt.startTime, accent: true } : null;
  }

  /** 收集 [fromT, toT] 内的拍点序列（含 fromT 所在拍点），测试与调试用。 */
  function planClicks(segments, fromT, toT, noteUnit) {
    const out = [];
    let t = fromT - EPS;
    for (let guard = 0; guard < 10000; guard++) {
      const n = nextClick(segments, t, noteUnit);
      if (!n || n.t <= t || n.t > toT + EPS) break;
      out.push(n);
      t = n.t;
    }
    return out;
  }

  /** 拼接播放重同步判定：当前网格时间相对上次大幅回退（重复段/静音段后跳转）时，需重置拍点游标。 */
  function shouldResync(lastGrid, nowGrid, threshold = 0.05) {
    return lastGrid != null && nowGrid != null && nowGrid < lastGrid - threshold;
  }

  /** 序列项时长（秒）：静音段 durationSec，普通段 endTime − startTime（与 sequence.itemDuration 同规）。 */
  function itemDurOf(item) {
    if (!item) return 0;
    if (item.silent) return item.durationSec > 0 ? item.durationSec : 0;
    return (item.endTime != null && item.startTime != null) ? (item.endTime - item.startTime) : 0;
  }

  /** 拼接时间轴定位：mt（mix 时间）所在序列项及段内起点累计（mix 轴累计）。 */
  function mixItemAt(items, mt) {
    if (!items || !items.length) return null;
    let acc = 0;
    for (let i = 0; i < items.length; i++) {
      const d = itemDurOf(items[i]);
      if (mt < acc + d) return { item: items[i], index: i, startMix: acc };
      acc += d;
    }
    return null;
  }

  /**
   * 静音段（音乐单位 bar/beat）拍点合成：段起点（mix 轴）起，步长 = 60/bpm×4/音符单位；
   * 重音 = 段内小节边界（k=0 段起点恒重音——静音段的音乐世界从自己开始）；
   * 时间单位（sec）或 t 超出段尾返回 null（不打点）。
   */
  function nextClickInSilent(item, startMix, tMix, noteUnit) {
    if (!item || !item.silent) return null;
    const unit = item.unit;
    if (unit !== 'bar' && unit !== 'beat') return null;
    if (!(item.bpm > 0) || !(item.durationSec > 0)) return null;
    const seg = { bpm: item.bpm, beatUnit: item.beatUnit, beatsPerBar: item.beatsPerBar };
    const ci = clickInterval(seg, noteUnit);
    const bar = barDurOf(seg);
    const start = startMix != null ? startMix : 0;
    const end = start + item.durationSec;
    return nextInBar(start, end, tMix, bar, ci);
  }

  /** 按成片可视区间逐段排程 [from, to)；原曲坐标与静音段时钟独立。 */
  function mixClicks(timeline, items, sampleRate, segments, from, to, noteUnit) {
    const { parts, layout } = timeline;
    const out = [];
    const byId = new Map(items.map(item => [item.id, item]));
    // 段的可视起点 = 主体起点回退归本段的接缝半边。
    const visibleStart = (i) => {
      const span = layout.spans[i];
      return (span.visAt != null ? span.visAt : span.at - (span.seamIn || 0)) / sampleRate;
    };
    for (let i = 0; i < layout.spans.length; i++) {
      const start = visibleStart(i);
      if (start >= to) break;
      const end = i + 1 < layout.spans.length ? visibleStart(i + 1) : layout.totalSamples / sampleRate;
      if (end <= from || end <= start) continue;
      const part = parts[i], item = byId.get(part.id) || items[i];
      const origin = part.silent ? start : part.start / sampleRate;
      const lo = Math.max(from, start), hi = Math.min(to, end);
      const ratio = mix.partSourceRatio(part, layout.spans[i].visLen ?? mix.partOutputLength(part));
      let after = origin + (lo - start) * ratio - EPS;
      while (true) {
        const n = part.silent ? nextClickInSilent(item, start, after, noteUnit) : nextClick(segments, after, noteUnit);
        if (!n || !(n.t > after)) break;
        const mt = start + (n.t - origin) / ratio;
        if (mt >= hi) break;
        if (mt >= lo) out.push({ t: mt, accent: n.accent });
        after = n.t;
      }
    }
    return out;
  }

  return {
    mixClicks,
    unitBeatOf,
    noteUnitDefault,
    beatDurOf,
    clickInterval,
    barDurOf,
    segmentAt,
    nextClick,
    planClicks,
    shouldResync,
    itemDurOf,
    mixItemAt,
    nextClickInSilent,
  };
});
