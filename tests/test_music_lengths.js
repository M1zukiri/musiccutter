const test = require('node:test');
const assert = require('node:assert/strict');
const { lengthView, bindLength } = require('../src/unitInput.js');
const p = { bpm: 120, beatsPerBar: 6, beatUnit: 8, resolution: 12 };
function editor(spec, withBeat = false) {
  const fields = {};
  for (const key of ['mus','time','bars','cells','seconds','badge','fix', ...(withBeat ? ['unit'] : [])]) {
    const n = new EventTarget();
    n.value = ''; n.fire = name => n.dispatchEvent(new Event(name)); fields[key] = n;
  }
  const actions = [], params = { ...p };
  return { fields, params, actions, ui: bindLength(fields, { spec, params: () => params, onChange: (s, sec) => actions.push({ ...s, sec }) }) };
}
test('6/8@120：一小节 1.5 秒，一个八分音符 0.25 秒，12 格时一格 0.125 秒', () => {
  for (const [unit,qty,cells,sec] of [['bar',1,0,1.5],['beat',1,0,.25],['bar',0,1,.125]]) assert.equal(lengthView({unit,qty,cells},p).sec,sec);
});
test('无损切换视图、修改速度及刷新不提交秒锚；精确值不进显示舍入环', () => {
  const spec = { unit: 'sec', qty: .23456789, cells: 0 };
  const { fields:f, ui, actions, params } = editor(spec);
  f.mus.fire('change'); assert.equal(f.cells.value,'1'); assert.match(f.badge.textContent,/109.568 ms/);
  params.bpm = 60; ui.refresh(); assert.equal(f.cells.value,'0'); f.time.fire('change');
  assert.equal(+f.seconds.value,spec.qty); assert.deepEqual(ui.getSpec(),spec); assert.deepEqual(actions,[]);
});
test('真实格值提交：零小节＋三格；改参数后仍跟随格，未被秒视图覆写', () => {
  const { fields:f, ui, actions, params } = editor({unit:'sec',qty:.26,cells:0});
  f.mus.fire('change'); f.cells.value='3'; f.cells.fire('change'); f.time.fire('change');
  assert.deepEqual(actions,[{unit:'bar',qty:0,cells:3,sec:.375}]);
  params.bpm=60; ui.refresh(); assert.equal(ui.seconds(),.75); assert.equal(+f.seconds.value,.75);
});
test('选择拍显示不会提交；输入一拍后预览和实际时长都为 0.25 秒', () => {
  const { fields:f, ui, actions } = editor({unit:'bar',qty:1,cells:0},true);
  f.unit.value='beat'; f.unit.fire('change'); assert.equal(+f.bars.value,6); assert.equal(ui.seconds(),1.5); assert.deepEqual(actions,[]);
  f.bars.value='1'; f.bars.fire('change'); assert.equal(+f.seconds.value,.25); assert.equal(ui.seconds(),.25);
});
test('显式按格固定才会丢弃格内余量；小节数、格数不能为分数或负值', () => {
  const { fields:f, ui } = editor({unit:'sec',qty:.26,cells:0}); f.mus.fire('change'); f.fix.fire('click');
  assert.deepEqual(ui.getSpec(),{unit:'bar',qty:0,cells:2}); assert.equal(ui.seconds(),.25);
  for(const [qty,cells] of [[1,.3], [.2,0], [0,12], [-1,0]]) assert.ok(Number.isNaN(lengthView({unit:'bar',qty,cells},p).sec));
});
