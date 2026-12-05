/**
 * test_sequence.js — 段落序列与吸附测试（node --test）。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const A = require('../src/analysis.js');
const S = require('../src/sequence.js');

function grid() {
  return A.buildGrid({
    segments: [{ bpm: 120, beatsPerBar: 4, bars: 12 }],
    offset: 0,
    duration: 20,
  });
}

test('snapRange: 分段网格吸附', () => {
  // 两段：120 BPM 4/4 前 4 小节（0-8s），90 BPM 3/4 后 4 小节（8-16s）
  const g2 = A.buildGrid({
    segments: [
      { bpm: 120, beatsPerBar: 4, bars: 4 },
      { bpm: 90, beatsPerBar: 3, bars: 4 },
    ],
    offset: 0,
    duration: 16,
  });
  // 段 2 小节：8.0, 10.0, 12.0, 14.0
  assert.deepEqual(S.snapRange(g2, 8.1, 10.1), { startBar: 5, endBar: 6 }); // 10.1 覆盖小节 6 一点
  assert.deepEqual(S.snapRange(g2, 8.0, 12.1), { startBar: 5, endBar: 7 }); // 12.1 覆盖小节 7 一点
  assert.deepEqual(S.snapRange(g2, 0.1, 15.9), { startBar: 1, endBar: 8 });
});

test('snapRange: 基本吸附', () => {
  const g = grid();
  assert.deepEqual(S.snapRange(g, 0.1, 2.3), { startBar: 1, endBar: 2 }); // 2.3 覆盖小节 2 一点
  assert.deepEqual(S.snapRange(g, 0.0, 4.1), { startBar: 1, endBar: 3 }); // 4.1 覆盖小节 3 一点
  assert.deepEqual(S.snapRange(g, 4.5, 8.2), { startBar: 3, endBar: 5 }); // 8.2 覆盖小节 5 一点
  assert.deepEqual(S.snapRange(g, 12, 20), { startBar: 7, endBar: 10 });
});

test('snapRange: 跨小节边界部分覆盖即选', () => {
  const g = grid();
  // 1.9-2.1 跨 2s 边界：小节 1 覆盖 0.1s、小节 2 覆盖 0.1s → 都应选中
  assert.deepEqual(S.snapRange(g, 1.9, 2.1), { startBar: 1, endBar: 2 });
  // 恰在小节内极短拖拽
  assert.deepEqual(S.snapRange(g, 1.1, 1.2), { startBar: 1, endBar: 1 });
  // 双击边界（t0 === t1 在 2.0）→ 取右侧小节
  assert.deepEqual(S.snapRange(g, 2.0, 2.0), { startBar: 2, endBar: 2 });
});

test('snapRange: 越界 clamp', () => {
  const g = grid();
  const r = S.snapRange(g, -5, 100);
  assert.ok(r.startBar >= 1 && r.endBar <= 12);
});

test('createItem: 小节范围 → 时间', () => {
  const g = grid();
  const it = S.createItem(g, 1, 2);
  assert.equal(it.startTime, 0);
  assert.equal(it.endTime, 4);
  assert.equal(it.fadeInMs, 0);
  const it2 = S.createItem(g, 3, 3);
  assert.equal(it2.startTime, 4);
  assert.equal(it2.endTime, 6);
});

test('createItem: 超出范围返回 null', () => {
  const g = grid();
  assert.equal(S.createItem(g, 99, 100), null);
});

test('itemToPart: 毫秒 → 样本', () => {
  const g = grid();
  const it = S.createItem(g, 1, 2, 100, 200);
  const part = S.itemToPart(it, 44100);
  assert.equal(part.start, 0);
  assert.equal(part.end, 4 * 44100);
  assert.equal(part.fadeIn, Math.round(0.1 * 44100));
  assert.equal(part.fadeOut, Math.round(0.2 * 44100));
});

test('totalDuration: 序列总时长', () => {
  const g = grid();
  const items = [S.createItem(g, 1, 2), S.createItem(g, 5, 6)];
  assert.equal(S.totalDuration(items), 8);
  assert.equal(S.itemDuration(items[0]), 4);
});

test('时间↔小节/格换算', () => {
  const barDur = 0.5;
  const grid = {
    bars: [1, 2, 3, 4, 5, 6].map((n) => ({ barNumber: n, startTime: (n - 1) * barDur, endTime: n * barDur })),
    segments: [
      { bars: [1, 2, 3, 4].map((n) => ({ barNumber: n })), resolution: 4 },
      { bars: [5, 6].map((n) => ({ barNumber: n })), resolution: 8 },
    ],
  };
  const cases = [
    [0.0, 1, 1], [0.124, 1, 1], [0.125, 1, 2], [0.499, 1, 4],
    [0.5, 2, 1], [2.0, 5, 1], [2.0625, 5, 2], [2.49, 5, 8], [2.5, 6, 1],
  ];
  for (const [t, bar, cell] of cases) {
    const bc = S.timeToBarCell(grid, t);
    assert.ok(bc && bc.bar === bar && bc.cell === cell, 't=' + t + ' → ' + bar + '/' + cell + ' got ' + JSON.stringify(bc));
  }
  for (const [bar, cell] of [[1, 1], [1, 4], [5, 1], [6, 8]]) {
    const [st] = S.barCellToTime(grid, bar, cell);
    const bc = S.timeToBarCell(grid, st);
    assert.ok(bc && bc.bar === bar && bc.cell === cell, 'roundtrip ' + bar + '/' + cell);
  }
  assert.ok(S.timeToBarCell(grid, -0.1) === null, 'negative → null');
  assert.ok(S.timeToBarCell(grid, 3.5) === null, 'beyond → null');
});

test('时长↔小节/格换算', () => {
  const dc = S.durationToBarCell(1.25, 0.5, 0.125);
  assert.deepEqual(dc, { bars: 2, cells: 2 });
  assert.ok(Math.abs(S.barCellToDuration(2, 2, 0.5, 0.125) - 1.25) < 1e-9);
  // 溢出格进位
  const c = S.durationToBarCell(0.48, 0.5, 0.125); // 3.84 格 → 4 格进位
  assert.deepEqual(c, { bars: 1, cells: 0 });
});

test('网格末尾边界归属最后一格', () => {
  const barDur = 0.5;
  const grid = {
    bars: [1, 2, 3].map((n) => ({ barNumber: n, startTime: (n - 1) * barDur, endTime: n * barDur })),
    segments: [{ bars: [1, 2, 3].map((n) => ({ barNumber: n })), resolution: 4 }],
  };
  const bc = S.timeToBarCell(grid, 1.5);
  assert.deepEqual(bc, { bar: 3, cell: 4 });
  assert.ok(S.timeToBarCell(grid, 1.51) === null);
});

test('终点含边界换算 timeToBarCellEnd', () => {
  const barDur = 0.5;
  const grid = {
    bars: [1, 2, 3].map((n) => ({ barNumber: n, startTime: (n - 1) * barDur, endTime: n * barDur })),
    segments: [{ bars: [1, 2, 3].map((n) => ({ barNumber: n })), resolution: 4 }],
  };
  // 格 2 区间终点（= 格 3 起点）应归格 2，避免终点编辑显示 +1
  assert.deepEqual(S.timeToBarCellEnd(grid, 0.25), { bar: 1, cell: 2 });
  // 小节末尾归该小节最后一格
  assert.deepEqual(S.timeToBarCellEnd(grid, 0.5), { bar: 1, cell: 4 });
  // 网格末尾归最后一格
  assert.deepEqual(S.timeToBarCellEnd(grid, 1.5), { bar: 3, cell: 4 });
  // 超出网格 → null
  assert.ok(S.timeToBarCellEnd(grid, 1.51) === null);
  // 与 timeToBarCell 的差异：同一边界时间归属不同
  // 差异：timeToBarCell 边界归下一格（格 3），timeToBarCellEnd 归当前格（格 2）——修复终点编辑 +1 的关键
  assert.deepEqual(S.timeToBarCell(grid, 0.25), { bar: 1, cell: 3 });
});

test('换算语义：起点 7.1 不被上一小节末尾吞掉（网格精确衔接）', () => {
  // 41.5 BPM + offset 13.235：非整数小节时长，浮点累积曾导致 bar6.endTime > bar7.startTime
  const A = require('../src/analysis.js');
  const g = A.buildGrid({
    segments: A.resolveSegments([{ bpm: 41.5, beatsPerBar: 4, beatUnit: 4 }], 200),
    offset: 13.235,
    duration: 200,
  });
  // buildGrid 保证相邻小节精确衔接（同一累积值），不依赖换算层的容差补丁
  const b6 = g.bars[5];
  const b7 = g.bars[6];
  assert.ok(b6.endTime === b7.startTime, '相邻小节应精确衔接，diff=' + (b7.startTime - b6.endTime));
  const t0 = S.barCellToTime(g, 7, 1)[0];
  assert.deepEqual(S.timeToBarCell(g, t0), { bar: 7, cell: 1 });
  // 时间真正落在 bar6 内仍归 bar6
  const mid6 = S.barCellToTime(g, 6, 2)[0] + 0.01;
  const bc6 = S.timeToBarCell(g, mid6);
  assert.ok(bc6.bar === 6);
});


test('progressMeta: 总时长与拼接点累计位置', () => {
  const items = [
    { id: 'a', startTime: 0, endTime: 2 },
    { id: 'b', startTime: 4, endTime: 6 },
    { id: 'c', startTime: 10, endTime: 13 },
  ];
  const { total, seams } = S.progressMeta(items);
  assert.equal(total, 7); // 2 + 2 + 3
  assert.deepEqual(seams, [2, 4]); // 段边界：2s 后、4s 后
});

test('progressMeta: 单段无拼接点', () => {
  const { total, seams } = S.progressMeta([{ startTime: 0, endTime: 5 }]);
  assert.equal(total, 5);
  assert.deepEqual(seams, []);
});

test('progressMeta: 空序列总时长 0', () => {
  const { total, seams } = S.progressMeta([]);
  assert.equal(total, 0);
  assert.deepEqual(seams, []);
});

test('itemToPart/itemDuration/isEmptyItem: 静音段与绝对区间语义', () => {
  const silent = { silent: true, durationSec: 2.5, fadeInMs: 0, fadeOutMs: 0 };
  const sp = S.itemToPart(silent, 100);
  assert.equal(sp.silent, true);
  assert.equal(sp.start, 0);
  assert.equal(sp.end, 250);
  assert.equal(S.itemDuration(silent), 2.5);
  assert.equal(S.isEmptyItem(silent, 10), false);
  assert.equal(S.isEmptyItem({ silent: true, durationSec: 0 }, 10), true);

  // 普通项：负起点不再 clamp（渲染层补静音）
  const normal = { startTime: -0.5, endTime: 1.5, fadeInMs: 0, fadeOutMs: 0 };
  const p = S.itemToPart(normal, 100);
  assert.equal(p.start, -50);
  assert.equal(p.end, 150);
  assert.equal(S.itemDuration(normal), 2.0);
  assert.equal(S.isEmptyItem(normal, 10), false); // 部分重叠合法（首小节负 offset）

  // 空段落判定：完全越界 / 零长 / 倒置 / 曲前
  assert.equal(S.isEmptyItem({ startTime: 16, endTime: 100 }, 16), true);   // 起点在曲尾
  assert.equal(S.isEmptyItem({ startTime: 15.5, endTime: 100 }, 16), false); // 部分重叠允许（用户用例）
  assert.equal(S.isEmptyItem({ startTime: 2, endTime: 1 }, 16), true);       // 倒置
  assert.equal(S.isEmptyItem({ startTime: -5, endTime: -1 }, 16), true);     // 完全在曲前
  assert.equal(S.isEmptyItem({ startTime: 5, endTime: 5 }, 16), true);       // 零时长
});

test('padBarDuration: 补充空小节取网格首段时长，无网格回退默认（Majdata 补空小节）', () => {
  // 有网格：取第一段的 barDur
  assert.equal(S.padBarDuration([{ barDur: 1.5 }, { barDur: 3 }], 2), 1.5);
  assert.equal(S.padBarDuration([{ barDur: 0.8 }], 2), 0.8);
  // 无网格 / 空列表 / 无效段：回退默认 120BPM·4/4 = 2s
  assert.equal(S.padBarDuration([], 2), 2);
  assert.equal(S.padBarDuration(null, 2), 2);
  assert.equal(S.padBarDuration([{ barDur: 0 }], 2), 2);
  assert.equal(S.padBarDuration([{ barDur: -1 }], 2), 2);
  // 自定义回退值生效
  assert.equal(S.padBarDuration([], 3.5), 3.5);
});

test('itemToPart: 片段增益/双架 EQ/两侧接缝随段进入 parts（样本取整）', () => {
  const p = S.itemToPart({
    startTime: 1.234,
    endTime: 3.456,
    fadeInMs: 30,
    fadeOutMs: 12,
    gainDb: 3.5,
    lowDb: -2,
    highDb: 4,
    joinInMs: 30,
    joinOutMs: 45,
  }, 22050);
  assert.equal(p.start, Math.round(1.234 * 22050));
  assert.equal(p.end, Math.round(3.456 * 22050));
  assert.equal(p.fadeIn, Math.round(0.03 * 22050));
  assert.equal(p.fadeOut, Math.round(0.012 * 22050));
  assert.equal(p.gainDb, 3.5);
  assert.equal(p.lowDb, -2);
  assert.equal(p.highDb, 4);
  assert.equal(p.joinInSamples, Math.round(0.03 * 22050));
  assert.equal(p.joinOutSamples, Math.round(0.045 * 22050));

  // 只给旧的 joinMs 时按进入该段的接缝处理（两侧等长）
  const legacy = S.itemToPart({ startTime: 0, endTime: 2, joinMs: 20 }, 1000);
  assert.equal(legacy.joinInSamples, 20);
  assert.equal(legacy.joinOutSamples, undefined);

  const inherited = S.itemToPart({ startTime: 0, endTime: 2, joinInMs: null, joinOutMs: null }, 1000);
  assert.equal(inherited.joinInSamples, undefined, 'null 接缝交给布局继承');
  assert.equal(inherited.joinOutSamples, undefined);
  assert.equal(inherited.gainDb, 0);
  assert.equal(inherited.lowDb, 0);
  assert.equal(inherited.highDb, 0);
});

test('itemToPart: 静音段也携带接缝与 DSP（0 时长仍有合法样本区间）', () => {
  const p = S.itemToPart({ silent: true, durationSec: 1.5, gainDb: 0, joinInMs: 0, joinOutMs: 0 }, 1000);
  assert.equal(p.silent, true);
  assert.equal(p.start, 0);
  assert.equal(p.end, 1500);
  assert.equal(p.joinInSamples, 0);
  assert.equal(p.joinOutSamples, 0);
});

test('validItems: 非首位反向段被剔除，正常段保序保留', () => {
  const items = [
    { startTime: 5, endTime: 3 },
    { startTime: 0.2, endTime: 1.2 },
    { startTime: 2.2, endTime: 3.2 },
  ];
  const out = S.validItems(items, 4);
  assert.equal(out.length, 2);
  assert.deepEqual(out.map((it) => [it.startTime, it.endTime]), [[0.2, 1.2], [2.2, 3.2]]);
});

test('validItems: 全无效返回空，部分越界与静音段按既有语义保留', () => {
  assert.deepEqual(S.validItems([{ startTime: 5, endTime: 3 }, { startTime: 2, endTime: 2 }], 4), []);
  // 部分越界合法（渲染补零）：负起点、超出末尾
  const clipped = S.validItems([
    { startTime: -0.5, endTime: 1 },
    { startTime: 3.5, endTime: 6 },
  ], 4);
  assert.equal(clipped.length, 2);
  // 完全落在音频之外 / 零时长静音段无效
  assert.deepEqual(S.validItems([
    { startTime: 4, endTime: 6 },
    { silent: true, durationSec: 0 },
  ], 4), []);
  assert.equal(S.validItems([{ silent: true, durationSec: 1 }], 4).length, 1);
});

test('变速：倍速与时长两种锁定、夹取与源区间不变', () => {
  const item = {startTime: 2, endTime: 10};
  assert.ok(S.patchItemSpeed(item, {speed: 1.25}, null));
  assert.equal(S.itemDuration(item), 6.4);
  assert.equal(S.itemToPart(item, 1000).speed, 1.25);
  assert.equal(S.itemToPart(item, 1000).start, 2000);
  item.endTime = 12;
  S.syncItemSpeed(item, null);
  assert.equal(S.itemDuration(item), 8);
  assert.ok(S.patchItemSpeed(item, {targetDurationSec: 6}, null));
  item.endTime = 11;
  S.syncItemSpeed(item, null);
  assert.equal(item.speed, 1.5);
  assert.equal(S.itemDuration(item), 6);
  assert.ok(S.patchItemSpeed(item, {targetDurationSec: 1}, null));
  assert.equal(item.speed, 2);
  assert.equal(item.targetDurationSec, 4.5);
  assert.equal(S.patchItemSpeed(item, {speed: NaN}, null), false);
});

test('变速：音乐长度锁定、跨网格回退至绝对长度', () => {
  const item = {startTime: 0, endTime: 4};
  const segment = {startTime: 0, endTime: 8, bpm: 120, barDur: 2, beatsPerBar: 4, beatUnit: 4, resolution: 4};
  const g = {segments: [segment]};
  assert.deepEqual(S.speedMusicContext(item, g), {barDur: 2, cellDur: 0.5, resolution: 4});
  assert.ok(S.patchItemSpeed(item, {targetBars: 1, targetCells: 2}, g));
  assert.equal(S.itemDuration(item), 3);
  const changed = {segments: [{...segment, startTime: 0, endTime: 2}, {...segment, startTime: 2, bpm: 90}]};
  assert.equal(S.speedMusicContext(item, changed), null);
  S.syncItemSpeed(item, changed);
  assert.equal(S.itemDuration(item), 3);
  assert.equal(S.patchItemSpeed(item, {targetBars: 2, targetCells: 0}, changed), false);
});
