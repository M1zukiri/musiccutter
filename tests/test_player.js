'use strict';
/**
 * 播放控制器（src/player.js）单测：无 DOM、无真实音频，全部用替身驱动。
 * 覆盖 SPEC §7 的语义：mix 时间映射、暂停断点、onended 清理顺序、当前时间、
 * 混音缓存指纹、节拍器 tick 严格前进。
 */
const test = require('node:test');
const assert = require('node:assert');
const { createPlayer } = require('../src/player.js');

/** 假 AudioContext：currentTime 可手动推进，记录每个源节点的 start/stop 与调度时刻。 */
function makeCtx() {
  const ctx = {
    currentTime: 0,
    destination: { kind: 'destination' },
    sources: [],
    buffers: [],
    oscStarts: [],
    gains: [],
    createBufferSource() {
      const src = {
        buffer: null,
        onended: null,
        started: null,
        stopCalls: [],
        connect(n) { return n; },
        disconnectCalls: 0,
        disconnect() { src.disconnectCalls++; },
        start(when, offset, dur) { src.started = { when, offset, dur }; },
        stop() { src.stopCalls.push(src.onended); },
      };
      ctx.sources.push(src);
      return src;
    },
    createAnalyser() {
      return {
        fftSize: 0,
        frequencyBinCount: 64,
        connect() {},
        disconnect() {},
        getByteTimeDomainData() {},
      };
    },
    createGain() {
      const g = {
        gain: {
          value: 0,
          setValueAtTime() {},
          exponentialRampToValueAtTime() {},
        },
        connect() {},
      };
      ctx.gains.push(g);
      return g;
    },
    createBuffer(ch, len, sr) {
      const buf = {
        numberOfChannels: ch,
        length: len,
        sampleRate: sr,
        channels: [],
        copyToChannel(arr, i) { buf.channels[i] = arr; },
        getChannelData(i) { return buf.channels[i] || (buf.channels[i] = new Float32Array(len)); },
      };
      ctx.buffers.push(buf);
      return buf;
    },
    createOscillator() {
      return {
        type: '',
        frequency: { value: 0 },
        connect() {},
        start(t) { ctx.oscStarts.push(t); },
        stop() {},
      };
    },
  };
  return ctx;
}

/** 节拍器纯逻辑替身：每 0.5s 一拍，无重音、不回退；mix 轴不合成拍点。 */
function makeMetronome() {
  return {
    nextClick(segs, t) {
      const step = 0.5;
      return { t: Math.floor(t / step + 1e-9) * step + step, accent: false };
    },
    nextClickInSilent() { return null; },
    shouldResync() { return false; },
    mixItemAt() { return null; },
  };
}

function makePlayer(overrides) {
  const o = overrides || {};
  const state = {
    file: { name: 'test.wav' },
    kind: 'audio',
    duration: 10,
    sampleRate: 22050,
    rawMono: new Float32Array(220500),
    audioBuffer: { duration: 10 },
    sequence: [],
    grid: null,
    playPos: null,
    cursorPos: null,
    playTime: null,
  };
  Object.assign(state, o.state || {});
  const ctx = o.ctx || makeCtx();
  const settings = o.settings || { crossfadeMs: 30 };
  const counters = { renderMix: 0, renderChannels: 0 };
  const intervals = [];
  const hooks = o.hooks || {};
  const seq = {
    itemDuration: (it) => (it.silent ? it.durationSec : it.endTime - it.startTime),
    itemsToParts: (items, sr) => items.map((it) => {
      const rate = sr || state.sampleRate;
      const join = it.joinMs == null ? undefined : Math.max(0, Math.round((it.joinMs / 1000) * rate));
      return it.silent
        ? { start: 0, end: Math.round(it.durationSec * rate), silent: true, joinSamples: join, gainDb: it.gainDb || 0 }
        : {
          start: Math.round(it.startTime * rate),
          end: Math.round(it.endTime * rate),
          speed: it.speed,
          joinSamples: join,
          gainDb: it.gainDb || 0,
          lowDb: it.lowDb || 0,
          highDb: it.highDb || 0,
        };
    }),
    totalDuration: (items) => items.reduce(
      (a, it) => a + (it.silent ? it.durationSec : it.endTime - it.startTime), 0),
  };
  const player = createPlayer({
    state,
    sequence: seq,
    renderMix: (...args) => {
      counters.renderMix++;
      if (o.renderMix) return o.renderMix(...args);
      const total = seq.totalDuration(state.sequence);
      return new Float32Array(Math.max(1, Math.round(total * state.sampleRate)));
    },
    layoutMix: o.layoutMix,
    renderChannels: o.renderChannels,
    getTracks: o.getTracks,
    loadSettings: () => settings,
    metronome: makeMetronome(),
    isInvalid: o.isInvalid || (() => false),
    hooks,
    video: o.video,
    env: {
      createContext: () => ctx,
      raf: () => 0,
      cancelRaf: () => {},
      nowMs: () => 0,
      setTimeout: () => 0,
      clearTimeout: () => {},
      setInterval: (fn) => { intervals.push(fn); return intervals.length; },
      clearInterval: () => {},
      ...(o.env || {}),
    },
  });
  return { player, state, ctx, settings, counters, intervals };
}

