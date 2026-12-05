/**
 * test_videoExport.js — 视频导出规格纯函数单元测试（node --test）。
 * 创建时间：2026-08-13
 * 运行：node --test tests/test_videoExport.js
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');

const V = require('../src/videoExport.js');

test('computeVideoScale: 等比缩放（宽/高上限）', () => {
  assert.deepEqual(V.computeVideoScale(3840, 2160, 1920, 1080), { w: 1920, h: 1080 }); // 4K -> 1080P
  assert.deepEqual(V.computeVideoScale(2560, 1440, 1920, 1080), { w: 1920, h: 1080 }); // 2K -> 1080P
});

test('computeVideoScale: 源未超限不放大', () => {
  assert.deepEqual(V.computeVideoScale(1920, 1080, 1920, 1080), { w: 1920, h: 1080 });
  assert.deepEqual(V.computeVideoScale(1280, 720, 1920, 1080), { w: 1280, h: 720 });
  assert.deepEqual(V.computeVideoScale(1919, 1079, 1920, 1080), { w: 1919, h: 1079 });
});

test('computeVideoScale: 降级缩放', () => {
  assert.deepEqual(V.computeVideoScale(1920, 1080, 1280, 720), { w: 1280, h: 720 });
});

test('computeVideoScale: null 上限不缩放', () => {
  assert.deepEqual(V.computeVideoScale(1000, 1000, null, null), { w: 1000, h: 1000 });
  assert.deepEqual(V.computeVideoScale(4000, 3000, null, 1080), { w: 4000, h: 3000 }); // 任一 null 均不缩
});
test('computeVideoScale: 向下取整到偶数（H.264 要求）', () => {
  assert.deepEqual(V.computeVideoScale(1000, 1000, 999, 999), { w: 998, h: 998 });
  assert.deepEqual(V.computeVideoScale(1001, 601, 1000, 600), { w: 998, h: 600 });
});


test('frameKeepInterval: 抽帧间隔', () => {
  assert.equal(V.frameKeepInterval(60, 30), 2);
  assert.equal(V.frameKeepInterval(24, 60), 1); // 目标高于源，不抽
  assert.equal(V.frameKeepInterval(30, 24), 2);
  assert.equal(V.frameKeepInterval(30, null), 1); // 跟随源
  assert.equal(V.frameKeepInterval(30, 30), 1); // 相等不抽
  assert.equal(V.frameKeepInterval(null, 30), 1); // 源帧率未知不抽
});

test('estimateFps: 从样本时长估算帧率', () => {
  assert.equal(V.estimateFps([{ duration: 100 }, { duration: 100 }], 3000), 30);
  assert.equal(V.estimateFps([{ duration: 40 }, { duration: 40 }, { duration: 40 }], 2400), 60);
  assert.equal(V.estimateFps([], 3000), null); // 空样本
  assert.equal(V.estimateFps([{ duration: 100 }], 0), null); // timescale 0
  assert.equal(V.estimateFps([{ duration: 0 }], 3000), null); // 全零时长
  assert.equal(V.estimateFps(null, 3000), null); // 缺失样本
});

test('aacBitrateCap: 22050 Hz 上限 192k，其余采样率不限', () => {
  assert.equal(V.aacBitrateCap(22050), 192000);
  assert.equal(V.aacBitrateCap(44100), null);
  assert.equal(V.aacBitrateCap(48000), null);
  assert.equal(V.aacBitrateCap(8000), null);
});

test('probeAacEncode: 自检成功路径（注入假编码器）', async () => {
  let configured = null;
  let encoded = 0;
  class FakeAudioData {
    constructor(o) { this.o = o; }
    close() {}
  }
  class FakeEncoder {
    configure(cfg) { configured = cfg; }
    encode() { encoded++; }
    flush() { return Promise.resolve(); }
    close() { this.closed = true; }
  }
  await V.probeAacEncode(48000, 128000, FakeEncoder, FakeAudioData);
  assert.equal(configured.codec, 'mp4a.40.2');
  assert.equal(configured.sampleRate, 48000);
  assert.equal(configured.numberOfChannels, 1);
  assert.equal(configured.bitrate, 128000);
  assert.equal(encoded, 1, '应编码 1 帧静音样本');
});

test('probeAacEncode: flush 失败抛出可读错误码', async () => {
  class FakeAudioData {
    close() {}
  }
  class FailFlushEncoder {
    configure() {}
    encode() {}
    flush() { return Promise.reject(new Error('Flushing error.')); }
    close() {}
  }
  await assert.rejects(
    () => V.probeAacEncode(22050, 256000, FailFlushEncoder, FakeAudioData),
    (e) => e.code === 'AAC_ENCODER_UNSUPPORTED' && /AAC/.test(e.message),
    '应抛出带 AAC_ENCODER_UNSUPPORTED 错误码的可读错误'
  );
});

test('padFrameCount: 开头痛静小节的首帧冻结帧数（Majdata 视频补空小节）', () => {
  // 2 秒 @ 25fps → 50 帧；1 秒 @ 25fps → 25 帧
  assert.equal(V.padFrameCount(2e6, 40000), 50);
  assert.equal(V.padFrameCount(1e6, 40000), 25);
  // 零 pad → 0 帧（不触发冻结填充）
  assert.equal(V.padFrameCount(0, 40000), 0);
  // 非整帧时长按最近帧取整（2.5 帧 → 2；3.8 帧 → 4）
  assert.equal(V.padFrameCount(99999, 40000), 2);
  assert.equal(V.padFrameCount(150000, 40000), 4);
  // 极小正时长至少 1 帧
  assert.equal(V.padFrameCount(1, 40000), 1);
});

test('videoTimeline: 段时长扣掉进入接缝，与成片布局一致', () => {
  const sr = 1000;
  const parts = [
    { start: 0, end: 2000 },
    { start: 2000, end: 4000 },
  ];
  const layout = { totalSamples: 3970, spans: [
    { at: 0, len: 2000, overlap: 0 },
    { at: 1970, len: 2000, overlap: 30 },
  ] };
  const w = V.videoTimeline(parts, layout, sr);
  assert.deepEqual(w.map(v => [v.atUs, v.stopUs]), [[0, 1970000], [1970000, 3970000]]);
});

test('重复片段按成片顺序保留全部帧引用，交叉淡化归进入段', () => {
  const w = V.videoTimeline([{ start: 0, end: 2000 }, { start: 0, end: 2000 }],
    { spans: [{ at: 0 }, { at: 1970 }] }, 1000);
  assert.deepEqual(w.map(v => V.framePlacement(v, 500000, 40000)), [500000, 2470000]);
  assert.equal(V.framePlacement(w[0], 1970000, 40000), null);
  assert.equal(V.framePlacement(w[1], 0, 40000), 1970000);
});

test('倒序与非帧边界起点，切点前已显示的帧仍覆盖进入段首', () => {
  const w = V.videoTimeline([{ start: 2010, end: 3010 }, { start: 100, end: 500 }], null, 1000);
  assert.equal(V.framePlacement(w[0], 2000000, 40000), 0);
  assert.equal(V.framePlacement(w[1], 120000, 40000), 1020000);
  assert.equal(V.framePlacement(w[1], 60000, 40000), null);
});

test('videoTimeline: 段数与布局 spans 不一致时拒绝，避免接缝索引错位', () => {
  const layout = { spans: [{ at: 0, len: 2000, overlap: 0 }] };
  assert.throws(
    () => V.videoTimeline([{ start: 0, end: 2000 }, { start: 2000, end: 4000 }], layout, 1000),
    /段数不一致/
  );
});

test('视频以音频可视区间切段、换算源帧位置与裁切边界', () => {
  const parts = [{ start: 1000, end: 5000, speed: 2 }, { start: 6000, end: 7000, speed: 0.5 }];
  const layout = require('../src/export.js').layoutMix(parts, 200);
  const w = V.videoTimeline(parts, layout, 1000);
  assert.deepEqual(w.map(v => [v.startUs, v.endUs, v.atUs, v.stopUs]), [
    [1000000, 5000000, 0, 2000000], [6000000, 7000000, 2000000, 4000000],
  ]);
  assert.equal(V.framePlacement(w[0], 4900000, 40000), 1950000);
  assert.equal(V.framePlacement(w[0], 5000000, 40000), null);
  assert.equal(V.framePlacement(w[1], 5980000, 40000), 2000000);
  assert.equal(V.framePlacement(w[1], 6250000, 40000), 2500000);
  assert.equal(V.framePlacement(w[1], 6990000, 40000), 3980000);
});

test('视频无显式布局时仍按取整后的音频样本比率换算', () => {
  const w = V.videoTimeline([{ start: 0, end: 5, speed: 2 }], null, 1000)[0];
  assert.equal(w.stopUs, 3000);
  assert.equal(w.endUs, 5000);
  assert.equal(V.framePlacement(w, 2500, 1000), 1500);
});
