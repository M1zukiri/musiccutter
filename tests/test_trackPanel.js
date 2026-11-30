'use strict';

const test = require('node:test');
const assert = require('node:assert');
const panel = require('../src/trackPanel.js');

test('fmtDb 输出数字，不带前导 +', () => {
  assert.strictEqual(panel.fmtDb(6), '6.0');
  assert.strictEqual(panel.fmtDb(6.04), '6.0');
  assert.strictEqual(panel.fmtDb(-3.26), '-3.3');
  assert.ok(!panel.fmtDb(24).startsWith('+'));
});

test('parseGainInput 接受 +6 与纯数字', () => {
  assert.strictEqual(panel.parseGainInput('+6'), 6);
  assert.strictEqual(panel.parseGainInput('6.5'), 6.5);
  assert.strictEqual(panel.parseGainInput(' -12 '), -12);
});

test('parseGainInput 将超界值钳位到 [-60, 24]', () => {
  assert.strictEqual(panel.parseGainInput('999'), 24);
  assert.strictEqual(panel.parseGainInput('-999'), -60);
});

test('parseGainInput 空串与非法值回落', () => {
  assert.strictEqual(panel.parseGainInput('', null), null);
  assert.strictEqual(panel.parseGainInput('abc', null), null);
  assert.strictEqual(panel.parseGainInput('', 3), 3);
});
