/**
 * test_tracks.js — 多轨模型、声道保留与 gain/mute/solo 混音（PR06，node --test）。
 *
 * 纯函数层证据：解码汇总保留左右声道、>2 声道显式拒绝、分轨采样率/时长不匹配
 * 拒绝、双轨反相信号相消、独听/静音/增益逐通道结果正确，以及单轨单声道与旧
 * renderMix 逐样本一致。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const T = require('../src/tracks.js');
const E = require('../src/export.js');
const A = require('../src/audio.js');

const mono = (arr) => new Float32Array(arr);

function track(channels, extra) {
  return Object.assign(
    {
      id: 't',
      name: '轨',
      channels: channels,
      sampleRate: 22050,
      duration: channels[0].length / 22050,
      gainDb: 0,
      muted: false,
      solo: false,
    },
    extra || {}
  );
}

test('planarChunksToChannels: 左右声道分别保留，不做等权混合', () => {
  // planar：L=[1,2,3]，R=[-1,-2,-3]
  const chunks = [{ channels: 2, data: mono([1, 2, 3, -1, -2, -3]) }];
  const out = A.planarChunksToChannels(chunks);
  assert.deepEqual(Array.from(out[0]), [1, 2, 3]);
  assert.deepEqual(Array.from(out[1]), [-1, -2, -3]);
  // 多块按帧顺序拼接
  const two = A.planarChunksToChannels([
    { channels: 2, data: mono([1, 2, -1, -2]) },
    { channels: 2, data: mono([3, 4, -3, -4]) },
  ]);
  assert.deepEqual(Array.from(two[0]), [1, 2, 3, 4]);
  assert.deepEqual(Array.from(two[1]), [-1, -2, -3, -4]);
});

test('planarChunksToChannels: >2 声道显式报错，不静默降混', () => {
  assert.throws(
    () => A.planarChunksToChannels([{ channels: 6, data: new Float32Array(12) }]),
    (e) => e.code === 'unsupportedChannels' && /6 个声道/.test(e.message)
  );
});

test('channelsOf: 保留各声道引用并拒绝 >2 声道', () => {
  const fake = {
    numberOfChannels: 2,
    getChannelData: (c) => mono(c === 0 ? [0.25] : [-0.25]),
  };
  const ch = A.channelsOf(fake);
  assert.equal(ch.length, 2);
  assert.equal(ch[0][0], 0.25);
  assert.equal(ch[1][0], -0.25);
  assert.throws(
    () => A.channelsOf({ numberOfChannels: 6, getChannelData: () => mono([0]) }),
    (e) => e.code === 'unsupportedChannels'
  );
});

test('normalizeTrack: 缺省字段、增益夹取、超声道拒绝', () => {
  const t = T.normalizeTrack(track([mono([1])], { gainDb: 99, muted: 1, solo: 0 }));
  assert.equal(t.kind, 'primary');
  assert.equal(t.gainDb, T.GAIN_DB_MAX);
  assert.equal(t.muted, true);
  assert.equal(t.solo, false);
  assert.equal(T.normalizeTrack(track([mono([1])], { gainDb: -999 })).gainDb, T.GAIN_DB_MIN);
  assert.equal(T.normalizeTrack(track([mono([1])], { gainDb: 'x' })).gainDb, 0);
  assert.throws(() => T.normalizeTrack(track([mono([1]), mono([1]), mono([1])])), /3 个声道/);
});

test('mixGains: 静音恒 0；存在独听时非独听轨 0；增益为线性', () => {
  const a = T.normalizeTrack(track([mono([1])], { id: 'a', gainDb: 0 }));
  const b = T.normalizeTrack(track([mono([1])], { id: 'b', gainDb: -6, muted: true }));
  const c = T.normalizeTrack(track([mono([1])], { id: 'c', gainDb: 6, solo: true }));
  const g = T.mixGains([a, b, c]);
  assert.equal(g[0], 0); // 有 solo，a 不发声
  assert.equal(g[1], 0); // 静音
  assert.ok(Math.abs(g[2] - Math.pow(10, 6 / 20)) < 1e-12);
  const g2 = T.mixGains([a, b]);
  assert.equal(g2[0], 1);
  assert.equal(g2[1], 0);
});

test('validateStemAlignment: 逐帧对齐通过；1 帧差/声道长短不一/采样率/声道数分别拒绝', () => {
  const primary = { sampleRate: 44100, channels: [mono([1, 2, 3, 4])] };
  const ok = T.validateStemAlignment(
    { channels: [mono([1, 2, 3, 4]), mono([1, 2, 3, 4])], sampleRate: 44100 },
    primary
  );
  assert.equal(ok.ok, true);

  const sr = T.validateStemAlignment({ channels: [mono([1, 2, 3, 4])], sampleRate: 48000 }, primary);
  assert.equal(sr.ok, false);
  assert.equal(sr.code, 'sampleRate');
  assert.match(sr.message, /48000 Hz/);

  // 差 1 帧也必须拒绝：不做尾部补零
  const one = T.validateStemAlignment({ channels: [mono([1, 2, 3, 4, 5])], sampleRate: 44100 }, primary);
  assert.equal(one.ok, false);
  assert.equal(one.code, 'length');
  assert.match(one.message, /5 帧与主文件 4 帧不一致（差 \+1 帧）/);

  // 分轨自身 L/R 长短不一
  const lr = T.validateStemAlignment(
    { channels: [mono([1, 2, 3, 4]), mono([1, 2, 3])], sampleRate: 44100 },
    primary
  );
  assert.equal(lr.ok, false);
  assert.equal(lr.code, 'length');
  assert.match(lr.message, /左 4 帧 \/ 右 3 帧/);

  const ch = T.validateStemAlignment(
    { channels: [mono([1]), mono([1]), mono([1])], sampleRate: 44100 },
    primary
  );
  assert.equal(ch.ok, false);
  assert.equal(ch.code, 'channels');

  assert.equal(T.validateStemAlignment({ channels: [], sampleRate: 44100 }, primary).code, 'noData');
  assert.equal(T.validateStemAlignment({ channels: [mono([1])], sampleRate: 44100 }, null).code, 'noData');
});

test('renderChannels: 双轨反相输入相消，独听/静音只改变被选轨', () => {
  const parts = [{ start: 0, end: 8, fadeIn: 0, fadeOut: 0 }];
  const a = track([mono([1, 2, 3, 4, 5, 6, 7, 8])], { id: 'a' });
  const b = track([mono([-1, -2, -3, -4, -5, -6, -7, -8])], { id: 'b' });
  const impl = { renderMix: E.renderMix, layoutMix: E.layoutMix };

  const both = T.renderChannels([a, b], parts, 0, 22050, impl);
  assert.equal(both.channelCount, 1);
  assert.deepEqual(Array.from(both.channels[0]), [0, 0, 0, 0, 0, 0, 0, 0]);

  const soloB = T.renderChannels([a, Object.assign({}, b, { solo: true })], parts, 0, 22050, impl);
  assert.deepEqual(Array.from(soloB.channels[0]), [-1, -2, -3, -4, -5, -6, -7, -8]); // 只有反相轨 solo
  const soloA = T.renderChannels([Object.assign({}, a, { solo: true }), b], parts, 0, 22050, impl);
  assert.deepEqual(Array.from(soloA.channels[0]), [1, 2, 3, 4, 5, 6, 7, 8]);

  const muted = T.renderChannels([Object.assign({}, a, { muted: true }), b], parts, 0, 22050, impl);
  assert.deepEqual(Array.from(muted.channels[0]), [-1, -2, -3, -4, -5, -6, -7, -8]);
});

test('renderChannels: 立体声轨逐通道保真，单声道轨居中进入两通道', () => {
  const parts = [{ start: 0, end: 4, fadeIn: 0, fadeOut: 0 }];
  const stereo = track([mono([1, 0, 0, 0]), mono([0, -1, 0, 0])], { id: 'st' });
  const side = track([mono([0, 0, 0.5, 0])], { id: 'mono', gainDb: -6 });
  const impl = { renderMix: E.renderMix, layoutMix: E.layoutMix };
  const out = T.renderChannels([stereo, side], parts, 0, 22050, impl);
  assert.equal(out.channelCount, 2);
  const g = Math.pow(10, -6 / 20);
  assert.deepEqual(Array.from(out.channels[0]), [1, 0, Math.fround(0.5 * g), 0]);
  assert.deepEqual(Array.from(out.channels[1]), [0, -1, Math.fround(0.5 * g), 0]);
});

test('renderChannels: 单轨单声道与 renderMix2 逐样本一致', () => {
  const pcm = mono([0.1, -0.4, 0.9, -0.2, 0.3]);
  const parts = [
    { start: 0, end: 3, fadeIn: 1, fadeOut: 1 },
    { start: 2, end: 5, fadeIn: 0, fadeOut: 0, joinSamples: 1 },
  ];
  const ref = E.renderMix2(pcm, parts, 1, 22050);
  const out = T.renderChannels([track([pcm])], parts, 1, 22050, { renderMix: E.renderMix2, layoutMix: E.layoutMix });
  assert.equal(out.channels[0].length, ref.length);
  for (let i = 0; i < ref.length; i++) assert.ok(Object.is(out.channels[0][i], ref[i]), '样本 ' + i);
});

test('renderChannels: 空片段返回等长声道的零数组', () => {
  const out = T.renderChannels([track([mono([1, 2])])], [], 0, 22050, {
    renderMix: E.renderMix,
    layoutMix: E.layoutMix,
  });
  assert.equal(out.channelCount, 1);
  assert.equal(out.totalSamples, 0);
  assert.equal(out.channels[0].length, 0);
});

test('立体声变速在每段共用一次 DSP，输出声道与布局样本数一致', (t) => {
  const dsp = require('../src/clipDsp.js');
  const calls = [];
  t.mock.method(dsp, 'processClipChannels', (channels, sr, opts) => {
    calls.push([channels.map(c => c.length), opts.outputLength]);
    return channels.map(c => new Float32Array(opts.outputLength).fill(c[0]));
  });
  const source = track([new Float32Array(1000).fill(0.25), new Float32Array(1000).fill(-0.25)]);
  const parts = [{ start: 0, end: 1000, speed: 2 }];
  const impl = { renderMix: E.renderMix2, renderMixChannels: E.renderMixChannels, layoutMix: E.layoutMix };
  const mix = T.renderChannels([source], parts, 0, 1000, impl);
  assert.deepEqual(calls, [[[1000, 1000], 500]]);
  assert.equal(mix.totalSamples, 500);
  assert.deepEqual(mix.channels.map(c => [c.length, c[499]]), [[500, 0.25], [500, -0.25]]);
});
