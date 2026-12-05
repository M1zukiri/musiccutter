'use strict';

// PR04 专属单元测试：纯函数 + 最小 DOM shim 上的交互行为。
// 运行：node --test tests/test_mixView.js

const test = require('node:test');
const assert = require('node:assert');
const mixView = require('../src/mixView.js');
const E = require('../src/export.js');

const SR = 48000;

// ---------------------------------------------------------------- DOM shim

function createDoc() {
  const doc = { activeElement: null, _byId: new Map(), _listeners: new Map() };
  doc.createElement = (tag) => createEl(doc, tag);
  doc.createTextNode = (text) => ({ nodeType: 3, textContent: String(text), parentNode: null });
  doc.getElementById = (id) => doc._byId.get(id) || null;
  doc.head = createEl(doc, 'head');
  doc.addEventListener = (type, fn) => {
    if (!doc._listeners.has(type)) doc._listeners.set(type, []);
    doc._listeners.get(type).push(fn);
  };
  doc.removeEventListener = (type, fn) => {
    const list = doc._listeners.get(type);
    if (!list) return;
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  };
  doc.dispatchEvent = (ev) => {
    ev.target = ev.target || doc;
    for (const fn of (doc._listeners.get(ev.type) || []).slice()) fn.call(doc, ev);
    return true;
  };
  return doc;
}

function createEl(doc, tag) {
  const el = {
    ownerDocument: doc,
    tagName: String(tag).toUpperCase(),
    childNodes: [],
    parentNode: null,
    _attrs: new Map(),
    _classes: new Set(),
    _listeners: new Map(),
    _text: '',
    _id: '',
    style: {},
    hidden: false,
    disabled: false,
    type: '',
    value: '',
    min: '',
    max: '',
    step: '',
  };
  Object.defineProperty(el, 'id', {
    get() { return el._id; },
    set(v) {
      el._id = String(v);
      doc._byId.set(el._id, el);
    },
  });
  Object.defineProperty(el, 'textContent', {
    get() { return el._text; },
    set(v) {
      el._text = v == null ? '' : String(v);
      for (const child of el.childNodes) child.parentNode = null;
      el.childNodes = [];
    },
  });
  Object.defineProperty(el, 'className', {
    get() { return Array.from(el._classes).join(' '); },
    set(v) {
      el._classes = new Set(String(v || '').split(/\s+/).filter(Boolean));
    },
  });
  el.classList = {
    add: (...names) => names.forEach((n) => el._classes.add(n)),
    remove: (...names) => names.forEach((n) => el._classes.delete(n)),
    contains: (n) => el._classes.has(n),
    toggle: (n, force) => {
      const on = force === undefined ? !el._classes.has(n) : !!force;
      if (on) el._classes.add(n); else el._classes.delete(n);
      return on;
    },
  };
  el.appendChild = (child) => {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = el;
    el.childNodes.push(child);
    return child;
  };
  el.removeChild = (child) => {
    const i = el.childNodes.indexOf(child);
    if (i >= 0) {
      el.childNodes.splice(i, 1);
      child.parentNode = null;
    }
    return child;
  };
  el.setAttribute = (key, value) => {
    el._attrs.set(key, String(value));
    if (key === 'id') el.id = String(value);
  };
  el.getAttribute = (key) => (el._attrs.has(key) ? el._attrs.get(key) : null);
  el.removeAttribute = (key) => { el._attrs.delete(key); };
  el.addEventListener = (type, fn) => {
    if (!el._listeners.has(type)) el._listeners.set(type, []);
    el._listeners.get(type).push(fn);
  };
  el.removeEventListener = (type, fn) => {
    const list = el._listeners.get(type);
    if (!list) return;
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  };
  el.dispatchEvent = (ev) => {
    ev.target = ev.target || el;
    ev.currentTarget = el;
    const list = (el._listeners.get(ev.type) || []).slice();
    for (const fn of list) fn.call(el, ev);
    return true;
  };
  el.focus = () => { doc.activeElement = el; };
  el.blur = () => { if (doc.activeElement === el) doc.activeElement = null; };
  el.getBoundingClientRect = () => ({ left: 0, top: 0, right: 400, bottom: 40, width: 400, height: 40 });
  el.querySelectorAll = (selector) => {
    const out = [];
    const match = (node) => {
      if (selector.startsWith('.')) return node._classes && node._classes.has(selector.slice(1));
      if (selector.startsWith('[')) {
        const m = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(selector);
        if (!m) return false;
        const val = node.getAttribute && node.getAttribute(m[1]);
        return m[2] == null ? val != null : val === m[2];
      }
      return node.tagName === selector.toUpperCase();
    };
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (match(child)) out.push(child);
        walk(child);
      }
    };
    walk(el);
    return out;
  };
  el.querySelector = (selector) => el.querySelectorAll(selector)[0] || null;
  return el;
}

function makeEvent(type, props) {
  const ev = Object.assign({
    type,
    defaultPrevented: false,
    preventDefault() { ev.defaultPrevented = true; },
    stopPropagation() { ev.propagationStopped = true; },
  }, props || {});
  return ev;
}

