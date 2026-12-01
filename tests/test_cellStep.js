/**
 * test_cellStep.js — 小节/格输入的截断、进位、借位（纯函数）。
 * 创建时间：2026-12-01
 * 运行：node --test tests/test_cellStep.js
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const C = require('../src/cellStep.js');

// 每小节 4 格、共 3 个小节（1..3）
const ctx = (maxBar, res) => C.ctxOf(() => (res || 4), 1, maxBar);

test('clampBarCell: 合法值原样返回', () => {
  assert.deepEqual(C.clampBarCell(2, 3, ctx(3)), { bar: 2, cell: 3, clamped: false, which: null });
});

test('clampBarCell: 小节越界截断到上下界', () => {
  assert.deepEqual(C.clampBarCell(0, 1, ctx(3)), { bar: 1, cell: 1, clamped: true, which: 'bar' });
  assert.deepEqual(C.clampBarCell(9, 2, ctx(3)), { bar: 3, cell: 2, clamped: true, which: 'bar' });
});

test('clampBarCell: 格越界截断到该小节的上下界', () => {
  assert.deepEqual(C.clampBarCell(1, 0, ctx(3)), { bar: 1, cell: 1, clamped: true, which: 'cell' });
  assert.deepEqual(C.clampBarCell(1, 99, ctx(3)), { bar: 1, cell: 4, clamped: true, which: 'cell' });
});

test('clampBarCell: 非整数四舍五入、NaN 落到下界', () => {
  assert.equal(C.clampBarCell(2, 2.6, ctx(3)).cell, 3);
  assert.deepEqual(C.clampBarCell(NaN, NaN, ctx(3)), { bar: 1, cell: 1, clamped: true, which: 'bar' });
});

test('clampBarCell: 各小节分辨率不同时按所在小节夹取', () => {
  const c = C.ctxOf(bar => (bar >= 2 ? 8 : 4), 1, 3);
  assert.equal(C.clampBarCell(2, 9, c).cell, 8);
  assert.equal(C.clampBarCell(1, 9, c).cell, 4);
});

test('stepBarCell: 格内移动不跨小节', () => {
  assert.deepEqual(C.stepBarCell(1, 2, 1, ctx(3)), { bar: 1, cell: 3, clamped: false, which: null });
  assert.deepEqual(C.stepBarCell(1, 2, -1, ctx(3)), { bar: 1, cell: 1, clamped: false, which: null });
});

test('stepBarCell: 末格进位到下一小节第 1 格', () => {
  assert.deepEqual(C.stepBarCell(1, 4, 1, ctx(3)), { bar: 2, cell: 1, clamped: false, which: null });
});

test('stepBarCell: 第 1 格借位到上一小节末格', () => {
  assert.deepEqual(C.stepBarCell(2, 1, -1, ctx(3)), { bar: 1, cell: 4, clamped: false, which: null });
});

test('stepBarCell: 借位取上一小节自身上限', () => {
  const c = C.ctxOf(bar => (bar >= 2 ? 8 : 4), 1, 3);
  assert.deepEqual(C.stepBarCell(2, 1, -1, c), { bar: 1, cell: 4, clamped: false, which: null });
  assert.deepEqual(C.stepBarCell(3, 1, -1, c), { bar: 2, cell: 8, clamped: false, which: null });
});

test('stepBarCell: 末小节末格不能进位', () => {
  assert.deepEqual(C.stepBarCell(3, 4, 1, ctx(3)), { bar: 3, cell: 4, clamped: true, which: 'bar' });
});

test('stepBarCell: 首小节第 1 格不能借位', () => {
  assert.deepEqual(C.stepBarCell(1, 1, -1, ctx(3)), { bar: 1, cell: 1, clamped: true, which: 'bar' });
});

test('stepBarCell: 越界输入先夹取再步进', () => {
  assert.deepEqual(C.stepBarCell(1, 99, 1, ctx(3)), { bar: 2, cell: 1, clamped: false, which: null });
  assert.deepEqual(C.stepBarCell(9, 1, -1, ctx(3)), { bar: 2, cell: 4, clamped: false, which: null });
});