// ---------- 拼接时间轴 → 原曲时间 ----------

test('mixToOriginalTime：空序列返回 0', () => {
  const { player } = makePlayer();
  assert.strictEqual(player.mixToOriginalTime(0), 0);
  assert.strictEqual(player.mixToOriginalTime(5), 0);
});

test('mixToOriginalTime：全静音段冻结在 0，末尾越界仍为 0', () => {
  const { player } = makePlayer({
    state: { sequence: [{ id: 1, silent: true, durationSec: 2 }] },
  });
  assert.strictEqual(player.mixToOriginalTime(0), 0);
  assert.strictEqual(player.mixToOriginalTime(0.5), 0);
  assert.strictEqual(player.mixToOriginalTime(2), 0); // 恰好末尾
  assert.strictEqual(player.mixToOriginalTime(99), 0); // 越界
});

test('mixToOriginalTime：跨静音段边界（前段末冻结、静音后跳原曲位置）', () => {
  const { player } = makePlayer({
    state: {
      sequence: [
        { id: 1, startTime: 10, endTime: 12 },
        { id: 2, silent: true, durationSec: 1 },
        { id: 3, startTime: 20, endTime: 22 },
      ],
    },
  });
  assert.strictEqual(player.mixToOriginalTime(0), 10); // 首段起点
  assert.strictEqual(player.mixToOriginalTime(1.5), 11.5); // 段内线性
  assert.strictEqual(player.mixToOriginalTime(2), 12); // 边界：进入静音段，冻结在前段末
  assert.strictEqual(player.mixToOriginalTime(2.9), 12); // 静音段内保持冻结
  assert.strictEqual(player.mixToOriginalTime(3), 20); // 静音段结束 → 下一段起点
  assert.strictEqual(player.mixToOriginalTime(3.5), 20.5);
  assert.strictEqual(player.mixToOriginalTime(999), 22); // 末尾越界 → 最后一段终点
});

// ---------- 暂停断点 / 续播起点 ----------

test('暂停：mixPos = playStartPos + 音频时钟差，续播从该断点开始', () => {
  const { player, state, ctx } = makePlayer({
    state: { sequence: [{ id: 1, startTime: 0, endTime: 5 }, { id: 2, startTime: 5, endTime: 10 }] },
  });
  player.playSequence();
  assert.strictEqual(ctx.sources[0].started.offset, 0);
  ctx.currentTime = 0.75; // 播了 0.75s
  player.pause();
  // 再播：startOffset 取断点
  player.playSequence();
  assert.strictEqual(ctx.sources[1].started.offset, 0.75);
  assert.strictEqual(player.isMixPlaying(), true);
  assert.strictEqual(player.isPlaying(), true);
  assert.strictEqual(state.playPos != null, true);
});

test('停止：断点归零，下次序列播放从头开始', () => {
  const { player, ctx } = makePlayer({
    state: { sequence: [{ id: 1, startTime: 0, endTime: 5 }] },
  });
  player.playSequence();
  ctx.currentTime = 1.25;
  player.pause();
  player.stop();
  player.playSequence();
  assert.strictEqual(ctx.sources[1].started.offset, 0);
});

// ---------- pausePlay 清 onended（旧 ended 不得误杀 seek 后的新播放） ----------

