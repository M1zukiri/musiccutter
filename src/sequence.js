/**
 * sequence.js — 段落序列领域逻辑（纯函数，Node 可测）。
 *
 * 序列项 = 用户选中的一个或多个连续小节：
 *   { id, startBar, endBar, startTime, endTime, fadeInMs, fadeOutMs }
 *
 * ================= 时间 ↔ 小节/格 换算语义 =================
 *
 * 区间模型：
 *   - 小节 b = 半开区间 [barStart, barEnd)，相邻小节精确衔接
 *     （buildGrid 中下一小节起点取当前小节终点，同一累积值，无浮点缝隙）
 *   - 格 k（k ∈ [1, resolution]）= 小节内网格线间的半开区间
 *     [barStart + (k-1)*step, barStart + k*step)，step = barDur / resolution
 *
 * 格 → 时间（输入方向，barCellToTime）：
 *   - 起点格 k 的时间戳 = 区间起点 start_k（含起点）
 *   - 终点格 k 的时间戳 = 区间终点 end_k（“包含终点格”语义：选择到格 k 内容末尾；
 *     该值恰好是格 k+1 的起点，这是区间代数的正常结果）
 *
 * 时间 → 格（显示方向）：
 *   - timeToBarCell（通用）：t 落在半开区间 [start_k, end_k) → 格 k。
 *     起点时间戳 start_k 归格 k；终点时间戳 end_k 归格 k+1（半开区间含起点不含终点）。
 *   - timeToBarCellEnd（终点专用）：t 作为“终点格末尾”→ 含端点 (start_k, end_k] 归格 k，
 *     与“包含终点格”语义一致（终点输入换算出的 end_k 显示回格 k，而非 k+1）。
 *
 * 浮点：相邻小节边界用同一累积值、格边界用同一表达式，换算不依赖容差补丁。
 * =======================================================
 */
