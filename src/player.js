/**
 * player.js — 播放控制器（阶段 4）：原曲播放／拼接序列播放／暂停断点／连续 seek／
 * 当前播放时间／自然结束与资源生命周期，以及跟随播放的节拍器调度。
 *
 * 边界（SPEC §7）：
 *   - 播放私有状态（源节点、上下文起始时间、断点、混音缓存、分析节点）只在本模块内；
 *   - 不触碰 DOM、不生成界面文案：按钮态、状态栏、播放线、卡片高亮、律动条等
 *     一律经 hooks 交回装配层（main.js）执行；
 *   - 音频上下文、rAF、定时器、视频元素均可注入，Node 环境用替身即可驱动全流程。
 */
(function (global, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    global.MC = global.MC || {};
    global.MC.player = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MTR_TONES = {
    click: { type: 'triangle', freq: 1500, accentFreq: 1900, dur: 0.05 }, // 短促「嗒」：重音更高
    beep: { type: 'sine', freq: 880, accentFreq: 1175, dur: 0.12 },         // 柔和蜂鸣
    wood: { type: 'triangle', freq: 430, accentFreq: 620, dur: 0.07 },      // 木质敲击
  };

  /** 无视频元素的替身（Node 环境）。 */
  const NO_VIDEO = {
    ready: function () { return false; },
    time: function () { return 0; },
    ended: function () { return false; },
    setTime: function () {},
    play: function () {},
    pause: function () {},
  };

  /**
   * 创建播放控制器。
   * deps：{ state, sequence, renderMix, layoutMix, renderChannels, getTracks, loadSettings, metronome, isInvalid, hooks, video, env }
   *   state        工作区状态对象（共享引用，不复制；读写 playPos/playTime/cursorPos 等字段）
   *   sequence     MC.sequence 领域函数（itemDuration / itemsToParts / totalDuration）
   *   renderMix    交叉淡化拼接（MC.export.renderMix）
   *   layoutMix    采样点布局（MC.export.layoutMix）
   *   renderChannels 多轨逐声道混音（MC.tracks.renderChannels）
   *   getTracks    () => 轨道数组（未提供时回落为 state.rawMono 单轨）
   *   loadSettings () => 全局设置（crossfadeMs）
   *   metronome    MC.metronome 纯逻辑（nextClick / shouldResync / mixItemAt / nextClickInSilent）
   *   isInvalid    () => 序列是否含非法项（空段落拦截，判定留在装配层）
   *   hooks        显示回调：onLabels / onSyncButtons / onRenderWave / onRenderAll /
   *                onPlaybackFrame / onVideoFollow / onPulse / onPulseIdle /
   *                onTransportReset / onEnded / onPreviewEnded
   *   video        视频元素适配器：ready / time / ended / setTime / play / pause
   *   env          createContext / raf / nowMs / setTimeout / clearTimeout / setInterval / clearInterval
   */
  function createPlayer(deps) {
    deps = deps || {};
    const state = deps.state;
    const seq = deps.sequence;
    const renderMix = deps.renderMix;
    const layoutMix = deps.layoutMix || null;
    const renderChannels = deps.renderChannels || null;
    const getTracks = deps.getTracks || function () {
      return state.rawMono ? [{ channels: [state.rawMono], gainDb: 0, muted: false, solo: false }] : [];
    };
    const loadSettings = deps.loadSettings || function () { return {}; };
    const mtr = deps.metronome;
    const isInvalid = deps.isInvalid || function () { return false; };
    const hooks = deps.hooks || {};
    const video = deps.video || NO_VIDEO;
    const env = deps.env || {};
    const createContext = env.createContext || function () {
      return new (window.AudioContext || window.webkitAudioContext)();
    };
    const raf = env.raf || function (cb) { return requestAnimationFrame(cb); };
    const cancelRaf = env.cancelRaf || function (id) { cancelAnimationFrame(id); };
    const nowMs = env.nowMs || function () { return performance.now(); };
    const setTimer = env.setTimeout || function (fn, ms) { return setTimeout(fn, ms); };
    const clearTimer = env.clearTimeout || function (id) { clearTimeout(id); };
    const setIntervalFn = env.setInterval || function (fn, ms) { return setInterval(fn, ms); };
    const clearIntervalFn = env.clearInterval || function (id) { clearInterval(id); };

    // ---------- 播放状态 ----------
    let mixCache = null; // { key: string, buffer: AudioBuffer } —— 序列内容不变的拼接结果缓存
    let timelineCache = null; // { key, parts, layout } —— 与 mixCache 同指纹的采样布局
    let playTimer = null;
    let playSource = null;
    let playCtx = null;
    let playStartCtxTime = 0;
    let playStartPos = 0;
    let playing = false;
    let mixPlaying = false; // 拼接播放（先拼接成连续 buffer 再一次性播放，消除段间调度间隔）
    let mixPos = 0; // 拼接时间轴断点（秒）；暂停保留、停止重置为 0
    let lastSeqPlay = false; // 空格恢复的播放来源：true=拼接序列（暂停断点续），false=原曲
    let playAnalyser = null; // 律动品牌标数据源（AnalyserNode，播放时采集时域振幅）
    let pulseData = null; // analyser 时域采样缓冲
    let tickFrame = 0;
    let tickRaf = null; // 待执行/刚执行的 tick 帧句柄（暂停时取消，避免停止后仍占一帧）

    // ---------- 节拍器状态 ----------
    let mtrOn = false;        // 开关（store 持久化）
    let mtrSeqOn = true;      // 拼接序列播放时启用（默认开，设置弹窗可关）
    let mtrUnit = 0;          // 几分音符（0 = 自动取拍号分母）
    let mtrVolume = 80;       // 音量 0-200
    let mtrTone = 'click';    // 音色：click | beep | wood
    let mtrGain = null;       // 节拍器总线增益 → destination
    let mtrNextT = null;      // 下一拍网格时间（秒）
    let mtrNextAccent = false;// 下一拍是否重音（小节首拍）
    let mtrTimer = null;      // lookahead 调度定时器
    let mtrLastGrid = null;   // 上次调度的网格时间（拼接原曲时间回退检测）
    let mixScheduledUntil = null; // 成片时间轴已排程区间的右端点

    function ensureCtx() {
      if (!playCtx) playCtx = createContext();
      return playCtx;
    }

    /** 确保律动分析节点存在（fftSize 128 → frequencyBinCount 64，供 8 柱 × 8 点采样）。 */
    function ensureAnalyser() {
      if (!playAnalyser) {
        playAnalyser = ensureCtx().createAnalyser();
        playAnalyser.fftSize = 128;
        pulseData = new Uint8Array(playAnalyser.frequencyBinCount);
      }
      return playAnalyser;
    }

    // ---------- 节拍器（跟随播放，拍点与小节线对齐；独立声源，不写入音频/导出） ----------
    /** 启动节拍器：从当前播放位置的下一拍开始 lookahead 调度。 */
    function startMetronome() {
      if (!mtrOn || mtrTimer) return;
      if (mixPlaying) {
        if (!mtrSeqOn) return;
        mixScheduledUntil = null;
      } else {
        const t0 = currentTime();
        if (t0 == null || !state.grid?.segments) return;
        const first = mtr.nextClick(state.grid.segments, t0 - 1e-6, mtrUnit);
        if (!first) return;
        mtrNextT = first.t;
        mtrNextAccent = first.accent;
        mtrLastGrid = t0;
      }
      if (!mtrGain) {
        mtrGain = playCtx.createGain();
        mtrGain.gain.value = (mtrVolume / 100) * 0.5;
        mtrGain.connect(playCtx.destination);
      }
      mtrTimer = setIntervalFn(mtrTick, 25);
      if (mixPlaying) mtrTick();
    }

    /** 停止节拍器：清调度器（已排程的短音自然衰减，数毫秒内结束）。 */
    function stopMetronome() {
      if (mtrTimer) {
        clearIntervalFn(mtrTimer);
        mtrTimer = null;
      }
      mtrNextT = null;
      mixScheduledUntil = null;
    }

    /** lookahead 调度：提前 ~120ms 排程拍点（拍点按网格时间轴，段内参数随段切换）。 */
    function mtrTick() {
      if (!mtrOn || !playing) {
        stopMetronome();
        return;
      }
      const segs = state.grid && state.grid.segments;
      const AHEAD = 0.2;
      const nowCtx = playCtx.currentTime;
      if (mixPlaying) {
        const mt = playStartPos + (nowCtx - playStartCtxTime);
        const from = Math.max(mt, mixScheduledUntil ?? mt), to = mt + AHEAD;
        for (const click of mtr.mixClicks(timeline(), state.sequence, state.sampleRate, segs, from, to, mtrUnit)) {
          mtrSchedule(click.accent, nowCtx + Math.max(0, click.t - mt));
        }
        mixScheduledUntil = to;
        return;
      }
      const nowGrid = currentTime();
      if (nowGrid == null || !segs || !segs.length) return;
      if (mtr.shouldResync(mtrLastGrid, nowGrid)) {
        // 拼接播放：重复段后原曲时间大幅回退 → 拍点游标重同步（否则节拍器静默）
        const f = mtr.nextClick(segs, nowGrid - 1e-6, mtrUnit);
        mtrNextT = f ? f.t : null;
        mtrNextAccent = f ? f.accent : false;
      }
      mtrLastGrid = nowGrid;
      while (mtrNextT != null && mtrNextT < nowGrid + AHEAD) {
        if (mtrNextT + 0.005 >= nowGrid) {
          // 排程时间不早于当前（调度积压/seek 时避免 setValueAtTime(过去) 造成瞬时静音）
          mtrSchedule(mtrNextAccent, Math.max(nowCtx + 0.01, nowCtx + (mtrNextT - nowGrid)));
        }
        const n = mtr.nextClick(segs, mtrNextT, mtrUnit);
        // 防御浮点边界：拍点必须严格前进（否则终止，防死循环）
        if (!n || n.t <= mtrNextT + 1e-9) {
          mtrNextT = null;
          break;
        }
        mtrNextT = n.t;
        mtrNextAccent = n.accent;
      }
    }

    /** 播放一个节拍音色：osc + 短促指数衰减包络；重音更高频、更响。 */
    function mtrSchedule(accent, ctxT) {
      const t = MTR_TONES[mtrTone] || MTR_TONES.click;
      const osc = playCtx.createOscillator();
      const g = playCtx.createGain();
      osc.type = t.type;
      osc.frequency.value = accent ? t.accentFreq : t.freq;
      const amp = accent ? 1.0 : 0.8; // 重音靠音高区分（更高频），响度差异克制
      g.gain.setValueAtTime(amp, ctxT);
      g.gain.exponentialRampToValueAtTime(0.001, ctxT + t.dur);
      osc.connect(g);
      g.connect(mtrGain);
      osc.start(ctxT);
      osc.stop(ctxT + t.dur + 0.02);
    }

    // ---------- 播放 ----------
    /**
     * 成片采样布局（唯一时间轴）：parts 按源采样率取整，spans 由 MC.export.layoutMix
     * 给出；播放、进度、显示映射与导出共用同一组样本。
     */
    function timeline() {
      const sampleRate = state.sampleRate;
      const parts = seq.itemsToParts(state.sequence, sampleRate)
        .map((p, i) => {
          const part = Array.isArray(p)
            ? { start: p[0], end: p[1], fadeIn: p[2] || 0, fadeOut: p[3] || 0 }
            : p;
          const item = state.sequence[i];
          if (item && item.id != null) part.id = item.id;
          return part;
        })
        // 与 layoutMix 同一过滤规则：无效项不占 span，否则 parts[i] 与 spans[i] 会错位
        .filter((p) => p.end > p.start);
      const crossfade = Math.round(((loadSettings().crossfadeMs || 0) / 1000) * sampleRate);
      // 轨道增益/静音/独听/声道数变化都必须使缓存失效（试听与导出同一混音结果）
      const tracks = getTracks();
      const trackKey = tracks.map((t) => [
        t && t.id, t && t.kind,
        t && t.gainDb, t && t.muted ? 1 : 0, t && t.solo ? 1 : 0,
        t && t.channels ? t.channels.length : 0,
        t && t.channels ? t.channels.map((c) => (c ? c.length : 0)) : [],
      ]);
      const key = JSON.stringify({ parts: parts, crossfade: crossfade, sr: sampleRate, tracks: trackKey });
      if (timelineCache && timelineCache.key === key) return timelineCache;
      const layout = layoutMix
        ? layoutMix(parts, crossfade)
        : legacyLayout(parts);
      timelineCache = { key: key, parts: parts, layout: layout, crossfade: crossfade };
      return timelineCache;
    }

    /** 未注入 layoutMix 的测试替身：按旧语义顺序累加、不扣接缝。 */
    function legacyLayout(parts) {
      const spans = [];
      let totalSamples = 0;
      for (const p of parts) {
        if (!(p.end > p.start)) continue;
        const len = Math.floor(p.end - p.start) || 0;
        spans.push({ at: totalSamples, len: len, overlap: 0 });
        totalSamples += len;
      }
      return { totalSamples: totalSamples, spans: spans };
    }

    /**
     * 拼接时间轴 → 原曲时间（播放线显示用）。接缝块前半取前一段的 [a1−t, a1+t)，
     * 后半取进入段的 [b0−t, b0+t)；静音段无原曲区间：播放线冻结在静音前位置。
     */
    function mixToOriginalTime(mt) {
      const { parts, layout } = timeline();
      const sr = state.sampleRate || 1;
      if (!layout.spans.length) return 0;
      const m = Math.max(0, mt);
      if (!Array.isArray(layout.seams)) return legacyMixToOriginalTime(m);
      let lastT = 0;
      for (let i = 0; i < layout.spans.length; i++) {
        const span = layout.spans[i];
        const p = parts[i] || {};
        if (i > 0) {
          const seam = layout.seams[i - 1];
          if (seam) {
            const from = seam.at / sr;
            const half = seam.t / sr;
            const to = from + seam.len / sr;
            if (m < to) {
              const prev = parts[i - 1] || {};
              if (m < from + half) {
                if (prev.silent) return lastT;
                const at = prev.end / sr - half + (m - from);
                return Math.max(prev.start / sr, Math.min(prev.end / sr + half, at));
              }
              if (p.silent) return lastT;
              const at = p.start / sr - half + (m - from - half);
              return Math.max(p.start / sr - half, Math.min(p.start / sr + half, at));
            }
          }
        }
        if (m < (span.at + span.len) / sr) {
          if (p.silent) return lastT;
          const at = p.start / sr + span.seamIn / sr + (m - span.at / sr);
          return Math.max(p.start / sr, Math.min(p.end / sr, at));
        }
        if (!p.silent) lastT = p.end / sr;
      }
      return lastT;
    }

    /** 旧布局（无 seams）的映射：重叠区以「进入段」为显示来源。 */
    function legacyMixToOriginalTime(mt) {
      const { parts, layout } = timeline();
      const sr = state.sampleRate || 1;
      if (!layout.spans.length) return 0;
      const n = layout.spans.length;
      const m = Math.max(0, mt);
      let lastT = 0;
      for (let i = 0; i < n; i++) {
        const span = layout.spans[i];
        const endSample = i + 1 < n ? layout.spans[i + 1].at : layout.totalSamples;
        if (m * sr < endSample) {
          const p = parts[i];
          if (p.silent) return lastT;
          const t = p.start / sr + (m - span.at / sr);
          return Math.max(p.start / sr, Math.min(p.end / sr, t));
        }
        const p = parts[i];
        if (!p.silent) lastT = p.end / sr;
      }
      return lastT;
    }

    function currentTime() {
      if (mixPlaying) {
        const mt = playStartPos + (playCtx.currentTime - playStartCtxTime);
        return mixToOriginalTime(mt);
      }
      if (state.kind === 'video') return video.time();
      if (playCtx && playSource) return playStartPos + (playCtx.currentTime - playStartCtxTime);
      return null;
    }

    function tick() {
      tickRaf = null; // 回调已进入执行，句柄作废
      if (!playing) return;
      if (playAnalyser && hooks.onPulse) hooks.onPulse(playAnalyser, pulseData);
      tickFrame++;
      if (tickFrame % 2 === 0) {
        const t = currentTime();
        if (t != null) state.playPos = t; // 播放位置跟随（暂停时即断点，每 tick 更新保证断点精度）
        // 拼接播放：进度条跟随所需的 mix 时间轴位置（段高亮由装配层按序列累计定位）
        let mixTime = null;
        if (mixPlaying && state.sequence.length && playCtx) {
          mixTime = playStartPos + (playCtx.currentTime - playStartCtxTime);
        }
        if (hooks.onPlaybackFrame) hooks.onPlaybackFrame(t, mixTime);
      }
      // 拼接播放（视频源）：画面跟随映射的原曲位置（节流与漂移判定留在装配层）。
      if (mixPlaying && state.kind === 'video' && video.ready() && tickFrame % 4 === 0) {
        const t = currentTime();
        if (t != null && hooks.onVideoFollow) hooks.onVideoFollow(t);
      }
      if (playing) tickRaf = raf(tick);
    }

    function playAudioSegment(start, end, onEnd) {
      if (!state.audioBuffer) return;
      const ctx = ensureCtx();
      const src = ctx.createBufferSource();
      src.buffer = state.audioBuffer;
      src.connect(ensureAnalyser());
      playAnalyser.connect(ctx.destination);
      src.start(0, start, end - start);
      playSource = src;
      playStartCtxTime = ctx.currentTime;
      playStartPos = start;
      playTimer = setTimer(onEnd, (end - start) * 1000 + 80);
      tick();
    }

    function playVideoSegment(start, end, onEnd) {
      video.setTime(start);
      video.play();
      playStartPos = start;
      const check = function () {
        if (!playing) return;
        if (video.time() >= end || video.ended()) {
          video.pause();
          onEnd();
        } else {
          playTimer = setTimer(check, 100);
        }
      };
      playTimer = setTimer(check, 100);
      tick();
    }

    /** 暂停：停止播放但保留断点（playPos / mixPos），下次「播放」从断点继续。 */
    function pause() {
      if (!playing) {
        // 未播放时也清理播放线等残留
        state.playTime = null;
        if (hooks.onRenderWave) hooks.onRenderWave();
        return;
      }
      // 拼接播放暂停：记录拼接时间轴断点
      if (mixPlaying && playCtx && playSource) {
        mixPos = playStartPos + (playCtx.currentTime - playStartCtxTime);
      }
      playing = false;
      mixPlaying = false;
      if (tickRaf != null) { cancelRaf(tickRaf); tickRaf = null; } // 取消待执行的播放帧
      if (hooks.onLabels) hooks.onLabels('idle');
      if (playTimer) {
        clearTimer(playTimer);
        playTimer = null;
      }
      if (playSource) {
        // 手动停止前清空 onended：stop() 触发的 onended 是异步的，若后续立即
        // 重新播放（如进度条 seek），旧 source 的 onended 会在 mixPlaying 已
        // 恢复 true 后执行，误杀新播放（表现为点击进度条后立即“试听结束”）
        playSource.onended = null;
        try {
          playSource.stop();
        } catch (e) {
          /* 已停止则忽略 */
        }
        playSource.disconnect();
        playSource = null;
      }
      // 视频源：暂停画面（音频源已在上方 stop；视频与音频由统一按钮控制，音画同步）
      if (state.kind === 'video') video.pause();
      state.playTime = null;
      if (hooks.onRenderWave) hooks.onRenderWave();
      if (hooks.onSyncButtons) hooks.onSyncButtons(playing, mixPlaying);
      stopMetronome();
      if (playAnalyser) {
        try { playAnalyser.disconnect(); } catch (e) { /* 已断开则忽略 */ }
      }
    }

    /** 停止：暂停并把播放位置重置（原曲回标记点、拼接回序列开头）。 */
    function stop() {
      pause();
      if (playAnalyser) { try { playAnalyser.disconnect(); } catch (e) { /* 已断开则忽略 */ } }
      playAnalyser = null; // 停止后释放分析节点（恢复播放时由 ensureAnalyser 重建）
      if (hooks.onPulseIdle) hooks.onPulseIdle(); // 律动条恢复静态波形
      state.playPos = state.cursorPos != null ? state.cursorPos : 0;
      mixPos = 0;
      if (hooks.onTransportReset) hooks.onTransportReset();
      lastSeqPlay = false;
      return { action: 'stopped' };
    }

    /** 统一播放按钮：播放中点击 = 暂停（保留断点）；未播放 = 从当前播放位置（断点或标记点）开始。 */
    function playOriginal() {
      if (!state.file) return { action: 'noFile' };
      if (playing) {
        pause();
        return { action: 'paused' };
      }
      pause(); // 清理残留但不重置播放位置
      const t = state.playPos != null ? state.playPos : state.cursorPos != null ? state.cursorPos : 0;
      playing = true;
      lastSeqPlay = false;
      if (hooks.onLabels) hooks.onLabels('original');
      if (hooks.onSyncButtons) hooks.onSyncButtons(playing, mixPlaying);
      const onEnd = function () {
        stop();
        if (hooks.onEnded) hooks.onEnded('original');
      };
      if (state.kind === 'video' && video.ready()) {
        playVideoSegment(t, state.duration, onEnd);
      } else if (state.audioBuffer) {
        playAudioSegment(t, state.duration, onEnd);
      } else {
        return { action: 'noSource' };
      }
      startMetronome();
      return { action: 'playing', from: t };
    }

    /** 多轨逐声道混音；无 renderChannels 时按旧单轨 mono 渲染。 */
    function mixChannels(tl) {
      const tracks = getTracks();
      if (renderChannels && tracks.length) {
        return renderChannels(tracks, tl.parts, tl.crossfade, state.sampleRate, {
          renderMix: renderMix,
          layoutMix: layoutMix,
        }).channels;
      }
      return [renderMix(state.rawMono, tl.parts, tl.crossfade, state.sampleRate)];
    }

    /** 序列内容不变的拼接结果缓存：命中返回缓存的 AudioBuffer，未命中重新拼接并缓存。 */
    function getMixBuffer() {
      const tl = timeline();
      if (mixCache && mixCache.key === tl.key) return mixCache.buffer;
      const chans = mixChannels(tl);
      if (!chans.length || !chans[0].length) return null;
      const ctx = ensureCtx();
      const buf = ctx.createBuffer(chans.length, chans[0].length, state.sampleRate);
      for (let c = 0; c < chans.length; c++) buf.copyToChannel(chans[c], c);
      mixCache = { key: tl.key, buffer: buf };
      return buf;
    }

    /**
     * 播放拼接序列：先把各段按顺序拼成连续 buffer（含淡化与 5ms 防爆音交叉），
     * 再一次性播放——消除逐段 setTimeout 调度与音频节点启动造成的段间间隔。
     * 播放中再点 = 暂停（保留拼接断点）；停止 = 回到序列开头。
     */
    function playSequence() {
      if (!state.sequence.length) return { action: 'empty' };
      if (isInvalid()) return { action: 'invalid' };
      if (mixPlaying) {
        pause();
        return { action: 'paused' };
      }
      pause(); // 清理残留但不重置拼接断点（暂停后继续从断点；首次 mixPos=0 从头）
      if (!getTracks().length) return { action: 'noTrack' };
      const buf = getMixBuffer();
      if (!buf) return { action: 'nothing' };
      const ctx = ensureCtx();
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ensureAnalyser());
      playAnalyser.connect(ctx.destination);
      const startOffset = Math.min(mixPos, buf.length / state.sampleRate);
      src.start(0, startOffset);
      playSource = src;
      playStartCtxTime = ctx.currentTime;
      playStartPos = startOffset;
      playing = true;
      mixPlaying = true;
      if (hooks.onLabels) hooks.onLabels('sequence');
      if (hooks.onSyncButtons) hooks.onSyncButtons(playing, mixPlaying);
      src.onended = function () {
        if (mixPlaying) {
          stop();
          if (hooks.onEnded) hooks.onEnded('seq');
        }
      };
      tick();
      lastSeqPlay = true;
      if (mtrSeqOn) startMetronome(); // 拼接序列播放：设置里可关闭
      return { action: 'playing' };
    }

    /** 拖动进度条 → 定位拼接时间轴（暂停后从该处继续播放）。 */
    function seekMix(mt) {
      if (!state.sequence.length || isInvalid()) return { action: 'skip' };
      const sr = state.sampleRate || 1;
      const total = timeline().layout.totalSamples / sr;
      mt = Math.max(0, Math.min(mt, total));
      pause(); // 记录断点并停止（mixPlaying → false）
      mixPos = mt;
      return playSequence();
    }

    /** 试听区间：播放原曲 [start, end]（自动剪辑弹窗「▶」按钮；先停当前播放）。 */
    function previewRange(start, end) {
      const d = state.duration || 0;
      start = Math.max(0, Math.min(start, d));
      end = Math.min(Math.max(start + 0.001, end), d);
      if (end - start <= 0.01) return { action: 'tooShort' };
      pause(); // 清理旧播放/残留
      const onEnd = function () {
        stop();
        if (hooks.onPreviewEnded) hooks.onPreviewEnded();
      };
      if (state.kind === 'video' && video.ready()) {
        playing = true;
        if (hooks.onLabels) hooks.onLabels('original');
        playVideoSegment(start, end, onEnd);
      } else if (state.audioBuffer) {
        playing = true;
        if (hooks.onLabels) hooks.onLabels('original');
        playAudioSegment(start, end, onEnd);
      } else {
        return { action: 'noTrack' };
      }
      return { action: 'playing', start: start, end: end };
    }

    /**
     * 试听成片样本区间：直接播放拼接缓冲的局部（接缝试听必须听到实际混音结果，
     * 不能回落到原曲区间）。start/end 为成片采样点，结束排他。
     */
    function previewMixRange(startSample, endSample) {
      if (!getTracks().length) return { action: 'noTrack' };
      const buf = getMixBuffer();
      if (!buf) return { action: 'nothing' };
      const sr = state.sampleRate;
      let s = Math.max(0, Math.floor(Number(startSample) || 0));
      let e = Math.min(buf.length, Math.ceil(Number(endSample) || 0));
      if (e <= s) return { action: 'tooShort' };
      if (e - s < Math.round(0.01 * sr)) return { action: 'tooShort' };
      pause();
      const srcBuf = ensureCtx().createBuffer(buf.numberOfChannels, e - s, sr);
      for (let c = 0; c < buf.numberOfChannels; c++) {
        srcBuf.copyToChannel(buf.getChannelData(c).subarray(s, e), c);
      }
      const ctx = playCtx;
      const src = ctx.createBufferSource();
      src.buffer = srcBuf;
      src.connect(ensureAnalyser());
      playAnalyser.connect(ctx.destination);
      src.start(0);
      playSource = src;
      playStartCtxTime = ctx.currentTime;
      playStartPos = s / sr;
      playing = true;
      mixPlaying = true;
      lastSeqPlay = false;
      if (hooks.onLabels) hooks.onLabels('sequence');
      if (hooks.onSyncButtons) hooks.onSyncButtons(playing, mixPlaying);
      src.onended = function () {
        if (mixPlaying) {
          stop();
          if (hooks.onPreviewEnded) hooks.onPreviewEnded();
        }
      };
      tick();
      return { action: 'playing', start: s, end: e };
    }

    /** 应用节拍器设置（弹窗保存回调）：音量改动即时作用于总线增益。 */
    function applyMetronomeSettings(s) {
      if (s.unit != null) mtrUnit = s.unit;
      if (s.volume != null) mtrVolume = s.volume;
      if (s.tone != null) mtrTone = s.tone;
      if (s.seqOn != null) mtrSeqOn = !!s.seqOn;
      if (mtrGain) mtrGain.gain.value = (mtrVolume / 100) * 0.5;
    }

    /** 初始设置（store 持久化值）一次性写入。 */
    function configureMetronome(s) {
      if (s.on != null) mtrOn = !!s.on;
      if (s.seqOn != null) mtrSeqOn = !!s.seqOn;
      if (s.unit != null) mtrUnit = s.unit;
      if (s.volume != null) mtrVolume = s.volume;
      if (s.tone != null) mtrTone = s.tone;
    }

    /** 同步打开/关闭：播放中开启立即起调度；未播放时关闭立即清调度。 */
    function setMetronomeOn(on) {
      mtrOn = !!on;
      if (mtrOn && playing) startMetronome();
      else if (!mtrOn && !playing) stopMetronome();
    }

    function metronomeSettings() {
      return { on: mtrOn, seqOn: mtrSeqOn, unit: mtrUnit, volume: mtrVolume, tone: mtrTone };
    }

    return {
      playOriginal: playOriginal,
      playSequence: playSequence,
      previewRange: previewRange,
      previewMixRange: previewMixRange,
      getMixTimeline: timeline,
      getMixDuration: function () { return timeline().layout.totalSamples / (state.sampleRate || 1); },
      seekMix: seekMix,
      pause: pause,
      stop: stop,
      currentTime: currentTime,
      currentPlayTime: currentTime, // SPEC §7 契约名：保留 currentPlayTime（与 currentTime 同一函数）
      mixToOriginalTime: mixToOriginalTime,
      getMixBuffer: getMixBuffer,
      resetCache: function () { mixCache = null; timelineCache = null; },
      isPlaying: function () { return playing; },
      isMixPlaying: function () { return mixPlaying; },
      lastSeqPlay: function () { return lastSeqPlay; },
      configureMetronome: configureMetronome,
      applyMetronomeSettings: applyMetronomeSettings,
      setMetronomeOn: setMetronomeOn,
      metronomeOn: function () { return mtrOn; },
      metronomeSettings: metronomeSettings,
    };
  }

  return { createPlayer: createPlayer };
});
