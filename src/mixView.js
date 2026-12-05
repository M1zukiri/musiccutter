/**
 * mixView.js — 成片尺与选段检查器（拍尺剪辑台 PR04）。
 *
 * 界面只消费传入的布局，不自己推导第二份时间轴：
 *   layout = { totalSamples, spans: [{ at, len, overlap }] }  // 全部为输出采样点，结束排他
 *   items  = [{ id, name?, silent?, gainDb?, lowDb?, highDb?,
 *               fadeInMs?, fadeOutMs?, joinInMs?, joinOutMs?,
 *               speed?, speedMode?, targetDurationSec?, targetBars?, targetCells?,
 *               speedGrid?: { barDur, cellDur }, // 秒；无网格或跨节拍基准时为 null
 *               source?: { label?, startSec?, endSec? } }]
 *
 * 约定：
 *   - 段位置（left/width）、成片时间、接缝样本数全部来自 layout；sampleRate 只用于显示换算。
 *   - items 与 layout.spans 按数组顺序一一对应（布局里没有 id），顺序由宿主保证。
 *   - gainDb ±24 dB，lowDb / highDb ±12 dB（PR02 核心），缺省 0，不改写调用方数据。
 *   - joinInMs 是本段与前一段的接缝（淡入接缝），joinOutMs 是本段与后一段的接缝（淡出接缝）：
 *     显式 0 为硬切；未提供（null）表示跟随对侧的实际值（同一接缝两侧默认等长）。
 *     恢复继承用 onPatch(id, { joinInMs: null }) / onPatch(id, { joinOutMs: null })。
 *   - 两侧接缝共享段长：本侧上限 = 段长 − 另一侧实际占用（首段无 joinIn、末段无 joinOut）。
 *   - 极短段（宽 < 2%）另有编号清单，键盘/鼠标都能选中，时间轴本身不设最小宽度。
 *   - 拖动中按 Esc 取消（document 级监听，焦点在界面外也生效），不提交、恢复绘制与 ARIA。
 *   - 所有修改经 onPatch(id, patch) 回传，patch 只含被改字段；本模块不拥有数据模型。
 *
 * 用法：
 *   const view = MC.mixView.create(mount, {
 *     sampleRate, layout, items, selectedId,
 *     T,                                   // 注入 i18n 文案函数
 *     onSelect(id), onPatch(id, patch), onPreviewSeam(seam),
 *   });
 *   view.setLayout(layout); view.setItems(items); view.setSelected(id);
 *   view.setPlayhead(sampleOrNull); view.destroy();
 */