// ---------------------------------------------------------------- 场景数据

function twoSegLayout() {
  return {
    totalSamples: 480000,
    spans: [
      { at: 0, len: 238800, overlap: 0, seamIn: 0, seamOut: 1200, visAt: 0, visLen: 240000 },
      { at: 241200, len: 238800, overlap: 1200, seamIn: 1200, seamOut: 0, visAt: 240000, visLen: 240000 },
    ],
    seams: [{ at: 238800, len: 2400, tA: 1200, tB: 1200, t: 2400, r: 1, prev: 0, next: 1 }],
  };
}

function twoSegItems() {
  return [
    {
      id: 'a', name: '引子', fadeInMs: 120, fadeOutMs: 60,
      source: { label: '第 1–2 小节', startSec: 0, endSec: 5 },
    },
    { id: 'b', name: '重拍', gainDb: 2.5, lowDb: -1, highDb: 1.5, fadeInMs: 500, fadeOutMs: 0 },
  ];
}

function makeView(overrides) {
  const doc = createDoc();
  const mount = doc.createElement('div');
  doc.querySelectorAll = (selector) => mount.querySelectorAll(selector);
  const calls = { select: [], patch: [], preview: [] };
  const view = mixView.create(mount, Object.assign({
    sampleRate: SR,
    layout: twoSegLayout(),
    items: twoSegItems(),
    T: (key) => key,
    onSelect: (id) => calls.select.push(id),
    onPatch: (id, patch) => calls.patch.push({ id, patch }),
    onPreviewSeam: (seam) => calls.preview.push(seam),
  }, overrides || {}));
  return { view, mount, doc, calls };
}

function segButton(doc, id) {
  return doc.querySelectorAll('.mv-seg').find((seg) => seg.getAttribute('data-mv-id') === id).querySelector('.mv-seg-btn');
}

function handleOf(doc, id, role) {
  return doc.querySelectorAll('.mv-handle').find((h) => h.getAttribute('data-mv-id') === id && h.getAttribute('data-mv-role') === role);
}

function inputOf(doc, field) {
  return doc.querySelectorAll('.mv-input').find((i) => i.getAttribute('data-mv-field') === field);
}

// ---------------------------------------------------------------- 纯函数

test('normalizeLayout：样本取整、结束排他、非法输入抛错', () => {
  const layout = mixView.normalizeLayout({
    totalSamples: 500.4,
    spans: [{ at: 0, len: 300, overlap: 0 }, { at: 299.6, len: 200, overlap: 31.2 }],
  });
  assert.strictEqual(layout.totalSamples, 500);
  assert.deepStrictEqual(layout.spans[1], { at: 300, len: 200, overlap: 31, seamIn: 31, seamOut: 0, visAt: 269, visLen: 231 });
  assert.throws(() => mixView.normalizeLayout(null), /缺少 layout/);
  assert.throws(() => mixView.normalizeLayout({ totalSamples: 10, spans: [{ at: 11, len: 1, overlap: 0 }] }), /超出 totalSamples/);
  assert.throws(() => mixView.normalizeLayout({ totalSamples: 10, spans: [{ at: 0, len: -1, overlap: 0 }] }), /非负样本数/);
});

test('normalizeItems：DSP 缺省补 0，两侧接缝保持 null，重复 id 报错', () => {
  const items = mixView.normalizeItems(
    [{ id: 'x', name: 'A' }, { id: 'y', joinInMs: 0, joinOutMs: 0, silent: true }],
    twoSegLayout(), SR,
  );
  assert.strictEqual(items[0].gainDb, 0);
  assert.strictEqual(items[0].lowDb, 0);
  assert.strictEqual(items[0].highDb, 0);
  assert.strictEqual(items[0].joinInMs, null);
  assert.strictEqual(items[0].joinOutMs, null);
  assert.strictEqual(items[1].joinInMs, 0);
  assert.strictEqual(items[1].joinOutMs, 0);
  assert.strictEqual(items[1].silent, true);
  assert.throws(() => mixView.normalizeItems([{ id: 'x' }], twoSegLayout(), SR), /数量不一致/);
  assert.throws(() => mixView.normalizeItems([{ id: 'x' }, { id: 'x' }], twoSegLayout(), SR), /重复的段 id/);
});

test('joinValue：未设置跟随布局实际值，显式 0 为硬切，受布局上限限制', () => {
  const layout = twoSegLayout();
  const items = mixView.normalizeItems([{ id: 'a' }, { id: 'b' }], layout, SR);
  assert.strictEqual(mixView.joinValue('joinInMs', 1, items, layout, SR), 25); // 1200 / 48000 * 1000
  items[1].joinInMs = 0;
  assert.strictEqual(mixView.joinValue('joinInMs', 1, items, layout, SR), 0);
  items[1].joinInMs = 999999;
  assert.strictEqual(mixView.joinValue('joinInMs', 1, items, layout, SR), 5000); // 段长 240000 → 5000ms
});