(function (global, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./musicTime.js'));
  } else {
    global.MC = global.MC || {};
    Object.assign(global.MC, factory(global.MC.musicTime));
  }
})(typeof self !== 'undefined' ? self : this, function (musicTime) {
  'use strict';

  let nextId = 1;

  /** 生成序列项 id。 */
  function newId() {
    return 'seg-' + nextId++;
  }

  /**
   * 通过小节号查时间范围。
   * @param {object} grid buildGrid 的返回
   * @param {number} barNumber
   * @returns {[number, number]|null} [startTime, endTime] 或 null
   */
  function barToTime(grid, barNumber) {
    if (!grid || !grid.bars || !grid.bars.length) return null;
    const bar = grid.bars.find((b) => b.barNumber === barNumber);
    return bar ? [bar.startTime, bar.endTime] : null;
  }

  function edgesOf(grid, bar) {
    if (!bar) return null;
    if (bar.cellEdges) return bar.cellEdges;
    const seg = grid.segments && grid.segments.find(s => s.bars && s.bars.some(b => b.barNumber === bar.barNumber));
    return seg && seg.resolution ? musicTime.cellEdges(bar.startTime, bar.endTime, seg.barDur || bar.endTime - bar.startTime, seg.resolution) : null;
  }

  /** 当前小节实际可选择的格数（包括非空的残格）。 */
  function barResolution(grid, barNumber) {
    const edges = edgesOf(grid, grid && grid.bars && grid.bars.find(b => b.barNumber === barNumber));
    return edges ? edges.length - 1 : null;
  }

  function barCellToTime(grid, barNumber, cell) {
    const edges = edgesOf(grid, grid && grid.bars && grid.bars.find(b => b.barNumber === barNumber));
    if (!edges || !Number.isFinite(cell)) return null;
    const c = Math.round(cell);
    if (c < 1 || c > edges.length - 1) return null;
    return [edges[c - 1], edges[c]];
  }

  function locateCell(grid, t, isEnd) {
    if (!grid || !grid.bars || !grid.bars.length || !Number.isFinite(t)) return null;
    const bars = grid.bars;
    if (t < bars[0].startTime || t > bars[bars.length - 1].endTime) return null;
    const bar = bars.find(b => isEnd ? t <= b.endTime : t < b.endTime) || bars[bars.length - 1];
    const edges = edgesOf(grid, bar);
    if (!edges || t < bar.startTime) return null;
    let cell = 1;
    while (cell < edges.length - 1 && (isEnd ? t > edges[cell] : t >= edges[cell])) cell++;
    return { bar: bar.barNumber, cell };
  }

  /** 区间起点在边界归右，终点在边界归左；最后一条线没有虚构的下一格。 */
  function timeToBarCell(grid, t) { return locateCell(grid, t, false); }
  function timeToBarCellEnd(grid, t) { return locateCell(grid, t, true); }

  /** 时长 ↔ 小节/格（格 ∈ [0, resolution-1]，0 格 = 整小节）。 */
  function durationToBarCell(durationSec, barDur, step) {
    if (barDur <= 0 || step <= 0) return { bars: 0, cells: 0 };
    const res = Math.round(barDur / step);
    let bars = Math.floor(durationSec / barDur);
    let rem = durationSec - bars * barDur;
    let cells = Math.round(rem / step);
    if (cells >= res) {
      bars += 1;
      cells = 0;
    }
    return { bars, cells };
  }

  function barCellToDuration(bars, cells, barDur, step) {
    return bars * barDur + cells * step;
  }

  /**
   * 由小节选择创建序列项（fade 用毫秒）。
   * 底层记录 = 小节/格（mode 'bars'）；startTime/endTime 为派生缓存（syncItemTimes 重算）。
   * @param {object} grid
   * @param {number} startBar
   * @param {number} endBar
   * @param {number} [fadeInMs=0]
   * @param {number} [fadeOutMs=0]
   * @returns {object|null}
   */
  function createItem(grid, startBar, endBar, fadeInMs = 0, fadeOutMs = 0) {
    if (Number(startBar) > Number(endBar)) return null;
    const s = barToTime(grid, startBar);
    const e = barToTime(grid, endBar);
    if (!s || !e) return null;
    const item = {
      id: newId(),
      mode: 'bars', // 底层记录：小节/格；时间为派生缓存
      startBar,
      startCell: 1,
      endBar,
      endCell: barResolution(grid, endBar) || 1,
      startTime: null,
      endTime: null,
      fadeInMs,
      fadeOutMs,
    };
    syncItemTimes(item, grid);
    return item;
  }

  /**
   * 同步序列项的两套语义（给定 grid）：
   *   bars 模式（底层=小节/格）→ 重算派生 startTime/endTime；
   *   time 模式（底层=秒）→ 重算派生 startBar/startCell/endBar/endCell（显示用）。
   * 单向换算，无时间↔小节往返值误差。
   * 失效规则：bars 越界（bar 不在网格 / 该小节分辨率异常）→ 派生时间置 null（下游 isEmptyItem 判 invalid），
   * 绝不保留陈旧缓存。
   */
  function syncItemTimes(item, grid) {
    if (!item || item.silent) return;
    if (!grid) { syncItemSpeed(item, grid); return; }
    for (const edge of ['start', 'end']) {
      const start = edge === 'start';
      const b = edge + 'Bar', c = edge + 'Cell', t = edge + 'Time';
      if ((item[edge + 'Mode'] || item.mode) === 'bars') {
        if (!item[c]) item[c] = start ? 1 : barResolution(grid, item[b]) || 1;
        const bounds = item[c] <= barResolution(grid, item[b]) && barCellToTime(grid, item[b], item[c]);
        item[t] = bounds ? bounds[start ? 0 : 1] : null;
      } else {
        const pos = Number.isFinite(item[t]) && (start ? timeToBarCell : timeToBarCellEnd)(grid, item[t]);
        item[b] = pos ? pos.bar : null;
        item[c] = pos ? pos.cell : null;
      }
    }
    if (item.mode === 'bars' && (item.startTime == null || item.endTime == null)) {
      item.startTime = item.endTime = null;
    }
    syncItemSpeed(item, grid);
  }

  /** 网格/参数变化后重算全部非静音段的派生缓存（音乐单位段随动；时间锚定段内容不动）。 */
  function resyncGridItems(items, grid) {
    if (!items || !grid) return;
    for (const it of items) {
      if (!it.silent) syncItemTimes(it, grid);
    }
  }

  /** bars 范围 → 派生时间范围（单向；越界/无效返回 null）。 */
  function barsRangeToTime(grid, bv) {
    if (!grid || !bv || !(bv.startBar > 0) || !(bv.endBar > 0)) return null;
    const s = barCellToTime(grid, bv.startBar, bv.startCell || 1);
    const e = barCellToTime(grid, bv.endBar, bv.endCell || 1);
    if (!s || !e) return null;
    return { startSec: s[0], endSec: e[1] };
  }

  /** time 范围 → 派生小节/格（单向；超出网格返回 null）。负时间合法：网格起点可随负 offset 为负。 */
  function timeRangeToBars(grid, tv) {
    if (!grid || !tv || !(tv.endSec > tv.startSec)) return null;
    const s = timeToBarCell(grid, tv.startSec);
    const e = timeToBarCellEnd(grid, tv.endSec);
    if (!s || !e) return null;
    return { startBar: s.bar, startCell: s.cell, endBar: e.bar, endCell: e.cell };
  }

  /** 双语义 spec 换算：以 spec.mode 语义为基准派生另一侧；返回完整 spec（两路皆携带，失败侧 null）。 */
  function rangeSpecSync(spec, grid) {
    const out = { mode: spec && spec.mode === 'time' ? 'time' : 'bars', bars: null, time: null };
    if (!spec) return out;
    if (out.mode === 'bars' && spec.bars) {
      out.bars = spec.bars;
      out.time = barsRangeToTime(grid, spec.bars);
    } else if (out.mode === 'time' && spec.time) {
      out.time = spec.time;
      out.bars = timeRangeToBars(grid, spec.time);
    }
    return out;
  }

  /**
   * 序列项 → 渲染 part（样本索引）。
   * 绝对区间语义：start/end 允许越界（负起点 = 首部静音、超出曲长 = 尾部静音），
   * 由 renderMix 负责补零；静音段（silent）整段输出零。
   * @param {object} item 序列项（{silent, durationSec} 或 {startTime,endTime}）
   * @param {number} sampleRate 导出用原始采样率
   * @returns {{start:number,end:number,fadeIn:number,fadeOut:number,silent?:boolean}}
   */
  function itemToPart(item, sampleRate) {
    const toS = (t) => Math.round(t * sampleRate);
    // 片段 DSP 与接缝：缺省全为 0 / 未指定（跟随全局交叉淡化）
    const dsp = {
      semitones: Number(item.semitones) || 0,
      gainDb: Number(item.gainDb) || 0,
      lowDb: Number(item.lowDb) || 0,
      highDb: Number(item.highDb) || 0,
    };
    // 接缝按两侧分开：joinIn = 本段与前一段的接缝（淡入接缝）、joinOut = 与后一段的接缝（淡出接缝）。
    // 旧数据只有 joinMs（语义是「进入该段的接缝」），回退给 joinIn 保持读到的听感不变。
    const toSamples = (ms) => (ms == null ? undefined : Math.max(0, Math.round((ms / 1000) * sampleRate)));
    const joinIn = toSamples(item.joinInMs != null ? item.joinInMs : item.joinMs);
    const joinOut = toSamples(item.joinOutMs);
    if (item.silent) {
      const n = Math.max(0, Math.round(item.durationSec * sampleRate));
      return {
        start: 0,
        end: n,
        fadeIn: Math.round((item.fadeInMs / 1000) * sampleRate),
        fadeOut: Math.round((item.fadeOutMs / 1000) * sampleRate),
        fadeInCurve: item.fadeInCurve,
        fadeOutCurve: item.fadeOutCurve,
        silent: true,
        semitones: dsp.semitones,
        gainDb: dsp.gainDb,
        lowDb: dsp.lowDb,
        highDb: dsp.highDb,
        joinInSamples: joinIn,
        joinOutSamples: joinOut,
        joinMode: item.joinMode || undefined,
      };
    }
    return {
      start: toS(item.startTime),
      end: toS(item.endTime),
      ...(speedOf(item) !== 1 ? { speed: speedOf(item) } : {}),
      fadeIn: Math.round((item.fadeInMs / 1000) * sampleRate),
      fadeOut: Math.round((item.fadeOutMs / 1000) * sampleRate),
      fadeInCurve: item.fadeInCurve,
      fadeOutCurve: item.fadeOutCurve,
      semitones: dsp.semitones,
      gainDb: dsp.gainDb,
      lowDb: dsp.lowDb,
      highDb: dsp.highDb,
      joinInSamples: joinIn,
      joinOutSamples: joinOut,
      joinMode: item.joinMode || undefined,
    };
  }

  /**
   * 将序列项数组转为渲染 parts（保持顺序）。
   * @param {Array} items
   * @param {number} sampleRate
   * @returns {Array}
   */
  function itemsToParts(items, sampleRate) {
    return items.map((it) => itemToPart(it, sampleRate));
  }

  function speedOf(item) {
    const speed = Number(item.speed);
    return item.silent || !Number.isFinite(speed) || speed <= 0 ? 1 : Math.max(0.5, Math.min(2, speed));
  }

  function speedMusicContext(item, grid) {
    if (!grid || item.silent || !(item.endTime > item.startTime)) return null;
    const segments = (grid.segments || []).filter(s => s.endTime > item.startTime && s.startTime < item.endTime);
    const s = segments[0];
    if (!s || !(s.barDur > 0)) return null;
    const resolution = Number(s.resolution) || Number(s.beatsPerBar) || 4;
    if (segments.some(t => t.bpm !== s.bpm || t.barDur !== s.barDur || t.beatsPerBar !== s.beatsPerBar || t.beatUnit !== s.beatUnit || (Number(t.resolution) || Number(t.beatsPerBar) || 4) !== resolution)) return null;
    if (segments[0].startTime > item.startTime + 1e-6 || segments[segments.length - 1].endTime < item.endTime - 1e-6) return null;
    const cellDur = s.barDur / resolution;
    if (segments.some((t, i) => i > 0 && (Math.abs(t.startTime - segments[i - 1].endTime) > 1e-6 || Math.abs((t.startTime - s.startTime) / s.barDur - Math.round((t.startTime - s.startTime) / s.barDur)) > 1e-6))) return null;
    return { barDur: s.barDur, cellDur, resolution };
  }

  function syncItemSpeed(item, grid) {
    if (!item || item.silent || !(item.endTime > item.startTime)) return;
    const source = item.endTime - item.startTime;
    const music = speedMusicContext(item, grid);
    let target = Number(item.targetDurationSec);
    if (item.speedMode === 'music' && music) {
      target = Number(item.targetBars) * music.barDur + Number(item.targetCells) * music.cellDur;
    }
    if ((item.speedMode === 'time' || item.speedMode === 'music') && target > 0 && Number.isFinite(target)) {
      item.speed = Math.max(0.5, Math.min(2, source / target));
      item.targetDurationSec = source / item.speed;
      if (item.speedMode === 'music' && music && Math.abs(target - item.targetDurationSec) > 1e-9) {
        item.targetBars = Math.floor(item.targetDurationSec / music.barDur);
        item.targetCells = (item.targetDurationSec - item.targetBars * music.barDur) / music.cellDur;
      }
    } else if (item.speed !== undefined) {
      item.speed = speedOf(item);
    }
  }

  function patchItemSpeed(item, patch, grid) {
    if (!item || item.silent) return false;
    const own = key => Object.prototype.hasOwnProperty.call(patch, key);
    if (own('speed')) {
      if (!(Number(patch.speed) > 0) || !Number.isFinite(Number(patch.speed))) return false;
      item.speedMode = 'speed';
      item.speed = Number(patch.speed);
    } else if (own('targetDurationSec')) {
      if (!(Number(patch.targetDurationSec) > 0) || !Number.isFinite(Number(patch.targetDurationSec))) return false;
      item.speedMode = 'time';
      item.targetDurationSec = Number(patch.targetDurationSec);
    } else if (own('targetBars') && own('targetCells')) {
      const music = speedMusicContext(item, grid);
      const bars = Number(patch.targetBars), cells = Number(patch.targetCells);
      if (!music || !Number.isFinite(bars) || !Number.isFinite(cells) || bars < 0 || cells < 0 || !(bars + cells > 0)) return false;
      item.speedMode = 'music';
      item.targetBars = bars;
      item.targetCells = cells;
    } else return false;
    syncItemSpeed(item, grid);
    return true;
  }

  /** 序列项成片时长（秒），不扣除接缝。 */
  function itemDuration(item) {
    return item.silent ? item.durationSec : (item.endTime - item.startTime) / speedOf(item);
  }

  /**
   * 序列项是否为「空段落」：无时长或与音频 [0, duration) 完全无重叠。
   * 部分重叠（如首小节负起点、末小节超长）是合法的——渲染补静音。
   * @param {object} item
   * @param {number} duration 音频总时长（秒）
   */
  function isEmptyItem(item, duration) {
    if (item.silent) return !(item.durationSec > 0);
    return !Number.isFinite(item.startTime) || !Number.isFinite(item.endTime) ||
      !(item.startTime < item.endTime && item.endTime > 0 && item.startTime < duration);
  }

  /**
   * 导出/时间轴统一过滤：剔除空段落（反向、零时长、完全落在音频之外）。
   * parts 与 layout.spans 必须基于同一列表生成，否则段索引会错位。
   * @param {Array} items
   * @param {number} duration 源音频/视频总时长（秒）
   * @returns {Array} 保持原有顺序的有效项
   */
  function validItems(items, duration) {
    return (Array.isArray(items) ? items : []).filter((it) => !isEmptyItem(it, duration));
  }

  /** 序列总时长（秒，不含交叉淡化重叠）。 */
  function totalDuration(items) {
    return items.reduce((s, it) => s + itemDuration(it), 0);
  }

  /**
   * 拼接序列进度条元数据：总时长 + 各拼接点（段边界）位置。
   * @param {Array} items 序列项（按顺序）
   * @returns {{total:number, seams:number[]}} seams 为段边界在拼接时间轴上的
   *   累计位置（不含 0 与末尾；每相邻两段之间一个拼接点）
   */
  function progressMeta(items) {
    const total = totalDuration(items);
    let acc = 0;
    const seams = [];
    for (let i = 0; i < items.length - 1; i++) {
      acc += itemDuration(items[i]);
      seams.push(acc);
    }
    return { total, seams };
  }

  /**
   * 将任意时间范围吸附到小节网格，返回小节号区间。
   * 左边界吸附到某小节起点（含该小节），右边界吸附到某小节终点（含该小节）。
   * @param {object} grid
   * @param {number} t0 秒
   * @param {number} t1 秒
   * @returns {{startBar:number, endBar:number}}
   */
  function snapRange(grid, t0, t1) {
    if (t1 < t0) {
      const tmp = t0; t0 = t1; t1 = tmp;
    }
    const bars = grid && grid.bars;
    if (!bars || !bars.length || !Number.isFinite(t0) || !Number.isFinite(t1)) return null;
    // 期望：只要与 [t0, t1] 有重叠（哪怕只覆盖一点）的小节都被选中。
    // 区间交集：b.startTime < t1 && b.endTime > t0
    const sel = bars.filter((b) => b.startTime < t1 && b.endTime > t0);
    if (sel.length) {
      return { startBar: sel[0].barNumber, endBar: sel[sel.length - 1].barNumber };
    }
    // 无重叠（t0 ≈ t1 且落在小节边界上）：取包含 t0 的小节
    const bar = bars.find((b) => t0 >= b.startTime && t0 < b.endTime);
    return bar && t0 === t1 ? { startBar: bar.barNumber, endBar: bar.barNumber } : null;
  }
  /**
   * Majdata 补空小节：空小节时长。
   * 取网格第一段 barDur（应用网格后）；无网格/段无效时回退默认（120BPM·4/4 = 2s）。
   * @param {Array<{barDur:number}>|null} segments 网格段列表
   * @param {number} [fallback=2] 回退时长（秒）
   * @returns {number} 一个小节的时长（秒）
   */
  function padBarDuration(segments, fallback = 2) {
    const f0 = segments && segments[0];
    if (!f0) return fallback;
    const sec = musicTime.barSeconds(f0.bpm, f0.beatsPerBar, f0.beatUnit);
    return Number.isFinite(sec) ? sec : (f0.barDur > 0 ? f0.barDur : fallback);
  }

  return {
    newId,
    barToTime,
    barResolution,
    barCellToTime,
    timeToBarCell,
    timeToBarCellEnd,
    durationToBarCell,
    barCellToDuration,
    createItem,
    itemToPart,
    itemsToParts,
    itemDuration,
    speedOf,
    speedMusicContext,
    syncItemSpeed,
    patchItemSpeed,
    isEmptyItem,
    validItems,
    totalDuration,
    progressMeta,
    snapRange,
    padBarDuration,
    syncItemTimes,
    resyncGridItems,
    barsRangeToTime,
    timeRangeToBars,
    rangeSpecSync,
  };
});