(function (global, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    global.MC = global.MC || {};
    global.MC.mixView = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const FADE_MAX_MS = 5000;
// 成片尺上极短段的最小可视宽度（px）：低于它按 6px 竖条画，并用斜纹表示被压缩
const MIN_SEG_PX = 6;
  const GAIN_DB_MIN = -24;
  const GAIN_DB_MAX = 24;
  const EQ_DB_MIN = -12;
  const EQ_DB_MAX = 12;
  const SEMITONE_MIN = -12;
  const SEMITONE_MAX = 12;
  const MIN_SPEED = 0.5;
  const MAX_SPEED = 2;
  const STEP_MS = 10;
  const STEP_MS_BIG = 100;
  const STEP_MS_PAGE = 1000;

  const FIELDS = {
    gainDb: { min: GAIN_DB_MIN, max: GAIN_DB_MAX, step: 0.1, kind: 'db', labelKey: 'mix.gain' },
    lowDb: { min: EQ_DB_MIN, max: EQ_DB_MAX, step: 0.1, kind: 'db', labelKey: 'mix.low' },
    highDb: { min: EQ_DB_MIN, max: EQ_DB_MAX, step: 0.1, kind: 'db', labelKey: 'mix.high' },
    semitones: { min: SEMITONE_MIN, max: SEMITONE_MAX, step: 0.01, kind: 'st', labelKey: 'mix.pitch' },
    fadeInMs: { min: 0, max: FADE_MAX_MS, step: STEP_MS, kind: 'ms', labelKey: 'mix.fadeIn' },
    fadeOutMs: { min: 0, max: FADE_MAX_MS, step: STEP_MS, kind: 'ms', labelKey: 'mix.fadeOut' },
    joinInMs: { min: 0, max: 0, step: STEP_MS, kind: 'ms', labelKey: 'mix.joinIn' },
    joinOutMs: { min: 0, max: 0, step: STEP_MS, kind: 'ms', labelKey: 'mix.joinOut' },
  };

  const STYLE_ID = 'mixview-style';
  const STYLE_TEXT = [
    '.mixview{--mv-fg:var(--text-primary,#173543);--mv-mute:var(--text-secondary,#4b646a);',
    '--mv-line:var(--border-subtle,#afc2bd);--mv-accent:var(--accent,#145da2);',
    '--mv-on-accent:var(--accent-fg,#ffffff);--mv-panel:var(--panel,#f8faf5);',
    '--mv-paper:var(--wave-bg,#d2e5de);',
    'display:grid;grid-template-columns:minmax(0,1fr) 320px;',
    'grid-template-areas:"head head" "lane insp" "prog insp" "list insp";',
    'gap:8px 12px;padding:10px;border:1px solid var(--mv-line);',
    'border-radius:3px;background:var(--mv-panel);color:var(--mv-fg);',
    "font:13px/1.45 'Microsoft YaHei','PingFang SC',sans-serif}",
    '.mixview [hidden]{display:none!important}',
    '@media (max-width:900px){.mixview{grid-template-columns:1fr;',
    'grid-template-areas:"head" "lane" "prog" "list" "insp"}',
    '.mv-inspector{border-left:0;border-top:1px solid var(--mv-line)}}',
    '.mv-head{grid-area:head;display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap}',
    '.mv-title{margin:0;font-size:15px;letter-spacing:.02em}',
    '.mv-summary{font:12px Consolas,monospace;color:var(--mv-mute);font-variant-numeric:tabular-nums}',
    '.mv-lane-wrap{grid-area:lane;display:flex;flex-direction:column;gap:2px;min-width:0}',
    '.mv-lane{position:relative;height:56px;margin:0 10px;background:var(--mv-paper);',
    'border:1px solid var(--mv-line)}',
    '.mv-seg{position:absolute;top:0;bottom:0;min-width:0}',
    '.mv-seg.is-thin .mv-seg-btn{padding:0;border-right:0;',
    'background:repeating-linear-gradient(45deg,var(--mv-accent) 0 2px,transparent 2px 4px);opacity:.7}',
    '.mv-seg.is-thin .mv-letter,.mv-seg.is-thin .mv-name,.mv-seg.is-thin .mv-dur{display:none}',
    '.mv-seg-btn{position:absolute;inset:0;display:flex;align-items:center;gap:4px;padding:0 6px;',
    'overflow:hidden;background:transparent;border:0;border-right:1px solid var(--mv-line);',
    'color:inherit;font:inherit;text-align:left;cursor:pointer}',
    '.mv-seg-btn:hover{background:rgba(127,127,127,.14)}',
    '.mv-seg.is-selected .mv-seg-btn{box-shadow:inset 0 0 0 2px var(--mv-accent)}',
    '.mv-letter{display:inline-grid;place-items:center;flex:0 0 auto;width:16px;height:16px;',
    'border:1px solid var(--mv-line);font:700 10px Consolas,monospace}',
    '.mv-seg.is-selected .mv-letter{background:var(--mv-accent);border-color:var(--mv-accent);',
    'color:var(--mv-on-accent)}',
    '.mv-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.mv-seg.is-silent .mv-name{color:var(--mv-mute)}',
    '.mv-dur{flex:0 0 auto;margin-left:auto;font:11px Consolas,monospace;color:var(--mv-mute)}',
    '.mv-fade{position:absolute;bottom:0;height:10px;pointer-events:none;opacity:.55}',
    '.mv-fade-in{left:0;background:linear-gradient(90deg,var(--mv-accent),transparent)}',
    '.mv-fade-out{right:0;background:linear-gradient(270deg,var(--mv-accent),transparent)}',
    '.mv-handle{position:absolute;width:14px;height:14px;background:var(--mv-accent);',
    'border-radius:2px;cursor:ew-resize;z-index:4;touch-action:none;pointer-events:auto;',
    'box-shadow:0 0 0 1px var(--mv-paper);display:grid;place-items:center;',
    'color:var(--mv-on-accent);font:9px/1 Consolas,monospace}',
    '.mv-hi::before{content:"▸"}',
    '.mv-ho::before{content:"◂"}',
    '.mv-hji::before{content:"⇤"}',
    '.mv-hjo::before{content:"⇥"}',
    '.mv-handle[aria-disabled="true"]{opacity:.4;cursor:default;pointer-events:none}',
    '.mv-hi{left:0;bottom:0;transform:translateX(-50%)}',
    '.mv-ho{right:0;bottom:14px;transform:translateX(50%)}',
    '.mv-hji{left:0;top:1px;transform:translateX(-50%);width:12px;height:14px;border-radius:0 0 3px 3px}',
    '.mv-hjo{right:0;top:1px;transform:translateX(50%);width:12px;height:14px;border-radius:0 0 3px 3px}',
    '.mv-tip{position:absolute;left:50%;bottom:14px;transform:translateX(-50%);padding:1px 5px;',
    'border:1px solid var(--mv-line);background:var(--mv-panel);font:11px Consolas,monospace;',
    'white-space:nowrap;opacity:0;pointer-events:none;z-index:6}',
    '.mv-handle:hover .mv-tip,.mv-handle:focus-visible .mv-tip,.mv-handle.is-dragging .mv-tip{opacity:1}',
    '.mv-playhead{position:absolute;top:-2px;bottom:-2px;width:2px;background:var(--mv-accent);',
    'pointer-events:none;z-index:5}',
    '.mv-axis{position:relative;height:16px;margin:0 10px;font:11px Consolas,monospace;color:var(--mv-mute)}',
    '.mv-tick{position:absolute;top:0;transform:translateX(-50%);white-space:nowrap}',
    '.mv-tick.is-start{transform:none}',
    '.mv-tick.is-end{transform:translateX(-100%)}',
    '.mv-progress{grid-area:prog;min-width:0;align-self:start}',
    '.mv-progress[hidden]{display:none!important}',
    '.mv-list{grid-area:list;min-width:0;display:flex;flex-direction:column;gap:6px;',
    'align-content:start;padding:0 10px 2px}',
    '.mv-empty{grid-area:lane;padding:14px;text-align:center;color:var(--mv-mute);font-size:12px}',
    '.mv-inspector{grid-area:insp;display:flex;flex-direction:column;gap:6px;padding:8px 10px;',
    'border-left:1px solid var(--mv-line);min-width:0}',
    '.mv-insp-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}',
    '.mv-tag{font:700 10px Consolas,monospace;letter-spacing:.08em;color:var(--mv-fg)}',
    '.mv-insp-title{margin:0;font-size:15px}',
    '.mv-insp-letter{color:var(--mv-fg)}',
    '.mv-note{color:var(--mv-mute);font-size:11px}',
    '.mv-status{margin:0;font-size:11px;color:var(--mv-mute)}',
    '.mv-map{display:flex;flex-wrap:wrap;gap:2px 12px;margin:0}',
    '.mv-map div{display:inline-flex;align-items:baseline;gap:4px;padding:0;border:0;background:transparent}',
    '.mv-map dt{color:var(--mv-mute);font-size:12px}',
    '.mv-map dd{margin:0;font:12px Consolas,monospace;font-variant-numeric:tabular-nums}',
    '.mv-fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:4px 6px}',
    '.mv-field[data-mv-row="fadeInMs"],.mv-field[data-mv-row="fadeOutMs"],',
    '.mv-field[data-mv-row="joinInMs"],.mv-field[data-mv-row="joinOutMs"],',
    '.mv-mode-row,.mv-field[data-mv-row="semitones"],.mv-speed{grid-column:1/-1}',
    '.mv-pitch-slider{flex:1 1 45px;min-width:40px;margin:0 5px;accent-color:var(--mv-accent)}',
    '.mv-speed{display:grid;gap:4px}',
    '.mv-speed .mv-input{width:50px}',
    '.mv-speed .mv-field{flex-wrap:wrap}',
    '.mv-speed-entry{display:flex;align-items:center;gap:4px}',
    '.mv-speed-entry-music{flex:1 0 100%;justify-content:flex-end}',
    '.mv-speed select{color:inherit}',
    '.mv-speed-readout{margin:0;color:var(--mv-mute);font:11px Consolas,monospace}',
    '.mv-group{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:4px 8px}',
    '.mv-group-title{grid-column:1/-1;margin:2px 0 0;font:700 10px Consolas,monospace;',
    'letter-spacing:.08em;color:var(--mv-mute)}',
    '@media (max-width:520px){.mv-group{grid-template-columns:1fr}}',
    '@media (max-width:900px){.mv-fields{grid-template-columns:repeat(3,minmax(0,1fr))}}',
    '.mv-field{display:flex;align-items:center;gap:3px;min-width:0;',
    'border:1px solid var(--mv-line);border-radius:2px;padding:2px 6px;background:var(--mv-paper)}',
    '.mv-field-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;color:var(--mv-mute);font-size:12px;white-space:nowrap}',
    '.mv-input{flex:0 0 auto;width:48px;background:transparent;border:1px solid var(--mv-line);color:inherit;',
    'font:12px Consolas,monospace;padding:1px 4px;border-radius:2px;text-align:right;',
    'font-variant-numeric:tabular-nums}',
    '.mv-input:disabled{opacity:.45}',
    '.mv-input.mv-invalid{animation:mixInvalid 460ms ease-out}',
    '@keyframes mixInvalid{30%,70%{border-color:var(--danger);box-shadow:0 0 0 2px var(--danger)}}',
    '.mv-unit{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--mv-mute);font-size:11px}',
    '.mv-unit-sel{flex:0 0 auto;min-width:38px;padding:0 2px;border:1px solid var(--mv-line);border-radius:2px;background:var(--mv-paper);color:var(--mv-ink);font:11px/1.6 Consolas,monospace}',
    '.mv-inherit{flex:0 0 auto;padding:1px 5px;border:1px solid var(--mv-line);border-radius:2px;',
    'background:transparent;color:var(--mv-mute);font-size:11px;font-family:inherit;cursor:pointer}',
    '.mv-inherit:hover{border-color:var(--mv-accent);color:var(--mv-fg)}',
    '.mv-curve{flex:0 0 auto;padding:1px 6px;border:1px solid var(--mv-line);border-radius:2px;',
    'background:transparent;color:var(--mv-mute);font-size:11px;font-family:inherit;cursor:pointer}',
    '.mv-curve:hover:not(:disabled){border-color:var(--mv-accent);color:var(--mv-fg)}',
    '.mv-curve.is-custom{border-color:var(--mv-accent);color:var(--mv-accent)}',
    '.mv-curve:disabled{opacity:.45;cursor:default}',
    '.mv-join-hint{margin:0;color:var(--mv-mute);font-size:11px}',
    '.mv-preview{align-self:flex-start;padding:2px 10px;border:1px solid var(--mv-line);',
    'border-radius:2px;background:transparent;color:inherit;font-size:12px;font-family:inherit;cursor:pointer}',
    '.mv-preview:hover:not(:disabled){border-color:var(--mv-accent);color:var(--mv-fg)}',
    '.mv-preview:disabled{opacity:.45;cursor:default}',
    '.mv-handle:focus-visible,.mv-seg-btn:focus-visible,.mv-input:focus-visible,',
    '.mv-preview:focus-visible,.mv-inherit:focus-visible{',
    'outline:2px solid var(--mv-accent);outline-offset:2px}',
  ].join('');

  // ---------------------------------------------------------------- 纯函数

  function clamp(value, lo, hi) {
    return value < lo ? lo : (value > hi ? hi : value);
  }

  function trimDb(value) {
    return Math.round(value * 10) / 10;
  }

  function formatClock(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '—';
    const m = Math.floor(sec / 60);
    const s = sec - m * 60;
    return m + ':' + s.toFixed(1).padStart(4, '0');
  }

  function formatDb(value) {
    const v = trimDb(Number(value) || 0);
    return String(v === 0 ? 0 : v);
  }

  /** 输出布局校验：样本点、结束排他；非法输入直接抛错，定位到具体 span。 */
  function normalizeLayout(layout) {
    if (!layout || typeof layout !== 'object') throw new TypeError('mixView: 缺少 layout');
    const totalSamples = Math.round(Number(layout.totalSamples));
    if (!Number.isFinite(totalSamples) || totalSamples < 0) {
      throw new TypeError('mixView: layout.totalSamples 必须是非负样本数');
    }
    if (!Array.isArray(layout.spans)) throw new TypeError('mixView: layout.spans 必须是数组');
    const spans = layout.spans.map((span, i) => {
      const at = Math.round(Number(span && span.at));
      const len = Math.round(Number(span && span.len));
      const seamIn = Math.round(Number(span && span.seamIn != null
        ? span.seamIn
        : (span && span.overlap != null ? span.overlap : 0)));
      const seamOut = Math.round(Number(span && span.seamOut != null ? span.seamOut : 0));
      if (!Number.isFinite(at) || at < 0) throw new TypeError('mixView: layout.spans[' + i + '].at 非法');
      // body 可以为 0：接缝吃满整段时该段内容全部由接缝块表达（总长仍为 Σ段长）
      if (!Number.isFinite(len) || len < 0) throw new TypeError('mixView: layout.spans[' + i + '].len 必须是非负样本数');
      if (!Number.isFinite(seamIn) || seamIn < 0) throw new TypeError('mixView: layout.spans[' + i + '].seamIn 非法');
      if (!Number.isFinite(seamOut) || seamOut < 0) throw new TypeError('mixView: layout.spans[' + i + '].seamOut 非法');
      if (at + len > totalSamples) throw new TypeError('mixView: layout.spans[' + i + '] 超出 totalSamples');
      // 可视区间由布局给出；缺失时按「左侧接缝块归本段」回推
      const visAt = Number.isFinite(Number(span && span.visAt)) ? Math.round(Number(span.visAt)) : at - seamIn;
      const visLen = Number.isFinite(Number(span && span.visLen)) ? Math.round(Number(span.visLen)) : len + seamIn + seamOut;
      return { at, len, overlap: seamIn, seamIn, seamOut, visAt, visLen };
    });
    if (spans.length && totalSamples === 0) throw new TypeError('mixView: 有片段时 totalSamples 必须为正');
    const seams = Array.isArray(layout.seams)
      ? layout.seams.map((s) => {
        const len = Math.round(Number(s && s.len)) || 0;
        // 旧布局只有单一 t：两侧等长
        const tA = Number.isFinite(Number(s && s.tA)) ? Math.round(Number(s.tA)) : Math.round(len / 2) || Math.round(Number(s && s.t)) || 0;
        const tB = Number.isFinite(Number(s && s.tB)) ? Math.round(Number(s.tB)) : Math.round(len / 2) || Math.round(Number(s && s.t)) || 0;
        return {
          at: Math.round(Number(s && s.at)) || 0,
          len,
          tA,
          tB,
          t: tA + tB,
          r: Number.isFinite(Number(s && s.r)) ? Number(s.r) : 1,
          prev: Number(s && s.prev) || 0,
          next: Number(s && s.next) || 0,
        };
      })
      : [];
    return { totalSamples, spans, seams };
  }

  function indexOfId(items, id) {
    for (let i = 0; i < items.length; i++) if (String(items[i].id) === String(id)) return i;
    return -1;
  }

  function letterOf(index) {
    return index < 26 ? String.fromCharCode(65 + index) : '#' + (index + 1);
  }

  /** 段在成片轴上的几何：body + 两侧接缝块，相邻段首尾恰好相接。 */
  function segGeom(span) {
    // 段在尺上的可视区间由布局给出（visAt / visLen）：右侧接缝块的「前段半边」也算本段，
    // 因此可视长度恰为原始段长，相邻两段首尾相接、接缝块被前后各占一半。
    const left = span.visAt == null ? span.at : span.visAt;
    const width = span.visLen == null ? span.len : span.visLen;
    return { left, width, seamIn: span.seamIn || 0, seamOut: span.seamOut || 0 };
  }

  /** 接缝单位换算：1 格 / 1 小节对应多少毫秒（按所在位置的网格段）；无效上下文退回毫秒。 */
  function joinUnitFactor(unit, ctx, timeSec) {
    if (unit !== 'bar' && unit !== 'cell') return 1;
    if (!ctx || typeof ctx.cellDurAt !== 'function') return 1;
    const t = Number.isFinite(Number(timeSec)) ? Number(timeSec) : 0;
    const d = unit === 'bar' ? ctx.barDurAt(t) : ctx.cellDurAt(t);
    const ms = Number(d) * 1000;
    return Number.isFinite(ms) && ms > 0 ? ms : 1;
  }

  /** 某字段在当前段上的取值上下限（淡入淡出受段长限制；接缝上限受两侧段长限制）。 */
  function limitsFor(field, index, layout, sampleRate) {
    const spec = FIELDS[field];
    if (!spec) throw new TypeError('mixView: 未知字段 ' + field);
    const span = layout.spans[index];
    if (!span) return { min: spec.min, max: spec.max };
    const totalOf = (s) => s.len + (s.seamIn || 0) + (s.seamOut || 0);
    const lenMs = (totalOf(span) / sampleRate) * 1000;
    if (field === 'fadeInMs' || field === 'fadeOutMs') {
      return { min: 0, max: Math.max(0, Math.min(FADE_MAX_MS, Math.floor(lenMs))) };
    }
    if (field === 'joinInMs' || field === 'joinOutMs') {
      // 首段没有淡入接缝、末段没有淡出接缝
      if (field === 'joinInMs' && index <= 0) return { min: 0, max: 0 };
      if (field === 'joinOutMs' && index >= layout.spans.length - 1) return { min: 0, max: 0 };
      // 两侧接缝共享本段长度：本侧上限 = 段长 − 另一侧实际占用
      const other = field === 'joinInMs' ? (span.seamOut || 0) : (span.seamIn || 0);
      const cap = Math.max(0, totalOf(span) - other);
      return { min: 0, max: Math.max(0, Math.floor((cap / sampleRate) * 1000)) };
    }
    return { min: spec.min, max: spec.max };
  }

  /** 接缝类字段：两侧各一个，首段无淡入接缝、末段无淡出接缝。 */
  function isJoinField(field) {
    return field === 'joinInMs' || field === 'joinOutMs';
  }

  function clampField(field, value, limits) {
    const spec = FIELDS[field];
    if (!spec) return null;
    const v = Number(value);
    if (!Number.isFinite(v)) return null;
    const lim = limits || { min: spec.min, max: spec.max };
    const clamped = clamp(v, lim.min, lim.max);
    if (spec.kind === 'st') return Math.round(clamped * 100) / 100;
    return spec.kind === 'ms' ? Math.round(clamped) : trimDb(clamped);
  }

  function normalizeSpeedGrid(grid) {
    if (!grid || !Number.isFinite(grid.barDur) || !Number.isFinite(grid.cellDur)
      || !(grid.barDur > 0 && grid.cellDur > 0)) return null;
    return grid;
  }

  /** 数据规范化：缺省 DSP 参数补 0，两侧接缝保持 null 表示「未单段设置」。 */
  function normalizeItems(items, layout, sampleRate) {
    if (!Array.isArray(items)) throw new TypeError('mixView: items 必须是数组');
    if (items.length !== layout.spans.length) {
      throw new TypeError('mixView: items(' + items.length + ') 与 layout.spans(' + layout.spans.length + ') 数量不一致');
    }
    const seen = new Set();
    return items.map((raw, i) => {
      const item = raw || {};
      if (item.id == null) throw new TypeError('mixView: items[' + i + '] 缺少 id');
      const key = String(item.id);
      if (seen.has(key)) throw new TypeError('mixView: 重复的段 id ' + key);
      seen.add(key);
      const num = (name) => {
        const v = Number(item[name]);
        return Number.isFinite(v) ? v : 0;
      };
      const out = {
        id: item.id,
        name: typeof item.name === 'string' ? item.name : '',
        silent: !!item.silent,
        gainDb: clampField('gainDb', num('gainDb'), limitsFor('gainDb', i, layout, sampleRate)),
        lowDb: clampField('lowDb', num('lowDb'), limitsFor('lowDb', i, layout, sampleRate)),
        highDb: clampField('highDb', num('highDb'), limitsFor('highDb', i, layout, sampleRate)),
        semitones: clampField('semitones', num('semitones'), limitsFor('semitones', i, layout, sampleRate)),
        speed: num('speed') > 0 ? clamp(num('speed'), MIN_SPEED, MAX_SPEED) : 1,
        speedMode: item.speedMode === 'time' || item.speedMode === 'music' ? item.speedMode : 'speed',
        targetDurationSec: num('targetDurationSec'),
        targetBars: Math.max(0, num('targetBars')),
        targetCells: Math.max(0, num('targetCells')),
        speedGrid: normalizeSpeedGrid(item.speedGrid),
        fadeInMs: clampField('fadeInMs', num('fadeInMs'), limitsFor('fadeInMs', i, layout, sampleRate)),
        fadeOutMs: clampField('fadeOutMs', num('fadeOutMs'), limitsFor('fadeOutMs', i, layout, sampleRate)),
        joinInMs: null,
        joinOutMs: null,
        joinMode: item.joinMode === 'equal' || item.joinMode === 'power' ? item.joinMode : null,
        fadeInCurve: Array.isArray(item.fadeInCurve) ? item.fadeInCurve : null,
        fadeOutCurve: Array.isArray(item.fadeOutCurve) ? item.fadeOutCurve : null,
        source: null,
      };
      for (const key of ['joinInMs', 'joinOutMs']) {
        if (item[key] != null) out[key] = clampField(key, item[key], limitsFor(key, i, layout, sampleRate));
      }
      const src = item.source;
      if (src && typeof src === 'object') {
        out.source = {
          label: src.label == null ? '' : String(src.label),
          startSec: Number.isFinite(Number(src.startSec)) ? Number(src.startSec) : null,
          endSec: Number.isFinite(Number(src.endSec)) ? Number(src.endSec) : null,
        };
      }
      return out;
    });
  }

  /** 某个接缝字段的显示值：未单段设置时取布局实际采用的那一侧（显式 0 保持硬切）。 */
  function joinValue(field, index, items_, layout, sampleRate) {
    const item = items_[index];
    if (!item) return 0;
    const limits = limitsFor(field, index, layout, sampleRate);
    if (item[field] != null) return clampField(field, item[field], limits);
    const seam = layout.seams && (field === 'joinInMs' ? layout.seams[index - 1] : layout.seams[index]);
    const t = seam ? (field === 'joinInMs' ? seam.tB : seam.tA) : 0;
    return clampField(field, (t / sampleRate) * 1000, limits);
  }

  function fieldValue(field, index, items_, layout, sampleRate) {
    if (field === 'joinInMs' || field === 'joinOutMs') return joinValue(field, index, items_, layout, sampleRate);
    const item = items_[index];
    if (!item) return 0;
    return clampField(field, item[field], limitsFor(field, index, layout, sampleRate));
  }

  /** 手柄键盘步进：淡出手柄在右边缘，左键加长；其余右键加长。 */
  function stepHandleValue(field, key, shiftKey, current, limits) {
    if (field !== 'fadeInMs' && field !== 'fadeOutMs' && field !== 'joinInMs' && field !== 'joinOutMs') return null;
    // 右缘把手（淡出 / 淡出接缝）左键加长，其余右键加长
    const dir = field === 'fadeOutMs' || field === 'joinOutMs' ? -1 : 1;
    const step = shiftKey ? STEP_MS_BIG : STEP_MS;
    let next;
    if (key === 'Home') next = limits.min;
    else if (key === 'End') next = limits.max;
    else if (key === 'ArrowRight') next = current + dir * step;
    else if (key === 'ArrowLeft') next = current - dir * step;
    else if (key === 'PageUp') next = current + dir * STEP_MS_PAGE;
    else if (key === 'PageDown') next = current - dir * STEP_MS_PAGE;
    else return null;
    return clampField(field, next, limits);
  }

  function pxToMs(totalSamples, sampleRate, widthPx) {
    if (!(widthPx > 0) || !(sampleRate > 0)) return 0;
    return (totalSamples / sampleRate) * 1000 / widthPx;
  }

  function percentOf(sample, total) {
    if (!(total > 0)) return 0;
    return Math.round(clamp((sample / total) * 100, 0, 100) * 1000) / 1000;
  }

  function seamInfo(index, items_, layout, sampleRate) {
    if (index <= 0 || !layout.spans[index]) return null;
    const span = layout.spans[index];
    const seam = layout.seams && layout.seams[index - 1];
    const tA = seam ? seam.tA : 0;
    const tB = seam ? seam.tB : 0;
    return {
      index,
      atSample: seam ? seam.at : span.visAt, // 接缝块起点
      fadeOutSamples: tA, // 前一段的淡出接缝（块前半）
      fadeInSamples: tB, // 本段的淡入接缝（块后半）
      blockSamples: tA + tB,
      blockMs: Math.round(((tA + tB) / sampleRate) * 1000),
      capSamples: span.visLen,
      joinInMs: joinValue('joinInMs', index, items_, layout, sampleRate),
      joinOutMs: joinValue('joinOutMs', index - 1, items_, layout, sampleRate),
      fromId: items_[index - 1].id,
      toId: items_[index].id,
      sampleRate,
    };
  }

  // ---------------------------------------------------------------- DOM

  function ensureStyles(doc) {
    if (!doc || !doc.head || typeof doc.getElementById !== 'function') return;
    if (doc.getElementById(STYLE_ID)) return;
    const style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = STYLE_TEXT;
    doc.head.appendChild(style);
  }

  function el(doc, tag, className, text) {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  /**
   * @param {HTMLElement} mount 挂载节点（main 提供 #mixEditor）
   * @param {object} opts { sampleRate, layout, items, selectedId, T, onSelect, onPatch, onPreviewSeam }
   */
  function create(mount, opts) {
    opts = opts || {};
    if (!mount || typeof mount.appendChild !== 'function') {
      throw new TypeError('mixView: mount 必须是可追加子节点的元素');
    }
    let sampleRate = Number(opts.sampleRate);
    if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
      throw new TypeError('mixView: sampleRate 必须是正数');
    }
    const doc = mount.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (!doc || typeof doc.createElement !== 'function') throw new TypeError('mixView: 需要 DOM 环境');

    const T = typeof opts.T === 'function' ? opts.T : (key) => key;
    const onSelect = typeof opts.onSelect === 'function' ? opts.onSelect : null;
    const onPatch = typeof opts.onPatch === 'function' ? opts.onPatch : null;
    const onPreviewSeam = typeof opts.onPreviewSeam === 'function' ? opts.onPreviewSeam : null;
    const onEditCurve = typeof opts.onEditCurve === 'function' ? opts.onEditCurve : null;

    ensureStyles(doc);

    let layout = normalizeLayout(opts.layout);
    let items = normalizeItems(opts.items, layout, sampleRate);
    let selectedId = opts.selectedId != null ? opts.selectedId : (items[0] ? items[0].id : null);
    let selectedIndex = indexOfId(items, selectedId);
    if (selectedIndex < 0) selectedIndex = items.length ? 0 : -1;
    let dragging = null;
    let gridCtx = opts.ctx && typeof opts.ctx.cellDurAt === 'function' ? opts.ctx : null;
    const units = new Map(); // 键 field + ':' + 段 id，值 'ms' | 'cell' | 'bar'
    let destroyed = false;

    const root = el(doc, 'section', 'mixview');
    root.setAttribute('aria-label', T('mix.title'));

    const head = el(doc, 'div', 'mv-head');
    const title = el(doc, 'h3', 'mv-title', T('mix.title'));
    const summary = el(doc, 'span', 'mv-summary');
    head.appendChild(title);
    head.appendChild(summary);

    const laneWrap = el(doc, 'div', 'mv-lane-wrap');
    const lane = el(doc, 'div', 'mv-lane');
    lane.setAttribute('role', 'group');
    lane.setAttribute('aria-label', T('mix.laneLabel'));
    const axis = el(doc, 'div', 'mv-axis');
    axis.setAttribute('aria-hidden', 'true');
    laneWrap.appendChild(lane);
    laneWrap.appendChild(axis);

    const empty = el(doc, 'p', 'mv-empty', T('mix.empty'));
    empty.hidden = true;

    const playhead = el(doc, 'div', 'mv-playhead');
    playhead.setAttribute('aria-hidden', 'true');
    playhead.hidden = true;
    lane.appendChild(playhead);

    const inspector = el(doc, 'aside', 'mv-inspector');
    inspector.setAttribute('aria-label', T('mix.inspector'));

    const inspHead = el(doc, 'div', 'mv-insp-head');
    const tag = el(doc, 'span', 'mv-tag', T('mix.inspector'));
    const inspTitle = el(doc, 'h4', 'mv-insp-title');
    const letterEl = el(doc, 'span', 'mv-insp-letter', 'A');
    const nameEl = el(doc, 'span', 'mv-insp-name');
    inspTitle.appendChild(letterEl);
    inspTitle.appendChild(nameEl);
    const noteEl = el(doc, 'small', 'mv-note', T('mix.derived'));
    inspHead.appendChild(tag);
    inspHead.appendChild(inspTitle);
    inspHead.appendChild(noteEl);

    const statusEl = el(doc, 'p', 'mv-status');
    statusEl.setAttribute('role', 'status');

    const map = el(doc, 'dl', 'mv-map');
    function mapRow(labelKey) {
      const row = el(doc, 'div', 'mv-map-row');
      const dt = el(doc, 'dt', 'mv-map-key', T(labelKey));
      dt.title = T(labelKey);
      const dd = el(doc, 'dd', 'mv-map-value');
      row.appendChild(dt);
      row.appendChild(dd);
      map.appendChild(row);
      return dd;
    }
    const srcBarsEl = mapRow('mix.sourceBars');
    const srcPosEl = mapRow('mix.sourcePos');
    const mixPosEl = mapRow('mix.mixPos');
    const durEl = mapRow('mix.duration');
    const neighborsEl = mapRow('mix.neighbors');

    const fieldsEl = el(doc, 'div', 'mv-fields');
    const fieldRefs = {};

    function buildField(field, unitText) {
      const spec = FIELDS[field];
      const row = el(doc, 'div', 'mv-field');
      row.setAttribute('data-mv-row', field);
      const name = el(doc, 'span', 'mv-field-name', T(spec.labelKey));
      name.title = T(spec.labelKey);
      const input = el(doc, 'input', 'mv-input');
      input.type = 'number';
      input.step = String(spec.step);
      input.min = String(spec.min);
      input.max = String(spec.max);
      input.setAttribute('aria-label', T(spec.labelKey));
      input.setAttribute('data-mv-field', field);
      const unit = el(doc, 'span', 'mv-unit', unitText);
      let unitSel = null;
      let noJoin = null;
      if (spec.kind === 'ms') {
        // 时长类字段可用毫秒 / 格 / 小节输入，存储仍是毫秒
        if (field === 'joinInMs') {
          noJoin = el(doc, 'span', 'mv-unit', T('mix.noJoin'));
          noJoin.hidden = true;
        }
        unitSel = el(doc, 'select', 'mv-unit mv-unit-sel');
        unitSel.setAttribute('aria-label', isJoinField(field) ? T('mix.joinUnitAria') : T('mix.fadeUnitAria'));
        const unitLabels = [['ms', T('mix.unitMs')], ['cell', T('mix.unitCell')], ['bar', T('mix.unitBar')]];
        for (const pair of unitLabels) {
          const opt = el(doc, 'option', '', pair[1]);
          opt.value = pair[0];
          unitSel.appendChild(opt);
        }
        unitSel.addEventListener('change', () => setUnit(field, unitSel.value));
      }
      row.appendChild(name);
      let slider = null;
      if (field === 'semitones') {
        slider = el(doc, 'input', 'mv-pitch-slider');
        slider.type = 'range';
        slider.min = String(spec.min);
        slider.max = String(spec.max);
        slider.step = '0.1';
        slider.setAttribute('aria-label', T('mix.pitchSlider'));
        slider.addEventListener('input', () => {
          if (!slider.disabled) input.value = slider.value;
        });
        slider.addEventListener('change', () => {
          if (!slider.disabled) {
            input.value = slider.value;
            commitInput(field);
          }
        });
        row.appendChild(slider);
      }
      row.appendChild(input);
      if (unitSel) row.appendChild(unitSel);
      else row.appendChild(unit);
      if (noJoin) row.appendChild(noJoin);
      let curveBtn = null;
      if (field === 'fadeInMs' || field === 'fadeOutMs') {
        curveBtn = el(doc, 'button', 'mv-curve', T('mix.curve'));
        curveBtn.type = 'button';
        curveBtn.setAttribute('aria-label', T('mix.curveAria'));
        curveBtn.addEventListener('click', () => {
          if (!onEditCurve) return;
          const item = items[selectedIndex];
          if (!item) return;
          onEditCurve(field, item, field === 'fadeInMs' ? item.fadeInCurve : item.fadeOutCurve);
        });
        row.appendChild(curveBtn);
      }
      let follow = null;
      if (isJoinField(field)) {
        follow = el(doc, 'button', 'mv-inherit', T('mix.joinFollow'));
        follow.type = 'button';
        follow.setAttribute('aria-label', T('mix.joinFollowAria'));
        follow.hidden = true;
        follow.addEventListener('click', () => resetJoin(field, selectedIndex));
        row.appendChild(follow);
      }
      fieldsEl.appendChild(row);
      input.addEventListener('change', () => commitInput(field));
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commitInput(field);
          input.blur();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          input.value = displayValue(field);
          input.blur();
        }
      });
      fieldRefs[field] = { row, input, slider, name, unit, unitSel, noJoin, follow, curveBtn, boundId: null };
    }

    const msUnit = T('mix.msUnit');
    buildField('gainDb', 'dB');
    buildField('lowDb', 'dB');
    buildField('highDb', 'dB');
    buildField('semitones', T('mix.stUnit'));

    const speedGroup = el(doc, 'div', 'mv-speed');
    const speedRow = el(doc, 'div', 'mv-field');
    const speedName = el(doc, 'span', 'mv-field-name', T('mix.speed'));
    const speedSelect = el(doc, 'select', 'mv-unit-sel');
    speedSelect.setAttribute('aria-label', T('mix.speedMode'));
    for (const [value, label] of [['speed', T('mix.speedRatio')], ['time', T('mix.speedTime')], ['music', T('mix.speedMusic')]]) {
      const option = el(doc, 'option', '', label);
      option.value = value;
      speedSelect.appendChild(option);
    }
    speedSelect.addEventListener('change', () => commitSpeed(speedSelect.value));
    const speedInputs = {};
    function makeSpeedEntry(mode, fields) {
      const entry = el(doc, 'div', 'mv-speed-entry mv-speed-entry-' + mode);
      for (const [field, unit, label, min, max, step] of fields) {
        const input = el(doc, 'input', 'mv-input');
        input.type = 'number';
        input.min = String(min);
        if (max != null) input.max = String(max);
        input.step = step;
        input.setAttribute('data-mv-field', field);
        input.setAttribute('aria-label', label);
        input.addEventListener('change', () => commitSpeed(mode, input));
        input.addEventListener('keydown', (e) => {
          if (e.key !== 'Enter' && e.key !== 'Escape') return;
          e.preventDefault();
          if (e.key === 'Enter') commitSpeed(mode, input);
          else updateSpeed(true);
          input.blur();
        });
        speedInputs[field] = input;
        entry.appendChild(input);
        entry.appendChild(el(doc, 'span', 'mv-unit', unit));
      }
      speedRow.appendChild(entry);
      return entry;
    }
    speedRow.appendChild(speedName);
    speedRow.appendChild(speedSelect);
    const speedEntries = {
      speed: makeSpeedEntry('speed', [['speed', '×', T('mix.speedRatio'), MIN_SPEED, MAX_SPEED, '0.01']]),
      time: makeSpeedEntry('time', [['targetDurationSec', T('mix.speedSeconds'), T('mix.speedTime'), 0, null, '0.001']]),
      music: makeSpeedEntry('music', [
        ['targetBars', T('mix.unitBar'), T('mix.speedBars'), 0, null, '1'],
        ['targetCells', T('mix.unitCell'), T('mix.speedCells'), 0, null, 'any'],
      ]),
    };
    const speedReadout = el(doc, 'p', 'mv-speed-readout');
    const speedGridHint = el(doc, 'p', 'mv-join-hint', T('mix.speedNoGrid'));
    speedGroup.appendChild(speedRow);
    speedGroup.appendChild(speedReadout);
    speedGroup.appendChild(speedGridHint);
    fieldsEl.appendChild(speedGroup);
    let speedBoundId = null;
    const speedShownValues = {};

    function speedValues(item) {
      const duration = segGeom(layout.spans[selectedIndex]).width / sampleRate;
      const grid = item.speedGrid;
      const values = {
        speed: item.speed,
        targetDurationSec: !item.silent && item.speedMode !== 'speed' && item.targetDurationSec > 0 ? item.targetDurationSec : duration,
        targetBars: 0,
        targetCells: 0,
      };
      if (item.speedMode === 'music') {
        values.targetBars = item.targetBars;
        values.targetCells = item.targetCells;
      } else if (grid) {
        const sec = values.targetDurationSec;
        const bars = Math.floor(sec / grid.barDur);
        values.targetBars = bars;
        values.targetCells = Math.max(0, (sec - bars * grid.barDur) / grid.cellDur);
      }
      return values;
    }

    function displayedSpeedMode(item) {
      return item.silent || (item.speedMode === 'music' && !item.speedGrid) ? 'time' : item.speedMode;
    }

    function updateSpeed(force = false) {
      const item = items[selectedIndex];
      if (!item) return;
      speedName.textContent = item.silent ? T('mix.silentDuration') : T('mix.speed');
      speedSelect.hidden = item.silent;
      speedSelect.disabled = item.silent;
      speedReadout.hidden = item.silent;
      speedInputs.targetDurationSec.setAttribute('aria-label', item.silent ? T('mix.silentDuration') : T('mix.speedTime'));
      const mode = displayedSpeedMode(item);
      speedSelect.value = item.speedMode;
      speedSelect.childNodes[2].disabled = !item.speedGrid;
      speedGridHint.hidden = item.silent || !!item.speedGrid;
      speedGridHint.textContent = item.speedMode === 'music' ? T('mix.speedGridFallback') : T('mix.speedNoGrid');
      for (const [key, entry] of Object.entries(speedEntries)) entry.hidden = key !== mode;
      for (const [field, value] of Object.entries(speedValues(item))) {
        const input = speedInputs[field];
        const text = String(value);
        input.disabled = input.parentNode.hidden;
        if (force || speedBoundId !== item.id || doc.activeElement !== input || speedShownValues[field] !== text) {
          input.value = text;
        }
        speedShownValues[field] = text;
      }
      speedBoundId = item.id;
      speedReadout.textContent = T('mix.speedReadout', {
        speed: Number(item.speed.toFixed(4)),
        sec: Number((segGeom(layout.spans[selectedIndex]).width / sampleRate).toFixed(3)),
      });
    }

    function commitSpeed(mode, input) {
      const item = items[selectedIndex];
      if (destroyed || !item || !onPatch || (item.silent && (!input || mode !== 'time'))) return;
      const previousMode = displayedSpeedMode(item);
      if (input ? input.disabled || mode !== previousMode : mode === item.speedMode) return;
      if (mode === 'music' && !item.speedGrid) {
        updateSpeed(true);
        return;
      }
      const values = speedValues(item);
      if (input) {
        const field = input.getAttribute('data-mv-field');
        const value = input.value === '' ? NaN : Number(input.value);
        if (value === values[field]) return;
        values[field] = value;
      }
      let patch = null;
      if (mode === 'speed' && Number.isFinite(values.speed) && values.speed > 0) {
        patch = { speed: clamp(values.speed, MIN_SPEED, MAX_SPEED) };
      } else if (mode === 'time' && Number.isFinite(values.targetDurationSec) && values.targetDurationSec > 0) {
        patch = { targetDurationSec: values.targetDurationSec };
      } else if (mode === 'music') {
        const { targetBars, targetCells } = values;
        const sec = targetBars * item.speedGrid.barDur + targetCells * item.speedGrid.cellDur;
        if (targetBars >= 0 && targetCells >= 0 && Number.isFinite(sec) && sec > 0) patch = { targetBars, targetCells };
      }
      if (patch) onPatch(item.id, patch);
      updateSpeed(true);
      if (input) {
        const field = input.getAttribute('data-mv-field');
        const current = items[selectedIndex];
        const clamped = mode === 'speed' ? patch && patch.speed !== values.speed
          : current && current.id === item.id && current !== item && Math.abs(Number(input.value) - values[field]) > 1e-9;
        if (!patch || clamped) flashInput(input);
      }
    }

    buildField('fadeInMs', msUnit);
    buildField('fadeOutMs', msUnit);
    buildField('joinInMs', msUnit);
    buildField('joinOutMs', msUnit);

    // 接缝策略：auto 按重合度自适应，equal 强制等幅，power 强制等功率
    const modeRow = el(doc, 'div', 'mv-field mv-mode-row');
    const modeName = el(doc, 'span', 'mv-field-name', T('mix.joinMode'));
    const modeSel = el(doc, 'select', 'mv-unit mv-unit-sel mv-mode-sel');
    modeSel.setAttribute('aria-label', T('mix.joinModeAria'));
    const modeLabels = [['auto', T('mix.joinModeAuto')], ['equal', T('mix.joinModeEqual')], ['power', T('mix.joinModePower')]];
    for (const pair of modeLabels) {
      const opt = el(doc, 'option', '', pair[1]);
      opt.value = pair[0];
      modeSel.appendChild(opt);
    }
    modeSel.addEventListener('change', () => commitMode(modeSel.value));
    modeRow.appendChild(modeName);
    modeRow.appendChild(modeSel);
    fieldsEl.appendChild(modeRow);

    function commitMode(value) {
      if (selectedIndex <= 0) return;
      const it = items[selectedIndex];
      if (!it || !onPatch) return;
      onPatch(it.id, { joinMode: value === 'equal' || value === 'power' ? value : null });
    }

    const joinHint = el(doc, 'p', 'mv-join-hint', T('mix.joinHint'));
    const preview = el(doc, 'button', 'mv-preview', T('mix.previewSeam'));
    preview.type = 'button';
    preview.addEventListener('click', () => {
      if (selectedIndex <= 0 || !onPreviewSeam) return;
      const seam = seamInfo(selectedIndex, items, layout, sampleRate);
      if (seam) onPreviewSeam(seam);
    });

    inspector.appendChild(inspHead);
    inspector.appendChild(statusEl);
    inspector.appendChild(map);
    inspector.appendChild(fieldsEl);
    inspector.appendChild(joinHint);
    inspector.appendChild(preview);

    root.appendChild(head);
    root.appendChild(laneWrap);
    const progressHost = opts.progressHost && opts.progressHost.nodeType === 1 ? opts.progressHost : null;
    if (progressHost) {
      const prog = el(doc, 'div', 'mv-progress');
      prog.appendChild(progressHost);
      root.appendChild(prog);
    }
    const listHost = opts.listHost && opts.listHost.nodeType === 1 ? opts.listHost : null;
    if (listHost) {
      const list = el(doc, 'div', 'mv-list');
      list.appendChild(listHost);
      root.appendChild(list);
    }
    root.appendChild(empty);
    root.appendChild(inspector);
    mount.appendChild(root);

    let segs = [];

    function itemName(index) {
      const item = items[index];
      if (!item) return '';
      return item.name || T('mix.untitled');
    }

    function segName(index) {
      return letterOf(index) + ' ' + itemName(index);
    }

    function unitOf(field, index) {
      const it = items[index];
      if (!it) return 'ms';
      const u = units.get(field + ':' + String(it.id));
      return u === 'cell' || u === 'bar' ? u : 'ms';
    }

    /** 当前单位对应的毫秒数（1 表示按毫秒输入）；缺网格时退回毫秒。 */
    function unitMs(field, index) {
      const span = layout.spans[index];
      const t = span && span.part ? span.part.start / sampleRate : 0;
      return joinUnitFactor(unitOf(field, index), gridCtx, t);
    }

    function formatUnitValue(ms, factor) {
      if (!(factor > 1)) return String(Math.round(ms));
      return String(Math.round((ms / factor) * 1000) / 1000);
    }

    function setUnit(field, unit) {
      if (selectedIndex < 0) return;
      const it = items[selectedIndex];
      if (!it) return;
      units.set(field + ':' + String(it.id), unit === 'cell' || unit === 'bar' ? unit : 'ms');
      const ref = fieldRefs[field];
      if (ref && ref.input) {
        ref.input.step = unit === 'ms' ? String(STEP_MS) : '0.001';
        ref.input.value = displayValue(field);
      }
      updateInspector();
    }

    function displayValue(field) {
      const value = fieldValue(field, selectedIndex, items, layout, sampleRate);
      if (FIELDS[field] && FIELDS[field].kind === 'ms') {
        return formatUnitValue(value, unitMs(field, selectedIndex));
      }
      return displayFieldValue(field, value);
    }

    function displayFieldValue(field, value) {
      const kind = FIELDS[field] && FIELDS[field].kind;
      return kind === 'db' ? formatDb(value) : String(value);
    }

    function paintHandle(index, field, value) {
      const ref = segs[index];
      if (!ref) return;
      const limits = limitsFor(field, index, layout, sampleRate);
      const v = clampField(field, value, limits);
      if (v == null) return;
      const span = layout.spans[index];
      const geo = segGeom(span);
      const lenMs = (geo.width / sampleRate) * 1000;
      const pct = lenMs > 0 ? clamp((v / lenMs) * 100, 0, 100) : 0;
      const pctStr = pct.toFixed(3) + '%';
      let handle = null;
      let tip = null;
      if (field === 'fadeInMs') {
        ref.fadeIn.style.width = pctStr;
        ref.hi.style.left = pctStr;
        handle = ref.hi;
        tip = ref.hiTip;
      } else if (field === 'fadeOutMs') {
        ref.fadeOut.style.width = pctStr;
        ref.ho.style.right = pctStr;
        handle = ref.ho;
        tip = ref.hoTip;
      } else if (field === 'joinInMs') {
        handle = ref.hjIn;
        tip = ref.hjInTip;
        if (handle) handle.style.left = '0%';
      } else if (field === 'joinOutMs') {
        handle = ref.hjOut;
        tip = ref.hjOutTip;
        if (handle) handle.style.right = '0%';
      }
      if (!handle) return;
      handle.setAttribute('aria-valuemin', String(limits.min));
      handle.setAttribute('aria-valuemax', String(limits.max));
      handle.setAttribute('aria-valuenow', String(Math.round(v)));
      handle.setAttribute('aria-valuetext', T('mix.msValue', { ms: Math.round(v) }));
      if (tip) tip.textContent = T('mix.msValue', { ms: Math.round(v) });
    }

    function setHandleDisabled(handle, disabled) {
      if (!handle) return;
      if (disabled) {
        handle.setAttribute('aria-disabled', 'true');
        handle.setAttribute('tabindex', '-1');
      } else {
        handle.removeAttribute('aria-disabled');
        handle.setAttribute('tabindex', '0');
      }
    }

    function paintSegment(index) {
      const ref = segs[index];
      if (!ref) return;
      const item = items[index];
      const span = layout.spans[index];
      const geo = segGeom(span);
      ref.seg.style.left = percentOf(geo.left, layout.totalSamples) + '%';
      ref.seg.style.width = percentOf(geo.width, layout.totalSamples) + '%';
      // 极短段按百分比会缩到 1~2px 无法点选：保底 6px 竖条，用斜纹表示被压缩
      const lanePx = Number(lane.clientWidth) || 0;
      if (lanePx > 0 && layout.totalSamples > 0) {
        const wantPx = (geo.width / layout.totalSamples) * lanePx;
        if (wantPx < MIN_SEG_PX) {
          const leftPx = Math.min((geo.left / layout.totalSamples) * lanePx, Math.max(0, lanePx - MIN_SEG_PX));
          ref.seg.style.left = leftPx.toFixed(2) + 'px';
          ref.seg.style.width = MIN_SEG_PX + 'px';
          ref.seg.classList.add('is-thin');
          ref.seg.title = T('mix.thinTitle', { dur: (geo.width / sampleRate).toFixed(2) });
        } else {
          ref.seg.classList.remove('is-thin');
          ref.seg.removeAttribute('title');
        }
      }
      ref.seg.classList.toggle('is-selected', index === selectedIndex);
      ref.seg.classList.toggle('is-silent', !!item.silent);
      ref.letter.textContent = letterOf(index);
      ref.name.textContent = item.silent ? T('mix.silent') : itemName(index);
      ref.dur.textContent = T('mix.seconds', { sec: ((geo.width / sampleRate)).toFixed(1) });
      const segLabel = T('mix.segAria', {
        letter: letterOf(index),
        name: itemName(index),
        from: formatClock(geo.left / sampleRate),
        to: formatClock((geo.left + geo.width) / sampleRate),
      });
      ref.btn.setAttribute('aria-pressed', index === selectedIndex ? 'true' : 'false');
      ref.btn.setAttribute('aria-label', segLabel);
      if (ref.chip) {
        ref.chip.textContent = letterOf(index);
        ref.chip.setAttribute('aria-pressed', index === selectedIndex ? 'true' : 'false');
        ref.chip.setAttribute('aria-label', segLabel);
        ref.chip.title = itemName(index);
      }
      if (ref.hi) {
        ref.hi.setAttribute('aria-label', T('mix.handleFadeIn', { name: segName(index) }));
        paintHandle(index, 'fadeInMs', item.fadeInMs);
        setHandleDisabled(ref.hi, !!item.silent || limitsFor('fadeInMs', index, layout, sampleRate).max <= 0);
      }
      if (ref.ho) {
        ref.ho.setAttribute('aria-label', T('mix.handleFadeOut', { name: segName(index) }));
        paintHandle(index, 'fadeOutMs', item.fadeOutMs);
        setHandleDisabled(ref.ho, !!item.silent || limitsFor('fadeOutMs', index, layout, sampleRate).max <= 0);
      }
      if (ref.hjIn) {
        ref.hjIn.setAttribute('aria-label', T('mix.handleJoinIn', { name: segName(index) }));
        paintHandle(index, 'joinInMs', joinValue('joinInMs', index, items, layout, sampleRate));
        setHandleDisabled(ref.hjIn, limitsFor('joinInMs', index, layout, sampleRate).max <= 0);
      }
      if (ref.hjOut) {
        ref.hjOut.setAttribute('aria-label', T('mix.handleJoinOut', { name: segName(index) }));
        paintHandle(index, 'joinOutMs', joinValue('joinOutMs', index, items, layout, sampleRate));
        setHandleDisabled(ref.hjOut, limitsFor('joinOutMs', index, layout, sampleRate).max <= 0);
      }
    }

    function captureFocus() {
      const active = doc.activeElement;
      if (!active || typeof active.getAttribute !== 'function') return null;
      const id = active.getAttribute('data-mv-id');
      if (id == null) return null;
      return { id, role: active.getAttribute('data-mv-role') || 'btn' };
    }

    function restoreFocus(focus) {
      if (!focus) return;
      for (const ref of segs) {
        if (String(items[ref.index].id) !== String(focus.id)) continue;
        const target = focus.role === 'btn' ? ref.btn
          : focus.role === 'fade-in' ? ref.hi
              : focus.role === 'fade-out' ? ref.ho
                : focus.role === 'join-in' ? ref.hjIn
                  : ref.hjOut;
        if (target && typeof target.focus === 'function') target.focus();
        return;
      }
    }

    function makeHandle(index, field, role, className) {
      const handle = el(doc, 'div', 'mv-handle ' + className);
      handle.setAttribute('role', 'slider');
      handle.setAttribute('tabindex', '0');
      handle.setAttribute('data-mv-id', String(items[index].id));
      handle.setAttribute('data-mv-role', role);
      const tip = el(doc, 'span', 'mv-tip');
      handle.appendChild(tip);
      handle.addEventListener('keydown', (e) => onHandleKey(e, index, field));
      handle.addEventListener('pointerdown', (e) => onHandleDown(e, index, field, handle));
      return { handle, tip };
    }

    function buildSegment(index) {
      const item = items[index];
      const seg = el(doc, 'div', 'mv-seg');
      seg.setAttribute('data-mv-id', String(item.id));
      const btn = el(doc, 'button', 'mv-seg-btn');
      btn.type = 'button';
      btn.setAttribute('data-mv-id', String(item.id));
      btn.setAttribute('data-mv-role', 'btn');
      const letter = el(doc, 'span', 'mv-letter', letterOf(index));
      const name = el(doc, 'span', 'mv-name');
      const dur = el(doc, 'span', 'mv-dur');
      btn.appendChild(letter);
      btn.appendChild(name);
      btn.appendChild(dur);
      btn.addEventListener('click', () => userSelect(index));
      const fadeIn = el(doc, 'div', 'mv-fade mv-fade-in');
      fadeIn.setAttribute('aria-hidden', 'true');
      const fadeOut = el(doc, 'div', 'mv-fade mv-fade-out');
      fadeOut.setAttribute('aria-hidden', 'true');
      seg.appendChild(btn);
      seg.appendChild(fadeIn);
      seg.appendChild(fadeOut);
      const hi = makeHandle(index, 'fadeInMs', 'fade-in', 'mv-hi');
      const ho = makeHandle(index, 'fadeOutMs', 'fade-out', 'mv-ho');
      if (item.silent) {
        for (const handle of [hi.handle, ho.handle]) {
          handle.setAttribute('aria-disabled', 'true');
          handle.setAttribute('tabindex', '-1');
        }
      }
      seg.appendChild(hi.handle);
      seg.appendChild(ho.handle);
      let hjIn = { handle: null, tip: null };
      if (index > 0) {
        hjIn = makeHandle(index, 'joinInMs', 'join-in', 'mv-hji');
        seg.appendChild(hjIn.handle);
      }
      let hjOut = { handle: null, tip: null };
      if (index < items.length - 1) {
        hjOut = makeHandle(index, 'joinOutMs', 'join-out', 'mv-hjo');
        seg.appendChild(hjOut.handle);
      }
      lane.appendChild(seg);
      return {
        index, seg, btn, letter, name, dur, fadeIn, fadeOut,
        hi: hi.handle, hiTip: hi.tip,
        ho: ho.handle, hoTip: ho.tip,
        hjIn: hjIn.handle, hjInTip: hjIn.tip,
        hjOut: hjOut.handle, hjOutTip: hjOut.tip,
      };
    }

    function rebuildSegments() {
      const focus = captureFocus();
      lane.textContent = '';
      lane.appendChild(playhead);
      segs = items.map((_, i) => buildSegment(i));
      updateSegments();
      restoreFocus(focus);
    }

    function updateSegments() {
      for (let i = 0; i < segs.length; i++) paintSegment(i);
    }

    function updateSummary() {
      summary.textContent = T('mix.summary', {
        count: items.length,
        duration: formatClock(layout.totalSamples / sampleRate),
      });
    }

    function neighborsText(index) {
      const prev = index > 0 ? segName(index - 1) : T('mix.none');
      const next = index < items.length - 1 ? segName(index + 1) : T('mix.none');
      return prev + ' / ' + next;
    }

    function updateInspector() {
      if (!items.length || selectedIndex < 0) {
        inspector.hidden = true;
        empty.hidden = false;
        laneWrap.hidden = true;
        return;
      }
      inspector.hidden = false;
      empty.hidden = true;
      laneWrap.hidden = false;
      const item = items[selectedIndex];
      const span = layout.spans[selectedIndex];
      const active = doc.activeElement;
      letterEl.textContent = letterOf(selectedIndex);
      nameEl.textContent = itemName(selectedIndex);
      inspector.classList.toggle('is-silent', !!item.silent);
      srcBarsEl.textContent = item.silent ? T('mix.silent') : (item.source && item.source.label ? item.source.label : T('mix.none'));
      srcPosEl.textContent = item.source && item.source.startSec != null && item.source.endSec != null
        ? formatClock(item.source.startSec) + ' — ' + formatClock(item.source.endSec)
        : T('mix.none');
      const geo = segGeom(span);
      const from = formatClock(geo.left / sampleRate);
      const to = formatClock((geo.left + geo.width) / sampleRate);
      mixPosEl.textContent = from + ' — ' + to;
      durEl.textContent = T('mix.seconds', { sec: (geo.width / sampleRate).toFixed(1) });
      neighborsEl.textContent = neighborsText(selectedIndex);

      for (const field of ['gainDb', 'lowDb', 'highDb', 'semitones', 'fadeInMs', 'fadeOutMs', 'joinInMs', 'joinOutMs']) {
        const ref = fieldRefs[field];
        const limits = limitsFor(field, selectedIndex, layout, sampleRate);
        ref.input.min = String(limits.min);
        ref.input.max = String(limits.max);
        const value = fieldValue(field, selectedIndex, items, layout, sampleRate);
        const isMsField = FIELDS[field].kind === 'ms';
        const joinField = isJoinField(field);
        // 首段没有淡入接缝（与前一段），末段没有淡出接缝（与后一段）
        const absent = (field === 'joinInMs' && selectedIndex === 0)
          || (field === 'joinOutMs' && selectedIndex === items.length - 1);
        // 换段时即使输入框仍有焦点也必须刷新，否则旧值会被提交到新段。
        if (active !== ref.input || ref.boundId !== String(item.id)) {
          ref.input.value = isMsField ? displayValue(field) : displayFieldValue(field, value);
        }
        ref.boundId = String(item.id);
        const disabled = absent || (!!item.silent && !joinField);
        ref.input.disabled = disabled;
        if (ref.slider) {
          ref.slider.disabled = disabled;
          ref.slider.value = String(value);
        }
        const inherited = joinField && !absent && item[field] == null;
        ref.name.textContent = absent
          ? T(FIELDS[field].labelKey) + ' · ' + T('mix.joinAbsent')
          : (inherited ? T(FIELDS[field].labelKey) + ' · ' + T('mix.joinFollowShort') : T(FIELDS[field].labelKey));
        if (isMsField && ref.unitSel) {
          const unit = unitOf(field, selectedIndex);
          ref.unitSel.hidden = absent;
          ref.unitSel.disabled = disabled;
          ref.unitSel.value = unit;
          ref.input.step = unit === 'ms' ? String(STEP_MS) : '0.001';
        }
        if (ref.curveBtn) {
          const custom = field === 'fadeInMs' ? !!item.fadeInCurve : !!item.fadeOutCurve;
          // 时长为 0 时曲线没有可作用的区间：按钮置灰，提示先设时长。
          const noSpan = !(Number(value) > 0);
          const needSpanTxt = field === 'fadeInMs' ? T('mix.curveNeedFadeIn') : T('mix.curveNeedFadeOut');
          ref.curveBtn.classList.toggle('is-custom', custom);
          ref.curveBtn.title = noSpan ? needSpanTxt : (custom ? T('mix.curveCustom') : T('mix.curveLinear'));
          ref.curveBtn.disabled = disabled || noSpan;
        }
        if (field === 'joinInMs') {
          if (ref.noJoin) ref.noJoin.hidden = !absent;
          modeRow.hidden = absent;
          modeSel.disabled = absent;
          modeSel.value = (items[selectedIndex] && items[selectedIndex].joinMode) || 'auto';
        } else if (ref.unit) {
          ref.unit.textContent = FIELDS[field].kind === 'db' ? 'dB'
            : (FIELDS[field].kind === 'st' ? T('mix.stUnit') : msUnit);
        }
        if (joinField && ref.follow) ref.follow.hidden = absent || item[field] == null;
      }
      updateSpeed();
      joinHint.hidden = selectedIndex === 0;
      preview.disabled = selectedIndex === 0 || !onPreviewSeam;
      preview.setAttribute('aria-label', T('mix.previewSeamAria', {
        from: segName(selectedIndex - 1),
        to: segName(selectedIndex),
      }));
      statusEl.textContent = T('mix.status', {
        letter: letterOf(selectedIndex),
        name: itemName(selectedIndex),
        from,
        to,
      });
    }

    function renderAxes() {
      axis.textContent = '';
      if (!items.length) return;
      const total = layout.totalSamples;
      for (let i = 0; i < items.length; i++) {
        const start = segGeom(layout.spans[i]).left;
        const pct = percentOf(start, total);
        const tick = el(doc, 'span', 'mv-tick' + (i === 0 ? ' is-start' : ''), formatClock(start / sampleRate));
        tick.style.left = pct + '%';
        axis.appendChild(tick);
      }
      const endTick = el(doc, 'span', 'mv-tick is-end', formatClock(total / sampleRate));
      endTick.style.left = '100%';
      axis.appendChild(endTick);
    }

    function updatePlayhead() {
      if (playhead.__sample == null) {
        playhead.hidden = true;
        return;
      }
      playhead.hidden = false;
      playhead.style.left = percentOf(playhead.__sample, layout.totalSamples) + '%';
    }

    function applyData(nextLayout, nextItems) {
      const focus = captureFocus();
      const nextL = normalizeLayout(nextLayout);
      const nextI = normalizeItems(nextItems, nextL, sampleRate);
      const structureSame = items.length === nextI.length
        && items.every((it, i) => String(it.id) === String(nextI[i].id));
      items = nextI;
      layout = nextL;
      selectedIndex = indexOfId(items, selectedId);
      if (selectedIndex < 0) selectedIndex = items.length ? 0 : -1;
      if (selectedIndex >= 0) selectedId = items[selectedIndex].id;
      if (structureSame) updateSegments(); else rebuildSegments();
      updateSummary();
      renderAxes();
      updateInspector();
      updatePlayhead();
      restoreFocus(focus);
    }

    function commit(field, index, value) {
      if (destroyed) return;
      const limits = limitsFor(field, index, layout, sampleRate);
      const v = clampField(field, value, limits);
      if (v == null) return;
      const current = fieldValue(field, index, items, layout, sampleRate);
      if (v === current) {
        paintHandle(index, field, v);
        return;
      }
      items[index][field] = v;
      paintHandle(index, field, v);
      if (selectedIndex === index) updateInspector();
      if (onPatch) onPatch(items[index].id, { [field]: v });
    }

    // 显式恢复「跟随」：0 是硬切，null 才表示继承，两者不能混用。
    function resetJoin(field, index) {
      if (destroyed || index < 0) return;
      const item = items[index];
      if (!item || item[field] == null) return;
      item[field] = null;
      paintHandle(index, field, joinValue(field, index, items, layout, sampleRate));
      if (selectedIndex === index) updateInspector();
      if (onPatch) onPatch(item.id, { [field]: null });
    }

    function flashInput(input) {
      input.classList.remove('mv-invalid');
      void input.offsetWidth;
      input.classList.add('mv-invalid');
      setTimeout(() => input.classList.remove('mv-invalid'), 460);
    }

    function commitInput(field) {
      const ref = fieldRefs[field];
      if (!ref || selectedIndex < 0) return;
      const limits = limitsFor(field, selectedIndex, layout, sampleRate);
      const isMs = FIELDS[field] && FIELDS[field].kind === 'ms';
      const factor = isMs ? unitMs(field, selectedIndex) : 1;
      const parsed = parseFloat(ref.input.value);
      const raw = Number.isFinite(parsed) ? parsed * factor : NaN;
      const next = Number.isFinite(raw) ? clampField(field, raw, limits) : null;
      if (next == null) {
        ref.input.value = displayValue(field);
        flashInput(ref.input);
        return;
      }
      ref.input.value = isMs ? formatUnitValue(next, factor) : displayFieldValue(field, next);
      if (Math.abs(next - raw) > 1e-6) flashInput(ref.input);
      commit(field, selectedIndex, next);
    }

    function userSelect(index) {
      if (index === selectedIndex || !items[index]) return;
      selectedIndex = index;
      selectedId = items[index].id;
      updateSegments();
      updateInspector();
      if (onSelect) onSelect(items[index].id);
    }

    function onHandleKey(e, index, field) {
      const item = items[index];
      if (!item || (item.silent && !isJoinField(field))) return;
      if (limitsFor(field, index, layout, sampleRate).max <= 0) return;
      const limits = limitsFor(field, index, layout, sampleRate);
      const current = fieldValue(field, index, items, layout, sampleRate);
      const next = stepHandleValue(field, e.key, e.shiftKey, current, limits);
      if (next == null) return;
      e.preventDefault();
      e.stopPropagation();
      commit(field, index, next);
    }

    function onHandleDown(e, index, field, handle) {
      if (destroyed) return;
      if (items[index] && items[index].silent && !isJoinField(field)) return;
      if (handle.getAttribute('aria-disabled') === 'true') return;
      if (e.button != null && e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const rect = lane.getBoundingClientRect ? lane.getBoundingClientRect() : { width: 0 };
      const msPerPx = pxToMs(layout.totalSamples, sampleRate, rect.width);
      const dir = field === 'fadeOutMs' ? -1 : 1;
      const start = fieldValue(field, index, items, layout, sampleRate);
      dragging = {
        field, index, handle, startX: e.clientX, start, value: start, msPerPx, dir, changed: false,
      };
      handle.classList.add('is-dragging');
      if (typeof handle.setPointerCapture === 'function' && e.pointerId != null) {
        try { handle.setPointerCapture(e.pointerId); } catch (err) { /* 无指针捕获时仍可拖动 */ }
      }

      function onMove(ev) {
        if (!dragging) return;
        const limits = limitsFor(field, index, layout, sampleRate);
        const next = clampField(field, dragging.start + (ev.clientX - dragging.startX) * dir * msPerPx, limits);
        if (next == null || next === dragging.value) return;
        dragging.value = next;
        dragging.changed = true;
        paintHandle(index, field, next);
      }
      function cleanup() {
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onUp);
        handle.removeEventListener('pointercancel', onCancel);
        doc.removeEventListener('keydown', onEsc);
        handle.classList.remove('is-dragging');
        if (typeof handle.releasePointerCapture === 'function' && e.pointerId != null) {
          try { handle.releasePointerCapture(e.pointerId); } catch (err) { /* 已释放 */ }
        }
        handle.removeAttribute('data-dragging');
      }
      function onUp() {
        const done = dragging;
        dragging = null;
        cleanup();
        if (done && done.changed) commit(field, index, done.value);
      }
      function onCancel() {
        const done = dragging;
        dragging = null;
        cleanup();
        if (done) paintHandle(done.index, done.field, done.start);
      }
      function onEsc(ev) {
        if (!dragging || ev.key !== 'Escape') return;
        ev.preventDefault();
        ev.stopPropagation();
        onCancel();
      }
      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
      handle.addEventListener('pointercancel', onCancel);
      doc.addEventListener('keydown', onEsc);
      handle.setAttribute('data-dragging', '1');
    }

    updateSummary();
    rebuildSegments();
    renderAxes();
    updateInspector();

    return {
      root,
      setLayout(nextLayout) { if (!destroyed) applyData(nextLayout, items); },
      setItems(nextItems) { if (!destroyed) applyData(layout, nextItems); },
      setData(nextLayout, nextItems, nextSampleRate, nextCtx) {
        if (destroyed) return;
        const sr = Number(nextSampleRate);
        if (Number.isFinite(sr) && sr > 0) sampleRate = sr;
        gridCtx = nextCtx && typeof nextCtx.cellDurAt === 'function' ? nextCtx : null;
        applyData(nextLayout, nextItems);
      },
      setSelected(id) {
        if (destroyed) return false;
        const index = indexOfId(items, id);
        if (index < 0 || index === selectedIndex) return false;
        selectedIndex = index;
        selectedId = items[index].id;
        updateSegments();
        updateInspector();
        return true;
      },
      getSelected() { return selectedIndex >= 0 ? items[selectedIndex].id : null; },
      setPlayhead(sample) {
        const v = sample == null ? null : Number(sample);
        playhead.__sample = Number.isFinite(v) ? v : null;
        updatePlayhead();
      },
      destroy() {
        destroyed = true;
        dragging = null;
        if (root.parentNode) root.parentNode.removeChild(root);
      },
    };
  }

  return {
    create,
    // 常量（供集成与测试使用）
    FADE_MAX_MS,
    GAIN_DB_MIN,
    GAIN_DB_MAX,
    EQ_DB_MIN,
    EQ_DB_MAX,
    // 纯函数
    normalizeLayout,
    normalizeItems,
    limitsFor,
    clampField,
    joinValue,
    joinUnitFactor,
    fieldValue,
    stepHandleValue,
    pxToMs,
    percentOf,
    seamInfo,
    formatClock,
    formatDb,
    letterOf,
  };
});