test('clampField / limitsFor：淡入淡出受段长限制，增益与 EQ 按 PR02 定档', () => {
  const layout = mixView.normalizeLayout({ totalSamples: 48000, spans: [{ at: 0, len: 48000, overlap: 0 }] });
  assert.deepStrictEqual(mixView.limitsFor('gainDb', 0, layout, SR), { min: -24, max: 24 });
  assert.deepStrictEqual(mixView.limitsFor('lowDb', 0, layout, SR), { min: -12, max: 12 });
  assert.deepStrictEqual(mixView.limitsFor('fadeInMs', 0, layout, SR), { min: 0, max: 1000 });
  assert.strictEqual(mixView.clampField('gainDb', 99, { min: -24, max: 24 }), 24);
  assert.strictEqual(mixView.clampField('fadeInMs', 999.4, { min: 0, max: 1000 }), 999);
  assert.strictEqual(mixView.clampField('gainDb', 'x', { min: -24, max: 24 }), null);
});

test('stepHandleValue：淡出手柄按键方向相反，Home/End 到极限', () => {
  const limits = { min: 0, max: 1000 };
  assert.strictEqual(mixView.stepHandleValue('fadeInMs', 'ArrowRight', false, 100, limits), 110);
  assert.strictEqual(mixView.stepHandleValue('fadeInMs', 'ArrowRight', true, 100, limits), 200);
  assert.strictEqual(mixView.stepHandleValue('fadeOutMs', 'ArrowRight', false, 100, limits), 90);
  assert.strictEqual(mixView.stepHandleValue('fadeOutMs', 'ArrowLeft', false, 100, limits), 110);
  assert.strictEqual(mixView.stepHandleValue('fadeInMs', 'Home', false, 100, limits), 0);
  assert.strictEqual(mixView.stepHandleValue('fadeInMs', 'End', false, 100, limits), 1000);
  assert.strictEqual(mixView.stepHandleValue('fadeInMs', 'PageUp', false, 100, limits), 1000);
  assert.strictEqual(mixView.stepHandleValue('gainDb', 'ArrowRight', false, 0, limits), null);
});

test('seamInfo：首段无接缝，其余给出样本与接缝毫秒', () => {
  const layout = mixView.normalizeLayout(twoSegLayout());
  const items = mixView.normalizeItems(twoSegItems(), layout, SR);
  assert.strictEqual(mixView.seamInfo(0, items, layout, SR), null);
  const seam = mixView.seamInfo(1, items, layout, SR);
  assert.strictEqual(seam.atSample, 238800);
  assert.strictEqual(seam.joinInMs, 25);
  assert.strictEqual(seam.joinOutMs, 1200 / 48000 * 1000);
  assert.strictEqual(seam.fromId, 'a');
  assert.strictEqual(seam.toId, 'b');
  assert.strictEqual(seam.sampleRate, SR);
});

test('formatClock / letterOf：时钟补零与字母编号', () => {
  assert.strictEqual(mixView.formatClock(0), '0:00.0');
  assert.strictEqual(mixView.formatClock(65.24), '1:05.2');
  assert.strictEqual(mixView.formatClock(-1), '—');
  assert.strictEqual(mixView.letterOf(0), 'A');
  assert.strictEqual(mixView.letterOf(25), 'Z');
  assert.strictEqual(mixView.letterOf(26), '#27');
});

// ---------------------------------------------------------------- DOM 行为

test('create：渲染段、检查器与手柄，首段无接缝控件', () => {
  const { mount, doc } = makeView();
  assert.ok(doc.getElementById('mixview-style'), '注入一次样式');
  const segs = doc.querySelectorAll('.mv-seg');
  assert.strictEqual(segs.length, 2);
  assert.strictEqual(segs[0].querySelector('.mv-name').textContent, '引子');
  assert.strictEqual(segs[0].style.left, '0%');
  assert.strictEqual(segs[0].style.width, '50%'); // 可视宽 = 段长 240000/480000
  assert.ok(segs[0].classList.contains('is-selected'));
  assert.strictEqual(inputOf(doc, 'gainDb').value, '0');
  assert.strictEqual(inputOf(doc, 'lowDb').max, '12');
  assert.strictEqual(inputOf(doc, 'gainDb').max, '24');
  assert.strictEqual(inputOf(doc, 'semitones').value, '0');
  assert.strictEqual(inputOf(doc, 'semitones').min, '-12');
  assert.strictEqual(inputOf(doc, 'semitones').max, '12');
  assert.ok(inputOf(doc, 'joinInMs').disabled, '首段淡入接缝输入禁用');
  assert.strictEqual(doc.querySelectorAll('.mv-field').length, 10); // 8 个数值字段 + 变速 + 接缝策略
  assert.strictEqual(doc.querySelectorAll('.mv-mode-sel').length, 1);
  // 两侧淡化与两侧接缝都能切换毫秒 / 格 / 小节。
  assert.strictEqual(doc.querySelectorAll('.mv-unit-sel').length, 6); // 另含变速与接缝策略
  assert.strictEqual(doc.querySelectorAll('.mv-tick').length, 3); // 起点 + 第 2 段起点 + 终点
});

