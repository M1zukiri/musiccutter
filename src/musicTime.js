/** 音乐时间：BPM 始终以四分音符计，每格是一个完整小节的等分。 */
(function (global, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else {
    global.MC = global.MC || {};
    global.MC.musicTime = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function beatSeconds(bpm, beatUnit = 4) {
    return Number.isFinite(bpm) && bpm > 0 && Number.isFinite(beatUnit) && beatUnit > 0 ? (60 / bpm) * (4 / beatUnit) : NaN;
  }

  function barSeconds(bpm, beatsPerBar, beatUnit = 4) {
    return Number.isFinite(beatsPerBar) && beatsPerBar > 0 ? beatSeconds(bpm, beatUnit) * beatsPerBar : NaN;
  }

  /** 末格可截短；端点以小节实际边界为准，不把残缺小节重新等分。 */
  function cellEdges(start, end, barDur, resolution) {
    const edges = [start];
    const tolerance = 8 * Number.EPSILON * Math.max(1, Math.abs(start), Math.abs(end));
    for (let c = 1; c < resolution; c++) {
      const t = start + c * (barDur / resolution);
      if (t >= end - tolerance) break;
      edges.push(t);
    }
    edges.push(end);
    return edges;
  }

  function segmentSeconds(seg) {
    if (seg.bars != null || seg.cells != null) {
      const bars = seg.bars ?? 0, cells = seg.cells ?? 0;
      const res = seg.resolution || (seg.subdivision || 1) * seg.beatsPerBar;
      if (!Number.isInteger(bars) || bars < 0 || !Number.isInteger(cells) || cells < 0 || !(res > 0)) return NaN;
      return (bars + cells / res) * barSeconds(seg.bpm, seg.beatsPerBar, seg.beatUnit);
    }
    return Number.isFinite(seg.durationSec) && seg.durationSec >= 0 ? seg.durationSec : NaN;
  }

  return { beatSeconds, barSeconds, cellEdges, segmentSeconds };
});
