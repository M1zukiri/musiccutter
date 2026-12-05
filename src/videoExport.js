/**
 * videoExport.js — WebCodecs 视频合成管线（MP4 → MP4）。
 *
 * 流程：mp4box demux 原视频 → VideoDecoder 逐帧解码 →
 *       按选区时间窗筛选帧并重建时间戳 → VideoEncoder 重编码 →
 *       合成音频（AudioEncoder AAC）→ mp4box mux → 输出 MP4。
 * 流式处理：分批解码/编码，避免整段帧驻留内存。
 *
 * 依赖：lib/mp4box.global.js（MP4Box.js 0.5.x，全局 MP4Box）、WebCodecs（Chrome/Edge）。
 */
(function (global, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./export.js'));
  } else {
    global.MC = global.MC || {};
    Object.assign(global.MC, factory(global.MC));
  }
})(typeof self !== 'undefined' ? self : this, function (mix) {
  'use strict';

  const AUDIO_CODEC = 'mp4a.40.2';

  /** 等比缩放尺寸（宽/高上限，仅降不升，向下取整到偶数，H.264 要求）。 */
  function computeVideoScale(srcW, srcH, maxW, maxH) {
    if (maxW == null || maxH == null) return { w: srcW, h: srcH };
    if (srcW <= maxW && srcH <= maxH) return { w: srcW, h: srcH };
    const scale = Math.min(maxW / srcW, maxH / srcH);
    return {
      w: Math.max(2, Math.floor((srcW * scale) / 2) * 2),
      h: Math.max(2, Math.floor((srcH * scale) / 2) * 2),
    };
  }

  /** 抽帧间隔：targetFps 为 null 或不低于源帧率时不抽（返回 1）。 */
  function frameKeepInterval(srcFps, targetFps) {
    if (targetFps == null || !srcFps || targetFps >= srcFps) return 1;
    return Math.ceil(srcFps / targetFps);
  }

  /** 从样本时长估算源帧率（VFR 取平均；退化返回 null，不做抽帧）。 */
  function estimateFps(samples, timescale) {
    if (!samples || !samples.length || !timescale || timescale <= 0) return null;
    let sum = 0;
    for (const smp of samples) sum += smp.duration || 0;
    const avgDur = sum / samples.length;
    return avgDur > 0 ? timescale / avgDur : null;
  }

  // 分辨率缩放用的 canvas（模块级复用，避免每帧创建）
  let scaleCanvas = null;
  let scaleCtx = null;
  function ensureScaleCanvas(w, h) {
    if (!scaleCanvas) {
      scaleCanvas = document.createElement('canvas');
      scaleCtx = scaleCanvas.getContext('2d');
    }
    if (scaleCanvas.width !== w || scaleCanvas.height !== h) {
      scaleCanvas.width = w;
      scaleCanvas.height = h;
    }
    return scaleCtx;
  }

  /** 获取 MP4Box 全局。 */
  function getMP4Box() {
    if (typeof window === 'undefined') return null;
    return window.MP4Box || window.mp4box || null;
  }

  function supportsWebCodecs() {
    return (
      typeof window !== 'undefined' &&
      typeof window.VideoEncoder === 'function' &&
      typeof window.VideoDecoder === 'function' &&
      typeof window.AudioEncoder === 'function' &&
      !!getMP4Box()
    );
  }

  /**
   * 从 avcC box 对象构造 avcC 配置记录字节。
   * 0.5.x 结构：SPS[i] = {length, nalu}。
   */
  function buildAvcCFromBox(avcC) {
    try {
      const spsList = avcC.SPS || [];
      const ppsList = avcC.PPS || [];
      if (!spsList.length || !ppsList.length) return null;
      const sps = spsList[0].nalu || spsList[0];
      const pps = ppsList[0].nalu || ppsList[0];
      if (!sps || !pps) return null;
      const out = new Uint8Array(11 + sps.length + pps.length);
      out[0] = 1;
      out[1] = avcC.AVCProfileIndication != null ? avcC.AVCProfileIndication : sps[1];
      out[2] = avcC.profile_compatibility != null ? avcC.profile_compatibility : sps[2];
      out[3] = avcC.AVCLevelIndication != null ? avcC.AVCLevelIndication : sps[3];
      out[4] = 0xff;
      out[5] = 0xe1;
      out[6] = sps.length >> 8;
      out[7] = sps.length & 0xff;
      out.set(sps, 8);
      out[8 + sps.length] = 1;
      out[9 + sps.length] = pps.length >> 8;
      out[10 + sps.length] = pps.length & 0xff;
      out.set(pps, 11 + sps.length);
      return out;
    } catch (e) {
      return null;
    }
  }

  /** Box 对象 → 原始字节（Uint8Array）。 */
  function boxToBytes(box) {
    if (box && box.data && box.data.buffer) return box.data;
    return null;
  }

  /**
   * demux MP4：返回视频轨信息与全部样本（含解码描述）。
   * @param {ArrayBuffer} buf
   * @returns {Promise<object>}
   */
  function demuxMp4(buf) {
    return new Promise((resolve, reject) => {
      const MP4Box = getMP4Box();
      const file = MP4Box.createFile();
      let videoTrack = null;
      let samples = [];
      let width = 0;
      let height = 0;
      let description = null;
      let timescale = 1;
      let ready = false;

      file.onReady = (info) => {
        const vt = info.videoTracks && info.videoTracks[0];
        if (!vt) {
          reject(new Error('文件中没有视频轨道（仅支持 MP4/MOV）'));
          return;
        }
        videoTrack = vt;
        width = vt.video && vt.video.width;
        height = vt.video && vt.video.height;
        timescale = vt.timescale || 1000;
        const track = file.getTrackById(vt.id);
        if (track) {
          const stsd = track.mdia && track.mdia.minf && track.mdia.minf.stbl && track.mdia.minf.stbl.stsd;
          const entry = stsd && stsd.entries && stsd.entries[0];
          if (entry && entry.avcC) description = buildAvcCFromBox(entry.avcC);
          if (!description && entry && entry.hvcC) description = boxToBytes(entry.hvcC);
          if (!description && entry && entry.vpcC) description = boxToBytes(entry.vpcC);
        }
        file.setExtractionOptions(vt.id, null, { nbSamples: Infinity });
        file.start();
      };

      file.onSamples = (trackId, user, s) => {
        samples = s;
        if (!ready) {
          ready = true;
          resolve({
            id: trackId,
            codec: videoTrack && videoTrack.codec,
            width,
            height,
            timescale,
            samples,
            description,
          });
        }
      };

      buf.fileStart = 0; // mp4box 0.5.x 约定
      file.appendBuffer(buf);
      file.flush();
      setTimeout(() => {
        if (!ready) reject(new Error('无法解析 MP4 样本（文件可能损坏或不受支持）'));
      }, 10000);
    });
  }

  /**
   * AAC 编码器试编码自检：configure 后编码 1 帧 1024 样本静音并 flush。
   * 部分受限环境（如无头浏览器）的 AAC 编码器在 flush 阶段抛 "Flushing error."，
   * 而 isConfigSupported 仍返回 true——该 API 无法提前探测，只能实编码验证。
   * 失败时抛出 Error（code='AAC_ENCODER_UNSUPPORTED'，消息含可读中文）。
   * @param {number} sampleRate
   * @param {number} bitrate
   * @param {Function} [encCtor] 测试注入用（默认取全局 AudioEncoder）
   * @param {Function} [dataCtor] 测试注入用（默认取全局 AudioData）
   * @returns {Promise<void>}
   */
  async function probeAacEncode(sampleRate, bitrate, encCtor, dataCtor) {
    const EncCtor = encCtor || (typeof AudioEncoder !== 'undefined' ? AudioEncoder : null);
    const DataCtor = dataCtor || (typeof AudioData !== 'undefined' ? AudioData : null);
    if (!EncCtor || !DataCtor) return; // 无 WebCodecs：后续 configure 自会失败
    let enc = null;
    try {
      enc = new EncCtor({ output: () => {}, error: () => {} });
      enc.configure({ codec: AUDIO_CODEC, sampleRate, numberOfChannels: 1, bitrate });
      const silent = new Float32Array(1024);
      const data = new DataCtor({
        format: 'f32-planar',
        sampleRate,
        numberOfFrames: silent.length,
        numberOfChannels: 1,
        timestamp: 0,
        data: silent,
      });
      enc.encode(data);
      data.close();
      await enc.flush();
      enc.close();
      enc = null;
    } catch (e) {
      try { if (enc) enc.close(); } catch (_) { /* 忽略关闭错误 */ }
      const err = new Error('当前环境不支持 AAC 音频编码（' + ((e && e.message) || '编码器错误') + '）。可改用 Majdata 导出，或换用 Chrome/Edge 完整环境。');
      err.code = 'AAC_ENCODER_UNSUPPORTED';
      throw err;
    }
  }

  /**
   * AAC-LC 码率上限（按采样率）：22050 Hz 下 Chromium 编码器仅支持 96-192 kbps，
   * 选 256k 会报 "Unsupported bitrate"；其余采样率不限。
   * @param {number} sampleRate
   * @returns {number|null} 上限（bps）；null = 不限
   */
  function aacBitrateCap(sampleRate) {
    if (sampleRate === 22050) return 192000;
    return null;
  }

  /**
   * Majdata 补空小节：开头痛静期间的首帧冻结帧数。
   * 按输出帧间隔取整（最近帧），正时长至少 1 帧；pad≤0 或帧间隔非法返回 0（不填充）。
   * @param {number} padUs 开头痛静时长（微秒）
   * @param {number} frameStepUs 输出帧时间戳间隔（微秒）
   * @returns {number} 需编码的冻结帧数
   */
  function padFrameCount(padUs, frameStepUs) {
    if (!(padUs > 0) || !(frameStepUs > 0)) return 0;
    return Math.max(1, Math.round(padUs / frameStepUs));
  }

  /** 视频取各段的成片可视区间；旧布局没有可视坐标时按旧重叠规则。 */
  function videoTimeline(parts, layout, sampleRate) {
    const spans = layout && Array.isArray(layout.spans) ? layout.spans : null;
    if (spans && spans.length !== (parts || []).length) {
      throw new Error('视频时间轴与音频布局段数不一致');
    }
    const toUs = (n) => Math.round(n / sampleRate * 1e6);
    let cursor = 0;
    return (parts || []).map((p, i) => {
      const span = spans && spans[i];
      const outputLength = span?.visLen ?? mix.partOutputLength(p);
      const ratio = mix.partSourceRatio(p, outputLength);
      const at = span?.visAt ?? span?.at ?? cursor;
      cursor = at + outputLength;
      const stop = span?.visAt == null && spans?.[i + 1] ? spans[i + 1].at : cursor;
      const startUs = toUs(p.start), atUs = toUs(at), stopUs = toUs(stop);
      const endUs = ratio === 1 ? startUs + stopUs - atUs : toUs(p.start + (stop - at) * ratio);
      return { startUs, endUs, atUs, stopUs, ratio, silent: !!p.silent };
    });
  }

  // 帧覆盖切点时从切点开始显示；用源时钟判定覆盖，再换算成片时间戳。
  function framePlacement(w, startUs, durationUs) {
    if (w.silent || startUs >= w.endUs || startUs + durationUs <= w.startUs) return null;
    const t = w.atUs + Math.round((startUs - w.startUs) / w.ratio);
    return t < w.stopUs ? Math.max(t, w.atUs) : null;
  }

  /**
   * 主入口：视频合成导出。
   * @param {object} opts
   * @param {File} opts.file 原视频文件
   * @param {Array} opts.parts 序列渲染 parts（样本索引）
   * @param {Float32Array|Float32Array[]} opts.mix 合成音频（逐声道 PCM；单声道数组亦可）
   * @param {number} opts.mixSampleRate
   * @param {string} opts.fileName 输出文件名（不含扩展名）
   * @param {number} [opts.padStartSec=0] 开头痛静时长（秒）：视频时间轴后移并在开头冻结首帧（Majdata 补空小节）
   * @param {(p:number)=>void} [opts.onProgress]
   */
  async function exportVideo(opts) {
    if (!supportsWebCodecs()) throw new Error('当前浏览器不支持 WebCodecs 视频合成');
    const { parts, mix, mixSampleRate, fileName, videoBitrate = 6_000_000, framerate = null, maxWidth = null, maxHeight = null, audioBitrate = 128000, mute = false, padStartSec = 0 } = opts;
    const padUs = Math.max(0, Math.round(padStartSec * 1e6));
    const buf = await opts.file.arrayBuffer();

    const progress = (p) => {
      if (opts.onProgress) opts.onProgress(Math.min(0.99, p));
    };
    const done = () => {
      if (opts.onProgress) opts.onProgress(1);
    };

    progress(0.02);
    const src = await demuxMp4(buf);
    if (!src.samples.length) throw new Error('视频轨道为空');
    if (!src.description) throw new Error('无法获取视频解码描述（avcC），不支持该编码');

    const windows = videoTimeline(parts, opts.layout, mixSampleRate);
    // 分辨率缩放目标与抽帧间隔（muxer 与编码器共用）
    const scale = computeVideoScale(src.width, src.height, maxWidth, maxHeight);
    const scaled = scale.w !== src.width || scale.h !== src.height;
    const srcFps = estimateFps(src.samples, src.timescale);
    const sourceFrameUs = Math.max(1, Math.round(1e6 / srcFps));

    // 3. mp4-muxer 输出容器
    const mixChannels = Array.isArray(mix) ? mix : [mix];
    const channelCount = Math.max(1, Math.min(2, mixChannels.length));
    const Mp4Muxer = window.Mp4Muxer;
    const muxer = new Mp4Muxer.Muxer({
      target: new Mp4Muxer.ArrayBufferTarget(),
      video: { codec: 'avc', width: scale.w, height: scale.h },
      audio: mute ? undefined : { codec: 'aac', numberOfChannels: channelCount, sampleRate: mixSampleRate },
      fastStart: 'in-memory',
      firstTimestampBehavior: 'offset',
    });

    const audioChunks = [];
    if (mixChannels[0] && mixChannels[0].length && !mute) {
      // 试编码自检：受限环境的 AAC 编码器 flush 会失败且无法用 API 预探测，
      // 实编码 1 帧静音验证，失败立即抛出可读错误（不浪费整段编码时间）
      await probeAacEncode(mixSampleRate, audioBitrate);
      const audioEncoder = new AudioEncoder({
        output: (chunk) => audioChunks.push(chunk),
        error: (e) => {
          throw new Error('音频编码失败：' + e.message);
        },
      });
      audioEncoder.configure({
        codec: AUDIO_CODEC,
        sampleRate: mixSampleRate,
        numberOfChannels: channelCount,
        bitrate: audioBitrate,
      });
      const frameDur = Math.round(mixSampleRate / 44);
      for (let i = 0; i < mixChannels[0].length; i += frameDur) {
        const n = Math.min(frameDur, mixChannels[0].length - i);
        // f32-planar 期望逐声道平面依次排列
        const planar = channelCount === 1
          ? mixChannels[0].subarray(i, i + n)
          : new Float32Array(n * channelCount);
        if (channelCount === 2) {
          planar.set(mixChannels[0].subarray(i, i + n), 0);
          planar.set(mixChannels[1].subarray(i, i + n), n);
        }
        const f = new AudioData({
          format: 'f32-planar',
          sampleRate: mixSampleRate,
          numberOfFrames: n,
          numberOfChannels: channelCount,
          timestamp: Math.round((i / mixSampleRate) * 1e6),
          data: planar,
        });
        audioEncoder.encode(f);
        f.close();
      }
      await audioEncoder.flush();
    }

    const encodedVideo = [];
    let encError = null;
    let encDecoderConfig = null; // 编码器输出的 avcC 配置（重编码后与源不同）
    const encVideo = new VideoEncoder({
      output: (chunk, meta) => {
        encodedVideo.push(chunk);
        // meta.decoderConfig 是编码器实际使用的解码描述（SPS/PPS）——
        // mux 必须用它而非源视频的 avcC，否则播放器初始化解码器失败（绿屏/花屏）
        if (meta && meta.decoderConfig) encDecoderConfig = meta.decoderConfig;
      },
      error: (e) => {
        encError = new Error('视频编码失败：' + e.message);
      },
    });
    encVideo.configure({
      codec: src.codec,
      width: scale.w,
      height: scale.h,
      bitrate: videoBitrate,
      framerate: framerate || undefined,
      avc: { format: 'avc' },
    });

    // 成片顺序决定提交顺序；每次只解码与当前窗口相交的关键帧组。
    const groups = [];
    for (const [i, smp] of src.samples.entries()) {
      if (!groups.length || smp.is_sync) groups.push({ from: i, to: i, lo: Infinity, hi: -Infinity });
      const g = groups[groups.length - 1];
      g.to = i + 1;
      g.lo = Math.min(g.lo, Math.round(smp.cts / src.timescale * 1e6));
      g.hi = Math.max(g.hi, Math.round((smp.cts + smp.duration) / src.timescale * 1e6));
    }
    let pending = null;
    function finishFrame(until) {
      if (!pending) return;
      try {
        if (until > pending.timestamp) {
          const f = new VideoFrame(pending, { timestamp: pending.timestamp, duration: until - pending.timestamp });
          try { encVideo.encode(f); } finally { f.close(); }
        }
      } finally { pending.close(); pending = null; }
    }
    function put(image, t) {
      finishFrame(t);
      pending = new VideoFrame(image, { timestamp: t });
    }
    let active, count, keepInterval;
    const decoder = new VideoDecoder({
      output(frame) {
        try {
          const t = framePlacement(active, frame.timestamp, frame.duration || sourceFrameUs);
          if (t == null || count++ % keepInterval !== 0) return;
          let image = frame;
          if (scaled) {
            ensureScaleCanvas(scale.w, scale.h).drawImage(frame, 0, 0, scale.w, scale.h);
            image = scaleCanvas;
          }
          if (!pending && padUs + t > 0) put(image, 0);
          put(image, padUs + t);
        } catch (e) { encError = e; } finally { frame.close(); }
      },
      error(e) { encError = new Error('视频解码失败：' + e.message); },
    });
    try {
      decoder.configure({ codec: src.codec, codedWidth: src.width, codedHeight: src.height, description: src.description });
      for (let j = 0; j < windows.length; j++) {
        active = windows[j]; count = 0;
        keepInterval = frameKeepInterval(srcFps * active.ratio, framerate);
        if (active.stopUs <= active.atUs) continue;
        if (!pending && active.silent) {
          const ctx = ensureScaleCanvas(scale.w, scale.h);
          ctx.fillStyle = 'black'; ctx.fillRect(0, 0, scale.w, scale.h);
          put(scaleCanvas, 0);
        }
        if (!active.silent) {
          for (const g of groups) {
            if (g.hi <= active.startUs || g.lo >= active.endUs) continue;
            for (let i = g.from; i < g.to; i++) {
              const smp = src.samples[i];
              decoder.decode(new EncodedVideoChunk({ type: smp.is_sync ? 'key' : 'delta',
                timestamp: Math.round(smp.cts / src.timescale * 1e6), duration: Math.round(smp.duration / src.timescale * 1e6), data: smp.data }));
            }
            await decoder.flush();
            await encVideo.flush();
            if (encError) throw encError;
          }
        }
        progress(0.05 + 0.75 * (j + 1) / windows.length);
      }
      finishFrame(padUs + (windows.length ? windows[windows.length - 1].stopUs : 0));
      await encVideo.flush();
      if (encError) throw encError;
    } finally {
      if (pending) pending.close();
      if (decoder.state !== 'closed') decoder.close();
      if (encVideo.state !== 'closed') encVideo.close();
    }

    // 6. mux 样本：decoderConfig 必须用编码器输出的描述（encDecoderConfig），
    // 而非源视频的 avcC——重编码后的 SPS/PPS 与源不同，混用会导致花屏
    for (const c of encodedVideo) {
      muxer.addVideoChunk(c, {
        timestamp: c.timestamp,
        duration: c.duration,
        type: c.type,
        decoderConfig: encDecoderConfig || { codec: src.codec, codedWidth: src.width, codedHeight: src.height, description: src.description },
      });
    }
    for (const c of audioChunks) {
      muxer.addAudioChunk(c, {
        timestamp: c.timestamp,
        duration: c.duration,
        type: c.type,
        decoderConfig: { codec: AUDIO_CODEC, sampleRate: mixSampleRate, numberOfChannels: 1 },
      });
    }
    muxer.finalize();

    progress(0.97);
    const out = muxer.target.buffer;
    const blob = new Blob([out], { type: 'video/mp4' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName + '.mp4';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    done();
  }

  return { exportVideo, supportsWebCodecs, demuxMp4, computeVideoScale, frameKeepInterval, estimateFps, probeAacEncode, aacBitrateCap, padFrameCount, videoTimeline, framePlacement };
});