test('点击段：onSelect 回调且不触发 onPatch', () => {
  const { doc, calls } = makeView();
  segButton(doc, 'b').dispatchEvent(makeEvent('click'));
  assert.deepStrictEqual(calls.select, ['b']);
  assert.strictEqual(calls.patch.length, 0);
  assert.strictEqual(doc.querySelectorAll('.mv-seg')[1].classList.contains('is-selected'), true);
  assert.strictEqual(inputOf(doc, 'gainDb').value, '2.5');
  assert.strictEqual(inputOf(doc, 'lowDb').value, '-1');
  assert.strictEqual(inputOf(doc, 'joinInMs').disabled, false);
});

test('键盘手柄：光标在段上直接调淡入淡出并回传单字段 patch', () => {
  const { doc, calls } = makeView();
  const handle = handleOf(doc, 'a', 'fade-in');
  handle.focus();
  const ev = makeEvent('keydown', { key: 'ArrowRight', shiftKey: false });
  handle.dispatchEvent(ev);
  assert.strictEqual(ev.defaultPrevented, true);
  assert.deepStrictEqual(calls.patch, [{ id: 'a', patch: { fadeInMs: 130 } }]);
  assert.strictEqual(handle.getAttribute('aria-valuenow'), '130');
  assert.strictEqual(doc.querySelectorAll('.mv-seg')[0].querySelector('.mv-fade-in').style.width, '2.600%');
  handle.dispatchEvent(makeEvent('keydown', { key: 'End' }));
  assert.strictEqual(calls.patch[calls.patch.length - 1].patch.fadeInMs, 5000);
});

test('指针拖动：pointermove 只更新手柄，pointerup 才回传 patch', () => {
  const { doc, calls } = makeView();
  const handle = handleOf(doc, 'a', 'fade-in');
  const down = makeEvent('pointerdown', { button: 0, clientX: 0, pointerId: 1 });
  handle.dispatchEvent(down);
  assert.strictEqual(down.defaultPrevented, true);
  handle.dispatchEvent(makeEvent('pointermove', { clientX: 120, pointerId: 1 }));
  assert.strictEqual(calls.patch.length, 0, '移动过程不落 patch');
  // 起点 120ms + 120px 占段宽（49.75% × 400px）的比例 × 4.975s ≈ 3120ms
  assert.strictEqual(handle.getAttribute('aria-valuenow'), '3120');
  handle.dispatchEvent(makeEvent('pointerup', { clientX: 120, pointerId: 1 }));
  assert.deepStrictEqual(calls.patch, [{ id: 'a', patch: { fadeInMs: 3120 } }]);
  assert.strictEqual(handle.classList.contains('is-dragging'), false);
});

test('拖动取消：pointercancel 还原到起点且不回传', () => {
  const { doc, calls } = makeView();
  const handle = handleOf(doc, 'b', 'fade-out');
  handle.dispatchEvent(makeEvent('pointerdown', { button: 0, clientX: 0, pointerId: 2 }));
  handle.dispatchEvent(makeEvent('pointermove', { clientX: -60, pointerId: 2 }));
  assert.notStrictEqual(handle.getAttribute('aria-valuenow'), '0');
  handle.dispatchEvent(makeEvent('pointercancel', { clientX: -60, pointerId: 2 }));
  assert.strictEqual(calls.patch.length, 0);
  assert.strictEqual(handle.getAttribute('aria-valuenow'), '0');
});

test('精确输入：change 提交并夹取，Enter 也提交，非法输入回退显示', () => {
  const { doc, calls } = makeView();
  const input = inputOf(doc, 'fadeOutMs');
  input.value = '77.6';
  input.dispatchEvent(makeEvent('change'));
  assert.deepStrictEqual(calls.patch, [{ id: 'a', patch: { fadeOutMs: 78 } }]);
  const gain = inputOf(doc, 'gainDb');
  gain.value = '99';
  gain.dispatchEvent(makeEvent('keydown', { key: 'Enter' }));
  assert.deepStrictEqual(calls.patch[1], { id: 'a', patch: { gainDb: 24 } });
  gain.value = 'oops';
  gain.dispatchEvent(makeEvent('change'));
  assert.strictEqual(calls.patch.length, 2);
  assert.strictEqual(gain.value, '24');
});

test('变调滑块每格 0.1 半音，数值可编辑并回填到 0.01 半音', () => {
  const items = [{ id: 'a', semitones: -0.01 }, { id: 'b', semitones: 0.13 }];
  const { doc, view, calls } = makeView({ items });
  const pitch = inputOf(doc, 'semitones');
  const slider = doc.querySelectorAll('.mv-pitch-slider')[0];
  assert.strictEqual(pitch.value, '-0.01');
  assert.strictEqual(pitch.step, '0.01');
  assert.strictEqual(slider.step, '0.1');
  assert.strictEqual(slider.min, '-12');
  assert.strictEqual(slider.max, '12');
  assert.strictEqual(slider.type, 'range');
  slider.value = '2.4';
  slider.dispatchEvent(makeEvent('input'));
  assert.strictEqual(pitch.value, '2.4');
  assert.deepStrictEqual(calls.patch, []);
  slider.dispatchEvent(makeEvent('change'));
  pitch.value = '-0.03';
  pitch.dispatchEvent(makeEvent('change'));
  assert.deepStrictEqual(calls.patch, [
    { id: 'a', patch: { semitones: 2.4 } },
    { id: 'a', patch: { semitones: -0.03 } },
  ]);
  assert.strictEqual(pitch.value, '-0.03');
  view.setSelected('b');
  assert.strictEqual(pitch.value, '0.13');
});