test('暂停：stop() 调用时 playSource.onended 已被置 null', () => {
  const { player, ctx } = makePlayer({
    state: { sequence: [{ id: 1, startTime: 0, endTime: 5 }] },
  });
  player.playSequence();
  const src = ctx.sources[0];
  assert.strictEqual(typeof src.onended, 'function'); // 序列播放挂自然结束回调
  player.pause();
  assert.deepStrictEqual(src.stopCalls, [null]); // 反例：把该行挪到 stop() 之后 → [function]
});

test('暂停后立即 seek 重播：旧 source 的 ended 已摘除，新播放不被误杀', () => {
  const { player, ctx } = makePlayer({
    state: { sequence: [{ id: 1, startTime: 0, endTime: 5 }, { id: 2, startTime: 5, endTime: 10 }] },
  });
  player.playSequence();
  const old = ctx.sources[0];
  const staleEnded = old.onended;
  player.pause();
  // 引擎里已经 stop() 的源仍可能异步派发 ended —— 只有摘除回调能挡住它
  assert.strictEqual(old.onended, null, '暂停后旧 source 不得再持有 ended 回调');
  player.seekMix(2);
  assert.strictEqual(player.isMixPlaying(), true);
  const fresh = ctx.sources[1];
  assert.strictEqual(typeof fresh.onended, 'function', '新播放必须挂自己的 ended');
  assert.notStrictEqual(fresh.onended, staleEnded);
  assert.strictEqual(player.isPlaying(), true);
});

// ---------- currentTime ----------

test('currentTime：音频时钟递增 → 返回值递增；未播放返回 null', () => {
  const { player, ctx } = makePlayer();
  assert.strictEqual(player.currentTime(), null); // 未播放
  player.playOriginal();
  const t0 = player.currentTime();
  ctx.currentTime += 0.1;
  const t1 = player.currentTime();
  ctx.currentTime += 0.1;
  const t2 = player.currentTime();
  assert.ok(t1 > t0 && t2 > t1, `期望严格递增，实际 ${t0}/${t1}/${t2}`);
  assert.ok(Math.abs(t1 - (t0 + 0.1)) < 1e-9);
  player.stop();
  assert.strictEqual(player.currentTime(), null); // 停止后不再有播放时间
});

test('currentTime：拼接播放映射回原曲时间（静音段冻结）', () => {
  const { player, ctx } = makePlayer({
    state: {
      sequence: [
        { id: 1, startTime: 10, endTime: 12 },
        { id: 2, silent: true, durationSec: 1 },
      ],
    },
  });
  player.playSequence();
  ctx.currentTime = 1.0;
  assert.ok(Math.abs(player.currentTime() - 11) < 1e-9);
  ctx.currentTime = 2.5;
  assert.strictEqual(player.currentTime(), 12); // 静音段：播放线冻结
});

test('currentTime：视频源直接透传 video.time()，音频时钟与视频时间互不干扰', () => {
  let videoTime = 1.25;
  const fakeVideo = {
    ready: () => true,
    time: () => videoTime,
    ended: () => false,
    setTime: (t) => { videoTime = t; },
    play: () => {},
    pause: () => {},
  };
  const { player, state, ctx } = makePlayer({
    state: { kind: 'video' },
    video: fakeVideo,
  });

  // 视频分支不看播放源/音频时钟：未播放时也直接读视频元素的 currentTime
  assert.strictEqual(player.currentTime(), 1.25);
  videoTime = 2.75;
  assert.strictEqual(player.currentTime(), 2.75); // 递增透传
  ctx.currentTime = 50; // 音频时钟推进不得影响视频分支
  assert.strictEqual(player.currentTime(), 2.75);

  // 切回音频：currentTime 走音频时钟，后续视频时间变化不再参与
  state.kind = 'audio';
  player.playOriginal();
  const base = ctx.currentTime;
  ctx.currentTime = base + 0.4;
  const t = player.currentTime();
  assert.ok(Math.abs(t - 0.4) < 1e-9, `音频分支应读音频时钟，实际 ${t}`);
  videoTime = 9;
  assert.ok(Math.abs(player.currentTime() - 0.4) < 1e-9, '视频时间变化不得影响音频分支');
});

// ---------- 混音缓存 ----------

