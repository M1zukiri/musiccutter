// created 2026-12-01 20:01:47 +08:00
// 淡入淡出曲线纯函数：规范化、PCHIP 保形插值、增益表、默认曲线方向
const test = require('node:test');
const assert = require('node:assert');
const fc = require('../src/fadeCurve.js');

test('normalizeCurve：非法输入返回 null', () => {
  assert.strictEqual(fc.normalizeCurve(null), null);
  assert.strictEqual(fc.normalizeCurve([]), null);
  assert.strictEqual(fc.normalizeCurve([[0, 0]]), null);
  assert.strictEqual(fc.normalizeCurve([[0, 0], [1, NaN]]), null);
  assert.strictEqual(fc.normalizeCurve('nope'), null);
});

test('normalizeCurve：排序、去重、夹取、不改入参', () => {
  const input = [[1, -999], [0.5, 3], [0, 0], [0.5, -6]];
  const out = fc.normalizeCurve(input);
  assert.deepStrictEqual(out, [[0, 0], [0.5, -6], [1, fc.DB_MIN]]);
  assert.deepStrictEqual(input[0], [1, -999], '入参不被改写');
  assert.strictEqual(fc.normalizeCurve([[0, 99], [1, -99]])[0][1], fc.DB_MAX, '上限夹到 6');
  assert.strictEqual(fc.normalizeCurve([[0, 99], [1, -99]])[1][1], fc.DB_MIN, '下限夹到 −24');
});

test('normalizeCurve：超过上限时保留首尾', () => {
  const many = [];
  for (let i = 0; i <= 50; i++) many.push([i / 50, -i]);
  const out = fc.normalizeCurve(many);
  assert.strictEqual(out.length, fc.MAX_POINTS);
  assert.deepStrictEqual(out[0].map((v) => v + 0), [0, 0]);
  assert.deepStrictEqual(out[out.length - 1], [1, fc.DB_MIN]);
});

test('defaultCurve：淡入从最低升到 0 dB，淡出从 0 dB 降到最低', () => {
  assert.deepStrictEqual(fc.defaultCurve('in'), [[0, fc.DB_MIN], [1, 0]]);
  assert.deepStrictEqual(fc.defaultCurve('out'), [[0, 0], [1, fc.DB_MIN]]);
  // 返回的是副本，改它不影响常量
  const copy = fc.defaultCurve('in');
  copy[0][1] = 99;
  assert.deepStrictEqual(fc.defaultCurve('in'), [[0, fc.DB_MIN], [1, 0]]);
});

test('sampleGains：平坦曲线全程同一增益', () => {
  const table = fc.sampleGains([[0, -6], [1, -6]], 10);
  assert.strictEqual(table.length, 10);
  for (const g of table) assert.ok(Math.abs(g - Math.pow(10, -6 / 20)) < 1e-6);
});

test('sampleGains：端点取控制点值，最低档不再视为静音', () => {
  const table = fc.sampleGains([[0, 0], [1, fc.DB_MIN]], 5);
  assert.ok(Math.abs(table[0] - 1) < 1e-6);
  assert.ok(Math.abs(table[4] - Math.pow(10, fc.DB_MIN / 20)) < 1e-6);
});

test('sampleGains：单调下降的曲线采样也单调不增（无过冲）', () => {
  const table = fc.sampleGains([[0, 0], [0.3, -12], [0.6, -24], [1, fc.DB_MIN]], 64);
  for (let i = 1; i < table.length; i++) assert.ok(table[i] <= table[i - 1] + 1e-6);
});

test('sampleGains：点集不可用或数量非法时返回 null', () => {
  assert.strictEqual(fc.sampleGains(null, 10), null);
  assert.strictEqual(fc.sampleGains([[0, 0]], 10), null);
  assert.strictEqual(fc.sampleGains([[0, 0], [1, -6]], 0), null);
  assert.strictEqual(fc.sampleGains([[0, 0], [1, -6]], -3), null);
});

test('sampleGains：采样值夹在控制点 dB 范围之内（保形）', () => {
  const points = [[0, -3], [0.25, -18], [0.5, -2], [0.75, -24], [1, -6]];
  const table = fc.sampleGains(points, 128);
  const lo = Math.pow(10, -24 / 20);
  const hi = Math.pow(10, -2 / 20);
  for (const g of table) assert.ok(g <= hi + 1e-6 && g >= lo - 1e-6, `越界增益 ${g}`);
});

test('gainAt：越界取端点值', () => {
  assert.ok(Math.abs(fc.gainAt([[0, -6], [1, -12]], -1) - Math.pow(10, -6 / 20)) < 1e-6);
  assert.ok(Math.abs(fc.gainAt([[0, -6], [1, -12]], 2) - Math.pow(10, -12 / 20)) < 1e-6);
  assert.strictEqual(fc.gainAt(null, 0.5), null);
});

test('applyFades：无曲线时按方向默认曲线（淡入升、淡出降）', () => {
  const E = require('../src/export.js');
  const seg = new Float32Array(20).fill(1);
  const out = E.applyFades(seg, 4, 4);
  const lo = Math.pow(10, fc.DB_MIN / 20);
  assert.ok(Math.abs(out[0] - lo) < 1e-6, '淡入起点是最低档');
  assert.ok(Math.abs(out[3] - 1) < 1e-6, '淡入终点是 0 dB');
  assert.ok(Math.abs(out[16] - 1) < 1e-6, '淡出起点是 0 dB');
  assert.ok(Math.abs(out[19] - lo) < 1e-6, '淡出终点是最低档');
  assert.strictEqual(seg[0], 1, '入参不被修改');
});

test('applyFades：平坦曲线给出等增益，非法曲线回落线性', () => {
  const E = require('../src/export.js');
  const flat = [[0, -6], [1, -6]];
  const gain = Math.pow(10, -6 / 20);
  const seg = new Float32Array(20).fill(1);
  const out = E.applyFades(seg, 4, 4, flat, flat);
  for (let i = 0; i < 4; i++) assert.ok(Math.abs(out[i] - gain) < 1e-6);
  for (let i = 16; i < 20; i++) assert.ok(Math.abs(out[i] - gain) < 1e-6);
  assert.strictEqual(out[10], 1, '区间外不受影响');

  const fallback = E.applyFades(seg, 4, 4, [[0, 0]], [[0, 0]]);
  assert.strictEqual(fallback[0], 0, '单点曲线不可用 → 线性');
  assert.ok(Math.abs(fallback[3] - 0.75) < 1e-6);
});