function speedSelectOf(doc) {
  return doc.querySelectorAll('[aria-label="mix.speedMode"]')[0];
}

test('变速：切换锁定时保留成片长度，小节／格与秒数各回传独立 patch', () => {
  const layout = twoSegLayout();
  const grid = { barDur: 2, cellDur: 0.25, resolution: 8 };
  const items = [{ id: 'a', speedGrid: grid }, { id: 'b' }];
  const events = [];
  const { doc, view } = makeView({ layout, items, onPatch: (id, patch) => {
    events.push({ id, patch });
    const item = items.find((i) => i.id === id);
    Object.assign(item, patch, { speedMode: 'speed' in patch ? 'speed' : 'targetBars' in patch ? 'music' : 'time' });
    view.setData(layout, items);
  } });
  const select = speedSelectOf(doc);
  const edit = (field, value) => {
    const input = inputOf(doc, field);
    input.value = value;
    input.dispatchEvent(makeEvent('change'));
  };
  const mode = (value) => {
    select.value = value;
    select.dispatchEvent(makeEvent('change'));
  };
  assert.strictEqual(inputOf(doc, 'speed').value, '1');
  assert.strictEqual(inputOf(doc, 'speed').min, '0.5');
  assert.strictEqual(inputOf(doc, 'speed').max, '2');
  edit('speed', '3');
  assert.strictEqual(inputOf(doc, 'speed').value, '2');
  mode('time');
  assert.strictEqual(inputOf(doc, 'targetDurationSec').value, '5'); // 整段 5 s，不是 body 的 4.975 s
  edit('targetDurationSec', '4.125');
  mode('music');
  assert.strictEqual(inputOf(doc, 'targetBars').value, '2');
  assert.strictEqual(inputOf(doc, 'targetCells').value, '0.5');
  edit('targetCells', '1.25');
  assert.deepStrictEqual(events, [
    { id: 'a', patch: { speed: 2 } },
    { id: 'a', patch: { targetDurationSec: 5 } },
    { id: 'a', patch: { targetDurationSec: 4.125 } },
    { id: 'a', patch: { targetBars: 2, targetCells: 0.5 } },
    { id: 'a', patch: { targetBars: 2, targetCells: 1.25 } },
  ]);
  edit('targetCells', '-1');
  assert.strictEqual(events.length, 5);
  assert.strictEqual(inputOf(doc, 'targetCells').value, '1.25');
  view.setSelected('b');
  assert.strictEqual(select.childNodes[2].disabled, true);
  mode('music');
  assert.strictEqual(select.value, 'speed');
  assert.strictEqual(events.length, 5);
  edit('speed', '0');
  edit('speed', 'Infinity');
  edit('speed', '');
  assert.strictEqual(inputOf(doc, 'speed').value, '1');
  assert.strictEqual(events.length, 5);
});

test('绝对时长被宿主夹取时，即使仍有焦点也回填实际目标', () => {
  const layout = twoSegLayout();
  const items = [{ id: 'a', speedMode: 'time', targetDurationSec: 5 }, { id: 'b' }];
  const { view, doc } = makeView({ layout, items, onPatch(id, patch) {
    assert.strictEqual(id, 'a');
    assert.deepStrictEqual(patch, { targetDurationSec: 0.1 });
    items[0].targetDurationSec = 2.5;
    items[0].speed = 2;
    view.setData(layout, items);
  } });
  const input = inputOf(doc, 'targetDurationSec');
  input.focus();
  input.value = '0.1';
  input.dispatchEvent(makeEvent('change'));
  assert.strictEqual(doc.activeElement, input);
  assert.strictEqual(input.value, '2.5');
  assert.ok(input.classList.contains('mv-invalid'));
});

