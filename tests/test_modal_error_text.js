'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { errorText } = require('../src/modal.js');

// 注入可观察的 tFn：硬编码文案不会经过它，因此「还原成中文硬编码」必然红
const tFn = (key, params) => 'MUT<' + key + '|' + JSON.stringify(params || {}) + '>';

test('errorText：空值返回空串', () => {
  assert.equal(errorText(null, tFn), '');
  assert.equal(errorText(undefined, tFn), '');
  assert.equal(errorText('', tFn), '');
});

test('errorText：字符串原样返回（不查文案表）', () => {
  assert.equal(errorText('已经中文了', tFn), '已经中文了');
});

test('errorText：i18nKey 优先并透传插值参数', () => {
  assert.equal(
    errorText({ i18nKey: 'error.segBpmMissing', i18nParams: { n: 2 } }, tFn),
    'MUT<error.segBpmMissing|{"n":2}>'
  );
});

test('errorText：无 i18nParams 时传空对象', () => {
  assert.equal(errorText({ i18nKey: 'error.noAudio' }, tFn), 'MUT<error.noAudio|{}>');
});

test('errorText：{error: …} 包装递归取内层的 i18nKey', () => {
  assert.equal(
    errorText({ error: { i18nKey: 'error.segLengthMissing', i18nParams: { n: 1 } } }, tFn),
    'MUT<error.segLengthMissing|{"n":1}>'
  );
});

test('errorText：无 i18nKey 时回落 message', () => {
  assert.equal(errorText({ message: 'Worker 挂了' }, tFn), 'Worker 挂了');
  assert.equal(errorText({ error: { message: '内层' } }, tFn), '内层');
});