test('混音缓存：同 key 复用同一 AudioBuffer；parts/crossfade/sr 任一变化重建', () => {
  const { player, state, ctx, settings, counters } = makePlayer({
    state: { sequence: [{ id: 1, startTime: 0, endTime: 5 }] },
  });
  player.playSequence();
  assert.strictEqual(counters.renderMix, 1);
  assert.strictEqual(ctx.buffers.length, 1);
  player.pause();
  player.playSequence(); // 同内容 → 命中缓存
  assert.strictEqual(counters.renderMix, 1);
  assert.strictEqual(ctx.buffers.length, 1);

  player.pause();
  state.sequence = [{ id: 1, startTime: 0, endTime: 4 }]; // parts 变化
  player.playSequence();
  assert.strictEqual(counters.renderMix, 2);
  assert.strictEqual(ctx.buffers.length, 2);

  player.pause();
  settings.crossfadeMs = 50; // 交叉淡化变化
  player.playSequence();
  assert.strictEqual(counters.renderMix, 3);

  player.pause();
  state.sampleRate = 44100; // 采样率变化
  player.playSequence();
  assert.strictEqual(counters.renderMix, 4);
  assert.strictEqual(ctx.buffers[3].sampleRate, 44100);
});

test('混音缓存：切文件 resetCache 后强制重拼', () => {
  const { player, counters } = makePlayer({
    state: { sequence: [{ id: 1, startTime: 0, endTime: 5 }] },
  });
  player.playSequence();
  player.pause();
  player.resetCache();
  player.playSequence();
  assert.strictEqual(counters.renderMix, 2);
});

// ---------- 节拍器 ----------

test('节拍器：连续 tick 的调度时刻单调不减（迟到 3 个间隔不回退）', () => {
  const { player, ctx, intervals } = makePlayer({
    state: {
      grid: { segments: [{ bpm: 120, beatsPerBar: 4, beatUnit: 4, barDur: 2 }] },
    },
  });
  player.configureMetronome({ on: true, seqOn: true });
  player.playOriginal();
  assert.strictEqual(intervals.length, 1); // lookahead 定时器已启动
  const tick = intervals[0];

  tick(); // 正常：0s
  for (let t = 0.05; t <= 1.0; t += 0.05) {
    ctx.currentTime = t;
    tick();
  }
  const beforeLate = ctx.oscStarts.length;
  ctx.currentTime = 1.6; // 迟到 3 个拍间隔（拍点 1.0/1.5 已在过去）
  tick();
  // 迟到后不得回退重播旧拍：已过去的拍点被跳过而不是补发
  for (const t of ctx.oscStarts.slice(beforeLate)) {
    assert.ok(t >= 1.6, `迟到的 tick 排出了过去的拍点：${t}`);
  }
  // 继续正常 tick：调度必须恢复推进
  for (let t = 1.65; t <= 2.2; t += 0.05) {
    ctx.currentTime = t;
    tick();
  }

  assert.ok(ctx.oscStarts.length > beforeLate, `迟到后未恢复调度：${ctx.oscStarts.length}`);
  for (let i = 1; i < ctx.oscStarts.length; i++) {
    assert.ok(
      ctx.oscStarts[i] >= ctx.oscStarts[i - 1],
      `第 ${i} 个拍点回退：${ctx.oscStarts[i - 1]} → ${ctx.oscStarts[i]}`
    );
  }
  // 迟到 3 个间隔后恢复的拍点必须落在当前时刻之后（2.0/2.5…），而不是从 0.5 重来
  assert.ok(ctx.oscStarts[ctx.oscStarts.length - 1] >= 2.0);
});

test('节拍器：关闭时不再排程，播放中开启立即恢复调度', () => {
  const { player, ctx, intervals } = makePlayer({
    state: { grid: { segments: [{ bpm: 120, beatsPerBar: 4, beatUnit: 4, barDur: 2 }] } },
  });
  player.configureMetronome({ on: false });
  player.playOriginal();
  assert.strictEqual(intervals.length, 0); // 未开 → 无调度器

  player.setMetronomeOn(true); // 播放中开启
  assert.strictEqual(intervals.length, 1);
  intervals[0]();
  assert.ok(ctx.oscStarts.length > 0);
});

// ---------- SPEC §7 契约名：currentPlayTime ----------