test('变速：音乐网格丢失时显示最近有效秒数，静音片段只编辑秒数', () => {
  const items = [{ id: 'a', speedMode: 'music', targetBars: 2, targetCells: 0.25,
    targetDurationSec: 4.0625, speed: 1.23 }, { id: 'b', silent: true }];
  const { view, doc, calls } = makeView({ items });
  const select = speedSelectOf(doc);
  assert.strictEqual(select.value, 'music');
  assert.strictEqual(select.childNodes[2].disabled, true);
  assert.strictEqual(inputOf(doc, 'targetDurationSec').value, '4.0625');
  assert.strictEqual(inputOf(doc, 'targetDurationSec').disabled, false);
  assert.deepStrictEqual(calls.patch, []);
  items[0].speedGrid = { barDur: 2, cellDur: 0.25 };
  view.setItems(items);
  assert.strictEqual(inputOf(doc, 'targetCells').value, '0.25');
  assert.strictEqual(inputOf(doc, 'targetCells').disabled, false);
  view.setSelected('b');
  assert.strictEqual(select.disabled, true);
  assert.strictEqual(select.hidden, true);
  assert.strictEqual(doc.querySelectorAll('.mv-pitch-slider')[0].disabled, true);
  const duration = inputOf(doc, 'targetDurationSec');
  assert.strictEqual(duration.getAttribute('aria-label'), 'mix.silentDuration');
  assert.strictEqual(duration.value, '5');
  duration.value = '3.2';
  duration.dispatchEvent(makeEvent('change'));
  assert.deepStrictEqual(calls.patch, [{ id: 'b', patch: { targetDurationSec: 3.2 } }]);
});

test('接缝：继承显示布局实际值并标注，显式设置后回传 joinInMs（0 为硬切）', () => {
  const { doc, calls } = makeView();
  segButton(doc, 'b').dispatchEvent(makeEvent('click'));
  const join = inputOf(doc, 'joinInMs');
  assert.strictEqual(join.value, '25');
  assert.strictEqual(join.disabled, false);
  join.value = '0';
  join.dispatchEvent(makeEvent('change'));
  assert.deepStrictEqual(calls.patch, [{ id: 'b', patch: { joinInMs: 0 } }]);
  assert.strictEqual(join.value, '0');
});

test('接缝试听：onPreviewSeam 给出布局样本与当前接缝毫秒', () => {
  const { doc, calls } = makeView();
  segButton(doc, 'b').dispatchEvent(makeEvent('click'));
  const btn = doc.querySelectorAll('.mv-preview')[0];
  assert.strictEqual(btn.disabled, false);
  btn.dispatchEvent(makeEvent('click'));
  assert.strictEqual(calls.preview.length, 1);
  assert.strictEqual(calls.preview[0].atSample, 238800);
  assert.strictEqual(calls.preview[0].fromId, 'a');
  assert.strictEqual(calls.preview[0].toId, 'b');
});

test('setItems 同结构原地更新：节点身份不变、接缝值跟随后段映射', () => {
  const { view, doc } = makeView();
  const before = doc.querySelectorAll('.mv-seg');
  view.setItems([
    { id: 'a', name: '引子（改）', fadeInMs: 240, fadeOutMs: 60 },
    { id: 'b', gainDb: 2.5, lowDb: -1, highDb: 1.5, fadeInMs: 500, fadeOutMs: 0, joinInMs: 10, joinOutMs: 20 },
  ]);
  const after = doc.querySelectorAll('.mv-seg');
  assert.strictEqual(before[0], after[0], '段节点复用');
  assert.strictEqual(after[0].querySelector('.mv-name').textContent, '引子（改）');
  assert.strictEqual(view.getSelected(), 'a');
  segButton(doc, 'b').dispatchEvent(makeEvent('click'));
  assert.strictEqual(inputOf(doc, 'joinInMs').value, '10');
  assert.ok(inputOf(doc, 'joinOutMs').disabled, '末段没有淡出接缝');
  assert.strictEqual(inputOf(doc, 'joinOutMs').value, '0');
});

test('setData 结构变化重建并保留选中段', () => {
  const { view, doc } = makeView();
  segButton(doc, 'b').dispatchEvent(makeEvent('click'));
  view.setData({
    totalSamples: 720000,
    spans: [
      { at: 0, len: 240000, overlap: 0 },
      { at: 238800, len: 240000, overlap: 1200 },
      { at: 478800, len: 240000, overlap: 1200 },
    ],
  }, [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }]);
  assert.strictEqual(doc.querySelectorAll('.mv-seg').length, 3);
  assert.strictEqual(view.getSelected(), 'b');
  assert.strictEqual(doc.querySelectorAll('.mv-tick').length, 4);
});

test('setData 同步采样率：接缝毫秒值按新采样率折算', () => {
  const { view, doc } = makeView({ sampleRate: 22050 });
  segButton(doc, 'b').dispatchEvent(makeEvent('click'));
  assert.strictEqual(inputOf(doc, 'joinInMs').value, '54'); // 1200 / 22050
  view.setData(twoSegLayout(), twoSegItems(), 44100);
  assert.strictEqual(inputOf(doc, 'joinInMs').value, '27'); // 1200 / 44100
});

test('setSelected / setPlayhead：选中高亮与播放头位置', () => {
  const { view, doc } = makeView();
  assert.strictEqual(view.setSelected('b'), true);
  assert.strictEqual(view.setSelected('zz'), false);
  const head = doc.querySelectorAll('.mv-playhead')[0];
  assert.strictEqual(head.hidden, true);
  view.setPlayhead(239400); // 480000 样本的 49.875%
  assert.strictEqual(head.hidden, false);
  assert.strictEqual(head.style.left, '49.875%');
  view.setPlayhead(null);
  assert.strictEqual(head.hidden, true);
});

