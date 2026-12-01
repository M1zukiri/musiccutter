// created 2026-12-01 20:12:44 +08:00
/**
 * fadeCurveModal.js — 淡入 / 淡出响度曲线编辑器（成片检查器「曲线」按钮入口）。
 *
 * 横轴是淡入或淡出区间自身的归一化时间（0 → 1），纵轴是 6 … −24 dB。
 * 点击空白添加控制点、按住拖动调整（可锁定水平时间轴，拖动时只改变 dB）、
 * 双击已有控制点删除；确定后把 `[[t, dB], …]` 交给调用方存进序列项。
 * 「恢复默认曲线」只把画布复位到该方向的默认曲线，不关闭窗口；取消则不改动。
 * Esc 由 main.js 统一处理（close()）。
 */
(function (global, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    global.MC = global.MC || {};
    global.MC.fadeCurveModal = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const T = (typeof module === 'object' && module.exports) ? require('./i18n.js').T : ((typeof MC !== 'undefined' && MC && MC.i18n) ? MC.i18n.T : (k) => k);
  const curveLib = (typeof module === 'object' && module.exports) ? require('./fadeCurve.js') : ((typeof MC !== 'undefined' && MC) ? MC : null);

  const DB_MAX = 6;
  const DB_MIN = -24;
  const DB_SPAN = DB_MAX - DB_MIN;
  const PAD = { left: 30, right: 10, top: 12, bottom: 16 };
  const HIT_RADIUS = 7;

  let overlay = null;
  let canvas = null;
  let ctx = null;
  let points = [];
  let onSave = null;
  let dragIndex = -1;
  let dragX = 0;
  let linearCurve = true;
  let locked = true;
  let direction = 'in';

  function el(id) {
    return overlay.querySelector('#' + id);
  }

  function defaultPoints(dir) {
    if (curveLib && typeof curveLib.defaultCurve === 'function') {
      return curveLib.defaultCurve(dir);
    }
    return dir === 'out' ? [[0, 0], [1, DB_MIN]] : [[0, DB_MIN], [1, 0]];
  }

  function buildDom() {
    overlay = document.createElement('div');
    overlay.id = 'fadeCurveOverlay';
    overlay.className = 'modal-overlay';
    overlay.hidden = true;
    overlay.innerHTML =
      '<div class="modal modal-curve" role="dialog" aria-modal="true" aria-label="' + T('fadeCurve.aria') + '">' +
      '<h3 id="fcTitle"></h3>' +
      '<p class="modal-sub">' + T('fadeCurve.hint') + '</p>' +
      '<canvas id="fcCanvas" width="440" height="200"></canvas>' +
      '<div class="fc-actions">' +
      '<button type="button" class="btn btn-ghost" id="fcLinear">' + T('fadeCurve.linear') + '</button>' +
      '<label class="fc-lock" title="' + T('fadeCurve.lockTitle') + '">' +
      '<input type="checkbox" id="fcLock" checked> <span>' + T('fadeCurve.lock') + '</span></label>' +
      '<span class="fc-spacer"></span>' +
      '<button type="button" class="btn" id="fcCancel">' + T('fadeCurve.cancel') + '</button>' +
      '<button type="button" class="btn btn-primary" id="fcOk">' + T('fadeCurve.ok') + '</button>' +
      '</div>' +
      '</div>';
    document.body.appendChild(overlay);
    canvas = el('fcCanvas');
    ctx = canvas.getContext('2d');
    el('fcCancel').addEventListener('click', close);
    el('fcLock').addEventListener('change', (ev) => {
      locked = !!ev.target.checked;
    });
    el('fcLinear').addEventListener('click', () => {
      points = defaultPoints(direction);
      linearCurve = true;
      dragIndex = -1;
      draw();
    });
    el('fcOk').addEventListener('click', () => {
      if (onSave) onSave(linearCurve ? null : points.map((p) => [p[0], p[1]]));
      close();
    });
    canvas.addEventListener('pointerdown', onDown);
    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerup', onUp);
    canvas.addEventListener('pointercancel', onUp);
    canvas.addEventListener('dblclick', onDbl);
  }

  function toCanvas(point) {
    const w = canvas.width - PAD.left - PAD.right;
    const h = canvas.height - PAD.top - PAD.bottom;
    return {
      x: PAD.left + point[0] * w,
      y: PAD.top + ((DB_MAX - point[1]) / DB_SPAN) * h,
    };
  }

  function fromEvent(ev) {
    const rect = canvas.getBoundingClientRect();
    const sx = (ev.clientX - rect.left) * (canvas.width / rect.width);
    const sy = (ev.clientY - rect.top) * (canvas.height / rect.height);
    const w = canvas.width - PAD.left - PAD.right;
    const h = canvas.height - PAD.top - PAD.bottom;
    const t = (sx - PAD.left) / w;
    const db = DB_MAX - ((sy - PAD.top) / h) * DB_SPAN;
    return {
      t: Math.min(1, Math.max(0, t)),
      db: Math.min(DB_MAX, Math.max(DB_MIN, db)),
      sx,
      sy,
    };
  }

  function hitTest(sx, sy) {
    for (let i = 0; i < points.length; i++) {
      const c = toCanvas(points[i]);
      if (Math.hypot(c.x - sx, c.y - sy) <= HIT_RADIUS) return i;
    }
    return -1;
  }

  function onDown(ev) {
    const p = fromEvent(ev);
    const hit = hitTest(p.sx, p.sy);
    if (hit >= 0) {
      dragIndex = hit;
      dragX = points[hit][0];
      return;
    }
    if (points.length >= curveLib.MAX_POINTS) return;
    points.push([p.t, p.db]);
    points.sort((a, b) => a[0] - b[0]);
    dragIndex = points.findIndex((q) => q[0] === p.t && q[1] === p.db);
    dragX = p.t;
    linearCurve = false;
    draw();
  }

  function onMove(ev) {
    if (dragIndex < 0) return;
    const p = fromEvent(ev);
    points[dragIndex] = [locked ? dragX : p.t, p.db];
    points.sort((a, b) => a[0] - b[0]);
    dragIndex = points.findIndex((q) => q[0] === (locked ? dragX : p.t) && q[1] === p.db);
    linearCurve = false;
    draw();
  }

  function onUp() {
    dragIndex = -1;
  }

  function onDbl(ev) {
    const p = fromEvent(ev);
    const hit = hitTest(p.sx, p.sy);
    if (hit < 0 || points.length <= 2) return;
    points.splice(hit, 1);
    linearCurve = false;
    draw();
  }

  function draw() {
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    const style = getComputedStyle(document.body);
    const ink = style.getPropertyValue('--text-secondary').trim() || '#888';
    const line = style.getPropertyValue('--border-subtle').trim() || '#444';
    const accent = style.getPropertyValue('--accent').trim() || '#4fd1c5';
    const paper = style.getPropertyValue('--mv-paper').trim() || style.getPropertyValue('--panel').trim() || '#111';
    ctx.fillStyle = paper;
    ctx.fillRect(PAD.left, PAD.top, w - PAD.left - PAD.right, h - PAD.top - PAD.bottom);
    ctx.strokeStyle = line;
    ctx.lineWidth = 1;
    for (let db = DB_MAX; db >= DB_MIN - 1e-9; db -= 6) {
      const a = toCanvas([0, db]);
      const b = toCanvas([1, db]);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y + 0.5);
      ctx.lineTo(b.x, b.y + 0.5);
      ctx.stroke();
      ctx.fillStyle = ink;
      ctx.font = '9px Consolas, monospace';
      ctx.fillText(String(db), 2, a.y + 3);
    }
    for (let t = 0; t <= 1.001; t += 0.25) {
      const a = toCanvas([t, DB_MAX]);
      const b = toCanvas([t, DB_MIN]);
      ctx.beginPath();
      ctx.moveTo(a.x + 0.5, a.y);
      ctx.lineTo(b.x + 0.5, b.y);
      ctx.stroke();
    }
    const table = curveLib.sampleGains(points, 96);
    if (table) {
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      for (let i = 0; i < table.length; i++) {
        const db = 20 * Math.log10(Math.max(table[i], 1e-6));
        const c = toCanvas([i / (table.length - 1), db]);
        if (i === 0) ctx.moveTo(c.x, c.y);
        else ctx.lineTo(c.x, c.y);
      }
      ctx.stroke();
    }
    for (const point of points) {
      const c = toCanvas(point);
      ctx.fillStyle = accent;
      ctx.beginPath();
      ctx.arc(c.x, c.y, 3.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  /**
   * 打开编辑器。
   * @param {{title:string, curve:Array<[number,number]>|null, direction?:'in'|'out',
   *          onSave:(curve:Array<[number,number]>|null)=>void}} opts
   */
  function open(opts) {
    if (!overlay) buildDom();
    const options = opts || {};
    onSave = options.onSave || null;
    direction = options.direction === 'out' ? 'out' : 'in';
    linearCurve = !options.curve;
    points = options.curve ? options.curve.map((p) => [p[0], p[1]]) : defaultPoints(direction);
    el('fcTitle').textContent = options.title || T(direction === 'out' ? 'fadeCurve.titleOut' : 'fadeCurve.titleIn');
    el('fcLock').checked = locked;
    overlay.hidden = false;
    draw();
  }

  function close() {
    if (!overlay) return;
    overlay.hidden = true;
    dragIndex = -1;
    onSave = null;
  }

  function isOpen() {
    return !!(overlay && !overlay.hidden);
  }

  return { open, close, isOpen };
});