test('currentPlayTime：契约名存在且与 currentTime 同一引用，audio/mix/video 三种取值一致', () => {
  // audio：原曲播放读音频时钟
  const audio = makePlayer();
  assert.strictEqual(typeof audio.player.currentPlayTime, 'function', 'currentPlayTime 必须存在');
  assert.strictEqual(audio.player.currentPlayTime, audio.player.currentTime, '别名必须是同一函数引用');
  audio.player.playOriginal();
  audio.ctx.currentTime = 0.5;
  assert.strictEqual(audio.player.currentPlayTime(), audio.player.currentTime());

  // mix：拼接播放映射回原曲时间
  const mix = makePlayer({ state: { sequence: [{ id: 1, startTime: 10, endTime: 12 }] } });
  mix.player.playSequence();
  mix.ctx.currentTime = 0.75;
  assert.strictEqual(mix.player.currentPlayTime(), mix.player.currentTime());
  assert.ok(Math.abs(mix.player.currentPlayTime() - 10.75) < 1e-9);

  // video：直接透传 video.time()
  let videoTime = 1.25;
  const video = makePlayer({
    state: { kind: 'video' },
    video: {
      ready: () => true,
      time: () => videoTime,
      ended: () => false,
      setTime: () => {},
      play: () => {},
      pause: () => {},
    },
  });
  video.player.playOriginal();
  videoTime = 2.75;
  assert.strictEqual(video.player.currentPlayTime(), 2.75);
  assert.strictEqual(video.player.currentPlayTime(), video.player.currentTime());
});

// ---------- 自然结束 / 连续 seek / 资源释放 ----------

test('自然结束：onended 触发 stop 与 onEnded(\'seq\') 恰一次，stop 清空 onended 后二次触发静默', () => {
  const ended = [];
  const { player, ctx } = makePlayer({
    state: { sequence: [{ id: 1, startTime: 0, endTime: 5 }] },
    hooks: { onEnded: (kind) => ended.push(kind) },
  });
  player.playSequence();
  const src = ctx.sources[0];
  assert.strictEqual(typeof src.onended, 'function');
  const stale = src.onended;

  src.onended(); // 自然结束（fake source 的 ended 触发器）

  assert.strictEqual(player.isPlaying(), false);
  assert.strictEqual(player.isMixPlaying(), false);
  assert.deepStrictEqual(ended, ['seq'], 'onEnded 必须恰调用一次且参数为 seq');
  assert.strictEqual(src.onended, null, 'stop() 内部必须清空 src.onended');
  assert.doesNotThrow(() => src.onended?.()); // 属性已为 null：二次触发不得抛
  assert.doesNotThrow(() => stale()); // 旧回调即使被重复派发也不得二次触发（mixPlaying 已 false）
  assert.deepStrictEqual(ended, ['seq'], '二次触发不得重复调用 onEnded');
});

test('连续 seek：同序列两次 seekMix 复用缓存、偏移单调、第二次不被旧 ended 误杀', () => {
  const ended = [];
  const { player, ctx, counters } = makePlayer({
    state: { sequence: [{ id: 1, startTime: 0, endTime: 10 }] },
    hooks: { onEnded: (kind) => ended.push(kind) },
  });
  player.playSequence();
  const first = ctx.sources[0];
  const firstBuffer = first.buffer;
  assert.strictEqual(counters.renderMix, 1);

  ctx.currentTime = 1.0;
  player.seekMix(2);
  assert.strictEqual(player.isMixPlaying(), true);
  assert.strictEqual(ctx.sources[1].started.offset, 2, '第一次 seek 的起点');
  assert.strictEqual(ctx.sources[1].buffer, firstBuffer, '同序列必须复用缓存的混音 buffer');
  assert.strictEqual(counters.renderMix, 1, 'seek 不得触发重拼');
  assert.strictEqual(first.onended, null, '被 seek 打断的旧 source 必须摘除 ended');

  ctx.currentTime = 2.5;
  player.seekMix(4);
  assert.strictEqual(player.isMixPlaying(), true);
  assert.strictEqual(ctx.sources[2].started.offset, 4, '第二次 seek 的起点不得沿用第一次断点');
  assert.ok(ctx.sources[2].started.offset > ctx.sources[1].started.offset, '两次 seek 的偏移单调递增');
  assert.strictEqual(ctx.sources[2].buffer, firstBuffer, '第二次 seek 仍复用同一缓存 buffer');
  assert.strictEqual(counters.renderMix, 1, '两次 seek 不得重复拼接');
  // 第一次 seek 的旧 source 已摘除 ended；属性为 null 的二次派发不得误杀当前播放
  assert.strictEqual(ctx.sources[1].onended, null);
  assert.doesNotThrow(() => ctx.sources[1].onended?.());
  assert.strictEqual(player.isMixPlaying(), true);
  assert.deepStrictEqual(ended, [], 'seek 路径不得触发自然结束回调');
});

