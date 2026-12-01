// created 2026-12-01 16:41:03 +08:00
/** 段起止的「小节/格」定位：截断到合法域、格满后进位、格空后借位（纯函数，无 DOM）。 */
(function (global, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else global.MC.cellStep = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function ctxOf(resolutionAt, minBar, maxBar) {
    return {
      minBar: Number.isInteger(minBar) && minBar > 0 ? minBar : 1,
      maxBar: Number.isInteger(maxBar) && maxBar >= 1 ? maxBar : 1,
      resolutionAt: typeof resolutionAt === 'function' ? resolutionAt : function () { return 1; }
    };
  }

  function capOf(ctx, bar) {
    const r = ctx.resolutionAt(bar);
    return Number.isInteger(r) && r > 0 ? r : 1;
  }

  /** 夹到合法域。clamped 为 true 表示被截断，which 指明越界的是 bar 还是 cell。 */
  function clampBarCell(bar, cell, ctx) {
    const minBar = ctx.minBar, maxBar = ctx.maxBar;
    let b = Math.round(Number(bar));
    let c = Math.round(Number(cell));
    let which = null;
    if (!Number.isFinite(b) || b < minBar) { b = minBar; which = 'bar'; }
    else if (b > maxBar) { b = maxBar; which = 'bar'; }
    const cap = capOf(ctx, b);
    if (!Number.isFinite(c) || c < 1) { c = 1; which = which || 'cell'; }
    else if (c > cap) { c = cap; which = which || 'cell'; }
    return { bar: b, cell: c, clamped: which !== null, which: which };
  }

  /**
   * 格 +delta：格内移动；越过末格则进位到下一小节第 1 格，越过第 1 格则借位到
   * 上一小节末格。小节已在边界时停在原地并标 clamped（调用方据此提示）。
   */
  function stepBarCell(bar, cell, delta, ctx) {
    const pos = clampBarCell(bar, cell, ctx);
    const d = delta > 0 ? 1 : delta < 0 ? -1 : 0;
    if (!d) return { bar: pos.bar, cell: pos.cell, clamped: false, which: null };
    const b = pos.bar, c = pos.cell;
    if (d > 0) {
      if (c < capOf(ctx, b)) return { bar: b, cell: c + 1, clamped: false, which: null };
      if (b < ctx.maxBar) return { bar: b + 1, cell: 1, clamped: false, which: null };
      return { bar: b, cell: c, clamped: true, which: 'bar' };
    }
    if (c > 1) return { bar: b, cell: c - 1, clamped: false, which: null };
    if (b > ctx.minBar) return { bar: b - 1, cell: capOf(ctx, b - 1), clamped: false, which: null };
    return { bar: b, cell: c, clamped: true, which: 'bar' };
  }

  return { ctxOf: ctxOf, clampBarCell: clampBarCell, stepBarCell: stepBarCell };
});
