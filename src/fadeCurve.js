// created 2026-12-01 19:58:31 +08:00
/**
 * fadeCurve.js — 淡入 / 淡出响度曲线的纯函数核心。
 *
 * 曲线是归一化时间（0 → 1，按淡入或淡出区间自身计）上的控制点列表
 * `[[t, dB], …]`，dB 取 −24 … 6。控制点之间用单调三次
 * Hermite（Fritsch–Carlson 限定斜率）插值，端点外取端点值——保证曲线不会
 * 在控制点之间过冲出新的峰谷，用户画成什么样就渲染成什么样。
 *
 * 契约：
 * - `normalizeCurve` 对任意输入返回 `null`（不可用）或按 t 升序、去重、夹取到
 *   [0, 1] × [−24, 6] 的至少两点副本；不修改入参。
 * - `sampleGains(points, n)` 返回长度 n 的线性增益表（Float32Array）；点集不可用
 *   时返回 `null`，调用方据此回落到默认曲线。
 * - `defaultCurve('in' | 'out')` 给出方向正确的默认曲线：淡入从最低升到 0 dB，
 *   淡出从 0 dB 降到最低。
 * - 全部函数不抛异常，非法输入一律走 `null` / 端点值。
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

  const MAX_POINTS = 32;
  const DB_MIN = -24;
  const DB_MAX = 6;
  const DEFAULT_IN = [[0, DB_MIN], [1, 0]];
  const DEFAULT_OUT = [[0, 0], [1, DB_MIN]];

  /** 方向默认曲线（淡入升、淡出降）的副本。 */
  function defaultCurve(direction) {
    const src = direction === 'out' ? DEFAULT_OUT : DEFAULT_IN;
    return src.map((p) => [p[0], p[1]]);
  }

  function clampNumber(value, lo, hi) {
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    return n < lo ? lo : n > hi ? hi : n;
  }

  /** 控制点 → 排序去重的规范副本；不可用时返回 null。 */
  function normalizeCurve(points) {
    if (!Array.isArray(points) || points.length < 2) return null;
    const list = [];
    for (const point of points) {
      if (!Array.isArray(point) || point.length < 2) continue;
      const t = clampNumber(point[0], 0, 1);
      const db = Number(point[1]);
      if (t === null || !Number.isFinite(db)) continue;
      list.push([t, db < DB_MIN ? DB_MIN : db > DB_MAX ? DB_MAX : db]);
    }
    if (list.length < 2) return null;
    list.sort((a, b) => a[0] - b[0]);
    const out = [];
    for (const point of list) {
      const last = out[out.length - 1];
      if (last && Math.abs(last[0] - point[0]) < 1e-9) out[out.length - 1] = point;
      else out.push(point);
    }
    if (out.length < 2) return null;
    if (out.length > MAX_POINTS) {
      const kept = out.slice(0, MAX_POINTS - 1);
      kept.push(out[out.length - 1]);
      return kept;
    }
    return out;
  }

  /** SciPy 式端点斜率：三点公式 + 保形限制。 */
  function edgeSlope(h0, h1, d0, d1) {
    let m = ((2 * h0 + h1) * d0 - h0 * d1) / (h0 + h1);
    if (m * d0 <= 0) m = 0;
    else if (d0 * d1 <= 0 && Math.abs(m) > Math.abs(3 * d0)) m = 3 * d0;
    return m;
  }

  function slopes(xs, ys) {
    const n = xs.length;
    const h = [];
    const d = [];
    for (let i = 0; i < n - 1; i++) {
      h.push(xs[i + 1] - xs[i]);
      d.push((ys[i + 1] - ys[i]) / h[i]);
    }
    if (n === 2) return [d[0], d[0]];
    const m = new Array(n);
    m[0] = edgeSlope(h[0], h[1], d[0], d[1]);
    m[n - 1] = edgeSlope(h[n - 2], h[n - 3], d[n - 2], d[n - 3]);
    for (let i = 1; i < n - 1; i++) {
      if (d[i - 1] * d[i] <= 0) {
        m[i] = 0;
      } else {
        const w1 = 2 * h[i] + h[i - 1];
        const w2 = h[i] + 2 * h[i - 1];
        m[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i]);
      }
    }
    return m;
  }

  /** 在规范点集上求 t 处的 dB；t 越界取端点。 */
  function evalDb(xs, ys, ms, t) {
    const n = xs.length;
    if (t <= xs[0]) return ys[0];
    if (t >= xs[n - 1]) return ys[n - 1];
    let i = 0;
    while (i < n - 2 && t > xs[i + 1]) i++;
    const h = xs[i + 1] - xs[i];
    const s = (t - xs[i]) / h;
    const s2 = s * s;
    const s3 = s2 * s;
    return (
      (2 * s3 - 3 * s2 + 1) * ys[i] +
      (s3 - 2 * s2 + s) * h * ms[i] +
      (-2 * s3 + 3 * s2) * ys[i + 1] +
      (s3 - s2) * h * ms[i + 1]
    );
  }

  function dbToGain(db) {
    return Math.pow(10, db / 20);
  }

  /** 单点求值（测试与绘制器预览用）；点集不可用时返回 null。 */
  function gainAt(points, t) {
    const curve = normalizeCurve(points);
    if (!curve) return null;
    const at = clampNumber(t, 0, 1);
    const xs = curve.map((p) => p[0]);
    const ys = curve.map((p) => p[1]);
    return dbToGain(evalDb(xs, ys, slopes(xs, ys), at === null ? 0 : at));
  }

  /** 均匀采样 n 个线性增益；点集不可用或 n ≤ 0 返回 null。 */
  function sampleGains(points, n) {
    const count = Math.floor(Number(n));
    if (!(count > 0)) return null;
    const curve = normalizeCurve(points);
    if (!curve) return null;
    const xs = curve.map((p) => p[0]);
    const ys = curve.map((p) => p[1]);
    const ms = slopes(xs, ys);
    const out = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      const t = count === 1 ? 0 : i / (count - 1);
      out[i] = dbToGain(evalDb(xs, ys, ms, t));
    }
    return out;
  }

  return { MAX_POINTS, DB_MIN, DB_MAX, DEFAULT_IN, DEFAULT_OUT, defaultCurve, normalizeCurve, gainAt, sampleGains };
});
