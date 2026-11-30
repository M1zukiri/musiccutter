/**
 * test_bindings.js — 键盘快捷键：撤销/重做分流。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const B = require('../src/bindings.js');

function keyboard() {
  let handler = null;
  const doc = { addEventListener: (type, fn) => { if (type === 'keydown') handler = fn; } };
  const calls = { undo: 0, redo: 0 };
  B.bindKeyboard(doc, {
    onSpace() {},
    onEscape() {},
    onPan() {},
    onUndo() { calls.undo++; },
    onRedo() { calls.redo++; },
  });
  return { calls, press: (ev) => handler(Object.assign({ target: { tagName: 'BODY' }, preventDefault() {} }, ev)) };
}

test('bindKeyboard: Ctrl+Z 撤销，Ctrl+Shift+Z 与 Ctrl+Y 重做', () => {
  const k = keyboard();
  k.press({ key: 'z', code: 'KeyZ', ctrlKey: true });
  assert.equal(k.calls.undo, 1);
  assert.equal(k.calls.redo, 0);
  k.press({ key: 'Z', code: 'KeyZ', ctrlKey: true, shiftKey: true });
  assert.equal(k.calls.redo, 1);
  k.press({ key: 'y', code: 'KeyY', ctrlKey: true });
  assert.equal(k.calls.redo, 2);
  k.press({ key: 'z', code: 'KeyZ', metaKey: true });
  assert.equal(k.calls.undo, 2);
});

test('bindKeyboard: 输入框聚焦时不处理撤销/重做', () => {
  const k = keyboard();
  k.press({ key: 'z', code: 'KeyZ', ctrlKey: true, target: { tagName: 'INPUT' } });
  k.press({ key: 'y', code: 'KeyY', ctrlKey: true, target: { tagName: 'TEXTAREA' } });
  assert.equal(k.calls.undo, 0);
  assert.equal(k.calls.redo, 0);
});
