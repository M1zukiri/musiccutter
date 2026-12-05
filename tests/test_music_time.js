'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const A = require('../src/analysis.js');
const S = require('../src/sequence.js');
const M = require('../src/metronome.js');
const T = require('../src/musicTime.js');

const six = { bpm: 120, beatsPerBar: 6, beatUnit: 8, resolution: 12 };
const grid = (segments, duration, offset = 0) => A.buildGrid({ segments: A.resolveSegments(segments, duration, offset), duration, offset });

test('6/8 的八分音符为 0.25 秒，小节为 1.5 秒；改变每节格数不改变速度', () => {
  assert.equal(T.beatSeconds(120, 8), 0.25);
  assert.equal(T.barSeconds(120, 6, 8), 1.5);
  assert.equal(T.segmentSeconds({ ...six, bars: 0, cells: 3 }), 0.375);
  assert.equal(T.segmentSeconds({ ...six, bars: 1, cells: 2 }), 1.75);
  assert.equal(S.padBarDuration([six]), 1.5);
  assert.equal(A.padBarOffset(2, 120, 6, 8), 0.5);
  for (const resolution of [6, 12]) {
    const g = grid([{ ...six, resolution }], 4.5);
    assert.equal(g.bars[0].endTime, 1.5);
    assert.equal(g.segments[0].beatDur, 0.25);
    assert.equal(S.barCellToTime(g, 1, 1)[1], 1.5 / resolution);
    assert.throws(() => grid([six], 4.5, -1.5));
  }
});

test('负偏移保留完整覆盖；仅余格的段在真实拍点衔接、段间不重线', () => {
  const g = grid([{ ...six, bars: 0, cells: 3 }, six], 4, -0.125);
  assert.equal(g.segments[1].startTime, 0.25);
  assert.equal(S.barResolution(g, 1), 3);
  assert.ok(g.bars.at(-1).endTime >= 4);
  assert.equal(g.beatTimes.filter(t => t === 0.25).length, 1);
  assert.equal(S.timeToBarCell(g, 0.25).bar, 2);
  assert.equal(S.timeToBarCellEnd(g, 0.25).bar, 1);
  assert.equal(S.timeToBarCell(g, -0.2), null);
});

test('被段尾截断的小节保持原格距；画出的线和端点共用同一数组', () => {
  const g = grid([{ bpm: 120, beatsPerBar: 4, durationSec: 3.2 }], 5);
  assert.deepEqual(g.beatTimes, [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.2]);
  assert.equal(S.barResolution(g, 2), 3);
  assert.deepEqual(S.barCellToTime(g, 2, 2), [2.5, 3]);
  assert.deepEqual(S.barCellToTime(g, 2, 3), [3, 3.2]);
  assert.equal(S.timeToBarCell(g, 3.200000001), null);
  assert.equal(S.snapRange(g, 4, 5), null);
  assert.equal(S.snapRange(g, -2, -1), null);
});

test('137 BPM 七等分：逐一遍历跨段、残格、负偏移网格，起止两侧精确往返', () => {
  const g = grid([{ bpm: 137, beatsPerBar: 4, resolution: 7, durationSec: 17.2 }, six], 38, -0.09);
  for (const b of g.bars) {
    for (let c = 1; c <= S.barResolution(g, b.barNumber); c++) {
      const expected = { bar: b.barNumber, cell: c };
      const [start, end] = S.barCellToTime(g, b.barNumber, c);
      assert.ok(end > start);
      assert.deepEqual(S.timeToBarCell(g, start), expected);
      assert.deepEqual(S.timeToBarCellEnd(g, end), expected);
    }
  }
});

test('成片排程按样本接缝分区，无原曲网格时连续音乐静音段各自重起拍', () => {
  const E = require('../src/export.js');
  const sr = 1000;
  const items = ['a','b'].map(id => ({ id, silent: true, unit: 'bar', bpm: 120, beatUnit: 8, beatsPerBar: 6, durationSec: 2 }));
  const parts = items.map(it => ({ id: it.id, silent: true, start: 0, end: 2000 }));
  const timeline = { parts, layout: E.layoutMix(parts, 30) };
  assert.equal(timeline.layout.seams[0].at, 1970, '接缝块起点');
  assert.equal(timeline.layout.spans[1].visAt, 2000, '进入段可视起点（接缝块前半归前段）');
  assert.deepEqual(M.mixClicks(timeline, items, sr, null, 1.9, 2.3, 8), [{ t: 2, accent: true }, { t: 2.25, accent: false }]);
  assert.deepEqual(M.mixClicks(timeline, items, sr, null, 2.02, 2.2, 8), []);
});

test('原曲旧段在接缝之后的拍点不进入成片，下一段从自己的原曲起点计时', () => {
  const segs = grid([{ bpm: 120, beatsPerBar: 4 }], 12).segments;
  const parts = [{id:'a',start:0,end:2000}, {id:'b',start:5150,end:7150}];
  const timeline = { parts, layout: require('../src/export.js').layoutMix(parts,30) };
  const clicks = M.mixClicks(timeline, parts, 1000, segs, 1.8, 2.4, 4);
  assert.equal(clicks.length, 1);
  assert.ok(Math.abs(clicks[0].t - 2.35) < 1e-12);
});

test('6/8 原曲与静音点击共用四分音符速度；长音符绝不跨过小节重音', () => {
  const segs = grid([six], 3).segments;
  const silence = { ...six, silent: true, unit: 'bar', durationSec: 3 };
  for (const [from, unit, expected] of [[0, 8, { t: 0.25, accent: false }], [0.25, 4, { t: 0.5, accent: false }], [1.1, 2, { t: 1.5, accent: true }]]) {
    assert.deepEqual(M.nextClick(segs, from, unit), expected);
    assert.deepEqual(M.nextClickInSilent(silence, 0, from, unit), expected);
  }
});

test('成片节拍器按各段倍速映射拍点，接缝仍以可视段边界切换', () => {
  const segs = grid([{ bpm: 120, beatsPerBar: 4 }], 8).segments;
  const parts = [{ id: 'a', start: 0, end: 4000, speed: 2 }, { id: 'b', start: 6000, end: 7000, speed: 0.5 }];
  const timeline = { parts, layout: require('../src/export.js').layoutMix(parts, 200) };
  const clicks = M.mixClicks(timeline, parts, 1000, segs, 1.4, 3.5, 4);
  assert.deepEqual(clicks, [
    { t: 1.5, accent: false }, { t: 1.75, accent: false },
    { t: 2, accent: true }, { t: 3, accent: false },
  ]);
});
