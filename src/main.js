/**
 * main.js — Remix 工作站装配层：全局状态、文件处理、播放、导出。
 *
 * 浏览器入口。依赖 MC.analysis / MC.audio / MC.render / MC.interact /
 * MC.sequence / MC.store / MC.export / MC.modal / MC.ui。
 */
(function () {
  'use strict';
  const T = MC.i18n.T;

  const CROSSFADE_MS = 10;

  const state = {
    file: null,
    kind: 'audio', // audio | video
    pcm: null, // 分析用 mono（22050）
    rawMono: null, // 原始采样率 mono（导出用；单轨旧路径）
    tracks: [], // 多轨：[{id,name,kind,channels,sampleRate,duration,gainDb,muted,solo}]，第一条为主轨
    downmixed: false, // 最近一次解码是否因采集降级为单声道（必须可见提示）
    audioBuffer: null, // 试听用
    sampleRate: 0, // 文件原始采样率（未加载文件前无意义，勿写成 22050——那是 state.pcm 的分析率）
    duration: 0,
    peaks: null,
    segments: [{ bpm: null, beatsPerBar: 4, beatUnit: 4 }], // 段定义（用户输入）
    offset: 0,
    cursorPos: null, // 播放标记点（单击定位）
    playPos: null, // 当前播放位置（暂停断点；停止/单击时重置）
    pendingSelection: null, // {startBar, endBar} 待添加选区
    grid: null,
    sequence: [],
    view: null,
    dragRange: null,
    playTime: null,
    cutPoints: null, // 自动剪辑剪切点标记（秒数组；弹窗打开期间显示在波形上）
    meta: null, // 当前文件元数据（解析值 + 编辑值合并结果）
  };

  // ---------- DOM ----------
  const $ = (id) => document.getElementById(id);
  const waveCanvas = $('wave');
  const playHeadCanvas = $('playHead');
  const waveWrap = $('waveWrap');
  const waveHint = $('waveHint');
  const hintCard = $('hintCard');
  const btnHintOpen = $('btnHintOpen');
  const waveLegend = $('waveLegend');
  const videoEl = $('video');
  const videoWrap = $('videoWrap');
  const videoResizer = $('videoResizer');
  const statusBar = $('statusBar');
  const trackPanelEl = $('trackPanel');
  const stemInput = $('stemInput');
  const seqList = $('seqList');
  const seqInfo = $('seqInfo');
  const btnOpenFile = $('btnOpenFile');
  const btnSettings = $('btnSettings');
  const btnAutoCut = $('btnAutoCut');
  const btnPlay = $('btnPlay');
  const btnPlaySeq = $('btnPlaySeq');
  const btnStop = $('btnStop');
  const btnMtr = $('btnMtr');
  const btnMtrSet = $('btnMtrSet');
  const quickBar = $('quickBar');
  const qBpmLabel = $('qBpmLabel');
  const qBpmVal = $('qBpmVal');
  const qOffsetVal = $('qOffsetVal');
  const controlBar = $('controlBar');
  const btnAddSelection = $('btnAddSelection');
  const selToEnd = $('selToEnd');
  const btnExport = $('btnExport');
  const fileInput = $('fileInput');
  const btnManualAdd = $('btnManualAdd');
  const manualForm = $('manualForm');
  const maRange = $('maRange');
  const btnManualOk = $('btnManualOk');
  const btnManualCancel = $('btnManualCancel');
  const seqProgress = $('seqProgress');
  const seqProgressTrack = $('seqProgressTrack');
  const seqProgressFill = $('seqProgressFill');
  const seqProgressSeams = $('seqProgressSeams');
  const seqProgressKnob = $('seqProgressKnob');
  const seqProgressTime = $('seqProgressTime');
  const seqProgressTip = $('seqProgressTip');
  const sourceRulerTicks = document.querySelector('#sourceRuler .rail-ticks');
  const mixEditorHost = $('mixEditor');

  // UMD 模块将导出铺平到 MC 命名空间（MC.analyze、MC.encodeWav 等）
  const mod = MC;
  const analysis = MC;
  const audio = MC;
  const render = MC;
  const interact = MC;
  const seq = MC;
  const store = MC;
  const exp = MC;
  const ui = MC;
  const loudness = MC;

  // ---------- 后台分析任务（阶段 3a：Worker 通道 + 过期防护） ----------
  // 文件代次：切文件/重新导入自增；代次不符的分析回复一律丢弃
  let fileGeneration = 1;
  /** 同步回退：仅 Worker 基础设施不可用/初始化失败时，按同一快照在主线程算一次。 */
  function runAnalysisFallback(kind, payload) {
    if (kind === 'autocut') return MC.autoCut.buildPlan(payload.pcm, payload.opts);
    return analysis.analyze(payload.pcm, payload.opts);
  }
  const tasks = MC.taskService.createService({ runFallback: runAnalysisFallback });
  mod.analysisTasks = tasks; // 任务统计（Worker 路径/回退次数）供端到端校验读取

  // ---------- 音频导出任务（阶段 3b：混音/重采样/归一化/编码/ZIP 进 Worker） ----------
  // 打包产物内嵌导出 Worker 源码；开发页退回 src/audioWorker.js
  const AUDIO_WORKER_SOURCE = '__AUDIO_WORKER__';
  /** 同步回退：仅 Worker 基础设施不可用/初始化失败时，按同一快照在主线程算一次。 */
  function runExportFallback(kind, payload) {
    if (kind !== 'export') throw new Error('未知导出任务类型：' + kind);
    return MC.audioWorker.runExport(payload);
  }
  const exportTasks = MC.taskService.createService({
    workerSource: AUDIO_WORKER_SOURCE,
    devWorkerUrl: 'src/audioWorker.js',
    runFallback: runExportFallback,
  });
  mod.exportTasks = exportTasks; // 任务统计（Worker 路径/回退次数）供端到端校验读取
  mod.exportWorkerSource = AUDIO_WORKER_SOURCE;

  // ---------- 状态辅助 ----------
  function showHint(msg) {
    if (hintCard) hintCard.hidden = true;
    waveHint.textContent = msg;
    waveHint.hidden = false;
  }
  function hideHint() {
    waveHint.hidden = true;
  }
  /** 波形颜色图例：有网格时显示，剪切点标记存在时显示剪切点项。 */
  function syncLegend() {
    if (!waveLegend) return;
    waveLegend.hidden = !state.grid;
    const cut = waveLegend.querySelector('.lg-cut');
    if (cut) cut.hidden = !state.cutPoints || !state.cutPoints.length;
  }
  // ---------- 撤销/重做栈（序列编辑 + 网格应用；快捷栏微调不入栈防刷屏） ----------
  const UNDO_MAX = 20;
  const undoStack = [];
  const redoStack = [];
  function snapshotState() {
    return {
      seq: JSON.parse(JSON.stringify(state.sequence)),
      grid: state.grid ? { segments: JSON.parse(JSON.stringify(state.segments)), offset: state.offset } : null,
    };
  }
  function restoreSnapshot(snap) {
    state.sequence = snap.seq;
    if (snap.grid) {
      state.segments = snap.grid.segments;
      state.offset = snap.grid.offset;
      try {
        state.grid = analysis.buildGrid({ segments: analysis.resolveSegments(state.segments, state.duration, state.offset), offset: state.offset, duration: state.duration });
      } catch (e) {
        state.grid = null;
      }
    } else {
      state.segments = [];
      state.offset = 0;
      state.grid = null;
    }
  }
  function applySnapshot(snap) {
    restoreSnapshot(snap);
    saveWorkspace();
    renderAll();
  }
  function pushUndo() {
    undoStack.push(snapshotState());
    if (undoStack.length > UNDO_MAX) undoStack.shift();
    redoStack.length = 0;
  }
  function doUndo() {
    const snap = undoStack.pop();
    if (!snap) return;
    redoStack.push(snapshotState());
    if (redoStack.length > UNDO_MAX) redoStack.shift();
    applySnapshot(snap);
    status(T('status.undoDone'));
  }
  function doRedo() {
    const snap = redoStack.pop();
    if (!snap) return;
    undoStack.push(snapshotState());
    if (undoStack.length > UNDO_MAX) undoStack.shift();
    applySnapshot(snap);
    status(T('status.redoDone'));
  }
  function status(msg, kind) {
    statusBar.textContent = msg;
    // 分级着色：error=失败，warn=需用户注意，其余默认弱灰
    statusBar.className = kind === 'error' ? 'status-error' : kind === 'warn' ? 'status-warn' : '';
  }
  let waveDirty = false;
  let waveRafPending = false;
  function renderWave() {
    syncLegend(); // 图例随网格/剪切点状态同步（DOM 开销极小，不进入 rAF）
    // 帧合并：连续多次调用（高频滚轮/拖拽）只排队一次 rAF，实际绘制合并到下一帧
    waveDirty = true;
    if (waveRafPending) return;
    waveRafPending = true;
    requestAnimationFrame(() => {
      waveRafPending = false;
      if (!waveDirty) return;
      waveDirty = false;
      if (!state.pcm) return;
      render.draw(waveCanvas, state.view, {
        pcm: state.pcm,
        peaks: state.peaks,
        sampleRate: analysis.DEFAULT_ANALYSIS_SR,
        grid: state.grid,
        dragRange: state.dragRange,
        pendingSelection: state.pendingSelection,
        sequence: state.sequence,
        playTime: state.playTime,
        cursorPos: state.cursorPos,
        cutPoints: state.cutPoints,
      });
      // 播放线绘制在叠加层；全量重绘后同步当前播放线（非播放时 state.playTime 为 null → 清空）
      render.drawPlayHead(playHeadCanvas, state.view, state.playTime);
      renderSourceRuler();
      // 同步 lastPlayHeadX，避免 view 变化后阈值判断用旧像素位置
      lastPlayHeadX = state.playTime != null ? render.timeToX(state.playTime, state.view, playHeadCanvas.clientWidth || playHeadCanvas.width) : null;
    });
  }

  // ---------- 双尺刻度 / 成片检查器 ----------
  /** 渲染/播放入口：主轨 + 分轨；旧状态无 tracks 时回落为 rawMono 单轨。 */
  function currentTracks() {
    if (state.tracks && state.tracks.length) return state.tracks;
    return state.rawMono
      ? [{ id: 'primary', name: state.file ? state.file.name : '主轨', kind: 'primary', channels: [state.rawMono], sampleRate: state.sampleRate, duration: state.duration, gainDb: 0, muted: false, solo: false }]
      : [];
  }

  /** 解码结果 → 主轨（保留源声道；多声道已在 audio.js 显式拒绝）。 */
  function setPrimaryTrack(r, name) {
    state.downmixed = !!r.downmixed;
    state.tracks = [
      MC.tracks.normalizeTrack({
        id: 'primary',
        name: name || (state.file ? state.file.name : '主轨'),
        kind: 'primary',
        channels: r.channels && r.channels.length ? r.channels : [r.rawMono],
        sampleRate: r.sampleRate,
        duration: r.duration,
      }),
    ];
  }

  /** 当前导出通道数（全 mono → 1；任一立体声 → 2），与试听/导出同源。 */
  function mixChannelCount() {
    return MC.tracks.channelCount(currentTracks());
  }

  let trackPanelView = null;
  function ensureTrackPanel() {
    if (!trackPanelView && trackPanelEl) {
      trackPanelView = MC.trackPanel.create(trackPanelEl, {
        onAdd: () => { if (stemInput) stemInput.click(); },
        onChange: patchTrack,
        onRemove: removeTrack,
      });
    }
    return trackPanelView;
  }

  function refreshTrackPanel() {
    if (!trackPanelEl) return;
    trackPanelEl.hidden = !state.rawMono;
    if (trackPanelEl.hidden) return;
    const view = ensureTrackPanel();
    view.setTracks(currentTracks(), mixChannelCount());
    view.setNotice(state.downmixed ? T('hint.monoFallback') : '');
  }

  /** 切文件时先清空轨道视图，避免旧文件的轨道行留在 DOM 里。 */
  function clearTrackPanel() {
    if (trackPanelView) {
      trackPanelView.setTracks([], 1);
      trackPanelView.setNotice('');
    }
    if (trackPanelEl) trackPanelEl.hidden = true;
  }

  /** 轨道级增益/静音/独听：只改模型，混音缓存失效后按当前播放位置重播。 */
  function patchTrack(id, patch) {
    const track = state.tracks.find((t) => t.id === id);
    if (!track) return;
    if (patch.gainDb != null) track.gainDb = MC.tracks.clampGainDb(patch.gainDb);
    if (patch.muted != null) track.muted = !!patch.muted;
    if (patch.solo != null) track.solo = !!patch.solo;
    player.resetCache();
    refreshTrackPanel();
    if (player.isMixPlaying()) player.seekMix(player.currentMixTime());
  }

  function removeTrack(id) {
    const i = state.tracks.findIndex((t) => t.id === id);
    if (i < 0) return;
    const track = state.tracks[i];
    if (track.kind === 'primary') return;
    state.tracks.splice(i, 1);
    player.resetCache();
    refreshTrackPanel();
    status(T('tracks.removed', { name: track.name }));
  }

  function stemErrorText(name, check) {
    if (check.code === 'channels') return T('tracks.errChannels', { name: name, channels: check.stemChannels });
    if (check.code === 'sampleRate') return T('tracks.errSampleRate', { name: name, rate: check.sampleRate, primary: check.primarySampleRate });
    if (check.code === 'length') {
      if (Array.isArray(check.channelLens)) {
        return T('tracks.errChannelLens', { name: name, lens: check.channelLens.join(' / ') });
      }
      const diff = check.diff > 0 ? '+' + check.diff : String(check.diff);
      return T('tracks.errLength', { name: name, frames: check.frames, primary: check.primaryFrames, diff: diff });
    }
    return T('tracks.errNoData', { name: name });
  }

  /** 导入已对齐分轨：逐帧校验采样率/声道/长度，任何不符都显式拒绝，不降混不补齐。 */
  async function importStems(files) {
    if (!state.tracks.length) {
      status(T('status.noTrack'), 'warn');
      return;
    }
    const primary = state.tracks[0];
    const view = ensureTrackPanel();
    view.setError('');
    let added = 0;
    for (const file of files) {
      try {
        const r = await audio.decodeAudioFile(file);
        const stem = MC.tracks.normalizeTrack({
          id: 'stem-' + Date.now() + '-' + added,
          name: file.name,
          kind: 'stem',
          channels: r.channels && r.channels.length ? r.channels : [r.rawMono],
          sampleRate: r.sampleRate,
          duration: r.duration,
        });
        const check = MC.tracks.validateStemAlignment(stem, primary);
        if (!check.ok) {
          const msg = stemErrorText(file.name, check);
          view.setError(msg);
          status(msg, 'error');
          continue;
        }
        state.tracks.push(stem);
        added++;
      } catch (e) {
        const msg = T('tracks.importFailed', { name: file.name, msg: e.message });
        view.setError(msg);
        status(msg, 'error');
      }
    }
    if (added) {
      player.resetCache();
      refreshTrackPanel();
      const last = state.tracks[state.tracks.length - 1];
      let msg = T('tracks.added', { name: last.name });
      if (last.channels.length === 1 && mixChannelCount() === 2) msg += ' · ' + T('tracks.monoToStereo');
      msg += ' · ' + T('tracks.sessionOnly');
      status(msg);
    }
  }

  /** 成片采样布局：唯一时间轴（parts 按源采样率取整，spans 由 export.layoutMix 给出）。 */
  function mixTimeline() {
    const sr = state.sampleRate || analysis.DEFAULT_ANALYSIS_SR;
    const entries = [];
    for (const item of state.sequence) {
      const part = seq.itemToPart(item, sr);
      if (part.end > part.start) entries.push({ item: item, part: part });
    }
    const parts = entries.map((e) => e.part);
    const crossfade = Math.round(((store.loadGlobalSettings().crossfadeMs || 0) / 1000) * sr);
    return { sampleRate: sr, entries: entries, parts: parts, layout: exp.layoutMix(parts, crossfade) };
  }

  /** 刻度步长：按像素密度取 1/2/5 × 10ⁿ 秒。 */
  function rulerStep(secPerTick) {
    const raw = Math.max(1e-6, secPerTick);
    const pow = Math.pow(10, Math.floor(Math.log10(raw)));
    const norm = raw / pow;
    return (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * pow;
  }

  /** 源尺：有网格时按小节落真实刻度和编号，无网格时落时间刻度；随视口平移缩放。 */
  function renderSourceRuler() {
    if (!sourceRulerTicks) return;
    const w = sourceRulerTicks.clientWidth;
    const view = state.view;
    if (!state.pcm || !w || !view) { sourceRulerTicks.textContent = ''; return; }
    const labels = [];
    if (state.grid && state.grid.bars && state.grid.bars.length) {
      for (const bar of state.grid.bars) {
        const t = bar.startTime;
        if (t < view.start - 1e-6 || t > view.end + 1e-6) continue;
        labels.push({ t: t, text: String(bar.barNumber) });
      }
    } else {
      const step = rulerStep(((view.end - view.start) / w) * 58);
      for (let t = Math.ceil(view.start / step) * step; t <= view.end + 1e-9; t += step) {
        labels.push({ t: t, text: ui.fmtTime(t) });
      }
    }
    const frag = document.createDocumentFragment();
    let lastX = -1e9;
    for (const item of labels) {
      const x = render.timeToX(item.t, view, w);
      if (x < -2 || x > w + 2 || x - lastX < 30) continue;
      lastX = x;
      const tick = document.createElement('span');
      tick.className = 'rail-tick';
      tick.style.left = x + 'px';
      tick.textContent = item.text;
      frag.appendChild(tick);
    }
    sourceRulerTicks.textContent = '';
    sourceRulerTicks.appendChild(frag);
  }

  /** 序列项 → 检查器条目（只提供显示与缺省值，时间仍来自 layout）。 */
  function mixInspectorItems(model) {
    return model.entries.map((e) => {
      const it = e.item;
      const name = it.silent ? '' : (it.startBar != null && it.endBar != null
        ? T('mix.barRange', { from: it.startBar, to: it.endBar })
        : T('mix.span', { from: ui.fmtTime(it.startTime), to: ui.fmtTime(it.endTime) }));
      return {
        id: it.id,
        name: name,
        silent: !!it.silent,
        gainDb: Number(it.gainDb) || 0,
        lowDb: Number(it.lowDb) || 0,
        highDb: Number(it.highDb) || 0,
        semitones: Number(it.semitones) || 0,
        speed: seq.speedOf(it),
        speedMode: it.speedMode || 'speed',
        targetDurationSec: it.targetDurationSec,
        targetBars: it.targetBars,
        targetCells: it.targetCells,
        speedGrid: seq.speedMusicContext(it, state.grid),
        fadeInMs: Number(it.fadeInMs) || 0,
        fadeOutMs: Number(it.fadeOutMs) || 0,
        joinInMs: it.joinInMs == null ? null : Number(it.joinInMs),
    joinOutMs: it.joinOutMs == null ? null : Number(it.joinOutMs),
        joinMode: it.joinMode || null,
        fadeInCurve: it.fadeInCurve || null,
        fadeOutCurve: it.fadeOutCurve || null,
        source: it.silent ? null : { label: name, startSec: it.startTime, endSec: it.endTime },
      };
    });
  }

  let mixView = null;
  let mixSelectedId = null;

  /** 同步检查器：结构不变时只刷新段与检查器，不重建整表。 */
  function refreshMixView() {
    if (!mixEditorHost || !MC.mixView) return;
    const model = mixTimeline();
    const items = mixInspectorItems(model);
    mixEditorHost.hidden = items.length === 0;
    if (!mixView) {
      mixView = MC.mixView.create(mixEditorHost, {
        sampleRate: model.sampleRate,
        layout: model.layout,
        items: items,
        selectedId: mixSelectedId,
        ctx: mixGridContext(),
        progressHost: $('seqProgress'),
        listHost: $('seqList'),
        T: T,
        onSelect: function (id) { mixSelectedId = id; },
        onPatch: patchMixItem,
        onPreviewSeam: previewMixSeam,
        onEditCurve: editFadeCurve,
      });
    } else {
      mixView.setData(model.layout, items, model.sampleRate, mixGridContext());
    }
  }

  /** 成片尺的网格上下文：接缝时长按「格 / 小节」输入时据此换算。 */
  function mixGridContext() {
    const segs = state.grid ? state.grid.segments : [];
    if (!segs.length) return null;
    const pick = (t) => segs.find((s) => t >= s.startTime && t < s.endTime) || segs[0];
    const dur = (t, isBar) => {
      const s = pick(t);
      if (!s || !s.barDur) return 0;
      const res = Number(s.resolution) || Number(s.beatsPerBar) || 4;
      return isBar ? s.barDur : s.barDur / (res > 0 ? res : 4);
    };
    return {
      barDurAt: (t) => dur(t, true),
      cellDurAt: (t) => dur(t, false),
    };
  }

  /** 曲线回写：null 或不足两点 → null（回落线性斜坡）。 */
  function normalizeCurveInput(value) {
    if (!value || typeof MC.normalizeCurve !== 'function') return null;
    return MC.normalizeCurve(value) || null;
  }

  /** 打开淡入 / 淡出曲线编辑器。 */
  function editFadeCurve(field, item, curve) {
    if (!MC.fadeCurveModal || !item) return;
    const isIn = field === 'fadeInMs';
    // 时长为 0 时曲线没有可作用的区间，先让用户设时长。
    const spanMs = isIn ? item.fadeInMs : item.fadeOutMs;
    if (!(Number(spanMs) > 0)) {
      status(T(isIn ? 'mix.curveNeedFadeIn' : 'mix.curveNeedFadeOut'), 'warn');
      return;
    }
    MC.fadeCurveModal.open({
      title: isIn ? T('fadeCurve.titleIn') : T('fadeCurve.titleOut'),
      curve: curve || null,
      direction: isIn ? 'in' : 'out',
      onSave: function (next) {
        patchMixItem(item.id, isIn ? { fadeInCurve: next } : { fadeOutCurve: next });
      },
    });
  }

  /** 检查器字段回写（patch 只含被改字段；joinInMs / joinOutMs 为 null 表示恢复跟随全局）。 */
  function patchMixItem(id, patch) {
    const item = state.sequence.find((it) => String(it.id) === String(id));
    if (!item || !patch) return;
    pushUndo();
    if (Object.prototype.hasOwnProperty.call(patch, 'gainDb')) {
      item.gainDb = Math.max(-24, Math.min(24, Number(patch.gainDb) || 0));
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'lowDb')) {
      item.lowDb = Math.max(-12, Math.min(12, Number(patch.lowDb) || 0));
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'highDb')) {
      item.highDb = Math.max(-12, Math.min(12, Number(patch.highDb) || 0));
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'semitones')) {
      item.semitones = Math.max(-12, Math.min(12, num0(patch.semitones)));
    }
    if (item.silent && Number.isFinite(Number(patch.targetDurationSec)) && Number(patch.targetDurationSec) > 0) {
      item.durationSec = Number(patch.targetDurationSec);
      item.unit = 'sec';
    } else {
      seq.patchItemSpeed(item, patch, state.grid);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'fadeInMs')) {
      item.fadeInMs = Math.max(0, Math.min(5000, Math.round(Number(patch.fadeInMs) || 0)));
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'fadeOutMs')) {
      item.fadeOutMs = Math.max(0, Math.min(5000, Math.round(Number(patch.fadeOutMs) || 0)));
    }
    for (const key of ['joinInMs', 'joinOutMs']) {
      if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
      item[key] = patch[key] == null ? null : Math.max(0, Math.round(Number(patch[key]) || 0));
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'joinMode')) {
      const mode = patch.joinMode;
      item.joinMode = mode === 'equal' || mode === 'power' ? mode : null;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'fadeInCurve')) {
      item.fadeInCurve = normalizeCurveInput(patch.fadeInCurve);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'fadeOutCurve')) {
      item.fadeOutCurve = normalizeCurveInput(patch.fadeOutCurve);
    }
    player.resetCache(); // parts 指纹含 DSP / 接缝，任何回写都让试听缓存失效
    debouncedSaveWorkspace();
    const card = Array.prototype.find.call(seqList.children || [], (c) => String(c.dataset.id) === String(id));
    if (card) {
      const fi = card.querySelector('.fade-in');
      const fo = card.querySelector('.fade-out');
      if (fi) fi.value = String(item.fadeInMs);
      if (fo) fo.value = String(item.fadeOutMs);
    }
    refreshMixView();
    renderSeqProgress();
    ui.updateSeqInfo(seqInfo, state.sequence, seq, player.getMixDuration());
  }

  /** 接缝试听：播实际拼接缓冲的接缝局部（前后各 1.5s + 整块 2t），不是原曲区间。 */
  function previewMixSeam(seam) {
    if (!seam) return;
    const sr = state.sampleRate || 1;
    const lead = Math.round(1.5 * sr);
    const tail = Math.round(1.5 * sr);
    const blockLen = seam.blockSamples || 0; // 两侧接缝块相加
    const blockAt = seam.atSample; // 接缝块起点
    const result = player.previewMixRange(blockAt - lead, blockAt + blockLen + tail);
    if (result.action === 'playing') {
      status(T('mix.previewStatus', { from: ui.fmtTime((blockAt - lead) / sr), to: ui.fmtTime((blockAt + blockLen + tail) / sr) }));
    } else if (result.action === 'tooShort') {
      status(T('mix.previewTooShort'), 'warn');
    }
  }

  // ---------- 拼接序列进度条 ----------
  /**
   * 渲染进度条：拼接点标记 + 总时长文本（序列变化时调用）。
   */
  function renderSeqProgress() {
    const has = state.sequence.length > 0;
    seqProgress.hidden = !has;
    if (!has) return;
    const model = mixTimeline();
    const total = model.layout.totalSamples / model.sampleRate;
    const seams = [];
    for (let i = 1; i < model.layout.spans.length; i++) {
      const span = model.layout.spans[i];
      seams.push((span.at - (span.seamIn || 0)) / model.sampleRate); // 接缝块起点（body 之前）
    }
    seqProgressSeams.innerHTML = '';
    for (const s of seams) {
      const d = document.createElement('div');
      d.className = 'seam';
      d.style.left = (total > 0 ? (s / total) * 100 : 0) + '%';
      d.title = T('seq.seamTitle', { time: ui.fmtTime(s) });
      seqProgressSeams.appendChild(d);
    }
    seqProgressTime.textContent = ui.fmtTime(0) + ' / ' + ui.fmtTime(total);
    seqProgressFill.style.width = '0%';
    seqProgressKnob.style.left = '0%';
    syncInlineTransport();
  }

  /** 进度条旁的就地按钮跟随传送控件可用性。 */
  function syncInlineTransport() {
    for (const pair of [['seqPlayInline', btnPlaySeq], ['seqStopInline', btnStop]]) {
      const node = $(pair[0]);
      if (node) node.disabled = pair[1].disabled;
    }
  }

  /** 播放中更新进度条（mix 时间轴，秒）。 */
  function updateSeqProgress(mt) {
    if (seqProgress.hidden) return;
    const model = mixTimeline();
    const total = model.layout.totalSamples / model.sampleRate;
    const ratio = total > 0 ? Math.max(0, Math.min(1, mt / total)) : 0;
    seqProgressFill.style.width = (ratio * 100) + '%';
    seqProgressKnob.style.left = (ratio * 100) + '%';
    seqProgressTime.textContent = ui.fmtTime(mt) + ' / ' + ui.fmtTime(total);
  }

  /** 拖动进度条 → 定位拼接时间轴（暂停后从该处继续播放）。 */
  function seekMix(mt) {
    applyPlayResult(player.seekMix(mt));
  }
  /** 从序列卡片跳到成片检查器：选中该段并把它滚进视野。 */
  function openInMixInspector(id) {
    if (!mixView) return;
    if (mixView.setSelected(id) === false && mixView.getSelected() !== id) return;
    const host = document.getElementById('mixEditor');
    if (host && host.scrollIntoView) host.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    status(T('status.inspectorOpened'));
  }

  function renderAll() {
    ui.renderSequenceList(seqList, state.sequence, {
      onRemove: removeItem,
      onMove: moveItem,
      onOpenMix: openInMixInspector,
      onRange: setRange,
      onSilentDur: setSilentDur,
      getGrid: () => state.grid,
    }, playingSeqId);
    ui.updateSeqInfo(seqInfo, state.sequence, seq, player.getMixDuration());
    renderSeqProgress();
    refreshMixView();
    btnPlaySeq.disabled = !state.sequence.length || anyInvalid();
    syncInlineTransport();
    refreshTrackPanel();
    updateQuickBar();
    renderWave();
  }

  /** 应用全局高级设置到运行时缓存（初始化 + 设置变更事件时调用）。 */
  function refreshAdvancedSettings() {
    const gs = store.loadGlobalSettings();
    followMs = gs.followMs;
    render.setRenderScale(gs.renderScale);
    applyTheme(gs.theme);
    if (state.file) renderWave();
    // 交叉淡化属于成片时间轴的一部分：静止改设置也要立即失效并重绘尺/进度/检查器
    if (state.sequence.length) {
      player.resetCache();
      refreshMixView();
      renderSeqProgress();
      refreshMixView();
      ui.updateSeqInfo(seqInfo, state.sequence, seq, player.getMixDuration());
    }
  }

  /** 应用界面主题：切 `data-theme` 属性 + 同步波形 canvas 色值。 */
  function applyTheme(name) {
    const n = (name === 'nebula' || name === 'paper' || name === 'seigaiha' || name === 'kurenai' || name === 'mono') ? name : 'aurora';
    document.documentElement.dataset.theme = n;
    render.setTheme(n);
    pulseColor = null; // 律动条颜色缓存失效，下次绘制重读新 accent
    drawBrandPulse(PULSE_IDLE); // 立即用新主题重绘静态律动条（播放中由下一帧 tick 覆盖）
  }

  /** 视频预览面板宽度（批注 a1）：应用到 DOM；persist 时写入全局设置。 */
  let videoPaneWidth = 260;
  function applyVideoPaneWidth(px, persist) {
    videoPaneWidth = ui.clampVideoPaneWidth(px);
    // 宽度走 CSS 变量：窄屏媒体查询用 width:100% 覆盖时不会被行内样式压住
    if (videoWrap) videoWrap.style.setProperty('--video-pane-w', videoPaneWidth + 'px');
    if (persist) store.saveGlobalSettings({ videoPaneWidth: videoPaneWidth });
  }

  /** 视频预览与波形之间的拖拽条：拖动改宽度（180–640），双击复位 260（批注 a1）。 */
  function initVideoResizer() {
    if (!videoResizer) return;
    const gs = store.loadGlobalSettings();
    applyVideoPaneWidth(gs.videoPaneWidth, false);
    let drag = null;
    videoResizer.addEventListener('pointerdown', (e) => {
      if (videoWrap.hidden) return;
      drag = { x: e.clientX, width: videoWrap.getBoundingClientRect().width };
      videoResizer.classList.add('dragging');
      try { videoResizer.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
      e.preventDefault();
    });
    videoResizer.addEventListener('pointermove', (e) => {
      if (!drag) return;
      applyVideoPaneWidth(drag.width - (e.clientX - drag.x), false); // 向左拖 = 视频更宽
    });
    const end = () => {
      if (!drag) return;
      drag = null;
      videoResizer.classList.remove('dragging');
      applyVideoPaneWidth(videoPaneWidth, true);
    };
    videoResizer.addEventListener('pointerup', end);
    videoResizer.addEventListener('pointercancel', end);
    videoResizer.addEventListener('dblclick', () => applyVideoPaneWidth(260, true));
  }

  /** 序列中是否有非法项（空段落：无时长或与音频完全无重叠；部分重叠合法，渲染补静音）。 */
  function anyInvalid() {
    return state.sequence.some((it) => seq.isEmptyItem(it, state.duration || 0));
  }

  /**
   * 序列项起终点编辑（rangeInput 整范围 spec）。
   * spec = { mode, bars?, time? }；以选中语义为底层记录，另一侧派生由 syncItemTimes 维护。
   */
  function setRange(id, spec) {
    const it = state.sequence.find((x) => x.id === id);
    if (!it || it.silent || !spec) return;
    pushUndo();
    Object.assign(it, spec);
    seq.syncItemTimes(it, state.grid);
    const empty = seq.isEmptyItem(it, state.duration || 0); // 空段落（无时长/无音频重叠）
    it.invalid = empty;
    if (it.invalid) {
      markInvalidCard(it, id);
      btnPlaySeq.disabled = true;
      refreshMixView();
      debouncedSaveWorkspace();
      return;
    }
    debouncedSaveWorkspace();
    renderWave(); // 波形序列高亮变化（renderWave 内部 rAF 帧合并，连续输入不重复绘制）
    renderSeqProgress(); // 总时长/拼接点变化
    refreshMixView(); // 成片尺/检查器随新区间重排
    ui.updateSeqInfo(seqInfo, state.sequence, seq, player.getMixDuration()); // 总时长文本
    btnPlaySeq.disabled = anyInvalid();
  }

  /** 给非法卡片加标红 class（不重建 DOM，保留输入内容）。 */
  function markInvalidCard(it, id) {
    const card = seqList.querySelector('.seq-card[data-id="' + id + '"]');
    if (card) card.classList.add('invalid');
  }
  // ---------- 文件处理 ----------
  async function handleFile(file) {
    flushSaveWorkspace(); // 落盘挂起的防抖输入，避免切文件丢失最后一次编辑
    // 工作区已有内容且打开的是不同文件 → 询问是否保留
    if (state.file && state.file !== file && (state.sequence.length || state.grid)) {
      const keep = await confirmWorkspace();
      if (keep === null) return; // 取消：不切换
      if (!keep) store.clearSettings(state.file); // 不保留：清除该文件缓存（下次打开为空白）
    }
    stopPlay();
    const generation = ++fileGeneration; // 切文件：代次变 → 在途分析/导出结果一律作废
    const stale = () => generation !== fileGeneration;
    tasks.setGeneration(generation);
    exportTasks.setGeneration(generation);
    undoStack.length = 0; // 撤销/重做不跨文件
    redoStack.length = 0;
    state.file = file;
    waveWrap.classList.remove('no-file'); // 空态光标提示（pointer）→ 波形交互光标（crosshair）
    state.kind = audio.classifyFile(file);
    state.pcm = state.rawMono = state.audioBuffer = null;
    state.tracks = [];
    state.downmixed = false;
    clearTrackPanel();
    state.meta = null;
    state.grid = null;
    state.segments = [{ bpm: null, beatsPerBar: 4, beatUnit: 4 }];
    state.offset = 0;
    state.cursorPos = null;
    state.playPos = null;
    state.pendingSelection = null;
    selToEnd.hidden = true;
    state.sequence = [];
    player.resetCache(); // 清空拼接缓存，避免旧拼接 buffer 悬挂到下次播放
    state.peaks = null;
    state.playTime = null;
    state.cutPoints = null;
    btnSettings.disabled = false;
    btnAutoCut.disabled = false;
    btnPlay.disabled = false;
    btnPlaySeq.disabled = false;
    btnStop.disabled = false;
    btnMtr.disabled = false;
    btnMtrSet.disabled = false;
    controlBar.hidden = false;
    btnExport.disabled = false;
    btnAddSelection.disabled = true;

    if (state.kind === 'video') {
      if (videoEl.src && videoEl.src.startsWith('blob:')) URL.revokeObjectURL(videoEl.src);
      videoEl.src = URL.createObjectURL(file);
      videoWrap.hidden = false;
      videoResizer.hidden = false;
      applyVideoPaneWidth(videoPaneWidth, false);
      await videoEl.load();
      if (stale()) return;
      // 等待元数据以便知道时长
      if (!videoEl.duration && !videoEl.readyState) {
        await new Promise((res) => {
          videoEl.addEventListener('loadedmetadata', res, { once: true });
          setTimeout(res, 8000);
        });
      }
      if (stale()) return;
      state.duration = videoEl.duration || 0;
      state.view = { start: 0, end: Math.max(state.duration, 1) };
      // 导入时即提取音轨：默认优先 WebCodecs 直接解码（快），失败降级 captureStream；
      // 「高级设置」可强制仅采集或仅 WebCodecs（后者失败只报错、不降级）
      const gs = store.loadGlobalSettings();
      let extractError = null; // 音轨提取失败消息（收尾时覆盖 hint，避免被缓存恢复提示吞掉）
      if (gs.videoExtract === 'capture') {
        showHint(T('hint.extractSilent'));
        try {
          await captureVideoPcm();
          if (stale()) return;
          hideHint();
        } catch (e2) {
          if (stale()) return;
          extractError = e2.message;
          showHint(T('hint.extractFailedManual', { msg: e2.message }));
        }
      } else {
        showHint(T('hint.extracting'));
        try {
          const r = await audio.decodeVideoAudioTrack(file, (p) => {
            if (stale()) return;
            captureBar.hidden = false;
            captureFill.style.width = Math.round(p * 100) + '%';
          });
          if (stale()) return;
          captureBar.hidden = true;
          state.pcm = r.pcm;
          state.rawMono = r.rawMono;
          state.sampleRate = r.sampleRate;
          state.duration = r.duration;
          state.peaks = render.buildPeaks(r.pcm);
          state.view = { start: 0, end: state.duration };
          setPrimaryTrack(r, file.name);
          hideHint();
          renderWave();
        } catch (e) {
          if (stale()) return;
          if (gs.videoExtract === 'webcodecs') {
            captureBar.hidden = true;
            extractError = e.message;
            showHint(T('hint.extractFailedManual', { msg: e.message }));
          } else {
            captureBar.hidden = true;
            showHint(T('hint.extractSilentNoWc'));
            try {
              await captureVideoPcm();
              if (stale()) return;
              hideHint();
            } catch (e2) {
              if (stale()) return;
              extractError = e2.message;
              showHint(T('hint.extractFailedManual', { msg: e2.message }));
            }
          }
        }
      }
      if (stale()) return;
      const cached = applyCachedSettings();
      if (extractError) showHint(T('hint.extractFailedManual', { msg: extractError }));
      renderWave();
      status(cached ? T('status.appliedCached', { name: file.name }) : T('status.videoReady', { name: file.name }));
    } else {
      videoWrap.hidden = true;
      if (videoResizer) videoResizer.hidden = true;
      videoEl.removeAttribute('src');
      showHint(T('hint.decoding'));
      try {
        const r = await audio.decodeAudioFile(file);
        if (stale()) return;
        state.pcm = r.pcm;
        state.rawMono = r.rawMono;
        state.audioBuffer = r.audioBuffer;
        state.sampleRate = r.sampleRate;
        state.duration = r.duration;
        state.peaks = render.buildPeaks(r.pcm);
        state.view = { start: 0, end: r.duration };
        setPrimaryTrack(r, file.name);
        hideHint();
        const cached = applyCachedSettings();
        renderWave();
        status(cached ? T('status.appliedCached', { name: file.name }) : T('status.ready', { name: file.name }));
      } catch (e) {
        if (stale()) return;
        showHint(T('status.decodeFailedMsg', { msg: e.message }));
        status(T('status.decodeFailed'));
      }
    }
    if (stale()) return;
    await loadMetaForFile(generation);
    if (stale()) return;
    renderAll();
  }

  /**
   * 解析当前文件元数据并与 per-file 编辑值合并（解析失败静默为空）。
   * 封面不持久化，每次导入重新解析。
   */
  async function loadMetaForFile(generation) {
    const file = state.file;
    if (!file) return;
    let parsed = {};
    try {
      parsed = MC.parseMetadata(await file.arrayBuffer(), audio.extOf(file.name));
    } catch (e) {
      parsed = {};
    }
    if (generation != null && generation !== fileGeneration) return;
    const edited = store.loadMetadata(file) || {};
    state.meta = MC.mergeMeta(parsed, edited);
    MC.metaModal.setData({ fileName: file.name, meta: state.meta });
  }

  /** 返回是否命中缓存并应用。 */
  function applyCachedSettings() {
    if (!state.file) return false;
    const cached = store.loadSettings(state.file);
    const hasGrid = !!(cached && cached.segments && cached.segments[0]);
    const hasSeq = !!(cached && Array.isArray(cached.sequence) && cached.sequence.length);
    if (hasGrid || hasSeq) {
      const seq = cached.sequence;
      if (hasGrid) {
        // applySettings 内的 saveWorkspace 会用当前（空）序列覆盖缓存，先记下再存回
        applySettings(cached.segments, cached.offset || 0);
      } else {
        state.segments = [];
        state.offset = 0;
        state.grid = null;
      }
      restoreSequence(seq);
      saveWorkspace();
      // 恢复上次视图（缩放/平移），越界则回退到全览
      if (cached.view && isFinite(cached.view.start) && isFinite(cached.view.end)) {
        const d = state.duration || 1;
        const span = Math.max(0.5, cached.view.end - cached.view.start);
        const minS = Math.min(0, d - span);
        const maxS = Math.max(0, d - span);
        const start = Math.max(minS, Math.min(maxS, cached.view.start));
        state.view = { start, end: start + span };
      }
      renderAll();
      return true;
    }
    showHint(T('hint.configureGrid'));
    return false;
  }

  // ---------- 节拍设置 ----------
  function applySettings(segments, offset) {
    pushUndo(); // 网格变更入撤销栈（快捷栏微调不走此路径）
    state.segments = segments;
    state.offset = offset;
    applyGridSettings();
    saveWorkspace();
    updateQuickBar();
  }

  /** 保存当前文件的工作区（节拍设置 + 拼接序列/淡化），切文件时据此恢复。 */
  function saveWorkspace() {
    if (!state.file) return;
    store.saveSettings(state.file, {
      segments: state.segments,
      offset: state.offset,
      sequence: state.sequence.map((it) => ({
        mode: it.mode,
        startMode: it.startMode,
        endMode: it.endMode,
        startBar: it.startBar,
        endBar: it.endBar,
        startCell: it.startCell,
        endCell: it.endCell,
        startTime: it.startTime,
        endTime: it.endTime,
        fadeInMs: it.fadeInMs,
        fadeOutMs: it.fadeOutMs,
        gainDb: Number(it.gainDb) || 0,
        lowDb: Number(it.lowDb) || 0,
        highDb: Number(it.highDb) || 0,
        semitones: Number(it.semitones) || 0,
        speed: seq.speedOf(it),
        speedMode: it.speedMode,
        targetDurationSec: it.targetDurationSec,
        targetBars: it.targetBars,
        targetCells: it.targetCells,
        joinInMs: it.joinInMs == null ? null : it.joinInMs,
    joinOutMs: it.joinOutMs == null ? null : it.joinOutMs,
        joinMode: it.joinMode || undefined,
        fadeInCurve: it.fadeInCurve || undefined,
        fadeOutCurve: it.fadeOutCurve || undefined,
        silent: !!it.silent,
        durationSec: it.silent ? it.durationSec : undefined,
        unit: it.silent ? it.unit : undefined,
        cells: it.silent ? it.cells : undefined,
        resolution: it.silent ? it.resolution : undefined,
        qty: it.silent ? it.qty : undefined,
        bpm: it.silent ? it.bpm : undefined,
        beatsPerBar: it.silent ? it.beatsPerBar : undefined,
        beatUnit: it.silent ? it.beatUnit : undefined,
        invalid: !!it.invalid,
      })),
      view: state.view ? { start: state.view.start, end: state.view.end } : undefined,
    });
  }

  /** 序列输入防抖保存：合并连续输入（逐键），250ms 静默后统一落盘。 */
  let saveWsTimer = null;
  function debouncedSaveWorkspace() {
    clearTimeout(saveWsTimer);
    saveWsTimer = setTimeout(() => { saveWsTimer = null; saveWorkspace(); }, 250);
  }
  /** 立即落盘挂起的防抖保存（切文件前调用，避免最后一次输入丢失）。 */
  function flushSaveWorkspace() {
    if (saveWsTimer) { clearTimeout(saveWsTimer); saveWsTimer = null; saveWorkspace(); }
  }
  /** 从缓存恢复拼接序列（时间为主；旧缓存无时间时按小节推算）。 */
  /** 缓存字段取数字：NaN 与 ±Infinity 一律归零，避免非有限值污染总时长与渲染。 */
  function num0(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }

  /** 同 num0，但 null / 非法值保留 null——接缝字段用 null 表示「跟随全局」。 */
  function num0OrNull(v) {
    if (v == null) return null;
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(0, n) : null;
  }

  function restoreSequence(list) {
    state.sequence = [];
    if (!Array.isArray(list)) return;
    for (const rec of list) {
      let it = null;
      const mixFields = {
        gainDb: num0(rec.gainDb),
        lowDb: num0(rec.lowDb),
        highDb: num0(rec.highDb),
        semitones: num0(rec.semitones),
        speed: rec.speed == null ? 1 : num0(rec.speed),
        speedMode: ['speed', 'time', 'music'].includes(rec.speedMode) ? rec.speedMode : 'speed',
        targetDurationSec: num0(rec.targetDurationSec),
        targetBars: num0(rec.targetBars),
        targetCells: num0(rec.targetCells),
        joinInMs: num0OrNull(rec.joinInMs != null ? rec.joinInMs : rec.joinMs),
        joinOutMs: num0OrNull(rec.joinOutMs),
        fadeInCurve: normalizeCurveInput(rec.fadeInCurve),
        fadeOutCurve: normalizeCurveInput(rec.fadeOutCurve),
      };
      if (rec.silent) {
        it = {
          id: seq.newId(),
          mode: 'time',
          silent: true,
          durationSec: num0(rec.durationSec),
          unit: (rec.unit === 'bar' || rec.unit === 'beat') ? rec.unit : 'sec',
          qty: rec.qty,
          cells: rec.cells || 0,
          resolution: (() => {
            const res = Number(rec.resolution) || Number(rec.beatsPerBar) || 4;
            return Number.isFinite(res) && res > 0 ? res : 4;
          })(),
          bpm: rec.bpm,
          beatsPerBar: rec.beatsPerBar,
          beatUnit: rec.beatUnit,
          startBar: null,
          endBar: null,
          startCell: null,
          endCell: null,
          startTime: 0,
          endTime: 0,
          fadeInMs: num0(rec.fadeInMs),
          fadeOutMs: num0(rec.fadeOutMs),
          invalid: !!rec.invalid,
        };
      } else if (rec.startMode || rec.endMode || (rec.startTime != null && rec.endTime != null)) {
        // 迁移规则：startBar 非空 → 小节/格为底层（旧数据均为小节来源）；否则精确时间锚定
        const isBars = rec.startBar != null && rec.endBar != null;
        it = {
          id: seq.newId(),
          mode: rec.mode || (isBars ? 'bars' : 'time'),
          startMode: rec.startMode,
          endMode: rec.endMode,
          startBar: rec.startBar != null ? rec.startBar : null,
          endBar: rec.endBar != null ? rec.endBar : null,
          startCell: rec.startCell != null ? rec.startCell : (isBars ? 1 : null),
          endCell: rec.endCell != null ? rec.endCell : null,
          startTime: rec.startTime,
          endTime: rec.endTime,
          fadeInMs: num0(rec.fadeInMs),
          fadeOutMs: num0(rec.fadeOutMs),
          invalid: !!rec.invalid,
        };
        seq.syncItemTimes(it, state.grid);
      } else if (state.grid && rec.startBar != null && rec.endBar != null) {
        // 旧缓存：无时间字段，按小节重建
        it = seq.createItem(state.grid, rec.startBar, rec.endBar);
        if (it) {
          it.fadeInMs = rec.fadeInMs || 0;
          it.fadeOutMs = rec.fadeOutMs || 0;
        }
      }
      if (it) {
        Object.assign(it, mixFields);
        seq.syncItemSpeed(it, state.grid);
        state.sequence.push(it);
      }
    }
  }

  /** 切换文件前询问是否保留当前工作区。返回 true=保留 / false=不保留 / null=取消。 */
  function confirmWorkspace() {
    return new Promise((resolve) => {
      const overlay = document.createElement('div');
      overlay.className = 'modal-overlay';
      overlay.innerHTML = `
        <div class="modal" role="dialog" aria-modal="true">
          <h3>${T('modal.openNewTitle')}</h3>
          <p class="modal-sub">${T('modal.openNewBody1')}</p>
          <p class="modal-sub">${T('modal.openNewBody2')}</p>
          <p class="modal-sub">${T('modal.openNewBody3')}</p>
          <div class="modal-actions">
            <span class="spacer"></span>
            <button class="btn" data-act="cancel">${T('modal.cancel')}</button>
            <button class="btn" data-act="discard">${T('modal.discard')}</button>
            <button class="btn btn-primary" data-act="keep">${T('modal.keep')}</button>
          </div>
        </div>`;
      document.body.appendChild(overlay);
      const done = (v) => {
        overlay.remove();
        resolve(v);
      };
      overlay.querySelector('[data-act="cancel"]').addEventListener('click', () => done(null));
      overlay.querySelector('[data-act="discard"]').addEventListener('click', () => done(false));
      overlay.querySelector('[data-act="keep"]').addEventListener('click', () => done(true));
      overlay.addEventListener('click', (e) => {
        if (e.target === overlay) done(null);
      });
    });
  }

  /** 按当前 state.segments/offset 重建网格并重绘。 */
  function applyGridSettings() {
    try {
      const resolved = analysis.resolveSegments(state.segments, state.duration, state.offset);
      state.grid = analysis.buildGrid({ segments: resolved, offset: state.offset, duration: state.duration });
      seq.resyncGridItems(state.sequence, state.grid); // 小节/格定义段随新网格重算派生时间（内容随小节移动）
      hideHint(); // 网格应用后不再显示波形中央的交互提示（避免覆盖波形）
      renderAll();
      return true;
    } catch (e) {
      status(T('status.bpmApplyFailed', { msg: e.message }), 'error');
      return false;
    }
  }

  /** 播放起点所在段（无网格/未定位返回 null；播放起点默认 0 → 第 1 段）。 */
  function currentSegment() {
    if (!state.grid) return null;
    const t = state.cursorPos != null ? state.cursorPos : 0;
    return state.grid.segments.find((seg) => t >= seg.startTime && t < seg.endTime) || state.grid.segments[0] || null;
  }

  /** 顶部快捷栏：有文件且已设置网格时显示，否则隐藏。 */
  function updateQuickBar() {
    if (!state.file || !state.grid) {
      quickBar.hidden = true;
      return;
    }
    quickBar.hidden = false;
    const seg = currentSegment();
    qBpmLabel.textContent = seg ? T('quick.bpmSeg', { n: seg.index + 1 }) : T('quick.bpm');
    qBpmVal.textContent = seg && seg.bpm != null ? String(+seg.bpm.toFixed(2)) : '--';
    qOffsetVal.textContent = (state.offset != null ? state.offset : 0).toFixed(3);
    // 小节步进的时值由第 1 段 BPM/拍号决定，改 BPM 后标题即时刷新
    const seg0 = state.grid.segments && state.grid.segments[0];
    const barDur = seg0 && seg0.barDur > 0 ? seg0.barDur : 0;
    const barHint = barDur ? T('quick.offsetBarHint', { sec: barDur.toFixed(3) }) : '';
    const barButtons = quickBar.querySelectorAll('[data-bars]');
    for (const b of barButtons) b.title = barHint;
  }

  /** 快捷栏数值「点击直改」：点击数值出现输入框，Enter/blur 提交、Esc 还原（提交走与 ± 微调相同的应用路径）。 */
  function makeEditableValue(span, toInput, onCommit) {
    if (!span) return;
    span.setAttribute('title', T('quick.editHint'));
    span.addEventListener('click', () => {
      if (span.querySelector('input')) return;
      const old = span.textContent;
      const input = document.createElement('input');
      input.type = 'number';
      input.className = 'q-edit';
      input.value = toInput(old);
      span.textContent = '';
      span.appendChild(input);
      input.focus();
      input.select();
      let cancelled = false;
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
        else if (e.key === 'Escape') { cancelled = true; input.blur(); }
      });
      input.addEventListener('blur', () => {
        if (cancelled) {
          span.textContent = old; // 还原并移除输入框
          return;
        }
        const v = parseFloat(input.value);
        if (Number.isFinite(v) && onCommit(v)) {
          // 提交成功：applyGridSettings + updateQuickBar 已刷新文本并移除输入框
        } else {
          span.textContent = old;
          flashValue(span);
        }
      });
    });
  }

  /** 数值直改被拒绝时闪一下：否则输入框里的数字会静默跳回，看不出是输入不合法。 */
  function flashValue(span) {
    if (!span) return;
    span.classList.remove('q-invalid');
    void span.offsetWidth;
    span.classList.add('q-invalid');
    setTimeout(() => span.classList.remove('q-invalid'), 460);
  }

  /** 点击直改提交：BPM（0.01 精度，40–300 校验）。返回是否已应用。 */
  function commitEditBpm(v) {
    const seg = currentSegment();
    if (!seg) return false;
    const bpm = Math.round(v * 100) / 100;
    if (bpm < 40 || bpm > 300) {
      status(T('status.bpmRange'), 'warn');
      return false;
    }
    state.segments[seg.index].bpm = bpm;
    if (!applyGridSettings()) return false;
    saveWorkspace();
    updateQuickBar();
    status(T('status.bpmApplied', { bpm: String(bpm) }));
    return true;
  }
  /** 点击直改提交：偏移（0.001 精度）。 */
  function commitEditOffset(v) {
    state.offset = Math.round(v * 1000) / 1000;
    applyGridSettings();
    saveWorkspace();
    updateQuickBar();
    return true;
  }

  function openSettings() {
    if (!state.file) return;
    bpmModalEpoch++; // 重开识别弹窗：在途识别结果不得回填到新实例
    mod.open(
      { segments: state.segments, offset: state.offset },
      {
        onAutoDetect: autoDetect,
        onConfirm: (v) => applySettings(v.segments, v.offset),
      }
    );
  }

  /**
   * 分段自动识别（只返回数值，不应用）。
   * 规则：第 N 段需前 N-1 段长度确定；未指定该段长度 → 识别 [段起点, 末尾]；
   * 指定长度 → 仅识别 [段起点, 段起点+长度]。
   * @param {number} segIndex
   * @param {object} seg 该行当前输入（可能未填全）
   */
  async function autoDetect(segIndex, seg, allSegs, range, autoOpts) {
    const generation = fileGeneration;
    const epoch = bpmModalEpoch;
    if (state.kind === 'video' && !state.pcm) {
      status(T('hint.extractRapid'));
      await captureVideoPcm();
      if (generation !== fileGeneration) return null; // 切文件：本次识别作废
    }
    if (!state.pcm) throw Object.assign(new Error(T('error.noAudio')), { i18nKey: 'error.noAudio' });

    // 前段长度累计（用窗口内当前行输入，而非已应用设置）
    let windowStart = 0;
    for (let i = 0; i < segIndex; i++) {
      const s = allSegs[i] || {};
      const bpm = parseFloat(s.bpm);
      if (!isFinite(bpm) || bpm <= 0) {
        return {
          error: T('error.segBpmMissing', { n: i + 1 }),
          i18nKey: 'error.segBpmMissing',
          i18nParams: { n: i + 1 },
        };
      }
      const seconds = MC.musicTime.segmentSeconds(s);
      if (Number.isFinite(seconds) && seconds >= 0) windowStart += seconds;
      else {
        return {
          error: T('error.segLengthMissing', { n: i + 1 }),
          i18nKey: 'error.segLengthMissing',
          i18nParams: { n: i + 1 },
        };
      }
    }

    // 识别窗口：该段指定时长则仅识别窗口内，否则识别到末尾
    let windowEnd = state.duration;
    const requestedLength = MC.musicTime.segmentSeconds(seg);
    if (Number.isFinite(requestedLength) && requestedLength > 0) {
      windowEnd = Math.min(windowStart + requestedLength, state.duration);
    }
    status(T('hint.analyzing'));
    await new Promise((r) => setTimeout(r, 0)); // 让步一帧，让状态栏提示可见
    const task = analyzeWindow(windowStart, windowEnd, range);
    const res = await task.promise;
    // 过期防护：切文件、同类型新任务、识别弹窗已关 → 结果丢弃（不写界面、不覆盖输入）
    if (task.generation !== fileGeneration) return null;
    if (task.id && task.id !== lastBpmTaskId) return null;
    if (!bpmModalOpen()) return null;
    if (epoch !== bpmModalEpoch) return null; // 关闭后重开：旧结果不得写进新弹窗
    if (res.status === 'failed') throw new Error((res.error && res.error.message) || '识别失败');
    if (res.status !== 'done') return null;
    const r = res.value;
    if (r && r.error) {
      status(r.error);
      return { error: r.error };
    }
    if (!r.bpm) {
      status(T('hint.noBeat'));
      return null;
    }
    status(r.octavePromoted
      ? T('hint.autoDoneOctave', { bpm: r.bpm.toFixed(1), orig: r.bpmBeforeOctave.toFixed(1) })
      : r.ceilExtended
        ? T('hint.autoDoneExtended', { bpm: r.bpm.toFixed(1) })
        : T('hint.autoDone', { bpm: r.bpm.toFixed(1) }));
    // 第 1 段返回段内偏移（相对段起点）；后续段只填 BPM（相位按前段衔接）。
    // cands：竞争层 BPM 候选（v1.11.0，识别弹窗展示「其他可能 BPM」）
    // autoOpts.padBar：识别后额外留空一小节（批注 a4，仅第 1 段生效）
    const out = segIndex === 0 ? { bpm: r.bpm, offset: r.offset } : { bpm: r.bpm };
    if (segIndex === 0 && autoOpts && autoOpts.padBar && out.offset != null) {
      out.offset = analysis.padBarOffset(out.offset, r.bpm, seg.beatsPerBar || 4, seg.beatUnit || 4);
      out.padded = true;
    }
    if (r.bpmCandidates && r.bpmCandidates.length) out.cands = r.bpmCandidates;
    return out;
  }

  // 最近一次 BPM 分析任务编号（回填前核对：新任务已提交则旧回复失效）
  let lastBpmTaskId = 0;
  // 识别弹窗开启代次：关闭后重开即失效旧回填（modal.js 的 close() 不发事件）
  let bpmModalEpoch = 0;

  // 端到端测试入口（tools/verify_s3a_guards.mjs）：页面内直接驱动 autoDetect，
  // 并能在识别在途时只破坏单个过期判据——只加代次 / 只改当前 BPM 任务编号，
  // 不碰 DOM、弹窗与 epoch，避免被 :800/:801 的关弹窗与重开代次遮蔽。
  mod.autoDetect = autoDetect;
  mod.__bumpFileGeneration = () => { fileGeneration++; };
  mod.__supersedeBpmTask = () => { lastBpmTaskId = -1; };
  mod.__trackInfo = () => state.tracks.map((t) => {
    let peak = 0;
    for (const ch of t.channels) {
      for (let i = 0; i < ch.length; i++) {
        const a = Math.abs(ch[i]);
        if (a > peak) peak = a;
      }
    }
    return { id: t.id, name: t.name, kind: t.kind, channels: t.channels.length, peak: peak };
  });

  /** 识别弹窗是否仍开着（modal.js 的 close() 不发事件，只能看 DOM）。 */
  function bpmModalOpen() {
    const overlay = document.getElementById('modalOverlay');
    return !!(overlay && !overlay.hidden);
  }

  /**
   * 提交一次 BPM 分析任务（Worker 执行），返回 {id, generation, promise}。
   * 送进 Worker 的是窗口副本：state.pcm 仍可播放/绘制（不 transfer、不 detach）。
   */
  function analyzeWindow(startSec, endSec, range) {
    const sr = analysis.DEFAULT_ANALYSIS_SR; // state.pcm 已降采样到分析采样率
    const gs = store.loadGlobalSettings();
    const hop = Math.max(64, Math.min(2048, Math.round(gs.hop)));
    const delta = 1.6 - 0.9 * Math.max(0, Math.min(1, gs.sensitivity));
    const s = Math.max(0, Math.floor(startSec * sr));
    const e = Math.min(state.pcm.length, Math.ceil(endSec * sr));
    const win = state.pcm.subarray(s, e);
    const local = (value) => ({ id: 0, generation: fileGeneration, promise: Promise.resolve({ status: 'done', value }) });
    // 能量预检：无声/近无声窗口直接返回，避免全窗分析空转（近无音轨视频秒级反馈）；
    // 放在长度检查之前——空/单样本窗口 RMS 为 0 或 NaN，能正确落到对应分支
    if (analysis.rmsOf(win) < 1e-4) return local({ bpm: null, offset: 0, error: T('hint.lowEnergy') });
    if (win.length < sr * 1) return local({ bpm: null, offset: 0 });
    // BPM Tap：非空 range（[tap×0.8, tap×1.2]）覆盖本次识别搜索窗（不改全局设置）
    const minBpm = range ? range.minBpm : gs.minBpm;
    const maxBpm = range ? range.maxBpm : gs.maxBpm;
    const pcm = win.slice();
    const task = tasks.submit({
      kind: 'bpm',
      generation: fileGeneration,
      payload: { pcm, opts: { sampleRate: sr, hop, delta, minBpm, maxBpm } },
      snapshot: {
        sampleRate: sr, hop, delta, sensitivity: gs.sensitivity, minBpm, maxBpm,
        window: { startSec, endSec, fromSample: s, toSample: e, samples: pcm.length },
      },
    });
    lastBpmTaskId = task.id;
    return task;
  }

  function captureVideoPcm() {
    const generation = fileGeneration;
    return new Promise((resolve, reject) => {
      if (videoEl.readyState < 1) {
        reject(new Error('视频尚未加载完成'));
        return;
      }
      captureBar.hidden = false;
      captureFill.style.width = '0%';
      audio
        .captureVideoPcm(videoEl, (p) => {
          if (generation !== fileGeneration) return;
          captureFill.style.width = Math.round(p * 100) + '%';
        }, store.loadGlobalSettings().captureRate)
        .then((r) => {
          if (generation !== fileGeneration) { resolve(r); return; } // 切文件：旧音轨不得回写状态
          captureBar.hidden = true;
          state.pcm = r.pcm;
          state.rawMono = r.rawMono;
          state.sampleRate = r.sampleRate;
          state.duration = r.duration;
          state.peaks = render.buildPeaks(r.pcm);
          state.view = { start: 0, end: state.duration };
          setPrimaryTrack(r, state.file ? state.file.name : '主轨');
          renderWave();
          refreshTrackPanel();
          status(T('status.trackDone'));
          resolve(r);
        })
        .catch((e) => {
          if (generation !== fileGeneration) { reject(e); return; }
          captureBar.hidden = true;
          reject(e);
        });
    });
  }
  // ---------- 自动剪辑 ----------
  /** 自动剪辑分析范围：网格覆盖范围（有网格时）或全曲。 */
  function autoCutRange() {
    if (state.grid && state.grid.bars && state.grid.bars.length) {
      return {
        start: Math.max(0, state.grid.bars[0].startTime),
        end: state.grid.bars[state.grid.bars.length - 1].endTime,
      };
    }
    return { start: 0, end: state.duration };
  }

  // 自动剪辑方案与任务号：弹窗 onAnalyze 是同步接口（autoCutModal.reanalyze 直接渲染
  // 返回值），参数变更先返回当前方案占位，Worker 完成后按同一参数重开弹窗刷新。
  let autoCutPlan = null;
  let autoCutTaskId = 0;

  /** 提交一次自动剪辑分析任务（Worker），更新剪切点标记与状态栏。
   *  返回带展示字段的方案；null = 无方案；{stale:true} = 已作废（切文件/新任务）。 */
  async function analyzeAutoCutPlan(params) {
    const generation = fileGeneration;
    const range = autoCutRange();
    const rangeFull = !state.grid;
    const planOpts = {
      sr: analysis.DEFAULT_ANALYSIS_SR,
      grid: params.alignGrid ? state.grid : null,
      duration: state.duration,
      searchStart: range.start,
      searchEnd: range.end,
      minSegSec: params.minSegSec,
      anchor: params.anchor || undefined,
    };
    const task = tasks.submit({
      kind: 'autocut',
      generation,
      // 整条 PCM 副本送 Worker：buildPlan 按 pcm 起点索引时间轴，切片会改语义
      payload: { pcm: new Float32Array(state.pcm), opts: planOpts },
      snapshot: {
        sampleRate: planOpts.sr, duration: planOpts.duration,
        searchStart: range.start, searchEnd: range.end,
        minSegSec: params.minSegSec, alignGrid: !!params.alignGrid,
        anchor: params.anchor ? { start: params.anchor.start, end: params.anchor.end } : null,
        rangeFull,
        gridBars: state.grid && state.grid.bars ? state.grid.bars.length : 0,
      },
    });
    autoCutTaskId = task.id;
    const res = await task.promise;
    if (generation !== fileGeneration || task.id !== autoCutTaskId) return { stale: true };
    if (res.status === 'failed') throw new Error((res.error && res.error.message) || '分析失败');
    if (res.status !== 'done') return { stale: true };
    const plan = res.value;
    if (!plan.segments.length) {
      autoCutPlan = null;
      state.cutPoints = null;
      renderWave();
      status(T('autoCut.none'));
      return null;
    }
    autoCutPlan = Object.assign({}, plan, {
      searchStart: range.start,
      searchEnd: range.end,
      rangeFull,
      anchored: !!params.anchor,
    });
    state.cutPoints = plan.cuts.map((c) => c.time);
    renderWave();
    status(T('autoCut.done', { n: plan.cuts.length, m: plan.segments.length }));
    return autoCutPlan;
  }

  /** 弹窗参数变更（同步接口）：先返回当前方案占位，Worker 完成后刷新弹窗。 */
  function requestAutoCutPlan(params) {
    analyzeAutoCutPlan(params)
      .then((plan) => {
        if (!plan || plan.stale) return; // 已作废/无方案：弹窗状态保持不变
        MC.autoCutModal.open(plan, autoCutModalOpts(params));
      })
      .catch((e) => status(T('status.autoCutAnalyzeFailed', { msg: e.message }), 'error'));
    return autoCutPlan;
  }

  /** 关闭自动剪辑弹窗：在途分析作废（结果不得回写、不得触发下载）。 */
  function cancelAutoCutAnalysis() {
    tasks.cancelKind('autocut', 'autocut-closed');
    autoCutPlan = null;
    clearAutoCutMarks();
  }

  /** 方案弹窗回调集合（打开与刷新共用同一份）。 */
  function autoCutModalOpts(params) {
    return {
      params,
      onImport: (p) => importAutoCutPlan(p),
      onAnalyze: requestAutoCutPlan,
      onPreview: previewAutoCutRange,
      onCancel: cancelAutoCutAnalysis,
      getGrid: () => state.grid,
    };
  }

  /** 运行自动剪辑：分析无痕剪切点并打开方案弹窗。 */
  async function runAutoCut() {
    if (state.kind === 'video' && !state.pcm) {
      status(T('hint.extractRapid'));
      await captureVideoPcm();
    }
    if (!state.pcm) {
      status(T('autoCut.noTrack'));
      return;
    }
    status(T('autoCut.scanning'));
    await new Promise((r) => setTimeout(r, 0)); // 让步一帧，让状态栏提示可见
    const params = { minSegSec: 3, alignGrid: true };
    let result;
    try {
      result = await analyzeAutoCutPlan(params);
    } catch (e) {
      status(T('status.autoCutAnalyzeFailed', { msg: e.message }), 'error');
      return;
    }
    if (result && result.stale) return; // 切文件/新任务：不打开弹窗
    if (!result) {
      // 无方案：仍打开弹窗（showEmpty 展示提示），保留参数行供用户调参重试
      const range = autoCutRange();
      MC.autoCutModal.open(
        { cuts: [], segments: [], searchStart: range.start, searchEnd: range.end, rangeFull: !state.grid },
        autoCutModalOpts(params)
      );
      return;
    }
    MC.autoCutModal.open(result, autoCutModalOpts(params));
  }

  /** 试听方案区间：播放原曲 [start, end]（弹窗「▶」按钮；先停当前播放）。 */
  function previewAutoCutRange(start, end) {
    const r = player.previewRange(start, end);
    if (r.action === 'playing') {
      status(T('autoCut.previewing', { from: ui.fmtTime(r.start), to: ui.fmtTime(r.end) }));
    } else if (r.action === 'noTrack') {
      status(T('autoCut.noTrack'));
    }
  }

  /** 清除波形上的剪切点标记（弹窗取消/关闭时）。 */
  function clearAutoCutMarks() {
    state.cutPoints = null;
    renderWave();
  }

  /** 将剪辑方案导入拼接序列（现有序列非空时先确认替换）。 */
  async function importAutoCutPlan(plan) {
    if (state.sequence.length) {
      const ok = await confirmReplaceSequence();
      if (!ok) return; // 取消：保持现状，弹窗不关闭
    }
    pushUndo(); // 自动剪辑导入替换序列前入栈
    state.sequence = plan.segments.map((s) => ({
      id: seq.newId(),
      startBar: null,
      endBar: null,
      startTime: s.startTime,
      endTime: s.endTime,
      fadeInMs: 0,
      fadeOutMs: 0,
      invalid: false,
    }));
    MC.autoCutModal.close(); // 关闭触发 onCancel → clearAutoCutMarks
    saveWorkspace();
    renderAll();
    status(T('autoCut.imported', { n: state.sequence.length }));
  }

  /** 替换现有序列前的确认弹窗。返回 true=替换 / false=取消。 */
  function confirmReplaceSequence() {
    return new Promise((resolve) => {
      const overlay = document.createElement('div');
      overlay.className = 'modal-overlay';
      overlay.innerHTML = `
        <div class="modal" role="dialog" aria-modal="true">
          <h3>${T('autoCut.replaceTitle')}</h3>
          <p class="modal-sub">${T('autoCut.replaceBody', { n: state.sequence.length })}</p>
          <div class="modal-actions">
            <span class="spacer"></span>
            <button class="btn" data-act="cancel">${T('modal.cancel')}</button>
            <button class="btn btn-primary" data-act="ok">${T('autoCut.replaceOk')}</button>
          </div>
        </div>`;
      document.body.appendChild(overlay);
      const done = (v) => {
        overlay.remove();
        resolve(v);
      };
      overlay.querySelector('[data-act="cancel"]').addEventListener('click', () => done(false));
      overlay.querySelector('[data-act="ok"]').addEventListener('click', () => done(true));
      overlay.addEventListener('click', (e) => {
        if (e.target === overlay) done(false);
      });
    });
  }

  function onSelectRange(t0, t1) {
    if (!state.grid) {
      status(T('status.needGrid'));
      return;
    }
    const r = seq.snapRange(state.grid, t0, t1);
    state.pendingSelection = r;
    if (!r) {
      btnAddSelection.disabled = true;
      selToEnd.hidden = true;
      renderWave();
      status(T('musicTime.outsideGrid'));
      return;
    }
    btnAddSelection.disabled = false;
    selToEnd.hidden = false;
    renderWave();
    status(r.startBar === r.endBar ? T('status.selectedRangeOne', { bar: r.startBar }) : T('status.selectedRange', { start: r.startBar, end: r.endBar }));
  }

  function addPendingSelection() {
    if (!state.pendingSelection) return;
    const r = state.pendingSelection;
    const item = seq.createItem(state.grid, r.startBar, r.endBar);
    if (item) {
      pushUndo();
      state.sequence.push(item);
      saveWorkspace();
      state.pendingSelection = null;
      selToEnd.hidden = true;
      btnAddSelection.disabled = true;
      renderAll();
      status(T('status.addedRange', { start: r.startBar, end: r.endBar, from: ui.fmtTime(item.startTime), to: ui.fmtTime(item.endTime) }));
    }
  }

  function removeItem(id) {
    pushUndo();
    state.sequence = state.sequence.filter((it) => it.id !== id);
    saveWorkspace();
    renderAll();
    status(T('status.deletedHint')); // 可 Ctrl+Z 恢复
  }

  function moveItem(id, toIndex) {
    const arr = state.sequence;
    const idx = arr.findIndex((it) => it.id === id);
    if (idx < 0 || toIndex < 0 || toIndex >= arr.length || idx === toIndex) return;
    pushUndo();
    const [it] = arr.splice(idx, 1);
    arr.splice(toIndex, 0, it);
    saveWorkspace();
    renderAll();
  }

  function setFade(id, fadeInMs, fadeOutMs) {
    const it = state.sequence.find((x) => x.id === id);
    if (!it) return;
    pushUndo();
    it.fadeInMs = fadeInMs;
    it.fadeOutMs = fadeOutMs;
    saveWorkspace();
    renderAll();
  }

  function setSilentDur(id, spec, sec) {
    const it = state.sequence.find((x) => x.id === id);
    if (!it || !it.silent || !(sec > 0) || !Number.isFinite(sec)) return;
    pushUndo();
    Object.assign(it, spec, { durationSec: sec });
    saveWorkspace();
    renderAll();
    status(T('status.silentAdded', { dur: ui.fmtTime(it.durationSec) }));
  }

  // ---------- 播放 ----------
  let followMs = 90; // 视频跟随 seek 节流间隔（缓存自高级设置）
  let playingSeqId = null; // 拼接播放中当前段的序列卡片 id（用于高亮）；null = 无高亮
  let pulseColor = null; // 律动条颜色缓存（主题切换时由 applyTheme 置空失效）
  let pulseEnv = null;   // 律动条包络状态（RMS + 快攻慢放平滑，避免逐帧闪烁）
  let lastVideoSeek = 0; // 视频跟随 seek 节流时刻
  let lastPlayHeadX = null; // 播放线上一帧像素位置（亚像素阈值判断，renderWave 同步）

  const PULSE_IDLE = [0.3, 0.7, 1, 0.8, 0.5, 0.9, 0.6, 0.3]; // 静止态正弦包络

  /** 律动条颜色：读当前主题 accent（缓存；applyTheme 置空后下次重读）。 */
  function pulseColorOf() {
    if (!pulseColor) pulseColor = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#22d3ee';
    return pulseColor;
  }

  /** 绘制品牌律动条：amps 为长度 8 的 0..1 振幅数组。 */
  function drawBrandPulse(amps) {
    const c = document.getElementById('brandPulse');
    if (!c) return;
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.fillStyle = pulseColorOf();
    for (let i = 0; i < 8; i++) {
      const h = Math.max(2, Math.round(amps[i] * 16));
      ctx.fillRect(i * 8, c.height - h, 5, h);
    }
  }

  /** 律动条：播放中每帧取分析节点时域数据，8 柱 × 8 点取 RMS 后平滑（快攻慢放，VU 表观感）。 */
  function onPulse(analyser, data) {
    analyser.getByteTimeDomainData(data);
    const targets = new Array(8);
    for (let i = 0; i < 8; i++) {
      let sum = 0;
      for (let j = 0; j < 8; j++) {
        const v = (data[i * 8 + j] - 128) / 128;
        sum += v * v;
      }
      targets[i] = Math.sqrt(sum / 8); // RMS：比瞬时峰值稳定
    }
    if (!pulseEnv) pulseEnv = PULSE_IDLE.slice();
    for (let i = 0; i < 8; i++) {
      pulseEnv[i] = render.envelopeTrack(pulseEnv[i], targets[i], 0.55, 0.12); // 快攻慢放（VU 表式）
    }
    drawBrandPulse(pulseEnv);
  }

  /**
   * 拼接播放（视频源）：画面跟随映射的原曲位置。
   * 优化：seek 节流（≥90ms 一次）+ 段内平滑（video 已在目标段附近时跳过，
   * 仅跨段或明显偏离时 seek）——避免每 4 帧无条件 seek 造成解码器繁忙卡顿。
   */
  function followVideo(t) {
    const now = performance.now();
    const drift = Math.abs(videoEl.currentTime - t);
    if (now - lastVideoSeek >= followMs && drift > 0.05) {
      videoEl.currentTime = t;
      lastVideoSeek = now;
    }
  }

  /** 播放帧回调（控制器每 2 帧一次）：播放线跟随 + 序列进度条 + 当前段卡片高亮。 */
  function onPlaybackFrame(t, mixTime) {
    if (t != null) {
      const w = playHeadCanvas.clientWidth || playHeadCanvas.width;
      const x = render.timeToX(t, state.view, w);
      if (render.playHeadMoved(lastPlayHeadX, x)) {
        state.playTime = t;
        render.drawPlayHead(playHeadCanvas, state.view, t);
        lastPlayHeadX = x;
      }
    }
    // 拼接播放：进度条跟随 + 定位当前段高亮（成片采样布局；重叠区归进入段）
    if (mixTime != null && state.sequence.length) {
      updateSeqProgress(mixTime);
      const tl = player.getMixTimeline();
      const spans = tl.layout.spans;
      const sample = Math.round(mixTime * state.sampleRate);
      let index = -1;
      for (let i = 0; i < spans.length; i++) {
        const end = i + 1 < spans.length
          ? spans[i + 1].at - (spans[i + 1].seamIn || 0) // 接缝块起点即归下一段
          : tl.layout.totalSamples;
        if (sample < end) { index = i; break; }
      }
      const segId = index >= 0
        ? (tl.parts[index] && tl.parts[index].id != null
          ? tl.parts[index].id
          : (state.sequence[index] ? state.sequence[index].id : null))
        : null;
      if (mixView) mixView.setPlayhead(sample >= 0 && sample <= tl.layout.totalSamples ? sample : null);
      if (segId !== playingSeqId) {
        const prevId = playingSeqId;
        playingSeqId = segId;
        ui.setPlayingCard(seqList, playingSeqId, prevId);
      }
    }
  }

  // ---------- 播放控制器（阶段 4：src/player.js） ----------
  // 播放私有状态（源节点、上下文起始时间、断点、混音缓存、分析节点）与节拍器调度都在控制器内；
  // 这里只注入工作区状态、领域函数与显示回调，文案与 DOM 全部留在本文件。
  const player = MC.player.createPlayer({
    state: state,
    sequence: seq,
    renderMix: exp.renderMix2,
    renderMixChannels: exp.renderMixChannels,
    layoutMix: exp.layoutMix,
    renderChannels: MC.tracks.renderChannels,
    getTracks: currentTracks,
    loadSettings: () => store.loadGlobalSettings(),
    metronome: MC.metronome,
    isInvalid: anyInvalid,
    hooks: {
      onLabels: (kind) => {
        if (kind === 'idle') {
          btnPlay.textContent = T('wave.play');
          btnPlaySeq.textContent = T('wave.playSeq');
        } else if (kind === 'original') {
          btnPlay.textContent = T('wave.pause');
        } else if (kind === 'sequence') {
          btnPlaySeq.textContent = T('wave.pauseSeq');
        }
      },
      onSyncButtons: syncPlayButtons,
      onRenderWave: renderWave,
      onRenderAll: renderAll,
      onPlaybackFrame: onPlaybackFrame,
      onVideoFollow: followVideo,
      onPulse: onPulse,
      onPulseIdle: () => drawBrandPulse(PULSE_IDLE),
      onTransportReset: () => {
        if (playingSeqId !== null) {
          playingSeqId = null;
          renderAll();
        }
      },
      onEnded: () => status(T('status.playEnd')),
      onPreviewEnded: () => status(T('status.previewEnd')),
    },
    video: {
      ready: () => !!videoEl.src,
      time: () => videoEl.currentTime,
      ended: () => videoEl.ended,
      setTime: (t) => { videoEl.currentTime = t; },
      play: () => videoEl.play(),
      pause: () => videoEl.pause(),
    },
  });

  /** 暂停：停止播放但保留断点（playPos / mixPos），下次「播放」从断点继续。 */
  function pausePlay() {
    player.pause();
  }

  /** 播放按钮状态：活动的播放按钮高亮，另一播放入口弱化（视觉区分当前播放源）。 */
  function syncPlayButtons(playing, mixPlaying) {
    btnPlay.classList.toggle('playing', playing && !mixPlaying);
    btnPlaySeq.classList.toggle('playing', mixPlaying);
    btnPlay.classList.toggle('dimmed', mixPlaying);
    btnPlaySeq.classList.toggle('dimmed', playing && !mixPlaying);
  }

  /** 停止：暂停并把播放位置重置（原曲回标记点、拼接回序列开头）。 */
  function stopPlay() {
    player.stop();
    if (mixView) mixView.setPlayhead(null);
    status(T('status.stopped')); // 手动停止后状态栏如实显示（自然结束路径随后覆盖）
  }

  /** 时间点描述：秒 + （有网格时）对应的小节/格。 */
  function posDesc(t) {
    const bc = state.grid ? seq.timeToBarCell(state.grid, t) : null;
    return ui.fmtTime(t) + (bc ? T('status.posDesc', { bar: bc.bar, cell: bc.cell }) : '');
  }

  /** 单击波形 → 重置播放位置与标记点到单击处（播放中则暂停），并把顶部 BPM 切换到该段。 */
  function onWaveClick(t) {
    if (!state.file) {
      fileInput.click();
      return;
    }
    if (!state.grid) {
      openSettings(); // 还未设置网格：与波形提示「点击设置节拍」一致，直接打开设置
      return;
    }
    if (player.isPlaying()) pausePlay();
    state.cursorPos = t;
    state.playPos = t;
    updateQuickBar();
    renderWave();
    status(T('status.cursorSet', { pos: posDesc(t) }));
  }

  /** 统一播放按钮：播放中点击 = 暂停（保留断点）；未播放 = 从当前播放位置（断点或标记点）开始。 */
  function playOriginal() {
    const r = player.playOriginal();
    if (r.action === 'paused') {
      status(T('status.paused'));
    } else if (r.action === 'playing') {
      status(T('status.playFrom', { pos: posDesc(r.from) }));
    }
  }

  /** 序列播放结果 → 状态栏（控制器只回动作；文案与播报留在装配层）。 */
  function applyPlayResult(r) {
    switch (r.action) {
      case 'empty': status(T('status.seqEmpty')); break;
      case 'invalid': status(T('status.seqInvalid'), 'warn'); break;
      case 'paused': status(T('status.pausedSeq')); break;
      case 'noTrack': status(T('status.noTrack')); break;
      case 'nothing': status(T('status.nothingToPlay')); break;
      case 'playing': status(T('status.playingSeq')); break;
      default: break;
    }
  }

  /** 播放拼接序列（播放中再点 = 暂停并保留断点；停止 = 回到序列开头）。 */
  function playSequence() {
    applyPlayResult(player.playSequence());
  }

  // ---------- 导出 ----------
  function openExportDialog() {
    if (!state.sequence.length && !state.grid) {
      status(T('status.nothingToExport'));
      return;
    }
    const base = (state.file.name || 'remix').replace(/\.[^.]+$/, '');
    const canVideo =
      state.kind === 'video' &&
      typeof window.VideoEncoder === 'function' &&
      typeof window.VideoDecoder === 'function';
    MC.openExport(
      { baseName: base + '_remix', kind: state.kind, canVideo, canData: !!state.grid, sampleRate: state.sampleRate },
      { onExport: doExport }
    );
  }

  function doExport(opts) {
    // 数据 Tab：只依赖网格，不要求音轨/序列
    if (opts.tab === 'data') {
      const data = MC.buildGridData({
        grid: state.grid,
        offset: state.offset,
        duration: state.duration,
        meta: state.meta,
      });
      if (!data) {
        status(T('status.noGrid'), 'warn');
        return;
      }
      const isJson = opts.format === 'json';
      const text = isJson ? MC.gridDataToJSON(data) : MC.gridDataToCSV(data);
      const ext = isJson ? '.json' : '.csv';
      exp.downloadBlob(text, opts.fileName + ext, isJson ? 'application/json' : 'text/csv;charset=utf-8');
      status(T('status.exportedData', { name: opts.fileName + ext }));
      return;
    }
    if (!state.rawMono) {
      status(T('status.noTrack'));
      return;
    }
    // 音频与视频共用同一份有效段列表：空段落不进入 parts/layout，也不出现在视频时间轴
    const usableSequence = seq.validItems(state.sequence, state.duration || 0);
    if (state.sequence.length && !usableSequence.length) {
      status(T('status.noValidSegments'), 'warn');
      return;
    }
    status(T('status.rendering'));
    if (opts.tab === 'audio' && opts.split && !state.sequence.length) {
      status(T('status.seqEmpty'), 'warn');
      return;
    }
    setTimeout(async () => {
      try {
        // 参数在提交时定稿：payload 带参数副本（pcm 只做结构化克隆，不 transfer），
        // snapshot 是一份冻结的纯参数记录（不含 PCM/元数据），供回退与诊断
        const mode = opts.tab === 'video' ? 'video'
          : (opts.tab === 'majdata' ? 'maj' : (opts.split ? 'split' : 'single'));
        const jobKind = state.kind;
        const jobFile = state.file;
        const sourceRate = state.sampleRate;
        const parts = mode === 'split' ? null : seq.itemsToParts(usableSequence, sourceRate);
        const items = mode === 'split'
          ? usableSequence.map((item) => seq.itemsToParts([item], sourceRate))
          : null;
        const crossfadeMs = Math.max(0, Number((store.loadGlobalSettings() || {}).crossfadeMs) || 0);
        const crossfadeSamples = Math.round((crossfadeMs / 1000) * sourceRate);
        const layout = parts ? exp.layoutMix(parts, crossfadeSamples) : null;
        const padDur = mode === 'maj' && opts.padBar ? seq.padBarDuration(state.grid && state.grid.segments) : 0;
        const payload = {
          mode,
          pcm: state.rawMono,
          tracks: state.tracks.length
            ? state.tracks.map((t) => ({
              id: t.id, name: t.name, kind: t.kind, channels: t.channels,
              sampleRate: t.sampleRate, duration: t.duration,
              gainDb: t.gainDb, muted: t.muted, solo: t.solo,
            }))
            : null,
          sampleRate: sourceRate,
          parts,
          items,
          crossfadeSamples,
          padDur,
          wantMix: mode === 'maj' && jobKind === 'video',
          opts: {
            format: opts.format,
            sampleRate: opts.sampleRate,
            bitDepth: opts.bitDepth,
            lufsTarget: opts.lufsTarget,
            normalize: opts.normalize,
            peakDb: opts.peakDb,
            fadeInMs: opts.fadeInMs,
            fadeOutMs: opts.fadeOutMs,
            mp3Bitrate: opts.mp3Bitrate,
            fileName: opts.fileName,
            baseName: opts.fileName,
            meta: state.meta || {},
          },
        };
        const res = await exportTasks.submit({
          kind: 'export',
          generation: fileGeneration,
          payload,
          snapshot: {
            mode,
            tab: opts.tab,
            format: opts.format,
            sampleRate: opts.sampleRate,
            bitDepth: opts.bitDepth,
            lufsTarget: opts.lufsTarget,
            normalize: !!opts.normalize,
            peakDb: opts.peakDb,
            fadeInMs: opts.fadeInMs,
            fadeOutMs: opts.fadeOutMs,
            mp3Bitrate: opts.mp3Bitrate,
            fileName: opts.fileName,
            crossfadeSamples,
            padDur,
            sourceSampleRate: sourceRate,
            pcmSamples: state.rawMono.length,
            segments: state.sequence.length,
          },
        }).promise;
        // 取消（关闭弹窗/切文件/新导出顶替）：任务已作废，不下载、不改状态栏
        if (res.status === 'cancelled' || res.status === 'stale') return;
        if (res.status === 'failed') throw new Error((res.error && res.error.message) || '导出失败');
        const out = res.value;
        if (mode === 'split') {
          exp.downloadBlob(out.zip, out.baseName + '.zip', 'application/zip');
          status(T('status.exportedZip', { name: out.baseName, count: out.count }));
        } else if (mode === 'maj') {
          if (jobKind === 'video') {
            await MC.exportVideo({
              file: jobFile,
              parts,
              layout,
              mix: out.mix,
              mixSampleRate: sourceRate,
              fileName: 'bg',
              videoBitrate: opts.videoBitrate,
              framerate: 60,
              maxWidth: 1920,
              maxHeight: 1080,
              audioBitrate: 128000,
              mute: true,
              padStartSec: padDur,
              onProgress: (p) => status(T('status.majRendering', { pct: Math.round(p * 100) })),
            });
          }
          exp.downloadBlob(out.buffer, 'track.mp3', 'audio/mpeg');
          status(jobKind === 'video' ? T('status.majDoneVideo') : T('status.majDoneAudio'));
        } else if (mode === 'video') {
          await MC.exportVideo({
            file: jobFile,
            parts,
            layout,
            mix: out.mix,
            mixSampleRate: sourceRate,
            fileName: opts.fileName,
            videoBitrate: opts.videoBitrate,
            framerate: opts.framerate,
            maxWidth: opts.maxWidth,
            maxHeight: opts.maxHeight,
            audioBitrate: opts.audioBitrate,
            mute: !!opts.mute,
            onProgress: (p) => status(T('status.videoRendering', { pct: Math.round(p * 100) })),
          });
          status(T('status.videoExported', { name: opts.fileName }));
        } else if (out.format === 'wav') {
          exp.downloadBlob(out.buffer, opts.fileName + '.wav', 'audio/wav');
          status(T('status.exportedWav', { name: opts.fileName }));
        } else {
          exp.downloadBlob(out.buffer, opts.fileName + '.mp3', 'audio/mpeg');
          status(T('status.exportedMp3', { name: opts.fileName }));
        }
      } catch (e) {
        const m = (e && e.message) || String(e);
        let msg = m;
        // 已知环境性错误映射为可读提示（AAC 编码器在受限环境 flush 失败/码率受限）
        if ((e && e.code === 'AAC_ENCODER_UNSUPPORTED') || m.indexOf('Flushing error') !== -1) {
          msg = T('export.aacEnvHint');
        } else if (m.indexOf('Unsupported bitrate') !== -1) {
          msg = T('export.aacBitrateHint');
        }
        status(T('status.exportFailed', { msg }), 'error');
      }
    }, 30);
  }

  // ---------- 事件绑定 ----------
  function init() {
    // 拖放
    let dragDepth = 0;
    window.addEventListener('dragenter', (e) => {
      e.preventDefault();
      dragDepth++;
      waveWrap.classList.add('drag-over');
    });
    window.addEventListener('dragleave', (e) => {
      e.preventDefault();
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) waveWrap.classList.remove('drag-over');
    });
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => {
      e.preventDefault();
      dragDepth = 0;
      waveWrap.classList.remove('drag-over');
      const files = e.dataTransfer.files;
      if (files.length) handleFile(files[0]);
    });

    // 文件选择：未导入时点击波形区触发
    fileInput.addEventListener('click', (e) => e.stopPropagation());
    fileInput.addEventListener('change', () => {
      if (fileInput.files.length) handleFile(fileInput.files[0]);
      fileInput.value = '';
    });

    btnOpenFile.addEventListener('click', () => fileInput.click());
    if (stemInput) {
      stemInput.addEventListener('change', () => {
        const files = Array.from(stemInput.files || []);
        stemInput.value = '';
        if (files.length) importStems(files);
      });
    }
    // 进度条旁的就地播放/停止：与传送控件同源，避免用户在长页面上往回滚
    for (const pair of [['seqPlayInline', btnPlaySeq], ['seqStopInline', btnStop]]) {
      const node = $(pair[0]);
      if (node) node.addEventListener('click', () => pair[1].click());
    }
    if (btnHintOpen) btnHintOpen.addEventListener('click', () => fileInput.click()); // 空态引导卡主按钮
    initVideoResizer(); // 视频预览宽度拖拽条（批注 a1）
    btnSettings.addEventListener('click', openSettings);
    btnAutoCut.addEventListener('click', runAutoCut);
    // 传送控件：播放/暂停/停止/节拍器（事件装配在此，业务与文案在回调里）
    MC.bindings.bindTransport(
      { btnPlay, btnPlaySeq, btnStop, btnMtr, btnMtrSet },
      {
        onPlayOriginal: playOriginal,
        onPlaySequence: () => {
          if (player.isPlaying() && btnPlaySeq.textContent.includes('⏸')) pausePlay(); // 暂停：保留拼接断点
          else playSequence();
        },
        onStop: stopPlay,
        onMetronomeToggle: () => {
          const hasLocalTempo = state.sequence.some(it => it.silent && it.unit !== 'sec' && it.bpm > 0);
          if (!player.metronomeOn() && !state.grid?.segments?.length && !hasLocalTempo) {
            status(T('metronome.noGrid'), 'warn');
            return;
          }
          const on = !player.metronomeOn();
          btnMtr.classList.toggle('on', on);
          store.saveGlobalSettings({ metronomeOn: on });
          player.setMetronomeOn(on);
          status(on ? T('metronome.on') : T('metronome.off'));
        },
        onMetronomeSettings: () => {
          if (typeof MC.metronomeModal !== 'function' && !(MC.metronomeModal && MC.metronomeModal.open)) return;
          const seg0 = (state.grid && state.grid.segments && state.grid.segments[0]) || null;
          const ms = player.metronomeSettings();
          MC.metronomeModal.open(ms.unit, ms.volume, ms.tone, seg0, ms.seqOn, (s) => {
            player.applyMetronomeSettings(s);
            store.saveGlobalSettings({ metronomeUnit: s.unit, metronomeVolume: s.volume, metronomeTone: s.tone, metronomeSeqOn: s.seqOn });
          });
        },
      }
    );
    // 快捷微调：BPM/offset 立即生效并重绘
    quickBar.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-q]');
      if (!btn || !state.grid) return;
      const delta = parseFloat(btn.dataset.d);
      if (btn.dataset.q === 'offset') {
        const f0 = state.grid && state.grid.segments && state.grid.segments[0];
        const barDur0 = f0 && f0.barDur > 0 ? f0.barDur : 0;
        const bars = parseFloat(btn.dataset.bars);
        // 小节步进取首段 barDur（随 BPM / 拍号即时重算），秒步进仍走 data-d
        const step = Number.isFinite(bars) && bars ? bars * barDur0 : delta;
        if (!Number.isFinite(step) || !step) return;
        const next = Math.round((state.offset + step) * 1000) / 1000;
        // 全空小节下界：offset 负值不能超过首段一个小节长
        if (next <= -barDur0) {
          status(T('status.offsetLimit'), 'warn');
          return;
        }
        state.offset = next;
      } else if (btn.dataset.q === 'bpm') {
        const seg = currentSegment();
        if (!seg) return;
        const bpm = Math.round((seg.bpm + delta) * 100) / 100; // 步进精度与 ±0.01 按钮一致
        if (bpm < 40 || bpm > 300) return;
        state.segments[seg.index].bpm = bpm;
      }
      applyGridSettings();
      saveWorkspace();
      updateQuickBar();
    });
    // 快捷栏数值点击直改（0.01/0.001 精度，与 ± 按钮同一应用路径）
    makeEditableValue(qBpmVal, (old) => { const v = parseFloat(old); return Number.isFinite(v) ? String(v) : ''; }, commitEditBpm);
    makeEditableValue(qOffsetVal, (old) => { const v = parseFloat(old); return Number.isFinite(v) ? String(v) : ''; }, commitEditOffset);
    // 操作说明 popover（? 按钮）
    const hintBtn = $('hintBtn');
    const hintPop = $('hintPop');
    if (hintBtn && hintPop) {
      hintBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        hintPop.hidden = !hintPop.hidden;
        hintBtn.setAttribute('aria-expanded', String(!hintPop.hidden));
      });
      document.addEventListener('click', (e) => {
        if (!hintPop.hidden && !e.target.closest('.hint-wrap')) hintPop.hidden = true;
      });
    }
    btnAddSelection.addEventListener('click', addPendingSelection);
    selToEnd.addEventListener('click', () => {
      const g = state.grid, p = state.pendingSelection;
      const last = g && g.bars && g.bars[g.bars.length - 1];
      if (!p || !last) return;
      state.pendingSelection = { startBar: p.startBar, endBar: last.barNumber };
      renderWave();
      status(p.startBar === last.barNumber ? T('status.selectedRangeOne', { bar: p.startBar }) : T('status.selectedRange', { start: p.startBar, end: last.barNumber }));
    });
    btnExport.addEventListener('click', openExportDialog);
    btnManualAdd.addEventListener('click', toggleManualForm);
    btnManualOk.addEventListener('click', manualAdd);
    btnManualCancel.addEventListener('click', () => { manualForm.hidden = true; });

    // 静音段：行内表单（时长单位 + 音乐参数；节拍器行为与普通段一致：音乐单位打点、时间单位不打点）
    const btnSilentAdd = $('btnSilentAdd');
    const silentForm = $('silentForm');
    const silentQty = $('silentQty');
    const silentUnit = $('silentUnit');
    const silentMus = $('silentMus');
    const silentSec = $('silentSec');
    const silentQtySec = $('silentQtySec');
    const silentBpm = $('silentBpm');
    const silentMeter = $('silentMeter');
    const btnSilentOk = $('btnSilentOk');
    const btnSilentCancel = $('btnSilentCancel');
    if (silentBpm) silentBpm.placeholder = T('seq.silentBpmPh');
    if (silentMeter) silentMeter.placeholder = T('seq.silentMeterPh');
    const silenceEditor = MC.UnitInput.bindLength({
      mus: silentMus, time: silentSec, bars: silentQty, cells: $('silentCells'), seconds: silentQtySec,
      unit: silentUnit, cellLabel: $('silentCellsLabel'), badge: $('silentBasis'), fix: $('silentFix'),
    }, { spec: { unit: 'bar', qty: 1, cells: 0 }, params: silentMusicParams, event: 'input' });
    silentBpm.addEventListener('input', silenceEditor.refresh);
    silentMeter.addEventListener('input', silenceEditor.refresh);
    function toggleSilentForm() {
      silentForm.hidden = !silentForm.hidden;
      if (!silentForm.hidden) {
        silentBpm.value = silentMeter.value = '';
        silenceEditor.reset({ unit: 'bar', qty: 1, cells: 0 });
      }
    }
    /** 静音段 BPM/拍号来源链：显式输入 > 前段参数 > 网格 > 默认 120/4-4。 */
    function silentMusicParams() {
      const prev = state.sequence[state.sequence.length - 1];
      let bpm = 120, bpb = 4, ub = 4, res;
      if (prev && prev.silent) {
        bpm = prev.bpm || 120; bpb = prev.beatsPerBar || 4; ub = prev.beatUnit || 4; res = prev.resolution;
      } else if (prev && state.grid && state.grid.segments) {
        const seg = MC.metronome.segmentAt(state.grid.segments, prev.startTime);
        if (seg) { bpm = seg.bpm; bpb = seg.beatsPerBar; ub = seg.beatUnit; res = seg.resolution; }
      } else if (state.grid && state.grid.segments) {
        const seg = state.grid.segments[0];
        bpm = seg.bpm; bpb = seg.beatsPerBar; ub = seg.beatUnit; res = seg.resolution;
      }
      const bpmIn = parseFloat(silentBpm.value);
      if (Number.isFinite(bpmIn) && bpmIn > 0) bpm = bpmIn;
      const m = /^\s*(\d{1,2})\s*[/:]\s*(\d{1,2})\s*$/.exec(silentMeter.value || '');
      if (m) { bpb = parseInt(m[1], 10); ub = parseInt(m[2], 10); res = bpb; }
      return { bpm, beatsPerBar: Math.max(1, bpb), beatUnit: Math.max(1, ub), resolution: res || bpb };
    }
    /** 静音段表单：留空表示跟随前段，填了就必须是有效值，否则确认时提示而非静默回落。 */
    function silentInputError() {
      const bpmRaw = (silentBpm.value || '').trim();
      const bpmNum = parseFloat(bpmRaw);
      if (bpmRaw && !(Number.isFinite(bpmNum) && bpmNum > 0)) return T('status.silentBpmInvalid');
      const meterRaw = (silentMeter.value || '').trim();
      if (meterRaw) {
        const m = /^(\d{1,2})\s*[/:]\s*(\d{1,2})$/.exec(meterRaw);
        if (!m || parseInt(m[1], 10) < 1 || parseInt(m[2], 10) < 1) return T('status.silentMeterInvalid');
      }
      return null;
    }
    function confirmSilent() {
      const bad = silentInputError();
      if (bad) {
        status(bad, 'warn');
        return;
      }
      const p = silentMusicParams();
      const spec = silenceEditor.getSpec();
      const dur = silenceEditor.seconds();
      if (!(dur > 0) || !Number.isFinite(dur)) {
        status(T('status.manualAddEmpty'), 'warn');
        return;
      }
      const item = {
        id: seq.newId(), silent: true, durationSec: dur, ...spec,
        resolution: p.resolution,
        bpm: p.bpm,
        beatsPerBar: p.beatsPerBar,
        beatUnit: p.beatUnit,
        startBar: null,
        endBar: null,
        startTime: 0,
        endTime: 0,
        fadeInMs: 0,
        fadeOutMs: 0,
        invalid: false,
      };
      pushUndo();
      state.sequence.push(item);
      silentForm.hidden = true;
      saveWorkspace();
      renderAll();
      status(T('status.silentAdded', { dur: ui.fmtTime(item.durationSec) }));
    }
    if (btnSilentAdd) {
      btnSilentAdd.addEventListener('click', toggleSilentForm);
      btnSilentOk.addEventListener('click', confirmSilent);
      btnSilentCancel.addEventListener('click', () => { silentForm.hidden = true; });
    }

    // 手动添加序列：展开/收起表单（rangeInput：小节/格 或 时间起止点，二选一；tab 默认小节/格）
    let maRangeComp = null;
    function toggleManualForm() {
      const show = manualForm.hidden;
      manualForm.hidden = !show;
      if (show) {
        maRangeComp = MC.rangeInput.create(maRange, {
          getGrid: () => state.grid,
          value: {
            mode: state.grid ? 'bars' : 'time',
            startBar: state.cursorPos != null ? (seq.timeToBarCell(state.grid, state.cursorPos) || { bar: 1, cell: 1 }).bar : 1,
            startCell: state.cursorPos != null ? (seq.timeToBarCell(state.grid, state.cursorPos) || { cell: 1 }).cell : 1,
            endBar: (seq.timeToBarCell(state.grid, state.cursorPos || 0) || { bar: 1 }).bar,
            endCell: (seq.timeToBarCell(state.grid, state.cursorPos || 0) || { cell: 1 }).cell,
            startTime: state.cursorPos || 0,
            endTime: (state.cursorPos || 0) + 2,
          },
        });
      }
    }
    function manualAdd() {
      if (!maRangeComp) return;
      const spec = maRangeComp.getSpec();
      const item = { id: seq.newId(), ...spec, fadeInMs: 0, fadeOutMs: 0, invalid: false };
      seq.syncItemTimes(item, state.grid);
      if (!Number.isFinite(item.startTime) || !Number.isFinite(item.endTime) || item.endTime <= item.startTime) {
        status(T('status.manualAddFailed'), 'warn');
        return;
      }
      const s = item.startTime, e = item.endTime;
      // 空段落拦截：与音频 [0, duration) 完全无重叠（含 [16,100] 起点在曲尾）直接不允许添加
      if (!(e > 0 && s < (state.duration || 0))) {
        status(T('status.manualAddEmpty'), 'warn');
        return;
      }
      pushUndo();
      state.sequence.push(item);
      manualForm.hidden = true;
      saveWorkspace();
      renderAll();
      status(T('status.manualAdded', { from: ui.fmtTime(s), to: ui.fmtTime(e) }));
    }

    // 波形交互
    interact.bindWaveform(waveCanvas, {
      getView: () => state.view || { start: 0, end: 1 },
      setView: (v) => {
        const d = state.duration || 1;
        const span = Math.max(0.5, v.end - v.start);
        // 视图窗口 start ∈ [min(0, d-span), max(0, d-span)]：
        // 宽度小于音频时可在音频范围内滑动（0..d-span），大于音频时居中（d-span..0）
        const minS = Math.min(0, d - span);
        const maxS = Math.max(0, d - span);
        const start = Math.max(minS, Math.min(maxS, v.start));
        state.view = { start, end: start + span };
        renderWave();
      },
      // 拖拽结束 → 选定区间（不落列，等「添加选中区间」）
      onSelectRange: onSelectRange,
      // 单击（无拖拽）→ 设置播放起点并从该处播放原曲
      onClick: onWaveClick,
      // 双击 → 选定该小节为区间
      onDblClick: (t) => onSelectRange(t, t),
      onPreviewRange: (t0, t1) => {
        state.dragRange = { t0, t1 };
        renderWave();
      },
      onClearPreview: () => {
        state.dragRange = null;
        renderWave();
      },
    });

    // 初始波形尺寸自适应
    function fitCanvas() {
      const rect = waveWrap.getBoundingClientRect();
      waveCanvas.width = rect.width;
      waveCanvas.height = rect.height;
      renderWave();
    }
    window.addEventListener('resize', fitCanvas);
    setTimeout(fitCanvas, 50);

    // 进度条：点击/拖动定位拼接时间轴（指针交互装配在 bindings.js，定位走 seekMix）
    MC.bindings.bindProgress(
      { track: seqProgressTrack, tip: seqProgressTip },
      {
        canSeek: () => !!state.sequence.length && !anyInvalid(),
        hasSequence: () => !!state.sequence.length,
        total: () => player.getMixDuration(),
        fmt: ui.fmtTime,
        onPreview: (mt) => updateSeqProgress(mt),
        onSeek: (mt) => seekMix(mt),
      }
    );

    // 快捷键入口：空格播放/暂停、Esc 关闭弹窗、←/→ 平移视口、Ctrl/Cmd+Z 撤销
    MC.bindings.bindKeyboard(document, {
      onSpace: () => {
        if (player.isMixPlaying() || player.isPlaying()) {
          const wasSeq = player.isMixPlaying();
          pausePlay();
          status(wasSeq ? T('status.pausedSeq') : T('status.paused'));
        } else if (player.lastSeqPlay() && state.sequence.length) {
          playSequence(); // 恢复拼接播放（从暂停断点继续）
        } else {
          playOriginal();
        }
      },
      onEscape: () => {
        // 各弹窗体系分别关闭：modal.js 铺平导出为 MC.open/MC.close（无 MC.modal）；
        // 高级设置挂在 MC.settings（footer.js 同源调用 openAdvanced）；页脚自建
        // overlay 按 id 移除，避免通用遍历误删持久化节点
        MC.close && MC.close();
        MC.closeExport && MC.closeExport();
        MC.settings && MC.settings.closeAdvanced && MC.settings.closeAdvanced();
        MC.metaModal && MC.metaModal.close && MC.metaModal.close();
        MC.autoCutModal && MC.autoCutModal.close && MC.autoCutModal.close();
        MC.metronomeModal && MC.metronomeModal.close && MC.metronomeModal.close();
        MC.fadeCurveModal && MC.fadeCurveModal.close && MC.fadeCurveModal.close();
        manualForm.hidden = true;
        const footOverlay = document.getElementById('readmeOverlay') || document.getElementById('easterEggOverlay');
        if (footOverlay) footOverlay.remove();
      },
      onPan: (dir) => {
        const view = state.view || { start: 0, end: 1 };
        const span = view.end - view.start;
        const dt = dir * span * 0.1;
        const d = state.duration || 1;
        const minS = Math.min(0, d - span);
        const maxS = Math.max(0, d - span);
        const start = Math.max(minS, Math.min(maxS, view.start + dt));
        state.view = { start, end: start + span };
        renderWave();
      },
      onUndo: doUndo,
      onRedo: doRedo,
    });

    MC.metaModal.init({
      onEdit: (meta) => {
        state.meta = meta;
        // cover 一并交给 store（内部转 base64 并限幅），文本字段与封面的持久化路径一致
        if (state.file) store.saveMetadata(state.file, meta);
      },
    });
    refreshAdvancedSettings();
    document.addEventListener('tempokiri:settings-changed', refreshAdvancedSettings);

    // 节拍器初始设置（store 持久化），同按钮态
    const gs0 = store.loadGlobalSettings();
    player.configureMetronome({
      on: !!gs0.metronomeOn,
      seqOn: gs0.metronomeSeqOn !== false,
      unit: gs0.metronomeUnit || 0,
      volume: gs0.metronomeVolume != null ? gs0.metronomeVolume : 80,
      tone: gs0.metronomeTone || 'click',
    });
    if (btnMtr) btnMtr.classList.toggle('on', player.metronomeOn());

    drawBrandPulse(PULSE_IDLE); // 品牌律动条初始静态波形
    refreshMixView();
    document.title = T('app.title');
    MC.i18n.applyStatic(); // 静态文字按 strings.json 填充（data-i18n）
    status(T('status.dragToStart'));
  }

  document.addEventListener('DOMContentLoaded', init);
})();
