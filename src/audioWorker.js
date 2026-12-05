/**
 * audioWorker.js — 音频导出管线（阶段 3b）。
 *
 * 同一份 runExport 三处复用：Worker（打包内嵌/开发脚本）、主线程同步回退（页面直接调用）。
 * 输入 payload 由调用方在提交时构造完整参数副本；pcm 只做结构化克隆，绝不 transfer。
 * 音频 Worker 入口（阶段 3b）。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    const analysis = require('./analysis.js');
    const exp = require('./export.js');
    const clipDsp = require('./clipDsp.js');
    const loudness = require('./loudness.js');
    const metadata = require('./metadata.js');
    const zip = require('./zip.js');
    const tracks = require('./tracks.js');
    module.exports = factory(Object.assign({}, analysis, exp, clipDsp, loudness, metadata, zip, tracks));
  } else {
    root.MC = root.MC || {};
    root.MC.audioWorker = factory(root.MC);
  }
})(typeof self !== 'undefined' ? self : this, function (MC) {
  'use strict';

  const MODES = ['single', 'split', 'maj', 'video'];

  function fail(message) {
    throw new Error(message);
  }

  /** 开发期 Worker：按依赖顺序 importScripts；打包产物已内嵌全部模块。 */
  function ensureDeps() {
    if (typeof MC.renderMix === 'function' && typeof MC.resample === 'function'
      && typeof MC.normalizeToLufs === 'function' && typeof MC.attachToWav === 'function'
      && typeof MC.createZip === 'function' && typeof MC.processClip === 'function'
      && typeof MC.renderChannels === 'function') {
      return;
    }
    if (typeof importScripts !== 'function') fail('导出依赖未加载');
    importScripts('musicTime.js', 'analysis.js', '../lib/signalsmithStretch.js', 'clipDsp.js', 'fadeCurve.js', 'export.js', 'loudness.js', 'metadata.js', 'zip.js', 'tracks.js');
    if (typeof lamejs === 'undefined') {
      // lame.min.js 只认 window：仅在本作用域临时把 window 指向全局对象，取到 lamejs 后立即撤销
      const had = Object.prototype.hasOwnProperty.call(self, 'window');
      const prev = self.window;
      self.window = self;
      try {
        importScripts('../lib/lame.min.js');
      } finally {
        if (had) self.window = prev; else delete self.window;
      }
    }
  }

  function ensureLame(format) {
    if (format !== 'mp3') return;
    if (typeof lamejs !== 'undefined') return;
    if (typeof module === 'object' && module.exports) return; // Node：export.js 的 getLame 走 require
    fail('MP3 编码器不可用');
  }

  /** 轨道列表：新载荷带 tracks；旧载荷只有单声道 pcm，回落为一条主轨。 */
  function trackList(payload) {
    if (Array.isArray(payload.tracks) && payload.tracks.length) return payload.tracks;
    if (payload.pcm) return [{ id: 'primary', channels: [payload.pcm], gainDb: 0 }];
    return [];
  }

  /** 共享片段布局渲染为逐声道数组（轨道增益/静音/独听由 renderChannels 施加）。 */
  function renderChannelsOf(payload, parts, crossfadeSamples) {
    const list = trackList(payload);
    const impl = { renderMix: MC.renderMix2 || MC.renderMix, renderMixChannels: MC.renderMixChannels, layoutMix: MC.layoutMix };
    if (typeof MC.renderChannels !== 'function') return [impl.renderMix(list[0].channels[0], parts, crossfadeSamples, payload.sampleRate)];
    return MC.renderChannels(list, parts, crossfadeSamples, payload.sampleRate, impl).channels;
  }

  function downmix(channels) {
    if (channels.length === 1) return channels[0];
    const n = channels[0].length;
    const out = new Float32Array(n);
    for (const ch of channels) for (let i = 0; i < n; i++) out[i] += ch[i] / channels.length;
    return out;
  }

  function scaleClamp(samples, gain) {
    const out = new Float32Array(samples.length);
    for (let i = 0; i < samples.length; i++) out[i] = Math.max(-1, Math.min(1, samples[i] * gain));
    return out;
  }

  function applyGainStage(channels, sr, opts) {
    let out = channels;
    if (opts.lufsTarget) {
      // 响度按单声道下混测量，同一增益施加到所有声道（保持立体声像）
      const r = MC.normalizeToLufs(downmix(out), sr, opts.lufsTarget);
      if (r.gainDb) {
        const gain = Math.pow(10, r.gainDb / 20);
        out = out.map((ch) => scaleClamp(ch, gain));
      }
    } else if (opts.normalize) {
      let peak = 0;
      for (const ch of out) for (let i = 0; i < ch.length; i++) peak = Math.max(peak, Math.abs(ch[i]));
      if (peak > 0) {
        const gain = Math.pow(10, (opts.peakDb == null ? -1 : opts.peakDb) / 20) / peak;
        out = out.map((ch) => scaleClamp(ch, gain));
      }
    }
    if (opts.fadeInMs > 0 || opts.fadeOutMs > 0) {
      out = out.map((ch) => MC.applyEdgeFades(ch, sr, opts.fadeInMs, opts.fadeOutMs));
    }
    return out;
  }

  function encode(channels, sr, opts) {
    if (opts.format === 'wav') return MC.attachToWav(MC.encodeWav(channels, sr, opts.bitDepth), opts.meta || {});
    return MC.attachToMp3(MC.encodeMp3(channels, sr, opts.mp3Bitrate), opts.meta || {});
  }

  function outputRate(sourceRate, opts) {
    return opts.sampleRate === 'src' ? sourceRate : parseInt(opts.sampleRate, 10);
  }

  function renderSingle(payload) {
    const opts = payload.opts || {};
    const exp = MC;
    let mix = renderChannelsOf(payload, payload.parts, payload.crossfadeSamples);
    const sr = outputRate(payload.sampleRate, opts);
    if (sr !== payload.sampleRate) mix = mix.map((ch) => MC.resample(ch, payload.sampleRate, sr));
    mix = applyGainStage(mix, sr, opts);
    return { buffer: encode(mix, sr, opts), sampleRate: sr, format: opts.format, channelCount: mix.length };
  }

  function renderSplit(payload) {
    const opts = payload.opts || {};
    const sr = outputRate(payload.sampleRate, opts);
    const files = [];
    for (let i = 0; i < payload.items.length; i++) {
      const parts = payload.items[i];
      let seg = renderChannelsOf(payload, parts, 0); // 单段无需交叉淡化
      if (sr !== payload.sampleRate) seg = seg.map((ch) => MC.resample(ch, payload.sampleRate, sr));
      seg = applyGainStage(seg, sr, opts);
      const num = String(i + 1).padStart(2, '0');
      files.push({ name: opts.baseName + '_' + num + (opts.format === 'wav' ? '.wav' : '.mp3'), data: new Uint8Array(encode(seg, sr, opts)) });
    }
    return { zip: MC.createZip(files), count: files.length, baseName: opts.baseName };
  }

  function renderMaj(payload) {
    const opts = payload.opts || {};
    const mix = renderChannelsOf(payload, payload.parts, payload.crossfadeSamples);
    const padded = payload.padDur > 0 ? mix.map((ch) => MC.padSilenceStart(ch, payload.padDur, payload.sampleRate)) : mix;
    let tMix = padded.map((ch) => MC.resample(ch, payload.sampleRate, 44100));
    tMix = applyGainStage(tMix, 44100, opts);
    const out = { buffer: encode(tMix, 44100, opts), fileName: 'track.mp3', channelCount: tMix.length };
    if (payload.wantMix) out.mix = mix;
    return out;
  }

  function renderVideo(payload) {
    const opts = payload.opts || {};
    const mix = renderChannelsOf(payload, payload.parts, payload.crossfadeSamples);
    const faded = (opts.fadeInMs > 0 || opts.fadeOutMs > 0)
      ? mix.map((ch) => MC.applyEdgeFades(ch, payload.sampleRate, opts.fadeInMs, opts.fadeOutMs))
      : mix;
    return { mix: faded, channelCount: faded.length };
  }

  /** 导出纯管线：同步、无 DOM、无外部状态；返回可结构化克隆/可 transfer 的值。 */
  function runExport(payload) {
    if (!payload || typeof payload !== 'object') fail('导出任务缺少参数');
    if (MODES.indexOf(payload.mode) < 0) fail('未知导出模式：' + payload.mode);
    if (payload.mode !== 'video' && !(payload.pcm && typeof payload.pcm.length === 'number')
      && !(Array.isArray(payload.tracks) && payload.tracks.length)) {
      fail('导出任务缺少 PCM');
    }
    ensureDeps();
    ensureLame((payload.opts || {}).format);
    if (payload.mode === 'single') return renderSingle(payload);
    if (payload.mode === 'split') return renderSplit(payload);
    if (payload.mode === 'maj') return renderMaj(payload);
    return renderVideo(payload);
  }

  function transfersOf(value) {
    const list = [];
    const push = (v) => {
      if (!v) return;
      if (v instanceof ArrayBuffer) { if (list.indexOf(v) < 0) list.push(v); return; }
      if (v.buffer instanceof ArrayBuffer && list.indexOf(v.buffer) < 0) list.push(v.buffer);
    };
    push(value && value.buffer);
    push(value && value.zip);
    if (Array.isArray(value && value.mix)) (value.mix || []).forEach(push);
    else push(value && value.mix);
    return list;
  }

  /** Worker 侧安装：ready → run/done/error；未知任务类型走错误回复，不崩溃。 */
  function install(scope) {
    scope.onmessage = function (e) {
      const req = e && e.data;
      if (!req || req.type !== 'run') return;
      let value;
      try {
        if (req.kind !== 'export') fail('未知导出任务类型：' + req.kind);
        value = runExport(req.payload);
      } catch (err) {
        scope.postMessage({ type: 'error', id: req.id, error: { message: String(err.message || err), name: err.name || null } });
        return;
      }
      scope.postMessage({ type: 'done', id: req.id, value }, transfersOf(value));
    };
    scope.postMessage({ type: 'ready' });
  }

  if (typeof importScripts === 'function') install(self);

  return { runExport, install, MODES };
});
