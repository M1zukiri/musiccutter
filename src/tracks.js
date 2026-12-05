/**
 * tracks.js — 多轨模型与混音（纯函数，Node 可测）。
 *
 * 一条轨道 = 一组按源采样率保留的声道数组（单声道或立体声）+ 轨道级增益/静音/独听。
 * 所有轨道共享同一份片段序列与接缝布局；片段增益/EQ/淡化在每条轨道的每个声道上
 * 各算一次，轨道增益在渲染后施加，因此逐通道结果与预览、导出完全同源。
 */
(function (global, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    global.MC = global.MC || {};
    const api = factory();
    Object.assign(global.MC, api);
    global.MC.tracks = api;
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MAX_CHANNELS = 2; // 仅支持单声道与立体声：更多声道必须显式拒绝，不做静默降混
  const GAIN_DB_MIN = -60;
  const GAIN_DB_MAX = 24;

  function clampGainDb(v) {
    const n = Number(v);
    if (!isFinite(n)) return 0;
    return Math.min(GAIN_DB_MAX, Math.max(GAIN_DB_MIN, n));
  }

  function dbToLinear(db) {
    return db === 0 ? 1 : Math.pow(10, db / 20);
  }

  /**
   * 规范化一条轨道：补齐缺省字段、夹取增益、校验声道数据。
   * 旧工程没有轨道字段时由调用方构造单轨道，这里只保证形状稳定。
   */
  function normalizeTrack(track) {
    if (!track || typeof track !== 'object') throw new Error('轨道数据缺失');
    const channels = Array.isArray(track.channels) ? track.channels : [];
    if (!channels.length) throw new Error('轨道缺少声道数据');
    if (channels.length > MAX_CHANNELS) {
      throw new Error('轨道含 ' + channels.length + ' 个声道（仅支持单声道/立体声，未做降混）');
    }
    for (const ch of channels) {
      if (!ch || typeof ch.length !== 'number') throw new Error('轨道声道数据无效');
    }
    return {
      id: track.id != null ? String(track.id) : 'track',
      name: track.name != null ? String(track.name) : '音轨',
      kind: track.kind === 'stem' ? 'stem' : 'primary',
      channels: channels,
      sampleRate: Number(track.sampleRate) || 0,
      duration: Number(track.duration) || 0,
      gainDb: clampGainDb(track.gainDb),
      muted: !!track.muted,
      solo: !!track.solo,
    };
  }

  /** 输出通道数：所有轨道声道的最大值；空轨道回落单声道（旧单轨语义）。 */
  function channelCount(tracks) {
    let n = 1;
    for (const t of tracks || []) {
      const c = t && Array.isArray(t.channels) ? t.channels.length : 0;
      if (c > n) n = c;
      if (n > MAX_CHANNELS) return MAX_CHANNELS;
    }
    return n;
  }

  /**
   * 每条轨道的线性增益。静音恒 0；存在任意独听时，非独听轨道 0。
   * @returns {number[]} 与 tracks 等长
   */
  function mixGains(tracks) {
    const list = tracks || [];
    const anySolo = list.some((t) => t && t.solo);
    return list.map((t) => {
      if (!t || t.muted) return 0;
      if (anySolo && !t.solo) return 0;
      return dbToLinear(clampGainDb(t.gainDb));
    });
  }

  /**
   * 校验分轨与主文件是否已对齐、格式是否支持。
   *
   * 对齐按解码后的实际帧数判定，不信任容器里的浮点时长（差 1 帧也拒绝），
   * 并检查分轨自身各声道等长。返回 {ok, code, message}；code ∈
   * channels|sampleRate|length|noData。不通过时调用方必须把 message 展示给
   * 用户，禁止静默降混/重采样/尾部补零。
   */
  function validateStemAlignment(stem, primary) {
    const fail = (code, message, detail) => Object.assign({ ok: false, code: code, message: message }, detail || {});
    const channels = stem && Array.isArray(stem.channels) ? stem.channels : [];
    if (!channels.length) return fail('noData', '分轨没有可用的声道数据');
    if (channels.length > MAX_CHANNELS) {
      return fail('channels', '分轨含 ' + channels.length + ' 个声道（仅支持单声道/立体声，未做降混）', {
        stemChannels: channels.length,
      });
    }
    for (const ch of channels) {
      if (!ch || !(ch.length > 0)) return fail('noData', '分轨没有可用的声道数据');
    }
    if (!primary) return fail('noData', '请先打开主文件');
    const sr = Number(stem.sampleRate);
    if (!(sr > 0) || sr !== Number(primary.sampleRate)) {
      return fail('sampleRate', '分轨采样率 ' + sr + ' Hz 与主文件 ' + primary.sampleRate + ' Hz 不一致', {
        sampleRate: sr,
        primarySampleRate: Number(primary.sampleRate),
      });
    }
    const lens = channels.map((ch) => ch.length);
    if (lens.some((n) => n !== lens[0])) {
      const names = lens.length === 2 ? ['左', '右'] : ['声 1'];
      return fail(
        'length',
        '分轨各声道帧数不一致（' + names.map((n, i) => n + ' ' + lens[i] + ' 帧').join(' / ') + '）',
        { frames: lens, channelLens: lens }
      );
    }
    const primaryChannels =
      primary.channels && primary.channels.length ? primary.channels : null;
    const primaryFrames = primaryChannels ? primaryChannels[0].length : Number(primary.frames);
    if (!(primaryFrames > 0)) return fail('noData', '主文件没有可用的帧数据');
    const frames = lens[0];
    if (frames !== primaryFrames) {
      const diff = frames - primaryFrames;
      return fail(
        'length',
        '分轨 ' + frames + ' 帧与主文件 ' + primaryFrames + ' 帧不一致（差 ' +
          (diff > 0 ? '+' : '') + diff + ' 帧）',
        { frames: frames, primaryFrames: primaryFrames, diff: diff }
      );
    }
    return { ok: true, code: null, message: '', frames: frames, primaryFrames: primaryFrames };
  }

  function addScaled(dst, src, gain) {
    if (gain === 1) {
      for (let i = 0; i < dst.length; i++) dst[i] += src[i];
    } else {
      for (let i = 0; i < dst.length; i++) dst[i] += src[i] * gain;
    }
  }

  /**
   * 按共享片段布局渲染多轨多声道混音。
   *
   * 单轨单声道路径与旧 renderMix 结果逐样本一致（输出先置零、增益为 1 时直接累加），
   * 因此旧工程导出保持原有音频结果。分轨声道按声道号写入同名输出通道；单声道轨
   * 写入全部输出通道（居中），立体声轨左/右各进对应通道。
   *
   * @param {Array} tracks 轨道数组（normalizeTrack 之后的形状亦可）
   * @param {Array} parts 共享片段（样本索引，结束排他）
   * @param {number} crossfadeSamples 全局默认接缝长度（样本）
   * @param {number} sampleRate 源采样率
   * @param {{renderMix:Function, layoutMix:Function}} impl 注入的纯函数实现
   * @returns {{channels:Float32Array[], channelCount:number, totalSamples:number,
   *            layout:object, gains:number[]}}
   */
  function renderChannels(tracks, parts, crossfadeSamples, sampleRate, impl) {
    const renderMix = impl && impl.renderMix;
    const layoutMix = impl && impl.layoutMix;
    const renderMixChannels = impl && impl.renderMixChannels;
    if (typeof renderMix !== 'function' || typeof layoutMix !== 'function') {
      throw new Error('多轨渲染缺少 renderMix/layoutMix');
    }
    const list = tracks || [];
    const layout = layoutMix(parts, crossfadeSamples);
    const chCount = channelCount(list);
    const channels = [];
    for (let c = 0; c < chCount; c++) channels.push(new Float32Array(layout.totalSamples));
    const gains = mixGains(list);
    if (!layout.totalSamples) return { channels: channels, channelCount: chCount, totalSamples: 0, layout: layout, gains: gains };

    for (let t = 0; t < list.length; t++) {
      const track = list[t];
      const g = gains[t];
      if (!(g > 0) || !track || !track.channels || !track.channels.length) continue;
      const renderedChannels = track.channels.length > 1 && typeof renderMixChannels === 'function'
        ? renderMixChannels(track.channels, parts, crossfadeSamples, sampleRate)
        : track.channels.map(ch => renderMix(ch, parts, crossfadeSamples, sampleRate));
      for (let sc = 0; sc < track.channels.length; sc++) {
        const rendered = renderedChannels[sc];
        const targets = track.channels.length === 1 ? channels : [channels[Math.min(sc, chCount - 1)]];
        for (const target of targets) addScaled(target, rendered, g);
      }
    }
    return { channels: channels, channelCount: chCount, totalSamples: layout.totalSamples, layout: layout, gains: gains };
  }

  return {
    MAX_CHANNELS,
    GAIN_DB_MIN,
    GAIN_DB_MAX,
    clampGainDb,
    dbToLinear,
    normalizeTrack,
    channelCount,
    mixGains,
    validateStemAlignment,
    renderChannels,
  };
});
