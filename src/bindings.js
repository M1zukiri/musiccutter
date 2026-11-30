/**
 * bindings.js — 传送控件、进度条指针、键盘入口的事件装配（阶段 4）。
 *
 * 边界（SPEC §7）：本模块只把 DOM 事件翻译成具名回调，不创建 AudioContext、
 * 不读写播放状态、不生成界面文案。哪些按钮可用、播放头画在哪、状态栏写什么，
 * 全部由装配层（main.js）在回调里决定。事件在此一次性绑定。
 */
(function (global, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    global.MC = global.MC || {};
    global.MC.bindings = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /**
   * 播放／节拍器按钮绑定。
   * refs：{ btnPlay, btnPlaySeq, btnStop, btnMtr, btnMtrSet }
   * handlers：{ onPlayOriginal, onPlaySequence, onStop, onMetronomeToggle, onMetronomeSettings }
   */
  function bindTransport(refs, handlers) {
    const on = (el, fn) => { if (el && typeof fn === 'function') el.addEventListener('click', fn); };
    on(refs.btnPlay, handlers.onPlayOriginal);
    on(refs.btnPlaySeq, handlers.onPlaySequence);
    on(refs.btnStop, handlers.onStop);
    on(refs.btnMtr, handlers.onMetronomeToggle);
    on(refs.btnMtrSet, handlers.onMetronomeSettings);
  }

  /**
   * 拼接进度条指针交互：按下即定位；拖动中只更新视觉（避免反复重建音频）；
   * 松手以最终位置定位。setPointerCapture 对合成事件可能抛错，容错忽略。
   * refs：{ track, tip }
   * handlers：{ canSeek, hasSequence, total, fmt, onPreview, onSeek }
   */
  function bindProgress(refs, handlers) {
    const track = refs.track;
    const tip = refs.tip;
    if (!track) return;
    let drag = null;
    const ratioOf = (e) => {
      const rect = track.getBoundingClientRect();
      if (!rect.width) return 0;
      return Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    };
    // 拖动定位悬浮时间气泡（quadrant clamp 到轨道内）
    const showTip = (ratio) => {
      if (!tip || !handlers.hasSequence()) return;
      tip.textContent = handlers.fmt(ratio * handlers.total());
      tip.hidden = false;
      const w = track.clientWidth;
      tip.style.left = Math.max(18, Math.min(w - 18, ratio * w)) + 'px';
    };
    const hideTip = () => { if (tip) tip.hidden = true; };
    const apply = (ratio) => {
      const mt = ratio * handlers.total();
      handlers.onPreview(mt); // 先刷新视觉，再定位播放
      handlers.onSeek(mt);
    };
    track.addEventListener('pointerdown', (e) => {
      if (!handlers.canSeek()) return;
      drag = { ratio: ratioOf(e), dragged: false };
      e.preventDefault();
      apply(drag.ratio); // 单击即定位
      showTip(drag.ratio);
      try {
        track.setPointerCapture(e.pointerId);
      } catch (err) {
        /* 合成事件无活动指针：忽略 */
      }
    });
    track.addEventListener('pointermove', (e) => {
      if (!drag) return;
      drag.dragged = true;
      drag.ratio = ratioOf(e);
      // 拖动中只更新视觉，避免反复重建音频；松手时统一定位
      handlers.onPreview(drag.ratio * handlers.total());
      showTip(drag.ratio);
    });
    track.addEventListener('pointerup', (e) => {
      hideTip();
      if (!drag) return;
      const ratio = ratioOf(e);
      const dragged = drag.dragged;
      drag = null;
      // 单击（无 move）→ down 已定位，不重复重建；拖动 → 以最终位置定位
      if (dragged) apply(ratio);
    });
    track.addEventListener('pointercancel', () => {
      hideTip();
      drag = null;
    });
  }

  /**
   * 键盘入口：空格播放/暂停、Esc 关闭弹窗、←/→ 平移视口、Ctrl/Cmd+Z 撤销、
   * Ctrl/Cmd+Shift+Z 与 Ctrl/Cmd+Y 重做。
   * 输入框聚焦时不触发（返回 true 表示已消费，便于调用方断言）。
   * handlers：{ onSpace, onEscape, onPan, onUndo, onRedo }
   */
  function bindKeyboard(doc, handlers) {
    doc.addEventListener('keydown', (e) => {
      const tag = (e.target && e.target.tagName) || '';
      const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target && e.target.isContentEditable);
      if (typing) return; // 输入框聚焦时不触发
      const mod = e.ctrlKey || e.metaKey;
      if (mod && (e.code === 'KeyZ' || e.key === 'z' || e.key === 'Z')) {
        e.preventDefault();
        if (e.shiftKey) handlers.onRedo();
        else handlers.onUndo();
        return;
      }
      if (mod && (e.code === 'KeyY' || e.key === 'y' || e.key === 'Y')) {
        e.preventDefault();
        handlers.onRedo();
        return;
      }
      if (e.code === 'Space') {
        e.preventDefault();
        handlers.onSpace();
      } else if (e.key === 'Escape') {
        handlers.onEscape();
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        handlers.onPan(e.key === 'ArrowLeft' ? -1 : 1);
      }
    });
  }

  return { bindTransport: bindTransport, bindProgress: bindProgress, bindKeyboard: bindKeyboard };
});