test('守卫：播放中再次直调 playSequence 只暂停，不重建播放源', () => {
  const ended = [];
  const { player, ctx, counters } = makePlayer({
    state: { sequence: [{ id: 1, startTime: 0, endTime: 5 }] },
    hooks: { onEnded: (kind) => ended.push(kind) },
  });
  assert.strictEqual(player.playSequence().action, 'playing');
  const first = ctx.sources[0];
  assert.strictEqual(ctx.sources.length, 1);
  assert.strictEqual(player.isMixPlaying(), true);

  const again = player.playSequence();
  assert.deepStrictEqual(again, { action: 'paused' }, '混音播放中再调必须只暂停');
  assert.strictEqual(ctx.sources.length, 1, '守卫命中时不得创建新的播放源');
  assert.strictEqual(counters.renderMix, 1, '守卫命中时不得重拼混音');
  assert.strictEqual(player.isMixPlaying(), false);
  assert.strictEqual(player.isPlaying(), false);
  assert.strictEqual(first.onended, null, '暂停必须摘除旧 ended');
  assert.deepStrictEqual(ended, [], '暂停不是自然结束');

  // 缓存未丢：断点续播复用同一 buffer
  assert.strictEqual(player.playSequence().action, 'playing');
  assert.strictEqual(ctx.sources[1].buffer, first.buffer);
  assert.strictEqual(counters.renderMix, 1);
});

test('资源释放：stop() 停止并断开 source、清 playTimer、取消 rAF 与节拍器，之后不再调度', () => {
  const timers = [];
  const cleared = [];
  const rafs = [];
  const canceled = [];
  const intervals = [];
  const clearedIntervals = [];
  const { player, ctx } = makePlayer({
    state: { grid: { segments: [{ bpm: 120, beatsPerBar: 4, beatUnit: 4, barDur: 2 }] } },
    env: {
      setTimeout: (fn) => { timers.push(fn); return 100 + timers.length; },
      clearTimeout: (id) => { cleared.push(id); },
      raf: (cb) => { rafs.push(cb); return 200 + rafs.length; },
      cancelRaf: (id) => { canceled.push(id); },
      setInterval: (fn) => { intervals.push(fn); return 300 + intervals.length; },
      clearInterval: (id) => { clearedIntervals.push(id); },
    },
  });
  player.configureMetronome({ on: true });
  player.playOriginal();
  const src = ctx.sources[0];
  assert.strictEqual(timers.length, 1, '原曲播放必须挂结束定时器');
  assert.ok(rafs.length >= 1, '播放中必须有待执行 tick 帧');
  assert.strictEqual(intervals.length, 1, '播放中必须启动节拍器调度');

  player.stop();

  assert.strictEqual(src.stopCalls.length, 1, 'stop() 必须停止 source');
  assert.strictEqual(src.disconnectCalls, 1, 'stop() 必须断开 source');
  assert.deepStrictEqual(cleared, [101], 'playTimer 必须清除');
  assert.deepStrictEqual(canceled, [201], '待执行 rAF 必须取消');
  assert.deepStrictEqual(clearedIntervals, [301], '节拍器调度器必须清除');

  // 已取消的帧/已清除的调度器即使仍被误触发，也不得继续调度播放或节拍器
  const rafCount = rafs.length;
  const oscCount = ctx.oscStarts.length;
  rafs[0]();
  intervals[0]();
  assert.strictEqual(rafs.length, rafCount, '停止后 tick 不得再排帧');
  assert.strictEqual(ctx.oscStarts.length, oscCount, '停止后 playCtx 不得再排节拍音');
  assert.strictEqual(player.isPlaying(), false);
});