test('空 items：显示空态并隐藏检查器', () => {
  const { view, doc } = makeView();
  view.setData({ totalSamples: 0, spans: [] }, []);
  assert.strictEqual(doc.querySelectorAll('.mv-seg').length, 0);
  assert.strictEqual(doc.querySelectorAll('.mv-empty')[0].hidden, false);
  assert.strictEqual(doc.querySelectorAll('.mv-inspector')[0].hidden, true);
});

test('静默段：标记静默、禁用淡入淡出输入', () => {
  const { doc } = makeView({
    items: [{ id: 's', silent: true }, { id: 't' }],
  });
  const segs = doc.querySelectorAll('.mv-seg');
  assert.ok(segs[0].classList.contains('is-silent'));
  assert.strictEqual(segs[0].querySelector('.mv-name').textContent, 'mix.silent');
  assert.strictEqual(inputOf(doc, 'fadeInMs').disabled, true);
});

test('曲线按钮：时长为 0 时禁用并提示先设时长', () => {
  const { view, doc } = makeView();
  const curves = () => doc.querySelectorAll('.mv-curve');
  assert.strictEqual(curves().length, 2);
  // 段 a：淡入 120 / 淡出 60，两个区间都可用。
  assert.strictEqual(curves()[0].disabled, false);
  assert.strictEqual(curves()[1].disabled, false);
  view.setSelected('b');
  // 段 b：淡入 500 可用，淡出为 0 → 禁用并提示。
  assert.strictEqual(curves()[0].disabled, false);
  assert.strictEqual(curves()[1].disabled, true);
  assert.strictEqual(curves()[1].title, 'mix.curveNeedFadeOut');
});

test('destroy：移除根节点，后续 setSelected 不再渲染', () => {
  const { view, mount, doc } = makeView();
  assert.strictEqual(mount.childNodes.length, 1);
  view.destroy();
  assert.strictEqual(mount.childNodes.length, 0);
  view.setSelected('b');
  assert.strictEqual(view.getSelected(), 'a', '销毁后不再改变选中');
});

test('join 上限：接缝 t 受两侧段长 T 夹取', () => {
  const layout = E.layoutMix([
    { start: 0, end: 2000 },
    { start: 0, end: 1000 },
    { start: 0, end: 10000 },
  ], 300);
  const items = mixView.normalizeItems([{ id: 'a' }, { id: 'b' }, { id: 'c' }], layout, SR);
  assert.deepStrictEqual(mixView.limitsFor('joinInMs', 2, layout, SR), { min: 0, max: 208 }); // 本段 10000 样本
  const seam = mixView.seamInfo(2, items, layout, SR);
  assert.strictEqual(seam.fadeInSamples, 300);
  assert.strictEqual(seam.blockSamples, 600);
  assert.ok((seam.joinInMs / 1000) * SR <= seam.capSamples, '接缝样本不超过本段可视长');
});

test('显式恢复继承：跟随按钮回传 joinInMs:null 并重新显示布局值', () => {
  const { doc, calls } = makeView();
  segButton(doc, 'b').dispatchEvent(makeEvent('click'));
  const join = inputOf(doc, 'joinInMs');
  const follow = doc.querySelectorAll('.mv-inherit')[0];
  assert.strictEqual(follow.hidden, true, '继承时无需恢复按钮');
  join.value = '10';
  join.dispatchEvent(makeEvent('change'));
  assert.deepStrictEqual(calls.patch, [{ id: 'b', patch: { joinInMs: 10 } }]);
  assert.strictEqual(follow.hidden, false);
  follow.dispatchEvent(makeEvent('click'));
  assert.deepStrictEqual(calls.patch[1], { id: 'b', patch: { joinInMs: null } });
  assert.strictEqual(join.value, '25');
  assert.strictEqual(follow.hidden, true);
});

test('Esc 取消拖动：document 级监听，不提交并把 ARIA 与绘制还原', () => {
  const { doc, calls } = makeView();
  const handle = handleOf(doc, 'a', 'fade-in');
  handle.dispatchEvent(makeEvent('pointerdown', { button: 0, clientX: 0, pointerId: 9 }));
  handle.dispatchEvent(makeEvent('pointermove', { clientX: 120, pointerId: 9 }));
  assert.strictEqual(handle.getAttribute('aria-valuenow'), '3120');
  const esc = makeEvent('keydown', { key: 'Escape' });
  doc.dispatchEvent(esc);
  assert.strictEqual(esc.defaultPrevented, true);
  assert.strictEqual(calls.patch.length, 0, '取消不落 patch');
  assert.strictEqual(handle.getAttribute('aria-valuenow'), '120');
  assert.strictEqual(doc.querySelectorAll('.mv-seg')[0].querySelector('.mv-fade-in').style.width, '2.400%');
  assert.strictEqual(handle.classList.contains('is-dragging'), false);
  handle.dispatchEvent(makeEvent('pointerup', { clientX: 120, pointerId: 9 }));
  assert.strictEqual(calls.patch.length, 0, '取消后的 pointerup 不再提交');
  doc.dispatchEvent(makeEvent('keydown', { key: 'Escape' })); // 监听已移除，不抛错
});

