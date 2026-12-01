/**
 * ui.js — 序列列表渲染、状态栏、提示、按钮状态管理。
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
  const T = (typeof module === 'object' && module.exports) ? require('./i18n.js').T : ((typeof MC !== 'undefined' && MC && MC.i18n) ? MC.i18n.T : (k) => k);

  function fmtRange(item) {
    return T('seq.range', { start: item.startBar, end: item.endBar });
  }

  function fmtTime(sec) {
    if (!Number.isFinite(sec)) return '—';
    const ticks = Math.round(Math.abs(sec) * 10);
    const m = Math.floor(ticks / 600);
    const s = ((ticks % 600) / 10).toFixed(1).padStart(4, '0');
    return (sec < 0 && ticks ? '-' : '') + m + ':' + s;
  }

  /**
   * 渲染序列列表。
   * @param {HTMLElement} container
   * @param {Array} items
   * @param {object} handlers
   * @param {(id:string) => void} handlers.onRemove
   * @param {(id:string, toIndex:number) => void} handlers.onMove
   * @param {(id:string) => void} handlers.onOpenMix
   * @param {() => void} handlers.onRender
   */
  function renderSequenceList(container, items, handlers, playingId) {
    container.innerHTML = '';
    if (!items.length) {
      container.innerHTML = `<div class="empty">${T('seq.empty')}</div>`;
      return;
    }
    items.forEach((it, idx) => {
      const card = document.createElement('div');
      card.className = 'seq-card' + (playingId && it.id === playingId ? ' playing' : '') + (it.silent ? ' silent' : '');
      card.dataset.id = it.id;
      if (it.silent) {
        // 静音段：无起/止源区间，主行显示时长；音乐单位定义时附注参数（如 2 小节 @ 140）
        const mus = (it.unit === 'bar' || it.unit === 'beat')
          ? `（${it.qty} ${T(it.unit === 'bar' ? 'seq.unitBar' : 'seq.unitBeat')}${it.cells ? ' + ' + it.cells + ' ' + T('seq.unitCell') : ''} @ ${it.bpm || 120} BPM ${it.beatsPerBar || 4}/${it.beatUnit || 4}）`
          : '';
        card.innerHTML = `
          <span class="seq-num">${idx + 1}</span>
          <span class="seq-silent">${T('seq.silentLabel')} ${fmtTime(it.durationSec || 0)}s${mus}</span>
          <span class="spacer"></span>
          <button class="btn-mini seq-open-mix" title="${T('seq.openInInspector')}">${T('seq.openInInspector')}</button>
          <button class="btn-mini seq-toggle" title="${T('seq.fadeToggle')}" aria-expanded="false">▾</button>
          <button class="btn-mini up" title="${T('seq.up')}">↑</button>
          <button class="btn-mini down" title="${T('seq.down')}">↓</button>
          <button class="btn-mini del" title="${T('seq.del')}">✕</button>
          <span class="seq-detail" hidden>
            <span class="silent-length"></span>
          </span>`;
      } else {
        // 主行显示按底层语义（mode）；折叠区为完整 rangeInput 编辑（小节/格 ↔ 时间起止点）
        card.innerHTML = `
          <span class="seq-num">${idx + 1}</span>
          <span class="seq-edges">
            <span class="edge-label">${T('seq.edgeStart')}</span><span class="edge-start"></span>
            <span class="edge-label">${T('seq.edgeEnd')}</span><span class="edge-end"></span>
          </span>
          <span class="spacer"></span>
          <button class="btn-mini seq-open-mix" title="${T('seq.openInInspector')}">${T('seq.openInInspector')}</button>
          <button class="btn-mini seq-toggle" title="${T('seq.fadeToggle')}" aria-expanded="false">▾</button>
          <button class="btn-mini up" title="${T('seq.up')}">↑</button>
          <button class="btn-mini down" title="${T('seq.down')}">↓</button>
          <button class="btn-mini del" title="${T('seq.del')}">✕</button>
          <span class="seq-detail" hidden>
            <div class="range-edit"></div>
          </span>`;
      }
      card.querySelector('.seq-toggle').addEventListener('click', () => {
        const d = card.querySelector('.seq-detail');
        const t = card.querySelector('.seq-toggle');
        d.hidden = !d.hidden;
        t.classList.toggle('open', !d.hidden);
        t.setAttribute('aria-expanded', String(!d.hidden));
      });
      const rangeHost = card.querySelector('.range-edit');
      let compRange = null;
      if (!it.silent && rangeHost && typeof MC.rangeInput === 'object' && MC.rangeInput.create) {
        compRange = MC.rangeInput.create(rangeHost, {
          getGrid: () => handlers.getGrid(),
          value: it,
          onChange: (spec) => {
            handlers.onRange(it.id, spec);
            renderEdgeMain(card, it); // 主行显示随底层语义(mode)刷新
          },
          onReject: () => renderEdgeMain(card, it), // 提交被拒：主行回退到数据、清草稿色
        });
      }
      if (!it.silent) renderEdgeMain(card, it);
      if (rangeHost) {
        // 输入中的草稿同步到主行（灰色斜体），避免「下面已改、上面还是旧值」
        rangeHost.addEventListener('input', (ev) => {
          const input = ev.target;
          const cls = (input && input.className) || '';
          if (!/^ri-[se][bct]$/.test(cls)) return;
          const edge = cls.charAt(3) === 's' ? 'start' : 'end';
          const span = card.querySelector('.edge-' + edge);
          if (!span) return;
          const val = (suffix) => {
            const box = card.querySelector('.ri-' + edge.charAt(0) + suffix);
            return box && box.value != null ? String(box.value).trim() : '';
          };
          let text = null;
          if (cls.charAt(4) === 't') {
            const t = Number(val('t'));
            text = Number.isFinite(t) ? fmtTime(t) : null;
          } else {
            const bar = val('b');
            const cell = val('c');
            if (bar !== '' || cell !== '') {
              text = (bar === '' ? '?' : bar) + T('seq.unitBar') + ' ' + (cell === '' ? '1' : cell) + T('seq.unitCell');
            }
          }
          if (text == null) return;
          span.textContent = text;
          span.classList.add('draft');
        });
      }
      if (it.invalid) card.classList.add('invalid');
      card.querySelector('.up').addEventListener('click', () => handlers.onMove(it.id, idx - 1));
      card.querySelector('.down').addEventListener('click', () => handlers.onMove(it.id, idx + 1));
      card.querySelector('.del').addEventListener('click', () => handlers.onRemove(it.id));
      card.querySelector('.seq-open-mix').addEventListener('click', () => {
        if (handlers.onOpenMix) handlers.onOpenMix(it.id);
      });
      if (it.silent) {
        MC.UnitInput.mountLength(card.querySelector('.silent-length'), {
          spec: { unit: it.unit || 'sec', qty: it.qty ?? it.durationSec, cells: it.cells || 0 },
          params: () => ({ bpm: it.bpm || 120, beatsPerBar: it.beatsPerBar || 4, beatUnit: it.beatUnit || 4, resolution: it.resolution || it.beatsPerBar || 4 }),
          onChange: (spec, sec) => handlers.onSilentDur(it.id, spec, sec),
        });
      }
      attachDrag(card, idx, handlers, container);
      container.appendChild(card);
    });
  }

  /** 主行起止显示跟随底层语义（mode）：小节/格 或 时间。 */
  function renderEdgeMain(card, it) {
    const s = card.querySelector('.edge-start');
    const e = card.querySelector('.edge-end');
    if (!s || !e || it.silent) return;
    const fmt = (t) => (Number.isFinite(t) ? fmtTime(t) : '—');
    for (const [edge, el] of [['start', s], ['end', e]]) {
      el.textContent = (it[edge + 'Mode'] || it.mode) === 'time' ? fmt(it[edge + 'Time'])
        : (it[edge + 'Bar'] ?? '?') + T('seq.unitBar') + ' ' + (it[edge + 'Cell'] ?? '?') + T('seq.unitCell');
      el.classList.remove('draft');
    }
  }

  /**
   * 按住卡片上下拖动重排：指针跟随移动，松手时按指针落点计算目标位置并回调。
   * 输入框/按钮上的按下不触发（避免与淡化编辑、按钮点击冲突）。
   */
  function attachDrag(card, idx, handlers, container) {
    let dragging = false;
    let startY = 0;
    let pointerId = null;
    card.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (e.target.closest('input, button')) return;
      dragging = true;
      startY = e.clientY;
      pointerId = e.pointerId;
      card.classList.add('dragging');
      card.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    // 计算指针落点目标位（移除自己后的插入位）与卡片步长
    const computeTarget = (y) => {
      const others = [...container.querySelectorAll('.seq-card')].filter((c) => c !== card);
      let target = others.length;
      for (let i = 0; i < others.length; i++) {
        const r = others[i].getBoundingClientRect();
        if (y < r.top + r.height / 2) { target = i; break; }
      }
      return { target, others };
    };
    const stepHeight = () => {
      const first = container.querySelector('.seq-card');
      if (!first) return 0;
      const style = getComputedStyle(container);
      const gap = parseInt(style.rowGap || style.gap, 10) || 8;
      return first.getBoundingClientRect().height + gap;
    };
    // 让位：目标位与被拖卡原位之间的卡片平移过渡。
    // target 是 others（移除被拖卡后）的插入位，换算成当前 DOM 中的原位置再定区间。
    const shiftOthers = (target) => {
      const step = stepHeight();
      const all = [...container.querySelectorAll('.seq-card')];
      const others = all.filter((c) => c !== card);
      const targetOrig = target >= others.length ? all.length - 1 : all.indexOf(others[target]);
      const dir = targetOrig - idx;
      all.forEach((c, i) => {
        if (c === card) return;
        let dy = 0;
        if (dir > 0 && i > idx && i <= targetOrig) dy = step; // 向下拖：中间卡下移让位
        else if (dir < 0 && i >= targetOrig && i < idx) dy = -step; // 向上拖：中间卡上移让位
        c.style.transition = 'transform 0.12s ease';
        c.style.transform = dy ? 'translateY(' + dy + 'px)' : '';
      });
    };
    let lastTarget = idx;
    card.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      card.style.transform = 'translateY(' + (e.clientY - startY) + 'px)';
      const { target } = computeTarget(e.clientY);
      if (target !== lastTarget) {
        lastTarget = target;
        shiftOthers(target);
      }
    });
    const finish = (e) => {
      if (!dragging) return;
      dragging = false;
      card.classList.remove('dragging');
      card.style.transform = '';
      [...container.querySelectorAll('.seq-card')].forEach((c) => {
        c.style.transition = '';
        c.style.transform = '';
      });
      // 指针落点 → 移除自己后的插入位
      const { target } = computeTarget(e.clientY);
      if (target !== idx && handlers.onMove) handlers.onMove(card.dataset.id, target);
    };
    card.addEventListener('pointerup', finish);
    card.addEventListener('pointercancel', finish);
  }

  /** 更新序列信息（段落数 / 总时长）；mixSeconds 为成片实际时长（扣接缝），缺省回落名义时长。 */
  function updateSeqInfo(elInfo, items, seqMod, mixSeconds) {
    if (!items.length) {
      elInfo.textContent = '';
      return;
    }
    const total = Number.isFinite(mixSeconds) ? mixSeconds : seqMod.totalDuration(items);
    elInfo.textContent = T('seq.info', { count: items.length, total: fmtTime(total) });
  }

  /**
   * 仅切换序列卡片的 playing 高亮（不重建 DOM）。
   * @param {HTMLElement} container 序列列表容器
   * @param {(string|null)} playingId 新高亮卡片 id；null = 只移除不高亮
   * @param {(string|null)} prevId 旧高亮卡片 id；null = 无旧高亮
   */
  function setPlayingCard(container, playingId, prevId) {
    if (prevId != null) {
      const prev = container.querySelector('.seq-card[data-id="' + prevId + '"]');
      if (prev) prev.classList.remove('playing');
    }
    if (playingId != null) {
      const cur = container.querySelector('.seq-card[data-id="' + playingId + '"]');
      if (cur) cur.classList.add('playing');
    }
  }
  /** 视频预览面板宽度 clamp（批注 a1）：拖动范围 180–640px，非法值回落默认 260。 */
  function clampVideoPaneWidth(px) {
    if (px == null) return 260;
    const n = Number(px);
    if (!isFinite(n)) return 260;
    return Math.min(640, Math.max(180, Math.round(n)));
  }
  return { renderSequenceList, setPlayingCard, updateSeqInfo, fmtRange, fmtTime, clampVideoPaneWidth };
});