test('timeline: 接缝样本扣减成片总长；增益/接缝变化使缓存 key 失效', () => {
  const layoutMix = (parts, cf) => {
    const spans = [];
    let total = 0;
    for (const p of parts) {
      const len = Math.floor((p.end || 0) - (p.start || 0)) || 0;
      const join = p.joinSamples == null ? cf : p.joinSamples;
      const overlap = Math.max(0, Math.min(join, total, len));
      spans.push({ at: total - overlap, len, overlap });
      total += len - overlap;
    }
    return { totalSamples: total, spans };
  };
  const seqItem = { id: 'a', startTime: 0, endTime: 2 };
  const { player, state } = makePlayer({
    state: { sequence: [seqItem, { id: 'b', startTime: 2, endTime: 4 }], sampleRate: 1000 },
    layoutMix,
    settings: { crossfadeMs: 30 },
  });
  assert.ok(Math.abs(player.getMixDuration() - 3.97) < 1e-9, `接缝未扣：${player.getMixDuration()}`);
  // 显式接缝 0 = 硬切，长度回到 4s
  state.sequence[1].joinMs = 0;
  assert.ok(Math.abs(player.getMixDuration() - 4) < 1e-9, `硬切长度：${player.getMixDuration()}`);
  // 增益不改变布局长度，但进入 parts，缓存 key 必须随之变化
  const before = player.getMixTimeline().key;
  state.sequence[0].gainDb = 3;
  const after = player.getMixTimeline().key;
  assert.notStrictEqual(before, after, '增益必须进入缓存指纹');
});

test('多轨：拼接缓冲保留两个声道，试听区间同样逐声道复制', () => {
  const seqItem = { id: 'a', startTime: 0, endTime: 1 };
  const tracks = [
    { id: 'L', channels: [new Float32Array(1000), new Float32Array(1000)] },
    { id: 'R', channels: [new Float32Array(1000), new Float32Array(1000)] },
  ];
  const fakeRenderChannels = (list) => {
    counters.renderChannels++;
    const n = Math.round(1 * 1000);
    const ch = Math.max(1, list.reduce((m, t) => Math.max(m, t.channels ? t.channels.length : 0), 1));
    const channels = [];
    for (let c = 0; c < ch; c++) {
      const arr = new Float32Array(n);
      arr.fill(c === 0 ? 0.25 : -0.25);
      channels.push(arr);
    }
    return { channels, channelCount: ch };
  };
  const { player, state, ctx, counters } = makePlayer({
    state: { sequence: [seqItem], sampleRate: 1000, tracks },
    getTracks: () => state.tracks,
    renderChannels: fakeRenderChannels,
  });
  const buf = player.getMixBuffer();
  assert.equal(buf.numberOfChannels, 2, '立体声轨输出两声道');
  assert.equal(counters.renderChannels, 1);
  assert.equal(buf.channels[0][0], 0.25);
  assert.equal(buf.channels[1][0], -0.25);
  // 缓存命中：重复取不重渲染
  player.getMixBuffer();
  assert.equal(counters.renderChannels, 1, 'seek 复用混音缓存');
  // 轨道增益变化使缓存失效
  tracks[0].gainDb = -3;
  player.getMixBuffer();
  assert.equal(counters.renderChannels, 2, '增益变化必须重渲染');
  // 接缝试听按声道复制
  const before = ctx.buffers.length;
  const r = player.previewMixRange(0, 500);
  assert.equal(r.action, 'playing');
  const srcBuf = ctx.buffers[before];
  assert.equal(srcBuf.numberOfChannels, 2);
  assert.equal(srcBuf.channels[1].length, 500);
});

test('变速播放、定位与接缝试听使用同一个成片采样布局', () => {
  const E = require('../src/export.js');
  const { player, counters } = makePlayer({
    layoutMix: E.layoutMix,
    renderMix: (_pcm, parts, crossfade) => new Float32Array(E.layoutMix(parts, crossfade).totalSamples),
    state: { sampleRate: 1000, sequence: [
      { id: 1, startTime: 1, endTime: 5, speed: 2 },
      { id: 2, startTime: 6, endTime: 7, speed: 0.5, joinMs: 200 },
    ] },
  });
  assert.equal(player.getMixDuration(), 4);
  assert.equal(player.getMixBuffer().length, 4000);
  assert.equal(player.mixToOriginalTime(1.875), 4.75);
  assert.equal(player.mixToOriginalTime(2), 6);
  assert.equal(player.mixToOriginalTime(2.125), 6.0625);
  assert.equal(player.mixToOriginalTime(4), 7);
  assert.equal(player.seekMix(2.125).action, 'playing');
  assert.equal(player.currentPlayTime(), 6.0625);
  assert.equal(player.currentMixTime(), 2.125);
  assert.deepEqual(player.previewMixRange(1800, 2200), { action: 'playing', start: 1800, end: 2200 });
  assert.equal(counters.renderMix, 1);
});