test('程序化换段：聚焦中的输入框也刷新，旧值不会写进新段', () => {
  const { view, doc, calls } = makeView();
  const gain = inputOf(doc, 'gainDb');
  gain.focus();
  gain.value = '0';
  view.setSelected('b');
  assert.strictEqual(gain.value, '2.5');
  gain.dispatchEvent(makeEvent('keydown', { key: 'Enter' }));
  assert.strictEqual(calls.patch.length, 0);
  segButton(doc, 'b').dispatchEvent(makeEvent('click'));
  assert.strictEqual(doc.querySelectorAll('.mv-seg')[1].querySelector('.mv-name').textContent, '重拍');
});

test('静默段：接缝手柄可操作，淡入淡出手柄禁用且不占 Tab 停点', () => {
  const layout = E.layoutMix([
    { start: 0, end: 240000 },
    { start: 0, end: 240000 },
    { start: 0, end: 240000 },
  ], 1200);
  const { doc, calls } = makeView({
    layout,
    items: [{ id: 'a' }, { id: 's', silent: true }, { id: 'c' }],
  });
  const fade = handleOf(doc, 's', 'fade-in');
  assert.strictEqual(fade.getAttribute('aria-disabled'), 'true');
  assert.strictEqual(fade.getAttribute('tabindex'), '-1');
  const join = handleOf(doc, 's', 'join-in');
  assert.strictEqual(join.getAttribute('aria-disabled'), null);
  assert.strictEqual(join.getAttribute('tabindex'), '0');
  join.dispatchEvent(makeEvent('keydown', { key: 'ArrowRight' }));
  assert.deepStrictEqual(calls.patch, [{ id: 's', patch: { joinInMs: 35 } }]);
});

test('极短段：段按钮仍可点选，不再有单独的编号清单', () => {
  const layout = {
    totalSamples: 480000,
    spans: [
      { at: 0, len: 240000, overlap: 0 },
      { at: 238800, len: 236400, overlap: 1200 },
      { at: 474000, len: 4800, overlap: 1440 },
    ],
  };
  const { doc, calls } = makeView({ layout, items: [{ id: 'a' }, { id: 'b' }, { id: 'tiny' }] });
  assert.strictEqual(doc.querySelectorAll('.mv-jump').length, 0);
  const btns = doc.querySelectorAll('.mv-seg-btn');
  assert.strictEqual(btns.length, 3);
  btns[2].dispatchEvent(makeEvent('click'));
  assert.deepStrictEqual(calls.select, ['tiny']);
});

test('零长度手柄：fade 上限为 0 时 aria-disabled 且移出 Tab 序', () => {
  const layout = {
    totalSamples: 1000,
    spans: [{ at: 0, len: 40, overlap: 0 }, { at: 40, len: 960, overlap: 0 }],
  };
  const { doc } = makeView({ layout, items: [{ id: 'a' }, { id: 'b' }] });
  const fade = handleOf(doc, 'a', 'fade-in');
  assert.strictEqual(fade.getAttribute('aria-disabled'), 'true');
  assert.strictEqual(fade.getAttribute('tabindex'), '-1');
  assert.strictEqual(handleOf(doc, 'b', 'fade-in').getAttribute('aria-disabled'), null);
});

test('joinUnitFactor: 格/小节按网格换算，缺上下文退回毫秒', () => {
  const ctx = { barDurAt: () => 2, cellDurAt: () => 0.25 };
  assert.strictEqual(mixView.joinUnitFactor('ms', ctx, 0), 1);
  assert.strictEqual(mixView.joinUnitFactor('bar', ctx, 0), 2000);
  assert.strictEqual(mixView.joinUnitFactor('cell', ctx, 0), 250);
  assert.strictEqual(mixView.joinUnitFactor('bar', null, 0), 1);
  assert.strictEqual(mixView.joinUnitFactor('cell', {}, 0), 1);
  assert.strictEqual(mixView.joinUnitFactor('bar', { barDurAt: () => NaN, cellDurAt: () => 0 }, 0), 1);
  assert.strictEqual(mixView.joinUnitFactor('bar', { barDurAt: () => 2, cellDurAt: () => 0.25 }, 3.5), 2000);
});
test('normalizeLayout 接受 body 为 0 的段（接缝吃满）', () => {
  const layout = {
    totalSamples: 440,
    spans: [
      { at: 0, len: 0, seamIn: 0, seamOut: 220 },
      { at: 220, len: 0, seamIn: 220, seamOut: 0 },
    ],
    seams: [{ at: 220, len: 440, t: 220, r: 1, prev: 0, next: 1 }],
  };
  const norm = mixView.normalizeLayout(layout);
  assert.equal(norm.spans[0].len, 0);
  assert.equal(norm.spans[1].seamIn, 220);
  assert.equal(norm.totalSamples, 440);
});